import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const helper = fileURLToPath(new URL('../scripts/mac-setup.mjs', import.meta.url));
const fixture = new URL('./fixtures/mac-switchbot-check.mjs', import.meta.url).href;
const pair = {token: 'test-token', secret: 'test-secret'};
const inventory = {url: 'https://api.switch-bot.com/v1.1/devices', method: 'GET', redirect: 'error', signed: true};

function check(input, mode, expected, requests) {
  const child = spawnSync(process.execPath, ['--import', fixture, helper, 'switchbot-check'], {
    input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe', 'pipe'], timeout: 5000,
    env: {...process.env, DOTLINK_TEST_SWITCHBOT: mode},
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  assert.equal(child.stderr, '');
  assert.deepEqual(JSON.parse(child.stdout), {kind: 'result', switchbotConnection: expected});
  assert.deepEqual(child.output[3].trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), requests);
}

test('Mac SwitchBot check reports only connectivity after one signed inventory GET', () => {
  for (const mode of ['empty', 'devices', 'denied', 'offline']) {
    check(JSON.stringify(pair), mode, ['empty', 'devices'].includes(mode) ? 'connected' : 'unavailable', [inventory]);
  }
});

test('Mac SwitchBot check rejects invalid or oversized credentials without requesting the provider', () => {
  for (const input of ['null', 'invalid JSON', JSON.stringify({token: pair.token}),
    JSON.stringify({...pair, secret: 'invalid\nfield'}), JSON.stringify({...pair, token: 'a'.repeat(1025)}),
    JSON.stringify({...pair, endpoint: 'https://example.invalid'}), 'a'.repeat(20_001)]) {
    check(input, 'devices', 'unavailable', []);
  }
});
