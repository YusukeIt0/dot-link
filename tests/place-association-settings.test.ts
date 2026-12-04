import test from 'node:test';
import assert from 'node:assert/strict';
import { PlaceAssociationSettings } from '../src/place-association-settings.ts';
import { apiAddress } from '../src/relay-connection.ts';

const common = {kind: 'point', label: 'Meeting place', description: 'South gate', detail: '1, 2'};
const proposal = {...common, id: 'proposal', expiresAt: Date.now() + 60_000};
const entry = {...common, id: 'entry', version: 'v1', confirmedAt: 1};
const initial = {protocol: 1, revision: 'initial', proposals: [proposal], entries: [entry]};

test('only an open paired companion reads private labels, and status updates never submit a suggestion', async () => {
  let gets = 0;
  const panel = new PlaceAssociationSettings(async command => {
    assert.equal(command, undefined); gets++;
    return initial;
  }, () => {});
  await panel.setOpen(true);
  assert.equal(gets, 0);
  await panel.setOpen(false);
  await panel.receive('paired');
  assert.equal(gets, 0);
  await panel.setOpen(true);
  for (let i = 0; i < 10; i++) await panel.receive('paired');
  assert.equal(gets, 1);
  assert.deepEqual(panel.status().list, initial);
  await panel.setOpen(false);
  assert.equal(panel.status().list, undefined);
  await panel.receive(undefined);
  await panel.setOpen(true);
  assert.equal(gets, 1);
  assert.equal(panel.status().supported, false);
  assert.equal(apiAddress('/api/place-associations'), '/api/place-associations');
});

test('the response to a previous pairing cannot populate the current Mac or reconcile against a new pairing', async () => {
  const reads: ((value: unknown) => void)[] = [];
  let rejectChange!: (error: Error) => void;
  const panel = new PlaceAssociationSettings(command => command ? new Promise((_resolve, reject) => { rejectChange = reject; }) :
    new Promise(resolve => { reads.push(resolve); }), () => {});
  await panel.receive('one');
  const first = panel.setOpen(true);
  const second = panel.receive('two');
  reads[0](initial); await first;
  assert.equal(panel.status().list, undefined);
  reads[1]({...initial, revision: 'other'}); await second;
  const change = panel.change('other', {action: 'save', proposal: proposal.id});
  await panel.receive(undefined);
  const third = panel.receive('three');
  rejectChange(new Error('Old Mac offline')); await change;
  assert.equal(reads.length, 3);
  reads[2]({...initial, proposals: [], entries: []}); await third;
  assert.deepEqual(panel.status().list?.entries, []);
});

test('only a confirmed proposal and the reviewed entry version are submitted; an expired proposal is re-read', async () => {
  let state = structuredClone(initial);
  const commands: unknown[] = [];
  const panel = new PlaceAssociationSettings(async command => {
    if (command) commands.push(command);
    return state;
  }, () => {});
  await panel.receive('paired'); await panel.setOpen(true);
  const save = {action: 'save', proposal: proposal.id, alongside: entry.id, version: entry.version} as const;
  await panel.change(initial.revision, {...save, version: 'old'});
  await panel.change('old-screen', save);
  assert.deepEqual(commands, []);
  await panel.change(initial.revision, save);
  await panel.change(initial.revision, {action: 'correct', proposal: proposal.id, id: entry.id, version: entry.version, label: 'Side gate'});
  assert.deepEqual(commands, [{...save, revision: initial.revision}, {action: 'correct', proposal: proposal.id, id: entry.id, version: entry.version, label: 'Side gate', revision: initial.revision}]);
  state = {...state, proposals: [{...proposal, expiresAt: 1}]};
  await panel.refresh();
  await panel.change(initial.revision, save);
  assert.equal(commands.length, 2);
});

test('forgetting survives a lost acknowledgement; the old confirmation never saves the retired proposal again', async () => {
  let state = initial;
  const calls: unknown[] = [];
  const panel = new PlaceAssociationSettings(async command => {
    calls.push(command);
    if (command) {
      state = {...state, revision: 'after-forget', entries: [], proposals: []};
      throw new Error('Disconnected after commit');
    }
    return state;
  }, () => {});
  await panel.receive('paired'); await panel.setOpen(true);
  await panel.change(initial.revision, {action: 'forget', id: entry.id, version: entry.version});
  assert.equal(panel.status().notice, 'review');
  assert.deepEqual(panel.status().list?.entries, []);
  await panel.change(initial.revision, {action: 'save', proposal: proposal.id});
  assert.deepEqual(calls, [undefined, {action: 'forget', id: entry.id, version: entry.version, revision: initial.revision}, undefined]);
});

test('failed reads clear settings and allow an explicit retry with the same pairing', async () => {
  let fail = true;
  const panel = new PlaceAssociationSettings(async () => fail ? {} : initial, () => {});
  await panel.receive('paired'); await panel.setOpen(true);
  assert.equal(panel.status().notice, 'failed');
  assert.equal(panel.status().list, undefined);
  fail = false; await panel.refresh();
  assert.equal(panel.status().list?.revision, initial.revision);
});
