import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RoutingDiagnostics } from '../server/routing-diagnostics.ts';
import { ConnectionDiagnostics } from '../src/connection-diagnostics.ts';
import { setLanguage } from '../src/i18n.ts';
import { requestedRoutingVersion, ROUTING_DETAILS_MEDIA_TYPE } from '../src/relay-connection.ts';

test('bounded decisions survive a relay restart, expose only their pairing, and expire', t => {
  const dir = mkdtempSync(join(tmpdir(), 'routing-diagnostics-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'decisions.json');
  let now = Date.now();
  const log = new RoutingDiagnostics(file, '0.5.11 (133)', () => now);
  t.after(() => log.close());
  const poll = log.poll('first-pair', '0.4.7 Beta');
  now += 500; poll();
  const resumed = ++now;
  log.poll('first-pair', '0.4.7 Beta');
  for (let i = 0; i < 36; i++) {
    log.record('first-pair', 'available', 'g2', {at: ++now, end: 'answered', source: 'companion', waitMs: 12, rechecks: 0, answerAgeMs: 2});
  }
  const unanswered = {at: ++now, end: 'deadline', source: 'no_challenge', waitMs: 10_000, rechecks: 0} as const;
  log.record('other-pair', 'unknown', 'owner_chat', unanswered);
  log.record(undefined, 'unknown', 'owner_chat', {...unanswered, end: 'no_unique_peer'});
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 32);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /first-pair|other-pair/);
  const five = log.recent('first-pair')!;
  assert.equal(five.length, 5);
  assert.ok(five[0].at > five[1].at);
  assert.equal(five[0].resumedAt, resumed);
  assert.equal(five[0].interruptedAt, resumed - 1);
  assert.ok(!Object.hasOwn(five[0], 'scope'));
  log.close();
  const restarted = new RoutingDiagnostics(file, undefined, () => now);
  t.after(() => restarted.close());
  assert.deepEqual(restarted.recent('first-pair'), five);
  assert.deepEqual(restarted.recent('new-pair'), []);
  restarted.poll('first-pair');
  assert.equal(restarted.recent('other-pair')![0].nextPollAt, undefined);
  const next = ++now; restarted.poll('other-pair');
  assert.equal(restarted.recent('other-pair')![0].nextPollAt, next);
  now++; restarted.poll('other-pair');
  assert.equal(restarted.recent('other-pair')![0].nextPollAt, next);
  now += 48 * 60 * 60 * 1000;
  assert.deepEqual(restarted.recent('first-pair'), []);
  const expired = new RoutingDiagnostics(file, undefined, () => now);
  expired.close();
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
  writeFileSync(file, 'incomplete');
  const corrupt = new RoutingDiagnostics(file);
  assert.equal(corrupt.recent('first-pair'), undefined);
  corrupt.close();
});

test('a question reference projects only a committed reason from the same pairing and destination', t => {
  const dir = mkdtempSync(join(tmpdir(), 'routing-reference-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const at = Date.now();
  const log = new RoutingDiagnostics(join(dir, 'decisions.json'), undefined, () => at);
  t.after(() => log.close());
  // A companion without a version reports availability, without confirming a case position.
  const evidence = {at, end: 'answered', source: 'companion', waitMs: 12, rechecks: 0} as const;
  for (const [state, destination, reason] of [
    ['available', 'g2', 'reported_available'], ['unavailable', 'owner_chat', 'reported_unavailable'],
  ] as const) {
    const prepared = log.prepare('pair', state, destination, evidence);
    assert.ok(prepared?.fingerprint);
    assert.equal(log.questionDecision('pair', destination, prepared.fingerprint), undefined);
    prepared.commit();
    assert.deepEqual(log.questionDecision('pair', destination, prepared.fingerprint), {
      reason, at: new Date(at).toISOString(),
    });
    assert.equal(log.questionDecision('other-pair', destination, prepared.fingerprint), undefined);
    assert.equal(log.questionDecision('pair', destination === 'g2' ? 'owner_chat' : 'g2', prepared.fingerprint), undefined);
  }
});

test('the companion labels previous or missing results, preserves the first failure and clears them on pairing change', () => {
  setLanguage('en');
  const view = new ConnectionDiagnostics(), at = Date.UTC(2026, 0, 1);
  assert.match(view.text(false, at), /unavailable from Mac/);
  view.receive([], at);
  assert.match(view.text(true, at), /No recent delivery decisions/);
  const row = {at, destination: 'owner_chat', state: 'unknown', reason: 'deadline', source: 'unanswered', waitMs: 10_002, rechecks: 3} as const;
  view.receive([row], at);
  assert.match(view.text(true, at), /ChatGPT · Wait expired/);
  assert.match(view.text(true, at + 31_000), /Previously received from Mac/);
  view.interrupted(at + 500);
  view.interrupted(at + 5000);
  assert.match(view.text(false, at + 5000), /00:00:00\.500Z · Next update received —/);
  assert.match(view.text(true, at + 5000), /Previously received from Mac/);
  view.receive([row], at + 6000);
  assert.match(view.text(true, at + 6000), /00:00:06\.000Z/);
  assert.match(view.text(true, at + 6000), /Delivery decisions received from Mac/);
  view.receive(undefined, at + 7000);
  assert.doesNotMatch(view.text(true, at + 7000), /ChatGPT/);
  view.receive([row], at + 8000);
  assert.doesNotMatch(view.text(false, at + 8000 + 48 * 60 * 60 * 1000), /ChatGPT/);
  view.reset();
  assert.equal(view.text(false), 'Delivery details unavailable from Mac');
});

test('stored decisions keep the case inputs, and Connection details shows absent separately from false', t => {
  const dir = mkdtempSync(join(tmpdir(), 'routing-signals-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const file = join(dir, 'decisions.json');
  let now = Date.UTC(2026, 10, 29, 20, 28, 30);
  const log = new RoutingDiagnostics(file, '0.5.14 (136)', () => now);
  t.after(() => log.close());
  log.poll('pair', '0.4.10 Beta');
  const signals = {read: 'ok', device: 'g2', link: 'connected', inCase: 'false', charging: 'false', wearing: 'false', battery: '100', events: 0, openMs: 2400} as const;
  log.record('pair', 'available', 'g2', {at: ++now, end: 'answered', source: 'companion', waitMs: 162, rechecks: 0, answerAgeMs: 2, signals});
  log.record('pair', 'unavailable', 'owner_chat', {at: ++now, end: 'answered', source: 'companion', waitMs: 90, rechecks: 0, answerAgeMs: 1,
    signals: {read: 'ok', device: 'g2', link: 'connected', inCase: 'true', charging: 'absent', wearing: 'false', battery: '90_99', events: 2, lastEventMs: 800, openMs: 9000}});
  log.close();
  const restarted = new RoutingDiagnostics(file, undefined, () => now);
  t.after(() => restarted.close());
  const [inside, outside] = restarted.recent('pair')!;
  assert.deepEqual(outside.signals, signals);
  setLanguage('en');
  const view = new ConnectionDiagnostics();
  view.receive([inside, outside], now);
  const text = view.text(true, now);
  assert.match(text, /G2 reading ok · isInCase false · isCharging false · isWearing false · Battery 100% · Link connected/);
  assert.match(text, /Status events since opening 0 · Last event — ms before · Read 2400 ms after opening/);
  assert.match(text, /isInCase true · isCharging absent · isWearing false · Battery 90–99%/);
  assert.match(text, /Status events since opening 2 · Last event 800 ms before/);
  view.receive([{...outside, signals: {...signals, inCase: '<b>' as never}}], now);
  assert.match(view.text(true, now), /isInCase — /);
  view.receive([{...outside, signals: undefined}], now);
  assert.doesNotMatch(view.text(true, now), /G2 reading/);
  for (const language of ['ja', 'ko', 'zh-Hant', 'zh-Hans', 'fr', 'de', 'it', 'es'] as const) {
    setLanguage(language);
    view.receive([outside], now);
    const translated = view.text(true, now);
    assert.match(translated, /isInCase false · isCharging false · isWearing false/);
    assert.doesNotMatch(translated, /even\.route_glasses|G2 reading|Status events since/);
  }
  setLanguage('en');
});

test('only fixed-format companion versions negotiate delivery diagnostics', () => {
  const prefix = ROUTING_DETAILS_MEDIA_TYPE + ';version=';
  assert.equal(requestedRoutingVersion('application/json, ' + prefix + '0.4.7-beta'), '0.4.7 Beta');
  for (const value of [undefined, 'application/json', prefix + 'free-text', prefix + '0.4.7/extra'])
    assert.equal(requestedRoutingVersion(value), undefined);
});
