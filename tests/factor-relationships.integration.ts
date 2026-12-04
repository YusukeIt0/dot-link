import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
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
async function relay(t: TestContext, factors: readonly FactorRegistration[] = decisionFactorReaders) {
  const directory = mkdtempSync(join(tmpdir(), 'dot-relationships-'));
  const sender = new WebhookSender(async () => { throw new Error('Unexpected webhook'); });
  const bridge = new Bridge(join(directory, 'bridge.json'), sender, []);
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
  const server = bridgeServer(bridge, tokens, undefined, locations, undefined, weather,
    undefined, undefined, undefined, undefined, undefined, factors);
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
  return {rpc, call, read, locations, weather, now, advance: (ms: number) => { time += ms; }, weatherRequests: () => weatherRequests};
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
