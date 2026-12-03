import assert from 'node:assert/strict';
import test from 'node:test';
import { SwitchBotSharing, type SwitchBotStatus } from '../src/switchbot-sharing.ts';

const initial = {switchbotProtocol: 1, switchbotEpoch: 'grant1', switchbotConfigured: true};

test('one sharing checkbox enables or disables both reading and requested operations', async () => {
  let response = initial as SwitchBotStatus;
  const requests: unknown[] = [];
  const sharing = new SwitchBotSharing({
    target: () => 'paired', changed() {},
    api: async input => { requests.push(input); return response; },
  });
  assert.equal(sharing.status().supported, false);
  sharing.receive(initial);
  response = {...initial, switchbotEpoch: 'grant2', switchbotEnabled: true, switchbotOperations: true};
  await sharing.set(true);
  assert.equal(sharing.status().enabled, true);
  assert.equal(sharing.status().previousReadOnly, false);
  response = initial;
  await sharing.set(false);
  assert.equal(sharing.status().enabled, false);
  assert.deepEqual(requests, [
    {protocol: 1, epoch: 'grant1', enabled: true, operations: true},
    {protocol: 1, epoch: 'grant2', enabled: false, operations: false},
  ]);
});

test('a saved read-only grant on an older Mac can be unchecked without enabling device control', async () => {
  const requests: unknown[] = [];
  const sharing = new SwitchBotSharing({
    target: () => 'paired', changed() {},
    api: async input => { requests.push(input); return initial; },
  });
  sharing.receive({...initial, switchbotEnabled: true, switchbotOperations: false});
  assert.equal(sharing.status().enabled, true);
  assert.equal(sharing.status().previousReadOnly, true);
  await sharing.set(false);
  assert.deepEqual(requests, [{protocol: 1, epoch: 'grant1', enabled: false, operations: false}]);
  assert.equal(sharing.status().enabled, false);
});

test('changing the paired session invalidates an outstanding control response', async () => {
  let target = 'first';
  let finish!: (status: SwitchBotStatus) => void;
  let calls = 0;
  const sharing = new SwitchBotSharing({target: () => target, changed() {},
    api: () => { calls++; return new Promise(resolve => {finish = resolve;}); },
  });
  sharing.receive(initial);
  const inFlight = sharing.set(true);
  await sharing.set(true);
  assert.equal(calls, 1);
  target = 'next';
  sharing.reset();
  finish({...initial, switchbotEnabled: true, switchbotOperations: true});
  await inFlight;
  assert.equal(sharing.status().enabled, false);
  assert.equal(sharing.status().supported, false);
});
