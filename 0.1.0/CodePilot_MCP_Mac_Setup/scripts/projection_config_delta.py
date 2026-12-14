"""Offline R2 configuration-delta review helper; no host, Docker or Firebase operations.

Inputs are already resolved Compose dictionaries. Call the existing
publisher-activation-preflight.validate/check_files separately on the owner host.
This helper is not an authorization, deployment, or rollback entry point.
"""
import copy
import re

COORD = 'workflow-coordinator-production'
PUB = 'firebase-publisher'
REQUIRED = 'ELP_PUBLISHER_PROJECTION_REQUIRED'
CANARY = 'ELP_PUBLISHER_PROJECTION_CANARY_MATERIAL_ID'
MODE = 'ELP_PUBLISHER_PROJECTION_MODE'


def require(condition, code):
    if not condition:
        raise ValueError(code)


def state(config):
    services = config.get('services', {})
    require(COORD in services and PUB in services, 'SERVICE_MISSING')
    c = services[COORD].get('environment', {})
    p = services[PUB].get('environment', {})
    require(isinstance(c, dict) and isinstance(p, dict), 'ENV_NOT_RESOLVED')
    required, mode, material = c.get(REQUIRED, 'false'), p.get(MODE, 'off'), c.get(CANARY, '')
    require(all(isinstance(x, str) for x in (required, mode, material)), 'FLAG_NOT_STRING')
    require(not ({REQUIRED, CANARY} & p.keys()) and MODE not in c, 'FLAG_SCOPE_INVALID')
    if (required, mode, material) == ('false', 'off', ''):
        return ('OFF', '')
    if (required, mode) == ('true', 'enabled'):
        if material == '':
            return ('ON', '')
        require(re.fullmatch(r'[A-Za-z0-9_-]{1,128}', material) is not None, 'CANARY_ID_INVALID')
        return ('CANARY', material)
    raise ValueError('PROJECTION_PROTOCOL_MISMATCH')


def without_flags(config):
    out = copy.deepcopy(config)
    for service, keys in ((COORD, (REQUIRED, CANARY)), (PUB, (MODE,))):
        env = out['services'][service].get('environment', {})
        for key in keys:
            env.pop(key, None)
    return out


def verify_delta(before, after, expected_mode, expected_material='', *, rollback=False):
    """Return only the non-sensitive mode; never emit resolved config or secrets.

    rollback=True is for reviewing exact previously recorded configuration,
    not proof that a rollback was authorized or executed. The caller must bind
    `after` to the actual saved backup and verify the native recovery contract.
    """
    old, new = state(before), state(after)
    require(new == (expected_mode, expected_material), 'TARGET_MODE_MISMATCH')
    require(without_flags(before) == without_flags(after), 'UNEXPECTED_CONFIG_DELTA')
    allowed = {('OFF', 'CANARY'), ('CANARY', 'ON'), ('CANARY', 'OFF')}
    if rollback:
        allowed = {('CANARY', 'OFF'), ('ON', 'CANARY'), ('OFF', 'CANARY')}
    require((old[0], new[0]) in allowed, 'TRANSITION_NOT_ALLOWED')
    return {'from': old[0], 'to': new[0], 'config_delta': 'PASS', 'production_authorized': False}
