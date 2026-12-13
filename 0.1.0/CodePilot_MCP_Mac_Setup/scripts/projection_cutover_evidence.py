"""Pure verification hooks for the owner-reviewed GLOBAL configuration cutover.

No execution, authentication, credential handling, or permission grants. Callers
must obtain observations from the existing trusted host supervisor. In particular
an image-only native receipt cannot prove a same-image configuration rollback.
"""
import hashlib
import json
import re
from projection_config_delta import state, verify_delta

HEX = re.compile(r'[a-f0-9]{64}\Z')
DIGEST = re.compile(r'sha256:[a-f0-9]{64}\Z')


def require(ok, code):
    if not ok:
        raise ValueError(code)


def configuration_digest(config):
    """Hash canonical resolved config locally; never persist or print raw config."""
    return hashlib.sha256(json.dumps(config, sort_keys=True, separators=(',', ':'), allow_nan=False).encode()).hexdigest()


def plan(before, after, mode, material='', *, rollback=False):
    verify_delta(before, after, mode, material, rollback=rollback)
    old_mode, old_material = state(before)
    return {'previous_sha256': configuration_digest(before), 'target_sha256': configuration_digest(after),
            'previous_mode': old_mode, 'previous_material': old_material, 'target_mode': mode,
            'target_material': material, 'rollback': rollback}


def verify_readback(intent, session, observation, *, phase):
    """Verify native observations while GLOBAL is still owned and drained.

    Observation must contain the exact running flags and separately observed
    resolved configuration digest. A successful result is not authorization or
    a publication receipt; native evidence and session transitions still apply.
    """
    require(phase in ('TARGET', 'ROLLBACK'), 'INVALID_PHASE')
    require(session.get('scope_type') == 'GLOBAL' and session.get('scope_id') == 'GLOBAL'
            and session.get('owner_type') == 'ADMIN' and session.get('state') in ('DEPLOYING', 'ROLLING_BACK'), 'GLOBAL_SESSION_REQUIRED')
    require(session.get('state') == ('DEPLOYING' if phase == 'TARGET' else 'ROLLING_BACK'), 'SESSION_PHASE_MISMATCH')
    for key in ('session_id', 'generation', 'deployment_id'):
        require(isinstance(session.get(key), str) and bool(session[key]) and observation.get(key) == session[key], 'SESSION_BINDING_MISMATCH')
    require(observation.get('lock_held') is True and observation.get('drained') is True, 'LOCK_AND_DRAIN_REQUIRED')
    require(observation.get('unresolved_publisher') == 0 and observation.get('live_count') == 0, 'ACTIVE_LEASE')
    prefix = 'target' if phase == 'TARGET' else 'previous'
    expected_hash = intent[prefix + '_sha256']
    require(isinstance(expected_hash, str) and HEX.fullmatch(expected_hash) and observation.get('config_sha256') == expected_hash, 'CONFIG_READBACK_MISMATCH')
    mode, material = intent[prefix + '_mode'], intent[prefix + '_material']
    require(observation.get('mode') == mode and observation.get('material_id') == material, 'RUNNING_FLAGS_MISMATCH')
    require(observation.get('coordinator_required') is (mode != 'OFF') and observation.get('publisher_mode') == ('off' if mode == 'OFF' else 'enabled'), 'PROTOCOL_MISMATCH')
    require(observation.get('coordinator_canary') is (mode == 'CANARY'), 'CANARY_FLAG_MISMATCH')
    for service in ('coordinator', 'publisher'):
        old = observation.get(service + '_before_image')
        require(isinstance(old, str) and DIGEST.fullmatch(old) and observation.get(service + '_after_image') == old, 'IMAGE_CHANGED')
        require(observation.get(service + '_ready') is True, 'SERVICE_NOT_READY')
    for key in ('mounts_unchanged', 'unrelated_services_unchanged', 'publisher_identity_verified', 'backup_verified'):
        require(observation.get(key) is True, 'NATIVE_VERIFICATION_INCOMPLETE')
    if phase == 'TARGET' and intent.get('target_mode') == 'ON':
        require(observation.get('canary_acceptance_verified') is True, 'CANARY_ACCEPTANCE_READBACK_REQUIRED')
    return {'kind': 'PROJECTION_CONFIG_READBACK', 'phase': phase, 'config_sha256': expected_hash,
            'session_id': session['session_id'], 'generation': session['generation'], 'deployment_id': session['deployment_id'],
            'mode': mode, 'material_id': material, 'configuration_verified': True, 'production_authorized': False}
