"""Inspect the actual Node process token and test effective NTFS access without reading secrets."""
import ctypes as c
from ctypes import wintypes as w
import json
import os
import sys

k = c.WinDLL("kernel32", use_last_error=True)
a = c.WinDLL("advapi32", use_last_error=True)
lsa = c.WinDLL("secur32", use_last_error=True)
P = c.c_void_p


def function(dll, name, result, *params):
    fn = getattr(dll, name)
    fn.restype, fn.argtypes = result, params
    return fn


class SidEntry(c.Structure):
    _fields_ = [("sid", P), ("flags", w.DWORD)]


class SidGroups(c.Structure):
    _fields_ = [("count", w.DWORD), ("first", SidEntry)]


class Luid(c.Structure):
    _fields_ = [("low", w.DWORD), ("high", w.LONG)]


class Unicode(c.Structure):
    _fields_ = [("length", w.WORD), ("limit", w.WORD), ("ptr", P)]


class LogonData(c.Structure):
    _fields_ = [("size", w.DWORD), ("id", Luid), ("user", Unicode), ("domain", Unicode),
                ("package", Unicode), ("kind", w.DWORD), ("session", w.DWORD)]


open_process = function(k, "OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
close = function(k, "CloseHandle", w.BOOL, w.HANDLE)
open_token = function(a, "OpenProcessToken", w.BOOL, w.HANDLE, w.DWORD, c.POINTER(w.HANDLE))
token_info = function(a, "GetTokenInformation", w.BOOL, w.HANDLE, c.c_int, P, w.DWORD, c.POINTER(w.DWORD))
sid_text = function(a, "ConvertSidToStringSidW", w.BOOL, P, c.POINTER(P))
free = function(k, "LocalFree", P, P)
logon_data = function(lsa, "LsaGetLogonSessionData", w.LONG, c.POINTER(Luid), c.POINTER(P))
free_logon = function(lsa, "LsaFreeReturnBuffer", w.LONG, P)
open_file = function(k, "CreateFileW", w.HANDLE, w.LPCWSTR, w.DWORD, w.DWORD, P, w.DWORD, w.DWORD, w.HANDLE)


def check(ok):
    if not ok:
        raise c.WinError(c.get_last_error())


def get_info(token, kind):
    size = w.DWORD()
    token_info(token, kind, None, 0, c.byref(size))
    check(size.value > 0)
    value = c.create_string_buffer(size.value)
    check(token_info(token, kind, value, size, c.byref(size)))
    return value


def sid(pointer):
    value = P()
    check(sid_text(pointer, c.byref(value)))
    try:
        return c.wstring_at(value)
    finally:
        free(value)


def info(pid):
    process = open_process(0x1000, False, pid)
    check(process)
    token = w.HANDLE()
    try:
        check(open_token(process, 8, c.byref(token)))
        user = get_info(token, 1)
        groups = get_info(token, 2)
        entries = SidGroups.from_buffer(groups)
        members = (SidEntry * entries.count).from_buffer(groups, SidGroups.first.offset)
        auth = get_info(token, 10)
        authentication_id = Luid.from_buffer(auth, c.sizeof(Luid))
        pointer = P()
        if logon_data(c.byref(authentication_id), c.byref(pointer)) or not pointer:
            raise RuntimeError("Could not verify the token logon type")
        try:
            session = LogonData.from_address(pointer.value)
            if session.size < c.sizeof(LogonData):
                raise RuntimeError("Could not verify the token logon session")
            return {"pid": pid, "sid": sid(P.from_buffer(user)),
                    "administratorGroup": any(sid(entry.sid) == "S-1-5-32-544" for entry in members),
                    "elevated": bool(w.DWORD.from_buffer_copy(get_info(token, 20)).value),
                    "logonType": session.kind, "sessionId": session.session}
        finally:
            free_logon(pointer)
    finally:
        if token:
            close(token)
        close(process)


def probe(path, rights):
    handle = open_file(path, rights, 7, None, 3, 0x02200000, None)
    if handle == P(-1).value:
        return {"allowed": False, "error": c.get_last_error()}
    close(handle)
    return {"allowed": True, "error": 0}


def main():
    parent = os.getppid()
    request = json.load(sys.stdin)
    result = info(parent)
    for name, entry in request.get("paths", {}).items():
        rights = {"read": 0x80000000, "execute": 0x20000000, "write": 0x40000000,
                  "delete": 0x10000, "writeDacl": 0x40000, "writeOwner": 0x80000,
                  "addChild": 2, "deleteChild": 0x40}
        result.setdefault("access", {})[name] = {right: probe(entry["path"], rights[right]) for right in entry["rights"]}
    print(json.dumps(result))


if __name__ == "__main__":
    main()
