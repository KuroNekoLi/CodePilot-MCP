from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from mcp.server.fastmcp import FastMCP
from sqlglot import exp, parse


APP_NAME = "Oracle Query Knowledge"
SQLCL_CONNECTION = os.environ.get("ORACLE_SQLCL_CONNECTION_NAME", "OracleChatGPT")
SQLCL_BIN = os.environ.get("SQLCL_BIN") or shutil.which("sqlcl") or shutil.which("sql")
AUTHOR = os.environ.get("ORACLE_MEMORY_AUTHOR") or getpass.getuser() or "local-user"
ALLOW_LOCAL_TEAM_REVIEW = os.environ.get("ORACLE_MEMORY_ALLOW_LOCAL_REVIEW", "false").casefold() == "true"
CATALOG_PATH = Path(os.environ.get(
    "ORACLE_MEMORY_DB",
    str(Path.home() / "Library" / "Application Support" / "OracleKnowledgeMCP" / "catalog.sqlite3"),
)).expanduser()

_IDENT = re.compile(r"[A-Za-z][A-Za-z0-9_]*\Z")
_SIDE_EFFECT_PACKAGE = re.compile(r"\b(?:DBMS|UTL)_[A-Z0-9_$#]*\s*\.", re.I)

SERVER_INSTRUCTIONS = (
    "Use this MCP for Oracle query knowledge. For ad hoc SQL, call run_readonly_query; "
    "after a successful result ask whether to save it. Save only after the user confirms. "
    "Use execute_saved_query for approved aliases and list_commands for available commands. "
    "Saved queries may use any schema/table the configured Oracle identity can SELECT; "
    "only approved catalog entries run through execute_saved_query. All execution is a parsed "
    "single SELECT, blocks PL/SQL and common side-effect packages. No MCP row limit is applied. "
    "Team scope is a review candidate; this local catalog is not shared."
)

mcp = FastMCP(APP_NAME, instructions=SERVER_INSTRUCTIONS)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _db() -> sqlite3.Connection:
    CATALOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    os.umask(0o077)
    conn = sqlite3.connect(CATALOG_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    _initialize(conn)
    for path in (CATALOG_PATH, Path(str(CATALOG_PATH) + "-wal"), Path(str(CATALOG_PATH) + "-shm")):
        if path.exists():
            path.chmod(0o600)
    return conn


def _initialize(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS query_definitions (
            query_id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            aliases_json TEXT NOT NULL,
            description TEXT NOT NULL,
            schema_name TEXT NOT NULL,
            sql_template TEXT NOT NULL,
            scope TEXT NOT NULL CHECK (scope IN ('personal','team','system')),
            status TEXT NOT NULL CHECK (status IN ('candidate','approved','deprecated')),
            current_version INTEGER NOT NULL,
            created_by TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_by TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS query_name_scope_uq
            ON query_definitions(lower(name), scope) WHERE status <> 'deprecated';
        CREATE TABLE IF NOT EXISTS query_versions (
            query_id TEXT NOT NULL REFERENCES query_definitions(query_id),
            version INTEGER NOT NULL,
            name TEXT NOT NULL,
            aliases_json TEXT NOT NULL,
            description TEXT NOT NULL,
            schema_name TEXT NOT NULL,
            sql_template TEXT NOT NULL,
            scope TEXT NOT NULL,
            status TEXT NOT NULL,
            actor TEXT NOT NULL,
            created_at TEXT NOT NULL,
            change_note TEXT NOT NULL,
            PRIMARY KEY (query_id, version)
        );
        CREATE TABLE IF NOT EXISTS audit_events (
            event_id TEXT PRIMARY KEY,
            query_id TEXT NOT NULL,
            event_type TEXT NOT NULL,
            actor TEXT NOT NULL,
            event_at TEXT NOT NULL,
            details_json TEXT NOT NULL
        );
        """
    )
    exists = conn.execute(
        "SELECT 1 FROM query_definitions WHERE name = ? AND scope = 'personal'",
        ("query_system_codes",),
    ).fetchone()
    if not exists:
        qid = str(uuid.uuid4())
        now = _now()
        aliases = ["查 system code", "查系統代碼", "查 SYSTEM_CODES"]
        sql = (
            "SELECT CODE_ID, CODE_VAL, LNG_CODE, CODE_NAME, DSCRPTN, MNMNC "
            "FROM BARGADEV20.SYSTEM_CODES "
            "ORDER BY CODE_VAL, LNG_CODE"
        )
        conn.execute(
            """INSERT INTO query_definitions
            (query_id,name,aliases_json,description,schema_name,sql_template,scope,status,
             current_version,created_by,created_at,updated_by,updated_at)
             VALUES (?,?,?,?,?,?, 'personal','approved',1,?,?,?,?)""",
            (qid, "query_system_codes", json.dumps(aliases, ensure_ascii=False),
             "查詢 BARGADEV20.SYSTEM_CODES；依 CODE_VAL、LNG_CODE 排序，不限制筆數。",
             "BARGADEV20", sql, "system", now, "system", now),
        )
        conn.execute(
            """INSERT INTO query_versions
            (query_id,version,name,aliases_json,description,schema_name,sql_template,scope,
             status,actor,created_at,change_note)
             VALUES (?,?,?,?,?,?,?,'personal','approved','system',?,'Initial approved query')""",
            (qid, 1, "query_system_codes", json.dumps(aliases, ensure_ascii=False),
             "查詢 BARGADEV20.SYSTEM_CODES；依 CODE_VAL、LNG_CODE 排序，不限制筆數。", "BARGADEV20", sql, now),
        )
    else:
        existing = conn.execute(
            "SELECT * FROM query_definitions WHERE name = ? AND scope = 'personal'",
            ("query_system_codes",),
        ).fetchone()
        old_sql = existing["sql_template"]
        new_sql = re.sub(r"\s+FETCH\s+FIRST\s+:max_rows\s+ROWS\s+ONLY\s*;?\s*$", "", old_sql, flags=re.I)
        if new_sql != old_sql:
            version = existing["current_version"] + 1
            description = "查詢 BARGADEV20.SYSTEM_CODES；依 CODE_VAL、LNG_CODE 排序，不限制筆數。"
            now = _now()
            conn.execute(
                "UPDATE query_definitions SET description=?,sql_template=?,current_version=?,updated_by='system',updated_at=? WHERE query_id=?",
                (description, new_sql, version, now, existing["query_id"]),
            )
            migrated = conn.execute("SELECT * FROM query_definitions WHERE query_id=?", (existing["query_id"],)).fetchone()
            conn.execute(
                """INSERT INTO query_versions
                (query_id,version,name,aliases_json,description,schema_name,sql_template,scope,status,actor,created_at,change_note)
                VALUES (?,?,?,?,?,?,?,'personal','approved','system',?,'Removed row cap per user request')""",
                (migrated["query_id"], version, migrated["name"], migrated["aliases_json"], description,
                 migrated["schema_name"], new_sql, now),
            )
            conn.execute(
                "INSERT INTO audit_events VALUES (?,?,?,?,?,?)",
                (str(uuid.uuid4()), existing["query_id"], "updated", "system", now,
                 json.dumps({"version": version, "change": "no_row_limit"})),
            )
    conn.commit()


def _validate_template(sql: str) -> tuple[exp.Query, list[str], list[str]]:
    if not isinstance(sql, str) or not sql.strip() or len(sql) > 20000:
        raise ValueError("SQL 範本必須是 1 至 20,000 字元的文字。")
    try:
        statements = [node for node in parse(sql, read="oracle") if node is not None]
    except Exception as exc:
        raise ValueError(f"Oracle SQL 無法解析：{exc}") from exc
    if len(statements) != 1 or not isinstance(statements[0], exp.Query):
        raise ValueError("只接受一個 Oracle 查詢敘述；DML、DDL、PL/SQL 和多重敘述均不允許。")
    query = statements[0]
    if query.find(exp.Into) is not None or re.search(r"\bFOR\s+UPDATE\b", sql, re.I):
        raise ValueError("SELECT INTO 與 FOR UPDATE 不允許。")
    if _SIDE_EFFECT_PACKAGE.search(sql):
        raise ValueError("DBMS_* 與 UTL_* 套件呼叫不允許。")
    binds: list[str] = []
    for placeholder in query.find_all(exp.Placeholder):
        name = placeholder.name
        if not name or not _IDENT.fullmatch(name):
            raise ValueError("只接受命名綁定參數，例如 :code。")
        binds.append(name.casefold())
    schemas = sorted({table.db for table in query.find_all(exp.Table) if table.db}, key=str.casefold)
    return query, list(dict.fromkeys(binds)), schemas or ["CURRENT_SCHEMA"]


def _render_sql(sql: str, parameters: dict[str, Any] | None) -> str:
    query, expected, _ = _validate_template(sql)
    params = parameters or {}
    param_map = {str(k).casefold(): v for k, v in params.items()}
    if set(param_map) - {p.casefold() for p in expected}:
        raise ValueError("收到未使用的參數。")
    expected_set = set(expected)
    if set(param_map) != expected_set:
        missing = sorted(expected_set - set(param_map))
        extra = sorted(set(param_map) - expected_set)
        detail = []
        if missing:
            detail.append("缺少參數：" + ", ".join(missing))
        if extra:
            detail.append("未使用參數：" + ", ".join(extra))
        raise ValueError("；".join(detail))
    for placeholder in list(query.find_all(exp.Placeholder)):
        name = placeholder.name.casefold()
        value = param_map[name]
        if isinstance(value, bool) or value is None or isinstance(value, (dict, list)):
            raise ValueError(f"參數 {name} 必須是文字或數字。")
        elif isinstance(value, (int, float)):
            literal = exp.Literal.number(value)
        else:
            literal = exp.Literal.string(str(value))
        placeholder.replace(literal)

    return query.sql(dialect="oracle").rstrip().rstrip(";")


def _run_sql(sql: str) -> dict[str, Any]:
    if not SQLCL_BIN:
        raise RuntimeError("找不到 SQLcl。請安裝 SQLcl，或設定 SQLCL_BIN。")
    # SQLcl's repeated -e commands need each SQL statement terminated before
    # the next command. _render_sql deliberately strips terminators for MCP
    # storage/rendering, so restore one here before issuing EXIT.
    statement = sql.strip().rstrip(";").rstrip() + ";"
    args = [SQLCL_BIN, "-S", "-L", "-name", SQLCL_CONNECTION,
            "-e", "SET SQLFORMAT JSON", "-e", statement, "-e", "EXIT SUCCESS"]
    result = subprocess.run(args, capture_output=True, text=True, timeout=60, check=False)
    output = result.stdout.strip()
    oracle_error = re.search(r"\b(?:ORA-\d{5}|SP2-\d{4})\b", output + "\n" + result.stderr, re.I)
    if result.returncode != 0 or result.stderr.strip() or oracle_error:
        # Do not include process environment or connection details in errors.
        detail = (result.stderr or output)[-3000:]
        raise RuntimeError(f"SQLcl 查詢失敗（exit {result.returncode}）：{detail}")
    return {"sql": sql, "output": output, "exit_code": result.returncode}


def _event(conn: sqlite3.Connection, query_id: str, event_type: str, details: dict[str, Any]) -> None:
    conn.execute(
        "INSERT INTO audit_events VALUES (?,?,?,?,?,?)",
        (str(uuid.uuid4()), query_id, event_type, AUTHOR, _now(), json.dumps(details, ensure_ascii=False)),
    )


def _record_version(conn: sqlite3.Connection, row: sqlite3.Row, version: int, status: str, note: str) -> None:
    conn.execute(
        """INSERT INTO query_versions
        (query_id,version,name,aliases_json,description,schema_name,sql_template,scope,status,actor,created_at,change_note)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        (row["query_id"], version, row["name"], row["aliases_json"], row["description"],
         row["schema_name"], row["sql_template"], row["scope"], status, AUTHOR, _now(), note),
    )


def _query_summary(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["query_id"], "name": row["name"],
        "aliases": json.loads(row["aliases_json"]), "description": row["description"],
        "schema": row["schema_name"], "scope": row["scope"], "status": row["status"],
        "version": row["current_version"], "created_by": row["created_by"],
        "updated_at": row["updated_at"], "sql_template": row["sql_template"],
    }


@mcp.tool()
def list_commands(include_candidates: bool = False) -> dict[str, Any]:
    """Show saved Oracle query commands and aliases. Use for requests like 'what can you do?' or 'show Oracle commands'."""
    with _db() as conn:
        statuses = ("approved", "candidate") if include_candidates else ("approved",)
        marks = ",".join("?" for _ in statuses)
        rows = conn.execute(
            f"SELECT * FROM query_definitions WHERE status IN ({marks}) ORDER BY scope,name",
            statuses,
        ).fetchall()
        return {"commands": [_query_summary(row) for row in rows], "slash_prompt": "/oracle_commands"}


@mcp.tool()
def find_query(phrase: str) -> dict[str, Any]:
    """Find an approved saved query by its name or natural-language alias; call before executing a saved query."""
    needle = phrase.strip().casefold()
    if not needle:
        return {"matches": []}
    with _db() as conn:
        rows = conn.execute("SELECT * FROM query_definitions WHERE status='approved'").fetchall()
    ranked: list[tuple[int, sqlite3.Row]] = []
    for row in rows:
        names = [row["name"], *json.loads(row["aliases_json"])]
        score = 0 if any(n.casefold() == needle for n in names) else (1 if any(needle in n.casefold() or n.casefold() in needle for n in names) else 2)
        if score < 2:
            ranked.append((score, row))
    ranked.sort(key=lambda pair: (pair[0], pair[1]["name"]))
    return {"matches": [_query_summary(row) for _, row in ranked[:10]]}


@mcp.tool()
def run_readonly_query(sql_template: str, parameters: dict[str, Any] | None = None,
                       max_rows: int | None = None) -> dict[str, Any]:
    """Run an ad hoc, parsed read-only SELECT against objects the configured Oracle identity can read. No row cap is applied; max_rows is ignored for compatibility with older clients. After success, ask whether to save the query as a reusable command."""
    sql = _render_sql(sql_template, parameters)
    result = _run_sql(sql)
    result["save_prompt"] = "查詢成功。詢問使用者是否要儲存為常用指令；只有使用者確認後才呼叫 save_query。"
    return result


@mcp.tool()
def execute_saved_query(name_or_alias: str, parameters: dict[str, Any] | None = None,
                        max_rows: int | None = None) -> dict[str, Any]:
    """Execute any approved saved Oracle query by name or alias, across the schemas/tables the configured Oracle identity can read. No row cap is applied; max_rows is ignored for compatibility with older clients."""
    match = name_or_alias.strip().casefold()
    with _db() as conn:
        rows = conn.execute("SELECT * FROM query_definitions WHERE status='approved'").fetchall()
    for row in rows:
        labels = [row["name"], *json.loads(row["aliases_json"])]
        if any(label.casefold() == match for label in labels):
            sql = _render_sql(row["sql_template"], parameters)
            result = _run_sql(sql)
            result["query"] = {"name": row["name"], "version": row["current_version"], "scope": row["scope"]}
            return result
    return {"error": "找不到已核准的查詢指令。", "suggestion": "呼叫 list_commands 或 find_query。"}


@mcp.tool()
def save_query(name: str, aliases: list[str], description: str, sql_template: str,
               scope: str = "personal", user_confirmed: bool = False) -> dict[str, Any]:
    """Persist a query only after the user explicitly confirms saving it. Personal queries become approved; team queries are saved as review candidates. Never infer user confirmation."""
    if not user_confirmed:
        return {"saved": False, "error": "需要先取得使用者明確同意保存。"}
    name = name.strip()
    if not re.fullmatch(r"[a-z][a-z0-9_]{2,63}", name):
        raise ValueError("名稱必須是 3–64 字元的小寫英數字或底線，且以英文字母開頭。")
    if scope not in {"personal", "team"}:
        raise ValueError("scope 只能是 personal 或 team。")
    _, _, schemas = _validate_template(sql_template)
    aliases_clean = list(dict.fromkeys(a.strip() for a in aliases if a.strip()))
    if not aliases_clean or len(aliases_clean) > 20:
        raise ValueError("至少提供一個別名，最多 20 個。")
    status = "approved" if scope == "personal" else "candidate"
    now = _now()
    query_id = str(uuid.uuid4())
    aliases_json = json.dumps(aliases_clean, ensure_ascii=False)
    with _db() as conn:
        conn.execute(
            """INSERT INTO query_definitions
            (query_id,name,aliases_json,description,schema_name,sql_template,scope,status,current_version,created_by,created_at,updated_by,updated_at)
            VALUES (?,?,?,?,?,?,?,?,1,?,?,?,?)""",
            (query_id, name, aliases_json, description.strip(), ", ".join(schemas), sql_template.strip(), scope, status, AUTHOR, now, AUTHOR, now),
        )
        row = conn.execute("SELECT * FROM query_definitions WHERE query_id=?", (query_id,)).fetchone()
        _record_version(conn, row, 1, status, "User-confirmed save")
        _event(conn, query_id, "saved", {"scope": scope, "status": status})
        conn.commit()
    return {"saved": True, "status": status, "query": {"id": query_id, "name": name, "aliases": aliases_clean, "scope": scope, "version": 1},
            "note": "Team 範圍目前只在本機目錄建立候選；共享部署完成前，其他使用者無法看到。" if scope == "team" else "已保存到此 Mac 的持久化查詢目錄。"}


@mcp.tool()
def approve_team_query(name: str, reviewer_confirmed: bool = False) -> dict[str, Any]:
    """Approve a team-scoped candidate after a reviewer explicitly confirms it. This local prototype records approval but does not publish beyond this Mac."""
    if not reviewer_confirmed:
        return {"approved": False, "error": "需要審核者明確確認。"}
    if not ALLOW_LOCAL_TEAM_REVIEW:
        return {"approved": False, "error": "本機 MVP 未啟用團隊核准；需先部署具身分驗證的共用 MCP 服務。"}
    with _db() as conn:
        row = conn.execute("SELECT * FROM query_definitions WHERE lower(name)=lower(?) AND scope='team' AND status='candidate'", (name.strip(),)).fetchone()
        if not row:
            return {"approved": False, "error": "找不到待審核的 team 查詢。"}
        version = row["current_version"] + 1
        conn.execute("UPDATE query_definitions SET status='approved', current_version=?, updated_by=?, updated_at=? WHERE query_id=?",
                     (version, AUTHOR, _now(), row["query_id"]))
        updated = conn.execute("SELECT * FROM query_definitions WHERE query_id=?", (row["query_id"],)).fetchone()
        _record_version(conn, updated, version, "approved", "Team reviewer approval")
        _event(conn, row["query_id"], "approved", {"reviewer": AUTHOR})
        conn.commit()
    return {"approved": True, "name": name, "version": version,
            "note": "核准記錄仍只存在此 Mac；跨使用者共享需部署到共用儲存與 MCP 主機。"}


@mcp.tool()
def update_query(name: str, aliases: list[str], description: str, sql_template: str,
                 user_confirmed: bool = False) -> dict[str, Any]:
    """Create a new immutable version of a personal saved query after the user confirms the change."""
    if not user_confirmed:
        return {"updated": False, "error": "需要使用者明確確認更新。"}
    _, _, schemas = _validate_template(sql_template)
    aliases_clean = list(dict.fromkeys(a.strip() for a in aliases if a.strip()))
    if not aliases_clean or len(aliases_clean) > 20:
        raise ValueError("至少提供一個別名，最多 20 個。")
    with _db() as conn:
        row = conn.execute("SELECT * FROM query_definitions WHERE lower(name)=lower(?) AND scope='personal' AND status='approved'", (name.strip(),)).fetchone()
        if not row:
            return {"updated": False, "error": "找不到已核准的個人查詢。"}
        version = row["current_version"] + 1
        aliases_json = json.dumps(aliases_clean, ensure_ascii=False)
        conn.execute(
            """UPDATE query_definitions SET aliases_json=?,description=?,schema_name=?,sql_template=?,current_version=?,updated_by=?,updated_at=?
            WHERE query_id=?""",
            (aliases_json, description.strip(), ", ".join(schemas), sql_template.strip(), version, AUTHOR, _now(), row["query_id"]),
        )
        updated = conn.execute("SELECT * FROM query_definitions WHERE query_id=?", (row["query_id"],)).fetchone()
        _record_version(conn, updated, version, "approved", "User-confirmed update")
        _event(conn, row["query_id"], "updated", {"version": version})
        conn.commit()
    return {"updated": True, "name": name, "version": version}


@mcp.tool()
def deprecate_query(name: str, user_confirmed: bool = False) -> dict[str, Any]:
    """Soft-delete a personal saved query after the user confirms; historical versions remain available."""
    if not user_confirmed:
        return {"deprecated": False, "error": "需要使用者明確確認停用。"}
    with _db() as conn:
        row = conn.execute("SELECT * FROM query_definitions WHERE lower(name)=lower(?) AND scope='personal' AND status='approved'", (name.strip(),)).fetchone()
        if not row:
            return {"deprecated": False, "error": "找不到已核准的個人查詢。"}
        version = row["current_version"] + 1
        conn.execute("UPDATE query_definitions SET status='deprecated',current_version=?,updated_by=?,updated_at=? WHERE query_id=?",
                     (version, AUTHOR, _now(), row["query_id"]))
        updated = conn.execute("SELECT * FROM query_definitions WHERE query_id=?", (row["query_id"],)).fetchone()
        _record_version(conn, updated, version, "deprecated", "User-confirmed deprecation")
        _event(conn, row["query_id"], "deprecated", {})
        conn.commit()
    return {"deprecated": True, "name": name, "version": version, "note": "已軟停用；歷史版本保留。"}


@mcp.tool()
def query_history(name: str) -> dict[str, Any]:
    """Show immutable versions and audit events for a saved query."""
    with _db() as conn:
        row = conn.execute("SELECT query_id FROM query_definitions WHERE lower(name)=lower(?)", (name.strip(),)).fetchone()
        if not row:
            return {"error": "找不到查詢。"}
        versions = conn.execute("SELECT version,name,scope,status,actor,created_at,change_note,sql_template FROM query_versions WHERE query_id=? ORDER BY version", (row["query_id"],)).fetchall()
        events = conn.execute("SELECT event_type,actor,event_at,details_json FROM audit_events WHERE query_id=? ORDER BY event_at", (row["query_id"],)).fetchall()
    return {"versions": [dict(v) for v in versions], "events": [dict(e) for e in events]}


@mcp.prompt()
def oracle_commands() -> str:
    """Show the available Oracle query commands and how to use them."""
    with _db() as conn:
        rows = conn.execute("SELECT name,aliases_json,description,scope FROM query_definitions WHERE status='approved' ORDER BY scope,name").fetchall()
    lines = ["可用 Oracle 指令："]
    for row in rows:
        aliases = "、".join(json.loads(row["aliases_json"]))
        lines.append(f"- {row['name']}（{aliases}）：{row['description']} [{row['scope']}]")
    lines.extend(["", "也可用 find_query 搜尋。查詢成功後，詢問是否保存；未經使用者確認不得保存。"])
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description=APP_NAME)
    parser.add_argument("--transport", choices=("stdio", "streamable-http"), default="stdio")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    # Initialize storage before the MCP handshake; no credentials are read here.
    with _db():
        pass
    if args.transport == "streamable-http":
        mcp.settings.host = args.host
        mcp.settings.port = args.port
    mcp.run(transport=args.transport)


if __name__ == "__main__":
    main()
