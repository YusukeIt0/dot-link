import assert from 'node:assert/strict';
import test from 'node:test';
import { SwitchBotSharing, type SwitchBotStatus } from '../src/switchbot-sharing.ts';

const initial = {switchbotProtocol: 1, switchbotEpoch: 'grant1', switchbotConfigured: true};

test('the companion offers one mode for the whole account and waits for the Mac to confirm a change', async () => {
  let response = initial as SwitchBotStatus;
  const requests: unknown[] = [];
  const sharing = new SwitchBotSharing({
    target: () => 'paired', changed() {},
    api: async input => { requests.push(input); return response; },
  });
  assert.equal(sharing.status().supported, false);
  sharing.receive(initial);
  response = {...initial, switchbotEpoch: 'grant2', switchbotEnabled: true};
  await sharing.set('observe');
  assert.equal(sharing.status().mode, 'observe');
  response = {...response, switchbotOperations: true, switchbotEpoch: 'grant3'};
  await sharing.set('operate');
  assert.equal(sharing.status().mode, 'operate');
  response = initial;
  await sharing.set('off');
  assert.equal(sharing.status().mode, 'off');
  assert.deepEqual(requests, [
    {protocol: 1, epoch: 'grant1', enabled: true, operations: false},
    {protocol: 1, epoch: 'grant2', enabled: true, operations: true},
    {protocol: 1, epoch: 'grant3', enabled: false, operations: false},
  ]);
});

test('changing the paired session invalidates an outstanding control response', async () => {
  let target = 'first';
  let finish!: (status: SwitchBotStatus) => void;
  let calls = 0;
  const sharing = new SwitchBotSharing({target: () => target, changed() {},
    api: () => { calls++; return new Promise(resolve => {finish = resolve;}); },
  });
  sharing.receive(initial);
  const inFlight = sharing.set('operate');
  await sharing.set('operate');
  assert.equal(calls, 1);
  target = 'next';
  sharing.reset();
  finish({...initial, switchbotEnabled: true, switchbotOperations: true});
  await inFlight;
  assert.equal(sharing.status().mode, 'off');
  assert.equal(sharing.status().supported, false);
});
