import test from 'node:test';
import assert from 'node:assert/strict';
import {bindDesignationApproval, type ApprovalChoice} from '../src/designation-approval.ts';
import {placeApprovalCard} from '../src/place-approval.ts';
import {setLanguage} from '../src/i18n.ts';

const saved = {label: 'Morning meeting', description: 'Original entrance', detail: 'Blue gate'};
function suggestion(action: 'save' | 'correct' | 'alongside' = 'save') {
  return {action, id: 'suggestion', revision: 'revision', label: 'Morning meeting', description: 'New entrance',
    detail: '<South gate>', kind: 'point', expiresAt: Date.now() + 60_000, ...(action !== 'save' ? {previous: saved} : {})};
}
function fixture(submit: (target: string, choice: ApprovalChoice) => Promise<unknown>, refresh = () => {}) {
  const nodes = new Map<string, {hidden?: boolean; textContent?: string; disabled?: boolean;
    onclick?: () => Promise<void>; onpointerdown?: () => void}>();
  const get = (name: string) => {
    const key = 'place-approval' + name;
    if (!nodes.has(key)) nodes.set(key, {});
    return nodes.get(key)!;
  };
  const doc = {getElementById: (id: string) => get(id.slice('place-approval'.length))};
  const ui = bindDesignationApproval(doc as unknown as Document, submit, refresh);
  return {get, receive: (target?: string, raw?: unknown) => ui.receive(target, placeApprovalCard(raw))};
}

test('ordinary conversation stays quiet; only a complete owner choice is offered and each action takes one tap', async t => {
  setLanguage('en');
  const requests: ApprovalChoice[] = [];
  const f = fixture(async (_owner, command) => { requests.push(command); });
  t.after(() => f.receive());
  assert.equal(f.get('').hidden, true);
  f.receive('owner'); assert.equal(f.get('').hidden, true);
  f.receive(undefined, suggestion()); assert.equal(f.get('').hidden, true);
  f.receive('owner', {...suggestion('correct'), previous: undefined}); assert.equal(f.get('').hidden, true);
  for (const action of ['save', 'correct', 'alongside'] as const) {
    const card = {...suggestion(action), id: action};
    f.receive('owner', card);
    const prompt = f.get('-prompt').textContent!;
    assert(prompt.includes(card.label) && prompt.includes(card.description) && prompt.includes('<South gate>'));
    assert.equal(prompt.includes(saved.detail), action !== 'save');
    assert.equal(f.get('').hidden, false);
    assert.match(f.get('-scope').textContent!, /Mac/);
    const choice = action === 'alongside' ? 'dismiss' : 'approve';
    await f.get(choice === 'approve' ? '-accept' : '-dismiss').onclick!();
    assert.equal(f.get('').hidden, true);
    assert.equal(f.get('-prompt').textContent, '');
    f.receive('owner', card);
    assert.equal(f.get('').hidden, true, 'a late poll cannot restore a finished choice');
    assert.deepEqual(requests.at(-1), {source: 'place', action: choice, proposal: action, revision: 'revision'});
  }
  assert.equal(requests.length, 3);
});

test('expiration, replacement during a touch, and a previous pairing cannot transfer confirmation', async t => {
  t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 10_000});
  const requests: ApprovalChoice[] = [];
  let finish!: () => void;
  const f = fixture(async (_owner, command) => { requests.push(command); await new Promise<void>(r => {finish = r;}); });
  t.after(() => f.receive());
  const old = suggestion(); f.receive('first', old);
  const oldClick = f.get('-accept').onclick!, revision = 'renewed';
  f.get('-accept').onpointerdown!();
  const updated = {...old, revision, detail: 'West entrance'};
  f.receive('first', updated);
  await f.get('-accept').onclick!(); await oldClick();
  assert.equal(requests.length, 0);
  const committed = f.get('-dismiss').onclick!();
  assert(f.get('-accept').disabled);
  await f.get('-accept').onclick!();
  assert.equal(requests.length, 1);
  f.receive('second', {...old, label: 'Another pairing'});
  finish(); await committed;
  assert.match(f.get('-prompt').textContent!, /Another pairing/);
  t.mock.timers.tick(60_000);
  assert.equal(f.get('').hidden, true);
  assert.equal(f.get('-prompt').textContent, '');
  await oldClick();
  assert.equal(requests.length, 1);
});

test('a lost acknowledgement refreshes the source and retries only after a fresh offer and another tap', async t => {
  let requests = 0, refreshes = 0;
  const f = fixture(async () => { if (++requests === 1) throw Error('Lost acknowledgement'); }, () => refreshes++);
  t.after(() => f.receive());
  const card = suggestion();
  f.receive('first', card); await f.get('-dismiss').onclick!();
  assert.equal(f.get('').hidden, true);
  assert.equal(refreshes, 1); assert.equal(requests, 1);
  f.receive('first', card);
  assert.equal(f.get('-notice').hidden, false);
  assert.equal(requests, 1);
  await f.get('-dismiss').onclick!();
  assert.equal(requests, 2); assert.equal(f.get('').hidden, true);
});

test('forgetting names only the current target, leaves the conversation readable and takes one explicit choice', async t => {
  setLanguage('en');
  const requests: ApprovalChoice[] = [];
  const f = fixture(async (_owner, choice) => { requests.push(choice); });
  t.after(() => f.receive());
  const card = {...suggestion(), action: 'forget', id: 'retired-place'};
  for (const incomplete of [{...card, detail: ''}, {...card, label: ' '}, {...card, previous: saved}, {...card, expiresAt: 1}]) {
    f.receive('first', incomplete); assert.equal(f.get('').hidden, true);
  }
  f.receive('first', card);
  assert.match(f.get('-prompt').textContent!, /Forget.*Morning meeting.*<South gate>/s);
  assert.match(f.get('-scope').textContent!, /Past conversations remain viewable/);
  assert.match(f.get('-accept').textContent!, /Forget/);
  const stale = f.get('-accept').onclick!;
  f.receive('first', {...card, revision: 'current'});
  await stale(); assert.deepEqual(requests, []);
  await f.get('-accept').onclick!();
  assert.deepEqual(requests, [{source: 'place', action: 'approve', proposal: card.id, revision: 'current'}]);
  f.receive('first', card); assert.equal(f.get('').hidden, true);
});
