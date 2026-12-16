
"""NTFS vault. JSON in/out only; no secrets, file contents, or process paths in diagnostics."""
import base64
import ctypes as c
from ctypes import wintypes as w
import hashlib
import json
import ntpath
import os
from pathlib import Path
import re
import sys

K = c.WinDLL("kernel32", use_last_error=True)
A = c.WinDLL("advapi32", use_last_error=True)
PTR = c.c_void_p
VOID = None
PATH = "PUBLISHER_FIXTURE_PATH_INVALID"
ACL = "PUBLISHER_FIXTURE_ACL_INVALID"
EVIDENCE = "PUBLISHER_FIXTURE_EVIDENCE_INVALID"


def api(dll, name, result, *arguments):
    fn = getattr(dll, name)
    fn.restype = result
    fn.argtypes = arguments
    return fn


class Info(c.Structure):
    _fields_ = [(name, w.DWORD) for name in (
        "attributes", "creation_lo", "creation_hi", "access_lo", "access_hi",
        "write_lo", "write_hi", "volume", "size_hi", "size_lo", "links", "index_hi", "index_lo"
    )]


class SecurityAttributes(c.Structure):
    _fields_ = [("length", w.DWORD), ("descriptor", PTR), ("inherit", w.BOOL)]


open_file = api(K, "CreateFileW", w.HANDLE, w.LPCWSTR, w.DWORD, w.DWORD, PTR, w.DWORD, w.DWORD, w.HANDLE)
describe = api(K, "GetFileInformationByHandle", w.BOOL, w.HANDLE, c.POINTER(Info))
close = api(K, "CloseHandle", w.BOOL, w.HANDLE)
local_free = api(K, "LocalFree", PTR, PTR)
read_file = api(K, "ReadFile", w.BOOL, w.HANDLE, PTR, w.DWORD, c.POINTER(w.DWORD), PTR)
move_file = api(K, "MoveFileExW", w.BOOL, w.LPCWSTR, w.LPCWSTR, w.DWORD)
create_directory = api(K, "CreateDirectoryW", w.BOOL, w.LPCWSTR, c.POINTER(SecurityAttributes))
volume_info = api(K, "GetVolumeInformationW", w.BOOL, w.LPCWSTR, w.LPWSTR, w.DWORD,
                  c.POINTER(w.DWORD), c.POINTER(w.DWORD), c.POINTER(w.DWORD), w.LPWSTR, w.DWORD)
get_process = api(K, "GetCurrentProcess", w.HANDLE)
open_token = api(A, "OpenProcessToken", w.BOOL, w.HANDLE, w.DWORD, c.POINTER(w.HANDLE))
token_info = api(A, "GetTokenInformation", w.BOOL, w.HANDLE, c.c_int, PTR, w.DWORD, c.POINTER(w.DWORD))
sid_text = api(A, "ConvertSidToStringSidW", w.BOOL, PTR, c.POINTER(PTR))
get_security = api(A, "GetSecurityInfo", w.DWORD, w.HANDLE, w.DWORD, w.DWORD,
                   c.POINTER(PTR), c.POINTER(PTR), c.POINTER(PTR), c.POINTER(PTR), c.POINTER(PTR))
sd_control = api(A, "GetSecurityDescriptorControl", w.BOOL, PTR, c.POINTER(w.WORD), c.POINTER(w.DWORD))
get_ace = api(A, "GetAce", w.BOOL, PTR, w.DWORD, c.POINTER(PTR))
parse_sddl = api(A, "ConvertStringSecurityDescriptorToSecurityDescriptorW", w.BOOL,
                 w.LPCWSTR, w.DWORD, c.POINTER(PTR), c.POINTER(w.DWORD))


def check(ok):
    if not ok:
        raise c.WinError(c.get_last_error())


def sid(pointer):
    value = PTR()
    check(sid_text(pointer, c.byref(value)))
    try:
        return c.wstring_at(value)
    finally:
        local_free(value)


def current_sid():
    handle, size = w.HANDLE(), w.DWORD()
    check(open_token(get_process(), 8, c.byref(handle)))
    try:
        token_info(handle, 1, None, 0, c.byref(size))
        check(size.value > 0)
        blob = c.create_string_buffer(size.value)
        check(token_info(handle, 1, blob, size, c.byref(size)))
        return sid(PTR.from_buffer(blob))
    finally:
        close(handle)


def lock(path, file, handles):
    # No DELETE sharing. Locked ancestors cannot be moved while descendants are resolved.
    # OPEN_REPARSE_POINT prevents following the leaf, including non-symlink reparse tags.
    access = 0x80020080 if file else 0x00020080
    flags = 0x02200000
    handle = open_file(path, access, 1 if file else 3, None, 3, flags, None)
    if handle == PTR(-1).value:
        error = c.get_last_error()
        if error in (2, 3, 5, 32):
            raise ValueError(EVIDENCE if file else PATH)
        raise c.WinError(error)
    handles.append(handle)
    info = Info()
    check(describe(handle, c.byref(info)))
    if info.attributes & 0x400 or bool(info.attributes & 0x10) == file or (file and info.links != 1):
        raise ValueError(PATH)
    return handle, info


def private_acl(handle, owner, directory, protected):
    owner_ptr, dacl, sd = PTR(), PTR(), PTR()
    error = get_security(handle, 1, 5, c.byref(owner_ptr), None, c.byref(dacl), None, c.byref(sd))
    if error:
        raise c.WinError(error)
    try:
        control, revision = w.WORD(), w.DWORD()
        check(sd_control(sd, c.byref(control), c.byref(revision)))
        if not owner_ptr or not dacl or sid(owner_ptr) != owner or not control.value & 4:
            raise ValueError(ACL)
        if protected and not control.value & 0x1000:
            raise ValueError(ACL)
        count = w.WORD.from_address(dacl.value + 4).value
        owner_full = False
        inherited = False
        for index in range(count):
            ptr = PTR()
            check(get_ace(dacl, index, c.byref(ptr)))
            typ, flags = (c.c_ubyte * 2).from_address(ptr.value)
            length = w.WORD.from_address(ptr.value + 2).value
            if typ != 0 or length < 16 or flags & ~0x13 or (protected and flags & 0x10):
                raise ValueError(ACL)
            if inherited and not flags & 0x10:
                raise ValueError(ACL)
            inherited = bool(flags & 0x10)
            principal = sid(ptr.value + 8)
            if principal not in (owner, "S-1-5-18", "S-1-5-32-544") or flags & 3 != (3 if directory else 0):
                raise ValueError(ACL)
            if principal == owner and w.DWORD.from_address(ptr.value + 4).value & 0x1F01FF == 0x1F01FF:
                owner_full = True
        if not owner_full:
            raise ValueError(ACL)
    finally:
        local_free(sd)


def initialize(path, owner):
    sd = PTR()
    rules = "".join(f"(A;OICI;FA;;;{principal})" for principal in (owner, "SY", "BA"))
    check(parse_sddl(f"O:{owner}D:P{rules}", 1, c.byref(sd), None))
    try:
        attr = SecurityAttributes(c.sizeof(SecurityAttributes), sd, False)
        if not create_directory(path, c.byref(attr)) and c.get_last_error() != 183:
            raise c.WinError(c.get_last_error())
    finally:
        local_free(sd)


def bytes_from_file(path, key, limit, handles, owner):
    handle, info = lock(path, True, handles)
    private_acl(handle, owner, False, False)
    size = info.size_hi * (1 << 32) + info.size_lo
    if size > limit:
        raise ValueError(EVIDENCE)
    data = c.create_string_buffer(size or 1)
    count = w.DWORD()
    check(read_file(handle, data, size, c.byref(count), None))
    value = data.raw[:count.value]
    if count.value != size or hashlib.sha256(value).hexdigest() != key:
        raise ValueError(EVIDENCE)
    return value


def run(request, handles):
    root, action = request["root"], request["action"]
    volume, rest = ntpath.splitdrive(root)
    if not re.fullmatch(r"[A-Za-z]:", volume) or ntpath.normpath(root) != root or not rest.startswith("\\"):
        raise ValueError(PATH)
    volume += "\\"
    filesystem = c.create_unicode_buffer(32)
    check(volume_info(volume, None, 0, None, None, None, filesystem, len(filesystem)))
    if filesystem.value != "NTFS":
        raise ValueError(PATH)
    parts = rest[1:].split("\\")
    if any(not p or p in (".", "..") or re.search(r'[:*?"<>|]|[. ]$', p) for p in parts):
        raise ValueError(PATH)
    owner = current_sid()
    path = volume
    lock(path, False, handles)
    for index, part in enumerate(parts):
        path = ntpath.join(path, part)
        if index == len(parts)-1 and action == "initialize" and not os.path.lexists(path):
            initialize(path, owner)
        handle, info = lock(path, False, handles)
    private_acl(handle, owner, True, True)
    identity = f"{info.volume:08x}:{info.index_hi:08x}{info.index_lo:08x}"
    if request.get("rootId") not in (None, identity):
        raise ValueError(PATH)
    reply = {"ok": True, "rootId": identity}
    if action in ("initialize", "check"):
        return reply
    key, limit = request["key"], request["limit"]
    if action not in ("read", "stage") or not re.fullmatch(r"[a-f0-9]{64}", key) or not 1 <= limit <= 8388608:
        raise ValueError(EVIDENCE)
    final = ntpath.join(root, key + ".stage")
    if action == "stage":
        import uuid
        data = base64.b64decode(request["bytes"], validate=True)
        if len(data) > limit or hashlib.sha256(data).hexdigest() != key:
            raise ValueError(EVIDENCE)
        temporary = Path(root) / (".incoming-" + str(uuid.uuid4()))
        try:
            with temporary.open("xb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            # Validate before visibility; close only this temporary handle before the atomic rename.
            tmp_handle, _ = lock(str(temporary), True, handles)
            try:
                private_acl(tmp_handle, owner, False, False)
            finally:
                handles.pop()
                close(tmp_handle)
            if not move_file(str(temporary), final, 8) and c.get_last_error() not in (80, 183):
                raise c.WinError(c.get_last_error())
        finally:
            temporary.unlink(missing_ok=True)
    value = bytes_from_file(final, key, limit, handles, owner)
    if action == "read":
        reply["bytes"] = base64.b64encode(value).decode("ascii")
    return reply


handles = []
try:
    print(json.dumps(run(json.loads(sys.stdin.buffer.read().decode("utf8")), handles), separators=(",", ":")))
except Exception as error:
    reason = str(error)
    if reason not in (PATH, ACL, EVIDENCE):
        reason = "PUBLISHER_FIXTURE_ACL_UNVERIFIED"
    print(json.dumps({"ok": False, "reason": reason}, separators=(",", ":")))
    sys.exit(1)
finally:
    for handle in reversed(handles):
        close(handle)
