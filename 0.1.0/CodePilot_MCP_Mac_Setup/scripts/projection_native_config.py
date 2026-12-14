"""Native configuration file adapter for a reviewed GLOBAL cutover.

No CLI, no installation, no sudo/SSH, no maintenance release. The owner-approved
host supervisor must hold the existing lock and own the appropriate session.
Only three declared projection settings may change. Never log .env contents.
"""
import hashlib
import os
import pathlib
import re
import stat
from projection_config_delta import REQUIRED, CANARY, MODE


def require(ok, code):
    if not ok:
        raise RuntimeError(code)


def sha256(raw):
    return hashlib.sha256(raw).hexdigest()


def render_canary(raw, material_id):
    require(isinstance(material_id, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', material_id), 'CANARY_ID_INVALID')
    text = raw.decode('utf-8', errors='strict')
    require('\r' not in text and '\x00' not in text, 'CONFIG_TEXT_INVALID')
    values = {REQUIRED: ('false', 'true'), CANARY: ('', material_id), MODE: ('off', 'enabled')}
    for key, (old, new) in values.items():
        # Only canonical, single-line assignments; reject ambiguous or repeated
        # definitions instead of guessing Compose dotenv syntax.
        pattern = re.compile(r'(?m)^([ \t]*(?:export[ \t]+)?' + re.escape(key) + r'[ \t]*=.*)$')
        matches = list(pattern.finditer(text))
        require(len(matches) <= 1, 'DUPLICATE_FLAG')
        if matches:
            m = matches[0]
            require(m.group(0) == key + '=' + old, 'NONCANONICAL_OR_NON_OFF_FLAG')
            text = text[:m.start()] + key + '=' + new + text[m.end():]
        else:
            if text and not text.endswith('\n'):
                text += '\n'
            text += key + '=' + new + '\n'
    return text.encode('utf-8')


def render_on(raw, material_id):
    return render_from_canary(raw, material_id, "ON")


def render_off(raw, material_id):
    return render_from_canary(raw, material_id, "OFF")


def render_from_canary(raw, material_id, target_mode):
    require(target_mode in ("ON", "OFF"), "PROJECTION_TARGET_MODE_INVALID")
    require(isinstance(material_id, str) and re.fullmatch(r'[A-Za-z0-9_-]{1,128}', material_id), 'CANARY_ID_INVALID')
    text = raw.decode('utf-8', errors='strict')
    require('\r' not in text and '\x00' not in text, 'CONFIG_TEXT_INVALID')
    values = {REQUIRED: ('true', 'true' if target_mode == 'ON' else 'false'), CANARY: (material_id, ''), MODE: ('enabled', 'enabled' if target_mode == 'ON' else 'off')}
    for key, (old, new) in values.items():
        pattern = re.compile(r'(?m)^([ \t]*(?:export[ \t]+)?' + re.escape(key) + r'[ \t]*=.*)$')
        matches = list(pattern.finditer(text))
        require(len(matches) == 1, 'PROMOTION_FLAG_MISSING_OR_DUPLICATE')
        match = matches[0]
        require(match.group(0) == key + '=' + old, 'NONCANONICAL_OR_NON_CANARY_FLAG')
        text = text[:match.start()] + key + '=' + new + text[match.end():]
    return text.encode('utf-8')


def read_regular(path):
    # Do not follow symlinks; use inode-backed file descriptor checks.
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        require(stat.S_ISREG(st.st_mode) and not st.st_mode & 0o022, 'UNSAFE_CONFIG_FILE')
        require(st.st_size <= 1024 * 1024, 'CONFIG_TOO_LARGE')
        return f.read()


def write_private_backup(path, raw):
    """Create once, never overwrite. Caller supplies protected root-only directory."""
    parent = path.parent.lstat()
    require(stat.S_ISDIR(parent.st_mode) and parent.st_uid == os.geteuid() and not parent.st_mode & 0o077, 'UNSAFE_BACKUP_DIRECTORY')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(raw)
        f.flush()
        os.fsync(f.fileno())
    directory = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    require(read_regular(path) == raw, 'CONFIG_BACKUP_READBACK_FAILED')


def restore_bytes(path, expected_sha256):
    """Return exact verified backup bytes, not a guessed OFF configuration."""
    raw = read_regular(path)
    require(sha256(raw) == expected_sha256, 'CONFIG_BACKUP_HASH_MISMATCH')
    return raw


def require_recovery_scope(session, journal, status):
    """Reject image-only recovery and foreign or stale session observations.

    The actual transition to ROLLING_BACK is owned by the existing native
    Maintenance V2 authority, not this adapter.
    """
    require(journal.get('activation', {}).get('kind') == 'PROJECTION_CONFIG_CUTOVER', 'PROJECTION_JOURNAL_REQUIRED')
    require(session.get('state') == 'ROLLING_BACK' and session.get('owner_type') == 'ADMIN' and session.get('scope_type') == 'GLOBAL' and session.get('scope_id') == 'GLOBAL', 'ROLLBACK_SESSION_REQUIRED')
    original = journal.get('session') or {}
    active = status.get('global', {}).get('active_session') or {}
    for key in ('session_id', 'deployment_id'):
        require(bool(session.get(key)) and session[key] == original.get(key) == active.get(key), 'RECOVERY_SESSION_MISMATCH')
    for key in ('generation', 'state_version', 'state'):
        require(session.get(key) is not None and session[key] == active.get(key), 'RECOVERY_SESSION_MISMATCH')
    leases = status.get('central_leases') or {}
    require(status.get('global', {}).get('admission') == 'BLOCKED' and leases.get('drained') is True and leases.get('live_count') == 0 and leases.get('unresolved_publisher') == 0, 'RECOVERY_NOT_DRAINED')
