import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Bridge } from '../server/bridge.ts';
import { deviceServer } from '../server/device.ts';
import { ArchiveAuthority } from '../server/history/archive-authority.ts';
import { EnvironmentHistory } from '../server/history/environment-history.ts';
import { mobilityArchiveRecords, weatherArchiveRecords } from '../server/history/environment-fields.ts';
import { bridgeServer, decisionFactorReaders, registerDecisionFactor } from '../server/http.ts';
import { decisionFactorTool } from '../server/context-guidance.ts';
import { LocationContext } from '../server/location.ts';
import { WeatherContext, SATELLITE_TERMS, WEATHER_TERMS } from '../server/weather/context.ts';
import { rainFrame } from './fixtures/rain-rate.ts';
import { weatherSource, type WeatherEvidence } from '../server/weather/types.ts';
import { WebhookSender } from '../server/webhook.ts';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

async function mcp(url: string, token: string, name: string, args: unknown) {
  const response = await fetch(url + '/mcp', {method: 'POST', headers: {Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}})});
  assert.equal(response.status, 200);
  const rpc = await response.json();
  return rpc.error ?? rpc.result.structuredContent;
}

test('paired weather grants preserve MET and admit only authorized NOAA summaries to independently guarded history', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'environment-history-http-'));
  const tokens = {device: randomBytes(32).toString('hex'), mcp: randomBytes(32).toString('hex')};
  const owner = createHash('sha256').update(tokens.device).digest('hex');
  const master = randomBytes(32);
  const base = Date.now() - 4 * 3_600_000;
  let now = base;
  const iso = (ms: number) => new Date(ms).toISOString();
  const valid = base + 3 * 3_600_000;
  const authority = new ArchiveAuthority(join(dir, 'archive'), {
    create: async () => ({wrapped: 'test-envelope', key: Buffer.from(master)}), open: async () => Buffer.from(master),
  }, {ownerStatus: candidate => candidate === owner ? 'authorized' : 'unavailable', now: () => now});
  const environment = new EnvironmentHistory(authority, () => now);
  const sender = new WebhookSender(async () => ({status: 200, body: '{}'}));
  const bridge = new Bridge(join(dir, 'bridge.json'), sender, []);
  const locations = new LocationContext(join(dir, 'location.json'), sender, [], async () => ({}), () => now);
  let calls = 0;
  let temperature = 17;
  const frameStart = Math.floor((base - 20 * 60_000) / 600_000) * 600_000;
  let rainRequested = base, rainRetrieved = base, revision = 1, rainReads = 0, rainRefreshes = 0;
  const place = {latitude: 10, longitude: 20, label: 'Requested point', source: 'user_provided', reference: 'test request'};
  const weather = new WeatherContext(join(dir, 'weather.json'), {
    query: async (point, _signal, guard): Promise<WeatherEvidence> => {
      calls++; guard();
      return {status: 'partial', data_kind: 'model_forecast', source: weatherSource, query_point: point,
        retrieved_at: iso(now), checked_at: iso(now), updated_at: iso(now - 1), as_of: iso(now),
        retry_at: null, elevation_m: 10, current: null, apparent_temperature_c: null, limitations: [],
        forecast: [{valid_at: iso(valid), temperature_c: temperature, humidity_percent: 50, pressure_hpa: 1000,
          wind_m_s: 1, wind_from_degrees: 0, cloud_percent: 20, precipitation: []}]};
    }, cancel() {}, close() {},
  }, locations, {now: () => now, ownerAuthorized: candidate => candidate === owner, automatic: false,
    archive: candidate => environment.capture(candidate, 'weather'),
    satellite: {read: async point => {rainReads++; return [rainFrame(point, frameStart, rainRequested, rainRetrieved, revision)];},
      refresh: async () => {rainRefreshes++; return 'cached';}, cancel() {}, close() {}}});
  const relay = bridgeServer(bridge, tokens, undefined, locations, undefined, weather, undefined, undefined, {authority, environment});
  const relayURL = await listen(relay);
  const gateway = deviceServer({token: tokens.device, origin: 'http://device.test', directory: dir, bridgeURL: relayURL, transcribe: async () => ''});
  const deviceURL = await listen(gateway);
  t.after(async () => {
    for (const server of [gateway, relay]) await close(server);
    weather.close(); authority.close(); master.fill(0); rmSync(dir, {recursive: true, force: true});
  });
  function device(path: string, input?: unknown, token = tokens.device): Promise<Response> {
    return new Promise((resolve, reject) => {
      const req = request(deviceURL + path, {method: input === undefined ? 'GET' : 'POST', headers: {
        Host: 'device.test', Origin: 'http://device.test', Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
        'X-G2-Location-Owner': 'f'.repeat(64),
      }}, res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), {status: res.statusCode})));
      });
      req.on('error', reject); req.end(input === undefined ? undefined : JSON.stringify(input));
    });
  }
  const tool = (name: string, args: unknown) => mcp(relayURL, tokens.mcp, name, args);
  const path = '/api/factor-history';
  const getStatus = async () => (await device(path)).json();
  const query = {start_at: iso(valid - 1), end_at: iso(valid + 1000), fields: {weather: ['temperature']}};
  async function change(value: unknown, accepted = true) {
    const status = await getStatus();
    return device(path, {protocol: status.protocol, epoch: status.epoch, ...(accepted ? {terms: status.terms} : {}), change: value});
  }
  assert.equal((await device(path, undefined, tokens.mcp)).status, 401);
  const visible = await (await device('/api/status')).json();
  assert.equal(visible.factorHistoryProtocol, 1);
  assert.equal((await device('/api/weather', {protocol: 1, epoch: visible.weatherEpoch, enabled: true, terms: WEATHER_TERMS})).status, 200);
  assert.equal((await getStatus()).sources.weather, false);
  const live = () => tool('get_weather_context', {mode: 'specified', place});
  await live();
  assert.equal((await tool('get_factor_history', query)).sources.weather.status, 'unavailable');
  const enable = {action: 'set', source: 'weather', enabled: true};
  assert.equal((await change(enable, false)).status, 400);
  assert.equal((await change(enable)).status, 200);
  now += 1000;
  await live();
  const firstKnowledge = iso(now);
  now += 1000; temperature = 25; await live();
  const readsBeforeHistory = calls;
  const earlier = (await tool('get_factor_history', {...query, known_at: firstKnowledge})).sources.weather;
  assert.deepEqual(earlier.entries.flatMap((entry: {forecast: {temperature_c: number}[]}) => entry.forecast.map(s => s.temperature_c)), [17]);
  assert.equal(earlier.entries[0].kind, 'model_forecast');
  const later = (await tool('get_factor_history', query)).sources.weather;
  assert.ok(JSON.stringify(later.entries).includes('"temperature_c":25'));
  assert.equal(calls, readsBeforeHistory);
  const receipt = later.response_context.arguments.archive_read_ids;
  const activity = {activity_id: 'afternoon/forecast-update', disposition: 'announce', text: 'A lighter layer should do for the afternoon.'};
  const sent = await tool('respond_to_context', {...activity, archive_read_ids: receipt});
  assert.equal(sent.stored_for_g2, true);
  assert.deepEqual(await tool('respond_to_context', {...activity, archive_read_ids: receipt}), sent);
  const reread = (await tool('get_factor_history', query)).sources.weather.response_context.arguments;
  assert.notDeepEqual(reread.archive_read_ids, receipt);
  assert.equal((await tool('respond_to_context', {...activity, ...reread})).data.reason, 'context_decision_conflict');
  assert.equal(bridge.outboundHistory().length, 1);
  assert.equal((await change({action: 'delete', source: 'weather'})).status, 200);
  assert.equal((await tool('get_factor_history', query)).sources.weather.status, 'unavailable');
  assert.equal((await tool('respond_to_context', {...activity, archive_read_ids: receipt})).data.reason, 'archive_context_unknown');
  await live();
  assert.equal(calls, readsBeforeHistory + 1);
  assert.deepEqual([rainReads, rainRefreshes], [0, 0]);

  assert.equal((await change(enable)).status, 200);
  const metOnly = await (await device('/api/status')).json();
  assert.equal(metOnly.satelliteEnabled, false);
  assert.equal((await device('/api/weather', {protocol:1, epoch:metOnly.weatherEpoch, enabled:true,
    terms:WEATHER_TERMS, satellite_terms:SATELLITE_TERMS})).status, 200);
  // The shared public file started acquisition before either current grant.
  rainRequested = now - 1; rainRetrieved = now + 1; now += 100;
  const fromEarlierAcquisition = await live();
  assert.equal(fromEarlierAcquisition.satellite_precipitation.data_kind, 'satellite_precipitation_rate_estimate');
  const rainQuery = {start_at: iso(frameStart), end_at: iso(frameStart + 60_000), fields: {weather:['satellite_precipitation']}};
  assert.equal((await tool('get_factor_history', rainQuery)).sources.weather.status, 'empty');

  rainRequested = now + 1; rainRetrieved = now + 2; now += 100; revision++;
  const shared = await tool('get_weather_context', {mode:'specified', place:{...place, latitude:11, label:'Requested pier'}});
  assert.equal(shared.evidence.data_kind, 'model_forecast');
  assert.equal(shared.satellite_precipitation.status, 'available');
  assert.equal(shared.satellite_precipitation.areas[0].peak_nominal_mm_h, 1.2);
  assert.deepEqual(shared.response_context.arguments.weather_read_ids, [shared.weather_read_id]);
  const providerCalls = [calls, rainReads, rainRefreshes];
  const enabled = await (await device('/api/status')).json();
  assert.equal((await device('/api/weather', {protocol:1, epoch:enabled.weatherEpoch, enabled:false})).status, 200);
  assert.ok((await tool('respond_to_context', {disposition:'silent', weather_read_ids:[shared.weather_read_id]})).data?.reason);
  const prior = (await tool('get_factor_history', {...rainQuery, known_at:iso(now - 1)})).sources.weather;
  assert.equal(prior.status, 'empty');
  const saved = (await tool('get_factor_history', rainQuery)).sources.weather;
  assert.equal(saved.entries.length, 1);
  assert.equal(saved.entries[0].available_at, iso(now));
  assert.equal(saved.entries[0].first_retrieved_at, iso(rainRetrieved));
  assert.deepEqual(saved.entries[0].satellite_precipitation.areas, shared.satellite_precipitation.areas);
  assert.doesNotMatch(JSON.stringify(saved.entries), /Requested pier|latitude|longitude/);
  const archiveOnly = {disposition:'silent', archive_read_ids:saved.response_context.arguments.archive_read_ids};
  assert.equal((await tool('respond_to_context', archiveOnly)).stored_for_g2, false);
  assert.equal((await change({action:'delete',source:'weather'})).status, 200);
  assert.equal((await tool('respond_to_context', archiveOnly)).data?.reason, 'archive_context_unknown');
  assert.deepEqual([calls, rainReads, rainRefreshes], providerCalls);
});

test('a historical plan selects forecast evidence at its requested point and local knowledge time under both archive grants', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'related-archive-http-'));
  const master = randomBytes(32);
  const keys = {async create() { return {key: Buffer.from(master), wrapped: 'test-envelope'}; }, async open() { return Buffer.from(master); }};
  const tokens = {device: randomBytes(32).toString('hex'), mcp: randomBytes(32).toString('hex')};
  const owner = 'a'.repeat(64);
  let activeOwner = owner;
  const hour = 3_600_000;
  const start = Date.now() - 8 * hour;
  const valid = start + 5 * hour;
  let now = start;
  const iso = (time: number) => new Date(time).toISOString();
  const north = {latitude: 10.0001, longitude: 20.0001};
  const south = {latitude: 10.0002, longitude: 20.0002};
  const schedule = decisionFactorTool({name: 'get_test_schedule', description: 'Read a synthetic reservation point.',
    inputSchema: {type: 'object', properties: {}, additionalProperties: false}});
  const eventRef = randomUUID(), eventReceipt = randomUUID();
  const eventReceipts = {factor_read_ids: {[schedule.name]: [eventReceipt]}};
  let eventAvailable = true;
  const eventGuard = () => eventAvailable && activeOwner === owner;
  // This new factor knows its own reservation, with no knowledge of forecasts.
  // The second hop is the existing archive provider's forecast_at edge.
  const extra = registerDecisionFactor(schedule, () => eventAvailable ? () => ({reservation_ref: eventRef,
    response_context: {tool: 'respond_to_context', arguments: eventReceipts}}) : undefined, undefined,
    (_sources, id) => id === eventReceipt ? {owner, guard: eventGuard, recallAllowed: eventGuard} : undefined,
    () => ({version: 1, roots: [{kind: 'reservation', field: 'reservation_ref', open: (_sources, id) => id === eventRef ?
      {kind: 'reservation', identity: id, owner, value: north, guard: eventGuard, receipts: eventReceipts} : undefined}],
    edges: [
      {from: 'reservation', relation: 'designated_point', to: 'requested_point',
        follow: (_sources, event) => ({status: 'complete', nodes: [{...event, kind: 'requested_point'}]})},
      {from: 'reservation', relation: 'see_also', to: 'reservation',
        follow: (_sources, event) => ({status: 'complete', nodes: [event]})},
      {from: 'reservation', relation: 'possible_entrances', to: 'requested_point',
        follow: (_sources, event) => ({status: 'complete', nodes: [north, south].map((point, i) =>
          ({...event, kind: 'requested_point', identity: String(i), value: point}))})},
      {from: 'reservation', relation: 'many_points', to: 'requested_point',
        follow: (_sources, event) => ({status: 'complete', nodes: Array.from({length: 17}, (_, i) =>
          ({...event, kind: 'requested_point', identity: String(i)}))})},
    ]}));
  const sender = new WebhookSender(async () => { throw new Error('Unexpected webhook'); });
  let providerCalls = 0;
  const open = async () => {
    const authority = new ArchiveAuthority(join(directory, 'archive'), keys, {now: () => now,
      ownerStatus: id => id === activeOwner ? 'authorized' : 'unavailable'});
    await authority.restore();
    const environment = new EnvironmentHistory(authority, () => now);
    const bridge = new Bridge(join(directory, 'voice.json'), sender, []);
    const location = new LocationContext(join(directory, 'location.json'), sender, [], async () => ({}), () => now);
    const weather = new WeatherContext(join(directory, 'weather.json'), {async query() { providerCalls++; throw new Error('Unexpected provider read'); },
      close() {}, cancel() {}}, location, {automatic: false, now: () => now, ownerAuthorized: id => id === activeOwner});
    const liveGrant = weather.status(owner);
    if (!liveGrant.weatherEnabled) weather.control({protocol: 1, epoch: liveGrant.weatherEpoch, enabled: true, terms: WEATHER_TERMS}, owner);
    const server = bridgeServer(bridge, tokens, undefined, location, undefined, weather, undefined, undefined, {authority, environment},
      undefined, undefined, [...decisionFactorReaders, extra]);
    const url = await listen(server);
    return {authority, environment, tool: (name: string, args: unknown) => mcp(url, tokens.mcp, name, args),
      async stop() { await close(server); weather.close(); location.close(); bridge.close(); authority.close(); }};
  };
  let relay = await open();
  t.after(async () => { await relay.stop(); master.fill(0); rmSync(directory, {recursive: true, force: true}); });
  const set = async (source: 'weather' | 'mobility', enabled: boolean) => {
    await relay.authority.control(owner, (await relay.authority.status(owner)).epoch, {action: 'set', source, enabled});
  };
  await set('weather', true);
  await set('mobility', true);

  // The two synthetic entrances have the same label and rounded model grid,
  // but specify distinct coordinates in the original requests.
  const destination = {...north, source: 'verified_map_reference' as const, reference: 'fixture/north'};
  const write = (source: 'weather' | 'mobility') => {
    const capture = relay.environment.capture(owner, source);
    assert(capture);
    return capture;
  };
  now += 1000;
  const plannedAt = now;
  const rows = mobilityArchiveRecords({context_id: randomUUID(), destination, walking: true, terrain: false}, iso(now - 20),
    {status: 'finished', requested_at: iso(now - 10), retrieved_at: iso(now), origin: {latitude: 11, longitude: 20},
      limitations: ['A plan, not a journey'], walking: {status: 'available', endpoints: [], candidates: [{distance_m: 500, estimated_seconds: 400}]}}, now);
  assert(rows.length > 0);
  rows.forEach(write('mobility'));
  const forecast = (point: typeof north, reference: string, temperature: number) => {
    const evidence: WeatherEvidence = {status: 'ready', source: weatherSource, data_kind: 'model_forecast', query_point: {latitude: 10, longitude: 20},
      as_of: iso(now), checked_at: iso(now), retrieved_at: iso(now), updated_at: iso(now - 1), retry_at: null, current: null,
      elevation_m: null, apparent_temperature_c: null, limitations: [], forecast: [{valid_at: iso(valid), temperature_c: temperature,
        humidity_percent: null, wind_m_s: null, wind_from_degrees: null, pressure_hpa: null, cloud_percent: null, precipitation: []}]};
    weatherArchiveRecords(evidence, {mode: 'specified', place: {...point, source: 'map_reference', reference, label: 'Entrance'}}, now)
      .forEach(write('weather'));
  };
  now += 1000;
  forecast(south, 'fixture/south', 33);
  now += 1000;
  const first = now;
  forecast(north, 'fixture/north', 26);
  now += hour;
  const revised = now;
  forecast(north, 'fixture/north', 31);
  now += hour;
  const plans = async (fields: string[]) => {
    const history = await relay.tool('get_factor_history', {fields: {mobility: fields}, start_at: iso(start), end_at: iso(plannedAt + 1)});
    return history.sources.mobility;
  };
  assert.equal((await plans(['plan'])).entries[0].plan_ref, undefined, 'an unrequested endpoint cannot seed navigation');
  const planRef = async () => {
    const page = await plans(['endpoints']);
    assert.equal(page.status, 'available');
    assert.equal(page.entries.length, 1);
    const ref = page.entries[0].plan_ref;
    assert.equal(typeof ref, 'string');
    assert(!page.response_context.arguments.archive_read_ids.includes(ref));
    return ref as string;
  };
  const follow = (reference: string, known: number, at = valid, cursor?: string) =>
    relay.tool('read_related_context', {kind: 'archived_plan', reference, via: ['requested_destination', 'forecast_at'],
      window: {start_at: iso(at), end_at: iso(at + 1000), known_at: iso(known)}, fields: ['temperature'], ...(cursor ? {cursor} : {})});
  const temperatures = (result: {evidence: {forecast: {temperature_c: number}[]}[]}) =>
    result.evidence.flatMap(entry => entry.forecast.map(sample => sample.temperature_c));

  const ref = await planRef();
  const unknown = await follow(randomUUID(), revised);
  assert.equal(unknown.status, 'unavailable');
  assert.deepEqual(await follow(randomUUID(), revised), unknown);
  const beforeFirst = await follow(ref, first - 1);
  assert.equal(beforeFirst.status, 'empty');
  assert.deepEqual(temperatures(beforeFirst), [], 'the southern entrance cannot supply an exact-point forecast');
  const original = await follow(ref, first);
  assert.equal(original.status, 'complete');
  assert.deepEqual(temperatures(original), [26]);
  assert.deepEqual(temperatures(await follow(ref, revised - 1)), [26]);
  const latest = await follow(ref, revised);
  assert.equal(latest.status, 'complete');
  assert.deepEqual([...temperatures(latest)].sort((a, b) => a - b), [26, 31]);
  const editions = [...latest.evidence].sort((a, b) => Date.parse(a.available_at) - Date.parse(b.available_at));
  assert.deepEqual(editions.map(e => [e.available_at, e.forecast[0].valid_at, e.forecast[0].temperature_c]),
    [[iso(first), iso(valid), 26], [iso(revised), iso(valid), 31]]);
  assert.equal(editions[1].source.name, 'MET Norway');
  const wrongTime = await follow(ref, revised, valid + hour);
  assert.equal(wrongTime.status, 'empty');
  assert.deepEqual(temperatures(wrongTime), [], 'a forecast at a different valid time cannot substitute');
  assert.equal(providerCalls, 0);
  assert.equal(original.response_context.arguments.archive_read_ids.length, 2, 'the path needs both source guards');
  const weatherReceipt = (await relay.tool('get_factor_history', {fields: {weather: ['temperature']},
    start_at: iso(valid), end_at: iso(valid + 1000)})).sources.weather.response_context.arguments.archive_read_ids[0];
  assert.deepEqual(await follow(weatherReceipt, revised), unknown, 'a forecast receipt is not a plan reference');
  const future = await relay.tool(schedule.name, {});
  const traverse = (via: string[]) => relay.tool('read_related_context', {kind: 'reservation', reference: future.reservation_ref, via,
    window: {start_at: iso(valid), end_at: iso(valid + 1000), known_at: iso(first)}, fields: ['temperature']});
  const eventForecast = await traverse(['designated_point', 'forecast_at']);
  assert.equal(eventForecast.status, 'complete');
  assert.deepEqual(temperatures(eventForecast), [26]);
  assert.deepEqual(eventForecast.response_context.arguments.factor_read_ids, eventReceipts.factor_read_ids);
  assert.equal(eventForecast.response_context.arguments.archive_read_ids.length, 1);
  const eventDecision = {disposition: 'silent', ...eventForecast.response_context.arguments};
  assert.equal((await relay.tool('respond_to_context', eventDecision)).stored_for_g2, false);
  assert.equal((await traverse(['possible_entrances', 'forecast_at'])).status, 'ambiguous');
  for (const via of [['see_also', 'designated_point', 'forecast_at'], ['many_points', 'forecast_at']]) {
    const capped = await traverse(via);
    assert.equal(capped.status, 'partial');
    assert.deepEqual(capped.evidence, []);
    assert.equal(capped.response_context, undefined);
  }
  assert.equal((await traverse(Array(5).fill('see_also'))).data.reason, 'invalid_arguments');
  eventAvailable = false;
  assert((await relay.tool('respond_to_context', eventDecision)).data?.reason);
  const decision = {disposition: 'silent', ...original.response_context.arguments};
  assert.equal((await relay.tool('respond_to_context', decision)).stored_for_g2, false);
  assert((await relay.tool('respond_to_context', {disposition: 'silent', archive_read_ids: [ref]})).data?.reason);

  const more = Array.from({length: 14}, (_, i) => 40 + i);
  for (const value of more) {
    now += 100;
    forecast(north, 'fixture/north', value);
  }
  let page = await follow(ref, now);
  assert.equal(page.status, 'partial');
  assert.equal(typeof page.next_cursor, 'string');
  const wrongWindow = await follow(ref, now, valid + hour, page.next_cursor);
  assert.equal(wrongWindow.evidence?.length ?? 0, 0);
  assert(wrongWindow.status === 'unavailable' || wrongWindow.data?.reason, 'a cursor cannot change its original window');
  const all = temperatures(page);
  const cursors = new Set<string>();
  while (page.next_cursor) {
    assert(!cursors.has(page.next_cursor) && cursors.size < more.length, 'continuation must make bounded forward progress');
    cursors.add(page.next_cursor);
    page = await follow(ref, now, valid, page.next_cursor);
    all.push(...temperatures(page));
  }
  assert.equal(page.status, 'complete');
  assert.deepEqual(all.sort((a, b) => a - b), [26, 31, ...more]);

  await set('weather', false);
  assert.equal((await follow(ref, first)).status, 'unavailable');
  assert((await relay.tool('respond_to_context', decision)).data?.reason);
  await set('weather', true);
  assert((await relay.tool('respond_to_context', decision)).data?.reason, 'old evidence receipts cannot become valid again');
  const fresh = await follow(await planRef(), first);
  assert.deepEqual(temperatures(fresh), [26], 'retained weather is accessible under a new read');
  await set('mobility', false);
  assert.deepEqual(await follow(ref, first), unknown);
  assert((await relay.tool('respond_to_context', {disposition: 'silent', ...fresh.response_context.arguments})).data?.reason);
  await set('mobility', true);
  assert.deepEqual(await follow(ref, first), unknown);
  const beforeRestart = await planRef();
  await relay.stop();
  relay = await open();
  assert.deepEqual(await follow(beforeRestart, first), unknown);
  const restored = await planRef();
  assert.deepEqual(temperatures(await follow(restored, first)), [26]);
  activeOwner = 'b'.repeat(64);
  assert.deepEqual(await follow(restored, revised), unknown);
  activeOwner = owner;
  now += 6 * 60_000;
  assert.deepEqual(await follow(restored, revised), unknown);
  assert.deepEqual(temperatures(await follow(await planRef(), first)), [26]);
  now += 8 * 24 * hour;
  assert.deepEqual((await plans(['endpoints'])).entries, []);
  assert.equal(providerCalls, 0);
});
