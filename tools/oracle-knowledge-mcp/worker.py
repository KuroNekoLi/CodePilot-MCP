"""Private one-request worker. SQLcl credentials remain in its named-connection store."""
from __future__ import annotations
import contextvars
import hashlib
import importlib.metadata
import json
import os
import re
import subprocess
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent / "core"))
from oracle_knowledge_mcp import server as core

OPERATIONS = {"list_commands", "find_query", "run_readonly_query", "execute_saved_query", "save_query", "update_query", "deprecate_query", "query_history", "approve_team_query"}
IDENTITY_SQL = "SELECT SYS_CONTEXT('USERENV','SESSION_USER') AS SESSION_USER, SYS_CONTEXT('USERENV','DB_UNIQUE_NAME') AS DB_UNIQUE_NAME, SYS_CONTEXT('USERENV','SERVICE_NAME') AS SERVICE_NAME FROM DUAL"
expected_identity = contextvars.ContextVar("expected_identity", default=None)

class OracleFailure(Exception):
    def __init__(self, code, oracle_codes=None):
        self.code, self.oracle_codes = code, oracle_codes or []

def decoded_values(text):
    decoder, values, pos = json.JSONDecoder(), [], 0
    while pos < len(text):
        start = text.find("{", pos)
        if start < 0: break
        try:
            value, size = decoder.raw_decode(text[start:])
            if isinstance(value, dict) and isinstance(value.get("results"), list): values.append(value)
            pos = start + size
        except ValueError: pos = start + 1
    return values

def decoded_results(text):
    values=decoded_values(text)
    if not values: raise OracleFailure("ORACLE_RESPONSE_INVALID")
    return values[-1]

def one_line_sql(sql):
    tree, _, _ = core._validate_template(sql)
    for literal in list(tree.find_all(core.exp.Literal)):
        if not literal.is_string or not any(c in literal.this for c in "\r\n\0"): continue
        pieces=re.split(r"([\r\n\x00])",literal.this)
        expression=core.exp.Literal.string(pieces[0])
        for part in pieces[1:]:
            term=core.exp.Anonymous(this="CHR",expressions=[core.exp.Literal.number(ord(part))]) if part in ("\r","\n","\0") else core.exp.Literal.string(part)
            expression=core.exp.DPipe(this=expression,expression=term)
        literal.replace(expression)
    rendered=tree.sql(dialect="oracle",comments=False,pretty=False)
    if any(c in rendered for c in "\r\n\0"): raise OracleFailure("ORACLE_SQL_REJECTED")
    return rendered

def identity_value(value):
    try:
        row = value["results"][0]["items"][0]
        row = {k.casefold(): v for k, v in row.items()}
        identity = {"user": row["session_user"], "database": row["db_unique_name"], "service": row["service_name"]}
        if any(not isinstance(v, str) or not v or len(v)>300 or any(ord(c)<32 or ord(c)==127 for c in v) for v in identity.values()): raise ValueError()
        return identity
    except (KeyError, IndexError, ValueError, TypeError): raise OracleFailure("ORACLE_IDENTITY_INVALID")

def native_sql(sql, expected=None, identity_probe=False):
    if not core.SQLCL_BIN: raise OracleFailure("ORACLE_SQLCL_NOT_FOUND")
    commands = ["WHENEVER OSERROR EXIT FAILURE", "WHENEVER SQLERROR EXIT FAILURE", "SET ECHO OFF", "SET FEEDBACK OFF", "SET VERIFY OFF", "SET DEFINE OFF", "SET SQLFORMAT JSON"]
    if expected is not None:
        if set(expected) != {"user", "database", "service"} or any(not isinstance(v,str) or not v or len(v)>300 or any(ord(c)<32 or ord(c)==127 for c in v) for v in expected.values()): raise OracleFailure("ORACLE_IDENTITY_INVALID")
        context_names = {"user":"SESSION_USER", "database":"DB_UNIQUE_NAME", "service":"SERVICE_NAME"}
        predicates = ["SYS_CONTEXT('USERENV','"+context_names[k]+"')='"+v.replace("'","''")+"'" for k,v in expected.items()]
        # This assertion and the user's SELECT execute in ONE native session.
        # WHENEVER SQLERROR stops before the query if a saved alias changed account.
        commands.append("SELECT CASE WHEN "+" AND ".join(predicates)+" THEN 1 ELSE 1/0 END AS CODEPILOT_IDENTITY_CHECK FROM DUAL;")
    commands.extend([one_line_sql(sql).strip().rstrip(";")+";", "EXIT SUCCESS"])
    try:
        result = subprocess.run([core.SQLCL_BIN,"-S","-L","-name",core.SQLCL_CONNECTION],input="\n".join(commands)+"\n",capture_output=True,text=True,timeout=12 if identity_probe else 60,check=False)
    except subprocess.TimeoutExpired: raise OracleFailure("ORACLE_CONNECTION_TIMEOUT")
    except FileNotFoundError: raise OracleFailure("ORACLE_SQLCL_NOT_FOUND")
    if result.returncode:
        codes = sorted(set(re.findall(r"\b(?:ORA-\d{5}|SP2-\d{4})\b", result.stdout+"\n"+result.stderr)))
        guard_passed=any(any(any(str(k).casefold()=="codepilot_identity_check" and v==1 for k,v in row.items()) for row in entry.get("items",[])) for value in decoded_values(result.stdout) for entry in value["results"])
        raise OracleFailure("ORACLE_IDENTITY_CHANGED" if "ORA-01476" in codes and expected and not guard_passed else "ORACLE_SQLCL_ERROR", codes)
    value=decoded_results(result.stdout)
    if any(isinstance(entry,dict) and ("error" in entry or "errorCode" in entry) for entry in value["results"]):
        raise OracleFailure("ORACLE_SQLCL_ERROR",sorted(set(re.findall(r"\b(?:ORA-\d{5}|SP2-\d{4})\b",result.stdout))))
    return value

def guarded_run(sql):
    identity = expected_identity.get()
    if identity is None: raise OracleFailure("ORACLE_IDENTITY_REQUIRED")
    value = native_sql(sql, identity)
    return {"sql":sql,"output":json.dumps(value,ensure_ascii=False),"exit_code":0}
core._run_sql = guarded_run

def resolve_saved(phrase):
    phrase=str(phrase).strip().casefold()
    matches=[q for q in core.find_query(phrase)["matches"] if any(str(v).casefold()==phrase for v in [q["name"],*q["aliases"]])]
    if len(matches)!=1: raise OracleFailure("ORACLE_QUERY_AMBIGUOUS" if matches else "ORACLE_QUERY_NOT_FOUND")
    selected=matches[0]
    canonical=selected["name"]
    if len([q for q in core.find_query(canonical)["matches"] if q["name"].casefold()==canonical.casefold()])!=1: raise OracleFailure("ORACLE_QUERY_AMBIGUOUS")
    return selected

def saved_fingerprint(query):
    return hashlib.sha256(json.dumps([query["id"],query["version"],query["sql_template"]],ensure_ascii=False).encode()).hexdigest()

def main():
    try:
        if importlib.metadata.version("mcp")!="1.30.0" or importlib.metadata.version("sqlglot")!="30.25.0": raise OracleFailure("ORACLE_RUNTIME_VERSION_MISMATCH")
        line = sys.stdin.read(1024*1024+1)
        if len(line)>1024*1024: raise OracleFailure("ORACLE_REQUEST_TOO_LARGE")
        request = json.loads(line)
        if not isinstance(request,dict) or set(request)-{"operation","arguments","expected_identity","expected_saved_fingerprint","confirmed"}: raise OracleFailure("ORACLE_REQUEST_INVALID")
        operation = request.get("operation")
        if operation == "identity":
            value = identity_value(native_sql(IDENTITY_SQL,identity_probe=True))
        elif operation == "resolve_saved_query":
            selected=resolve_saved(request.get("arguments",{}).get("name_or_alias",""))
            value={"name":selected["name"],"version":selected["version"],"sql_template":selected["sql_template"],"fingerprint":saved_fingerprint(selected)}
        else:
            if operation not in OPERATIONS: raise OracleFailure("ORACLE_OPERATION_DENIED")
            args = request.get("arguments",{})
            if not isinstance(args,dict) or "user_confirmed" in args or "reviewer_confirmed" in args: raise OracleFailure("ORACLE_REQUEST_INVALID")
            if operation in {"save_query","update_query","deprecate_query"}: args["user_confirmed"] = request.get("confirmed") is True
            if operation == "approve_team_query": args["reviewer_confirmed"] = request.get("confirmed") is True
            token = expected_identity.set(request.get("expected_identity"))
            try:
                if operation=="execute_saved_query":
                    selected=resolve_saved(args.get("name_or_alias",""))
                    fingerprint=request.get("expected_saved_fingerprint")
                    if fingerprint is not None and fingerprint!=saved_fingerprint(selected): raise OracleFailure("ORACLE_QUERY_CHANGED")
                    value=guarded_run(core._render_sql(selected["sql_template"],args.get("parameters")))
                    value["query"]={"name":selected["name"],"version":selected["version"],"scope":selected["scope"]}
                else:
                    value=getattr(core,operation)(**args)
            finally: expected_identity.reset(token)
            if isinstance(value,dict) and value.get("error"):
                raise OracleFailure("ORACLE_QUERY_NOT_FOUND" if operation in {"execute_saved_query","query_history"} else "ORACLE_CATALOG_OPERATION_REJECTED")
        print(json.dumps({"ok":True,"data":value},ensure_ascii=False))
    except OracleFailure as error:
        print(json.dumps({"ok":False,"error":{"code":error.code,"oracle_codes":error.oracle_codes}}))
    except ValueError:
        print(json.dumps({"ok":False,"error":{"code":"ORACLE_SQL_REJECTED"}}))
    except Exception:
        # No raw process errors, SQL literals, native login diagnostics or secrets.
        print(json.dumps({"ok":False,"error":{"code":"ORACLE_BACKEND_FAILED"}}))
if __name__ == "__main__": main()
