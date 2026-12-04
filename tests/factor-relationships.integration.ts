import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Bridge } from '../server/bridge.ts';
import { conversationGuidance, decisionFactorTool } from '../server/context-guidance.ts';
import { bridgeServer, decisionFactorReaders, registerDecisionFactor, type FactorRegistration } from '../server/http.ts';
import { LocationContext } from '../server/location.ts';
import { WeatherContext, WEATHER_TERMS } from '../server/weather/context.ts';
import { WebhookSender } from '../server/webhook.ts';
import { LOCATION_FRESH_MS } from '../src/location-fix.ts';

const discover = 'discover_related_context';
const reservation = decisionFactorTool({
  name: 'get_test_reservation', description: 'Read the selected synthetic reservation.',
  inputSchema: {type: 'object', properties: {}, additionalProperties: false},
});
const meeting = {from: 'get_test_reservation.booking_ref', relation: 'meeting_place', to: 'place.entrance', provenance: 'owner'} as const;

// The HTTP listener receives prospective factors through the same registry as the
// standard readers. Sharing state and measurement time are controlled locally.
async function relay(t: TestContext, factors: readonly FactorRegistration[] = decisionFactorReaders,
  options: {onlyRegisteredFactors?: boolean; webhook?: () => Promise<void>} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'dot-relationships-'));
  const hosts = ['callback.example.test'];
  const sender = new WebhookSender(async (_url, body) => {
    const event = JSON.parse(body);
    if (event.type === 'verification') return {status: 200, body: JSON.stringify({challenge: event.challenge})};
    if (!options.webhook) throw new Error('Unexpected webhook');
    await options.webhook();
    return {status: 202, body: '{}'};
  });
  const bridge = new Bridge(join(directory, 'bridge.json'), sender, hosts);
  let time = Date.now();
  const now = () => time;
  const locations = new LocationContext(join(directory, 'location.json'), sender, [],
    async () => { throw new Error('Unexpected delivery'); }, now);
  let weatherRequests = 0;
  const weather = new WeatherContext(join(directory, 'weather.json'), {
    async query() { weatherRequests++; throw new Error('Discovery requested forecast data'); },
    cancel() {}, close() {},
  }, locations, {ownerAuthorized: () => true, now, automatic: false});
  const tokens = {mcp: randomBytes(32).toString('hex'), device: randomBytes(32).toString('hex')};
  const server = bridgeServer(bridge, tokens, undefined, options.onlyRegisteredFactors ? undefined : locations,
    undefined, options.onlyRegisteredFactors ? undefined : weather, undefined, undefined, undefined, undefined, undefined, factors);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    weather.close();
    locations.close();
    bridge.close();
    rmSync(directory, {recursive: true, force: true});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  const rpc = async (method: string, params: unknown = {}) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
      method: 'POST', headers: {Authorization: `Bearer ${tokens.mcp}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params}),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const call = (name: string, args: unknown = {}) => rpc('tools/call', {name, arguments: args});
  const read = async (name: string, args: unknown = {}) => {
    const envelope = await call(name, args);
    assert.equal(envelope.error, undefined);
    assert.deepEqual(JSON.parse(envelope.result.content[0].text), envelope.result.structuredContent);
    return envelope.result.structuredContent;
  };
  const subscribe = () => bridge.subscribe({name: 'utterance.created', arguments: {session_id: 'personal-g2'},
    delivery: {mode: 'webhook', url: 'https://callback.example.test/events', secret: 'whsec_' + randomBytes(32).toString('base64')}});
  return {rpc, call, read, bridge, subscribe, locations, weather, now, advance: (ms: number) => { time += ms; }, weatherRequests: () => weatherRequests};
}

test('a reservation reader adds or removes a mapping without exposing records or changing ordinary reads', async t => {
  let reads = 0;
  let authorizations = 0;
  let active = true;
  const ref = randomUUID();
  const entry = {place_label: 'Synthetic east entrance', booking_ref: ref};
  const existing = registerDecisionFactor(reservation, () => () => { reads++; return entry; });
  const extended = registerDecisionFactor(reservation, existing.bind, [
    {...meeting, version: 1, authorize: (_sources, candidate) => {
      authorizations++;
      return active && candidate === ref;
    }},
    {...meeting, version: 2, relation: 'future_meaning', authorize: () => {
      assert.fail('An incompatible mapping executed');
    }},
  ]);
  const withoutMapping = await relay(t, [...decisionFactorReaders, existing]);
  const f = await relay(t, [...decisionFactorReaders, extended]);
  const baseline = (await withoutMapping.rpc('tools/list')).result.tools;
  assert.deepEqual(await f.read(reservation.name), {...entry, conversation_guidance: conversationGuidance});
  const discoverable = {reader: reservation.name, ...meeting};
  assert.deepEqual((await f.rpc('tools/list')).result.tools, baseline, 'mappings do not alter installed reader schemas');
  const catalog = await f.read(discover);
  assert.deepEqual(catalog.capabilities.filter((value: {reader: string}) => value.reader === reservation.name), [discoverable]);
  assert(!JSON.stringify(catalog).includes('future_meaning'));
  for (const value of [entry.place_label, ref]) assert(!JSON.stringify(catalog).includes(value));
  assert.equal(authorizations, 0, 'catalog discovery does not resolve private candidates');
  assert.equal(reads, 1, 'discovery does not read the source');

  const question = {from: meeting.from, reference: ref, relation: meeting.relation};
  const result = await f.read(discover, question);
  assert.equal(result.version, 1);
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.capabilities, [discoverable]);
  assert.equal(result.response_context, undefined);
  assert(!JSON.stringify(result).includes(ref), 'navigation must not reissue a source identifier');
  assert.equal(reads, 1);
  assert.equal(authorizations, 1);
  active = false;
  const revoked = await f.read(discover, question);
  const unknown = await f.read(discover, {...question, reference: randomUUID()});
  assert.deepEqual(revoked, unknown);
  assert.equal(revoked.status, 'unavailable');
  assert.deepEqual(revoked.capabilities, []);
  const removed = await relay(t);
  assert(!JSON.stringify((await removed.rpc('tools/list')).result.tools).includes(reservation.name));
  assert(!JSON.stringify(await removed.read(discover)).includes(reservation.name));
  assert.deepEqual(await removed.read(discover, question), revoked);
  assert.equal((await removed.call(reservation.name)).error.data.reason, 'unknown_tool');
  assert.deepEqual((await removed.read('get_location_context')).conversation_guidance, conversationGuidance);
});

test('bounded discovery never reports an exhaustive result after omitting eligible mappings', async t => {
  let checks = 0;
  const ref = randomUUID();
  const many = registerDecisionFactor(reservation, () => () => assert.fail('Unexpected source read'),
    Array.from({length: 40}, (_, index) => ({
      ...meeting, version: 1, relation: `relation_${index}`,
      authorize: () => { checks++; return true; },
    })));
  const f = await relay(t, [many]);
  const args = {from: meeting.from, reference: ref};
  const truncated = await f.read(discover, args);
  assert.equal(truncated.status, 'partial');
  assert(truncated.capabilities.length > 0 && truncated.capabilities.length <= 32);
  assert(checks > 0 && checks <= 32, 'work is bounded even when every mapping is authorized');
  assert.equal(f.weatherRequests(), 0);
  for (const invalid of [{from: meeting.from}, {...args, depth: 5}, {...args, reference: 'arbitrary private text'}]) {
    assert.equal((await f.call(discover, invalid)).error.data.reason, 'invalid_arguments');
  }
});

test('a location read discovers the forecast capability only under the current fix and the same owner’s weather consent', async t => {
  const f = await relay(t);
  const originalOwner = 'a'.repeat(64);
  const otherOwner = 'b'.repeat(64);
  const start = (owner: string) => {
    const sharingId = randomUUID();
    f.locations.control({sharing_id: sharingId, enabled: true}, owner);
    return sharingId;
  };
  const locate = async (owner: string, sharingId: string, sequence: number, latitude = 10) => {
    f.locations.update({sharing_id: sharingId, sequence,
      fix: {latitude, longitude: 20, accuracy: 5, measured_at: new Date(f.now()).toISOString()},
    }, owner);
    return (await f.read('get_location_context')).context.context_id as string;
  };
  const sharing = start(originalOwner);
  const original = await locate(originalOwner, sharing, 1);
  const follow = (reference: string) => f.read(discover, {from: 'get_location_context.context.context_id', relation: 'has_forecast_reader', reference});
  const missing = await follow(randomUUID());
  assert.equal(missing.status, 'unavailable');
  assert.deepEqual(missing.capabilities, []);
  assert.deepEqual(await follow(original), missing, 'a fix alone gives no access to weather');
  const toggleWeather = (enabled: boolean) => f.weather.control({protocol: 1, epoch: f.weather.status(originalOwner).weatherEpoch,
    enabled, ...(enabled ? {terms: WEATHER_TERMS} : {})}, originalOwner);
  toggleWeather(true);

  const allowed = await follow(original);
  assert.equal(allowed.status, 'complete');
  assert.deepEqual(allowed.capabilities, [{reader: 'get_weather_context', from: 'get_location_context.context.context_id',
    relation: 'has_forecast_reader', to: 'weather.forecast', provenance: 'derived',
    handoff: {arguments: {mode: 'current'}, match: {origin: 'context.fix_id', result: 'location_fix_id'}}}]);
  assert(!JSON.stringify(allowed).includes(original));
  assert.equal(allowed.response_context, undefined);

  f.advance(1000);
  const latest = await locate(originalOwner, sharing, 2, 10.02);
  assert.notEqual(latest, original);
  assert.deepEqual(await follow(original), missing, 'an old fix cannot identify the current one');
  assert.deepEqual(await follow(latest), allowed);
  toggleWeather(false);
  assert.deepEqual(await follow(latest), missing);
  toggleWeather(true);
  f.advance(LOCATION_FRESH_MS + 1);
  assert.deepEqual(await follow(latest), missing, 'expired location reads cannot seed discovery');
  f.locations.revokeOwner(originalOwner);
  const other = await locate(otherOwner, start(otherOwner), 1);
  assert.deepEqual(await follow(other), missing, 'an active weather grant to a different owner cannot join this fix');
  assert.deepEqual(await follow(original), missing);
  assert.equal(f.weatherRequests(), 0, 'even successful navigation does not fetch a provider forecast');
});

function receiptFactor(name = reservation.name) {
  const marker = randomUUID();
  const issued = new Map<string, string>();
  const state = {owner: 'a'.repeat(64), available: true, allowCommit: true, allowRecall: true, onGuard: () => {}};
  const reader = registerDecisionFactor(
    name === reservation.name ? reservation : decisionFactorTool({name, description: 'Read the selected synthetic schedule.', inputSchema: reservation.inputSchema}),
    () => state.available ? () => {
      const readId = randomUUID();
      issued.set(readId, state.owner);
      return {booking_ref: marker, response_context: {tool: 'respond_to_context', arguments: {factor_read_ids: {[name]: [readId]}}}};
    } : undefined,
    [{...meeting, version: 1, authorize: (_sources, ref) => ref === marker}],
    (_sources, id) => {
      const owner = issued.get(id);
      if (!owner) return;
      return {owner, guard: () => { state.onGuard(); return state.owner === owner && state.allowCommit; },
        recallAllowed: () => state.owner === owner && state.allowRecall};
    },
  );
  return {reader, state, marker};
}

test('a future factor alone supports guarded responses; overflow rejects the whole answer and permits independent reconsideration', async t => {
  const source = receiptFactor();
  const f = await relay(t, [source.reader], {onlyRegisteredFactors: true});
  const advertised = (await f.rpc('tools/list')).result.tools;
  assert(advertised.some((tool: {name: string}) => tool.name === 'respond_to_context'));
  await f.subscribe();
  const ids: string[] = [];
  for (let i = 0; i < 9; i++) {
    const evidence = await f.read(reservation.name);
    ids.push(...evidence.response_context.arguments.factor_read_ids[reservation.name]);
  }
  const activity = {activity_id: 'reservation-occurrence', disposition: 'announce'};
  const all = {factor_read_ids: {[reservation.name]: ids}, ...activity, text: 'The entire nine-read conclusion.'};
  assert.equal((await f.call('respond_to_context', all)).error.data.reason, 'context_receipt_limit');
  assert.equal((await f.call('respond_to_context', {...activity, archive_read_ids: ids, text: all.text})).error.data.reason,
    'context_receipt_limit', 'legacy arrays follow the same overflow rule');
  const recent = async () => (await f.read('get_recent_announcements')).messages.map((message: {text: string}) => message.text);
  assert.deepEqual(await recent(), []);
  assert.equal(f.bridge.outboundHistory(source.state.owner).length, 0);
  const reconsidered = {factor_read_ids: {[reservation.name]: [ids[8]]}, ...activity,
    text: 'The one independently confirmed reservation is at the east entrance.'};
  assert.equal((await f.call('respond_to_context', {factor_read_ids: reconsidered.factor_read_ids,
    disposition: 'announce', text: reconsidered.text})).error.data.reason, 'activity_id_required');
  const sent = await f.read('respond_to_context', reconsidered);
  assert.equal(sent.stored_for_g2, true);
  assert.deepEqual(await f.read('respond_to_context', reconsidered), sent);
  assert.equal((await f.call('respond_to_context', {...reconsidered, factor_read_ids: {[reservation.name]: [ids[0]]}})).error.data.reason,
    'context_decision_conflict');
  assert.equal(f.bridge.outboundHistory(source.state.owner).length, 1);
  assert.deepEqual(await recent(), [reconsidered.text]);
  const navigation = await f.read(discover, {from: meeting.from, reference: source.marker});
  assert.equal(navigation.status, 'complete');
  assert.equal(navigation.response_context, undefined);
  for (const bad of [{[reservation.name]: [source.marker]}, {get_unknown_reader: [ids[8]]}]) {
    assert.equal((await f.call('respond_to_context', {factor_read_ids: bad, disposition: 'silent'})).error.data.reason,
      'context_access_changed');
  }
  source.state.allowCommit = false;
  assert.equal((await f.call('respond_to_context', reconsidered)).error.data.reason, 'context_access_changed');
  assert.deepEqual(await recent(), [reconsidered.text], 'the source can authorize recall after a read expires');
  source.state.allowRecall = false;
  assert.deepEqual(await recent(), []);
});

test('declared receipt namespaces preserve owner isolation and stable multi-factor activity retries', async t => {
  const reservationSource = receiptFactor();
  const schedule = receiptFactor('get_test_schedule');
  const f = await relay(t, [reservationSource.reader, schedule.reader], {onlyRegisteredFactors: true});
  await f.subscribe();
  const collect = async (name: string, count: number) => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const evidence = await f.read(name);
      ids.push(...evidence.response_context.arguments.factor_read_ids[name]);
    }
    return {[name]: ids};
  };
  const first = await collect(reservation.name, 5);
  schedule.state.owner = 'b'.repeat(64);
  const foreign = await collect('get_test_schedule', 1);
  const activity = {disposition: 'announce', activity_id: 'joint-occurrence', text: 'The plans agree.'};
  assert.equal((await f.call('respond_to_context', {...activity, factor_read_ids: {...first, ...foreign}})).error.data.reason, 'context_access_changed');
  schedule.state.owner = reservationSource.state.owner;
  const other = await collect('get_test_schedule', 4);
  // Nine total reads are valid when each contributing source stays within its own bound.
  const decision = {...activity, factor_read_ids: {...first, ...other}};
  const result = await f.read('respond_to_context', decision);
  assert.equal(result.stored_for_g2, true);
  assert.deepEqual(await f.read('respond_to_context', {...decision, factor_read_ids: {...other, ...first}}), result);
  assert.equal(f.bridge.outboundHistory(schedule.state.owner).length, 1);
  assert.equal((await f.read('get_recent_announcements')).messages.length, 1);
  schedule.state.owner = 'c'.repeat(64);
  assert.deepEqual((await f.read('get_recent_announcements')).messages, [], 'a new account cannot recall the earlier account’s evidence');
  assert.equal((await f.call('respond_to_context', decision)).error.data.reason, 'context_access_changed');
  schedule.state.owner = reservationSource.state.owner;
  schedule.state.available = false;
  assert.equal((await f.call('respond_to_context', decision)).error.data.reason, 'context_access_changed');
  assert.deepEqual((await f.read('get_recent_announcements')).messages, []);
});

test('revoking a declared receipt during a queued response prevents storage', async t => {
  const source = receiptFactor();
  const events = new EventEmitter();
  const entered = once(events, 'entered');
  const release = once(events, 'release');
  const checked = once(events, 'checked');
  const f = await relay(t, [source.reader], {onlyRegisteredFactors: true, webhook: async () => {
    events.emit('entered');
    await release;
  }});
  await f.subscribe();
  const evidence = await f.read(reservation.name);
  const blocking = f.bridge.submit({id: randomUUID(), text: 'Synthetic queue barrier'});
  await entered;
  const decision = {...evidence.response_context.arguments, disposition: 'announce', activity_id: 'queued-occurrence',
    text: 'This response lost its source authority.'};
  source.state.onGuard = () => { events.emit('checked'); };
  const pending = f.call('respond_to_context', decision);
  try {
    await Promise.race([checked, pending.then(() => assert.fail('Response finished before the queue released'))]);
    source.state.allowCommit = false;
  } finally {
    events.emit('release');
    await blocking;
  }
  assert.equal((await pending).error.data.reason, 'context_access_changed');
  assert.deepEqual(f.bridge.outboundHistory(source.state.owner), []);
});
