import test from 'node:test';
import assert from 'node:assert/strict';
import { coordinatorReadiness, tunnelArgs, launchAgentPlist, supervise } from './bbc-coordinator-tunnel.mjs';

test('readiness checks required configuration and fails closed on errors', () => {
  assert.equal(coordinatorReadiness({}), 'not-configured');
  assert.equal(coordinatorReadiness({ BBC_WORKFLOW_REQUIRE_COORDINATOR: '1' }), 'unavailable');
  const env = { BBC_WORKFLOW_COORDINATOR_URL: 'http://127.0.0.1:18092' };
  assert.equal(coordinatorReadiness(env, (cmd, args) => { assert.equal(args.at(-1), 'http://127.0.0.1:18092/readyz'); return { status: 0, stdout: '{"status":"ready"}' }; }), 'ready');
  assert.equal(coordinatorReadiness(env, () => ({ status: 7 })), 'unavailable');
  assert.equal(coordinatorReadiness(env, () => ({ status: 0, stdout: '{"status":"error"}' })), 'unavailable');
  assert.equal(coordinatorReadiness({ BBC_WORKFLOW_COORDINATOR_URL: 'http://other.example' }), 'unavailable');
});

test('SSH uses loopback, strict host verification and bounded keepalive', () => {
  const args = tunnelArgs({ host: 'user@example.com', key: '/tmp/test-key' });
  for (const expected of ['BatchMode=yes', 'StrictHostKeyChecking=yes', 'ExitOnForwardFailure=yes', 'ServerAliveInterval=30', 'ServerAliveCountMax=3', '127.0.0.1:18092:127.0.0.1:18092']) assert.ok(args.includes(expected));
  assert.throws(() => tunnelArgs({ host: '-oProxyCommand=x', key: '/tmp/key' }));
  assert.throws(() => tunnelArgs({ host: 'user@example.com', key: 'relative' }));
  assert.match(launchAgentPlist(['/a&b', 'run']), /a&amp;b/);
  assert.match(launchAgentPlist([]), /<key>RunAtLoad<\/key><true\/>/);
});

test('reuse healthy existing forward; reconnect with capped retry delay', async () => {
  let calls = 0, starts = 0;
  const waits = [];
  await supervise({ probe: () => calls < 2 ? 'ready' : 'unavailable', start: () => { starts++; return { running: () => false, stop: () => assert.fail() }; }, wait: async ms => { waits.push(ms); calls++; }, stopped: () => calls >= 12 });
  assert.equal(starts, 10);
  assert.deepEqual(waits.slice(0, 4), [5000, 5000, 1000, 2000]);
  assert.equal(Math.max(...waits), 30000);
});

test('unhealthy managed child is replaced, only own child can be stopped', async () => {
  let ticks = 0, starts = 0, stops = 0;
  await supervise({ probe: () => 'unavailable', start: () => { starts++; let active = true; return { running: () => active, stop: () => { stops++; active = false; } }; }, wait: async () => { ticks++; }, stopped: () => ticks >= 6 });
  assert.equal(starts, 2);
  assert.equal(stops, 2);
});


test('Windows supervisor uses Windows absolute paths, NUL config and loopback forwarding', () => {
  const args=tunnelArgs({host:'worker@example.com',key:'C:/Users/test user/.ssh/bbc',platform:'win32'});
  assert.equal(args[1],'NUL');
  assert.ok(args.includes('C:/Users/test user/.ssh/bbc'));
  assert.ok(args.includes('127.0.0.1:18092:127.0.0.1:18092'));
  assert.throws(()=>tunnelArgs({host:'worker@example.com',key:'relative',platform:'win32'}));
});
