import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, renameSync, rmSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Bridge } from '../server/bridge.ts';
import { deviceServer } from '../server/device.ts';
import { G2DeliveryAvailability } from '../server/g2-availability.ts';
import { ArchiveAuthority } from '../server/history/archive-authority.ts';
import { EnvironmentHistory } from '../server/history/environment-history.ts';
import { mobilityArchiveRecords, weatherArchiveRecords } from '../server/history/environment-fields.ts';
import { bridgeServer, decisionFactorReaders, registerDecisionFactor } from '../server/http.ts';
import { decisionFactorTool } from '../server/context-guidance.ts';
import { LocationContext } from '../server/location.ts';
import { AssertionStore } from '../server/relationships/assertion-store.ts';
import { PlaceAssociations, validatePlace } from '../server/relationships/place-associations.ts';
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

function recordFixtureForecast(history: EnvironmentHistory, owner: string, point: {latitude: number; longitude: number},
  reference: string, temperature: number, receivedAt: number, validAt: number) {
  const iso = (ms: number) => new Date(ms).toISOString();
  const evidence: WeatherEvidence = {status: 'ready', source: weatherSource, data_kind: 'model_forecast',
    query_point: {latitude: 10, longitude: 20}, as_of: iso(receivedAt), checked_at: iso(receivedAt), retrieved_at: iso(receivedAt),
    updated_at: iso(receivedAt - 1), retry_at: null, current: null, elevation_m: null, apparent_temperature_c: null, limitations: [],
    forecast: [{valid_at: iso(validAt), temperature_c: temperature, humidity_percent: null, wind_m_s: null,
      wind_from_degrees: null, pressure_hpa: null, cloud_percent: null, precipitation: []}]};
  const write = history.capture(owner, 'weather');
  assert(write);
  weatherArchiveRecords(evidence, {mode: 'specified', place: {...point, source: 'map_reference', reference, label: 'Entrance'}}, receivedAt).forEach(write);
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
  const parts=async(from:string,reference:string)=> (await tool('discover_related_context',{from,reference})).capabilities;
  const liveParts=(reference:string)=>parts('get_weather_context.weather_read_id',reference);
  const archiveParts=(reference:string)=>parts('get_factor_history.sources.weather.response_context.arguments.archive_read_ids[]',reference);
  const readsBeforeHistory = calls;
  const earlier = (await tool('get_factor_history', {...query, known_at: firstKnowledge})).sources.weather;
  assert.deepEqual(earlier.entries.flatMap((entry: {forecast: {temperature_c: number}[]}) => entry.forecast.map(s => s.temperature_c)), [17]);
  assert.equal(earlier.entries[0].kind, 'model_forecast');
  const later = (await tool('get_factor_history', query)).sources.weather;
  assert.ok(JSON.stringify(later.entries).includes('"temperature_c":25'));
  assert.equal(calls, readsBeforeHistory);
  const receipt = later.response_context.arguments.archive_read_ids;
  assert.deepEqual((await archiveParts(receipt[0])).map((m:any)=>m.to),['weather.archived_met']);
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
  const liveMappings=await liveParts(shared.weather_read_id);
  assert.deepEqual(liveMappings.map((m:any)=>m.to),['weather.met_forecast','weather.noaa_rain']);
  const forecast=liveMappings[0].in_result, satellite=liveMappings[1].in_result;
  assert(shared[forecast.preferred_response_context].arguments.weather_read_ids.length);
  assert.deepEqual(shared[satellite.response_context].arguments.weather_read_ids,[shared.weather_read_id]);
  assert.equal(shared.evidence.forecast[0].temperature_c,25);
  assert(satellite.fields.includes('satellite_precipitation.areas'));
  assert.deepEqual([calls,rainReads,rainRefreshes],providerCalls);
  const enabled = await (await device('/api/status')).json();
  const metGrant=await device('/api/weather',{protocol:1,epoch:enabled.weatherEpoch,enabled:true,terms:WEATHER_TERMS});
  assert.equal(metGrant.status,200);
  assert.deepEqual((await liveParts(shared.weather_read_id)).map((m:any)=>m.to),['weather.met_forecast']);
  assert.equal((await tool('respond_to_context',{disposition:'silent',...shared[forecast.preferred_response_context].arguments})).stored_for_g2,false);
  assert.equal((await device('/api/weather', {protocol:1, epoch:(await metGrant.json()).weatherEpoch, enabled:false})).status, 200);
  assert.ok((await tool('respond_to_context', {disposition:'silent', weather_read_ids:[shared.weather_read_id]})).data?.reason);
  const prior = (await tool('get_factor_history', {...rainQuery, known_at:iso(now - 1)})).sources.weather;
  assert.equal(prior.status, 'empty');
  const saved = (await tool('get_factor_history', rainQuery)).sources.weather;
  assert.equal(saved.entries.length, 1);
  assert.equal(saved.entries[0].available_at, iso(now));
  assert.equal(saved.entries[0].first_retrieved_at, iso(rainRetrieved));
  assert.deepEqual(saved.entries[0].satellite_precipitation.areas, shared.satellite_precipitation.areas);
  assert.doesNotMatch(JSON.stringify(saved.entries), /Requested pier|latitude|longitude/);
  assert.deepEqual(await liveParts(shared.weather_read_id),[]);
  const [recordedRain]=await archiveParts(saved.response_context.arguments.archive_read_ids[0]);
  assert.equal(recordedRain.to,'weather.archived_noaa');
  assert(recordedRain.in_result.fields.includes('sources.weather.entries[].satellite_precipitation.areas'));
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
  const rows = mobilityArchiveRecords({context_id: randomUUID(), destination, walking: true, terrain: true}, iso(now - 20),
    {status: 'finished', requested_at: iso(now - 10), retrieved_at: iso(now), origin: {latitude: 11, longitude: 20},
      limitations: ['A plan, not a journey'], walking: {status: 'available', endpoints: [], candidates: [
        {distance_m: 500, estimated_seconds: 400, steps: [{name: 'Footpath'}]}]},
      terrain: {status: 'available', walking_candidate_index: 0, elevations_m: [21, 24]}}, now);
  assert(rows.length > 0);
  rows.forEach(write('mobility'));
  const forecast = (point: typeof north, reference: string, temperature: number) =>
    recordFixtureForecast(relay.environment, owner, point, reference, temperature, now, valid);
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
  const archivedParts = async (page: Awaited<ReturnType<typeof plans>>) => (await relay.tool('discover_related_context', {
    from: 'get_factor_history.sources.mobility.response_context.arguments.archive_read_ids[]',
    reference: page.response_context.arguments.archive_read_ids[0],
  })).capabilities.map((part: {to: string}) => part.to);
  const summarized = await plans(['plan']);
  assert.equal(summarized.entries[0].plan_ref, undefined, 'an unrequested endpoint cannot seed navigation');
  assert.deepEqual(await archivedParts(summarized), ['mobility.archived_plan']);
  const selected = await plans(['terrain_details', 'steps']);
  assert.equal(selected.entries.find((entry: any) => entry.steps)?.steps.values[0].name, 'Footpath');
  assert.equal(selected.entries.find((entry: any) => entry.terrain_details)?.terrain_details.walking_candidate_index, 0);
  assert.deepEqual(await archivedParts(selected), ['mobility.archived_plan', 'mobility.archived_terrain']);
  assert.deepEqual(await archivedParts(await plans(['endpoints'])), []);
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
  const catalog = await relay.tool('read_related_context', {});
  const forecastFields = catalog.edges.find((edge: {relation: string}) => edge.relation === 'forecast_at').fields;
  assert.deepEqual(forecastFields, ['temperature', 'humidity', 'wind', 'pressure', 'cloud', 'precipitation', 'place', 'status']);
  const traversal = {kind: 'archived_plan', reference: ref, via: ['requested_destination', 'forecast_at'],
    window: {start_at: iso(valid), end_at: iso(valid + 1000), known_at: iso(first)}, fields: ['temperature_c']};
  // Four observed request shapes, using only this test's synthetic reference.
  const root = {kind: traversal.kind, ref};
  const sourceField = 'get_factor_history.sources.mobility.entries[].plan_ref';
  const relations = traversal.via;
  for (const misplaced of [
    {root, relations},
    {root: {kind: traversal.kind, plan_ref: ref}, plan_ref: ref, path: relations, relations},
    {from: {...root, field: sourceField, plan_ref: ref}, root, path: relations, relations},
    {from: sourceField, reference: ref, root, path: relations, relations},
  ]) {
    const attempt = await relay.tool('read_related_context', {...misplaced, ...traversal.window, fields: ['temperature']});
    assert.equal(attempt.data.reason, 'invalid_arguments');
    assert.match(attempt.message, /kind, reference, via: \[relation, .*window: \{start_at, end_at, known_at\}, fields: \[field/);
    assert.ok(!attempt.message.includes(ref));
  }
  const rejected = (patch: object) => relay.tool('read_related_context', {...traversal, ...patch});
  const unsupported = await rejected({});
  assert.equal(unsupported.data.reason, 'invalid_arguments');
  assert.match(unsupported.message, /temperature, humidity/);
  assert.deepEqual(await rejected({reference: randomUUID()}), unsupported);
  assert.deepEqual(await rejected({fields: ['satellite_precipitation']}), unsupported);
  assert.match((await rejected({fields: ['temperature', 'temperature']})).message, /distinct field/);
  assert.match((await rejected({reference: 'private-input'})).message, /UUID/);
  assert.match((await rejected({window: {...traversal.window, known_at: iso(Date.now() + hour)}})).message, /known_at.*at or before now/);
  assert.match((await rejected({window: {...traversal.window, end_at: iso(valid + 8 * 24 * hour)}})).message, /positive interval up to seven days/);
  // Direct history covers both same-label entrances. The original requested
  // point and cutoff distinguish the selected evidence without another resolver.
  const direct = await relay.tool('get_factor_history', {...traversal.window, fields: {weather: ['place', 'temperature']}});
  const weatherPage = direct.sources.weather;
  assert.equal(weatherPage.next_cursor, null);
  assert.deepEqual(weatherPage.entries.map((row: {place: {place: typeof north}; forecast: {temperature_c: number}[]}) =>
    [row.place.place.latitude, row.place.place.longitude, row.forecast[0].temperature_c]).sort(),
    [[north.latitude, north.longitude, 26], [south.latitude, south.longitude, 33]].sort());
  const sealed = relay.environment.sealPlan(ref);
  assert(sealed);
  assert.deepEqual([sealed.owner, sealed.latitude, sealed.longitude], [owner, north.latitude, north.longitude]);
  assert.equal(sealed.requestedAt, iso(plannedAt - 10));
  assert(sealed.guard());
  assert.equal(relay.environment.sealPlan(randomUUID()), undefined);
  assert.equal(relay.environment.bindingStatus(owner, sealed.binding), 'current');
  assert.equal(relay.environment.readDesignatedPlan('b'.repeat(64), sealed.binding), undefined);
  const label = 'Fixture exhibition meeting', description = 'Follow the selected northern plan';
  const withLabel = relay.environment.withPlanLabel(owner, sealed.binding, label, description);
  assert(withLabel);
  assert(!Buffer.from(withLabel, 'base64url').includes(Buffer.from(label)));
  assert.equal(relay.environment.planLabel(owner, sealed.binding), undefined);
  assert.deepEqual(relay.environment.inspectDesignatedPlan(owner, sealed.binding), {...north, requestedAt: iso(plannedAt - 10)});
  assert.deepEqual(relay.environment.planLabel(owner, withLabel), {...north, requestedAt: iso(plannedAt - 10), label, description});
  const grant = relay.authority.capture(owner, 'mobility')!;
  const file = join(directory, 'archive', 'sources', relay.authority.use(grant, (_key, generation) => generation) + '.sqlite');
  renameSync(file, file + '.offline');
  try {
    assert.equal(relay.environment.bindingStatus(owner, withLabel), 'unavailable');
    assert.equal(relay.environment.planLabel(owner, withLabel), undefined);
  } finally { renameSync(file + '.offline', file); }
  assert.equal(relay.environment.bindingStatus(owner, withLabel), 'current');
  const designated = relay.environment.readDesignatedPlan(owner, sealed.binding);
  assert(designated && designated.guard());
  assert.notEqual(designated.receiptId, ref);
  assert.equal((await relay.tool('respond_to_context', {disposition: 'silent', archive_read_ids: [designated.receiptId]})).stored_for_g2, false);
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
  assert.equal(relay.environment.planLabel(owner, withLabel), undefined);
  assert.equal(relay.environment.withPlanLabel(owner, withLabel, label, description), undefined);
  assert.equal(relay.environment.bindingStatus(owner, sealed.binding), 'retired');
  assert.equal(designated.guard(), false);
  assert.deepEqual(await follow(ref, first), unknown);
  assert((await relay.tool('respond_to_context', {disposition: 'silent', ...fresh.response_context.arguments})).data?.reason);
  await set('mobility', true);
  assert.equal(relay.environment.bindingStatus(owner, withLabel), 'retired');
  assert.equal(relay.environment.planLabel(owner, withLabel), undefined);
  assert.equal(relay.environment.readDesignatedPlan(owner, sealed.binding), undefined);
  assert.equal(relay.environment.sealPlan(ref), undefined);
  assert.deepEqual(await follow(ref, first), unknown);
  const beforeRestart = await planRef();
  const resealed = relay.environment.sealPlan(beforeRestart);
  assert(resealed);
  await relay.stop();
  relay = await open();
  assert.deepEqual(await follow(beforeRestart, first), unknown);
  assert.equal(relay.environment.bindingStatus(owner, sealed.binding), 'retired');
  const reopened = relay.environment.readDesignatedPlan(owner, resealed.binding);
  assert(reopened && reopened.guard());
  assert.deepEqual([reopened.latitude, reopened.longitude], [north.latitude, north.longitude]);
  assert.notEqual(reopened.receiptId, designated.receiptId);
  const restored = await planRef();
  assert.deepEqual(temperatures(await follow(restored, first)), [26]);
  activeOwner = 'b'.repeat(64);
  assert.equal(relay.environment.bindingStatus(owner, resealed.binding), 'unavailable');
  assert.equal(reopened.guard(), false);
  assert.deepEqual(await follow(restored, revised), unknown);
  activeOwner = owner;
  now += 6 * 60_000;
  assert.equal(relay.environment.bindingStatus(owner, resealed.binding), 'current');
  const renewed = relay.environment.readDesignatedPlan(owner, resealed.binding);
  assert(renewed && renewed.guard());
  assert.deepEqual(await follow(restored, revised), unknown);
  assert.deepEqual(temperatures(await follow(await planRef(), first)), [26]);
  now += 8 * 24 * hour;
  assert.equal(relay.environment.bindingStatus(owner, resealed.binding), 'retired');
  assert.equal(relay.environment.readDesignatedPlan(owner, resealed.binding), undefined);
  assert.equal(renewed.guard(), false);
  assert.deepEqual((await plans(['endpoints'])).entries, []);
  assert.equal(providerCalls, 0);
});

test('the saved-place reader and historical forecast traversal reproduce the exhibition comparison', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'exhibition-comparison-'));
  const token = {device: randomBytes(32).toString('hex'), mcp: randomBytes(32).toString('hex')};
  const owner = 'a'.repeat(64), foreign = 'b'.repeat(64);
  const pairedRuntime = 'c'.repeat(64);
  const availability = new G2DeliveryAvailability((subject, runtime) => subject === owner && runtime === pairedRuntime);
  const ownerStatus = (id: string) => id === owner || id === foreign ? 'authorized' as const : 'unavailable' as const;
  const hour = 3_600_000, start = Date.now() - 6 * hour, valid = start + 4 * hour;
  const iso = (value: number) => new Date(value).toISOString();
  let now = start;
  const master = randomBytes(32);
  const keys = {async create() { return {key: Buffer.from(master), wrapped: 'fixture-only'}; }, async open() { return Buffer.from(master); }};
  const archive = new ArchiveAuthority(join(directory, 'archive'), keys, {ownerStatus, now: () => now});
  const history = new EnvironmentHistory(archive, () => now);
  const store = new AssertionStore(directory, keys, {namespace: 'places', validate: validatePlace, ownerStatus, now: () => now});
  const questions = new Map<string, {owner: string; createdAt: number}>();
  const places = new PlaceAssociations(store, history, id => questions.get(id), () => now);
  const bridge = new Bridge(join(directory, 'bridge.json'), new WebhookSender(async () => { throw new Error('Unexpected webhook'); }), []);
  const server = bridgeServer(bridge, token, undefined, undefined, undefined, undefined, undefined, undefined,
    {authority: archive, environment: history}, availability, undefined, undefined, places);
  const url = await listen(server);
  t.after(async () => { await close(server); places.close(); bridge.close(); archive.close(); master.fill(0); rmSync(directory, {recursive: true, force: true}); });
  const tool = (name: string, args: unknown) => mcp(url, token.mcp, name, args);
  const lookup = (query: string) => {
    const utterance_id = randomUUID();
    questions.set(utterance_id, {owner, createdAt: now});
    return tool('get_saved_places', {query, utterance_id});
  };
  const changeGrant = async (source: 'weather' | 'mobility', enabled: boolean) =>
    archive.control(owner, (await archive.status(owner)).epoch, {action: 'set', source, enabled});
  await changeGrant('weather', true);
  await changeGrant('mobility', true);

  const north = {latitude: 10.0001, longitude: 20.0001}, south = {latitude: 10.0002, longitude: 20.0002};
  const mapReference = 'fixture-map/entrance';
  const point = (p: typeof north) => ({kind: 'point', ...p});
  function recordPlan(p: typeof north) {
    const at = ++now;
    const write = history.capture(owner, 'mobility');
    assert(write);
    mobilityArchiveRecords({context_id: randomUUID(), walking: true, terrain: false, destination: {
      ...p, source: 'verified_map_reference', reference: mapReference}}, iso(at - 20), {status: 'finished',
      requested_at: iso(at - 10), retrieved_at: iso(at), origin: {latitude: 11, longitude: 20}, limitations: [],
      walking: {status: 'available', endpoints: [], candidates: []}}, at).forEach(write);
    return at;
  }
  const northPlan = recordPlan(north), southPlan = recordPlan(south), wrongPlan = recordPlan({latitude: 71, longitude: north.longitude});
  const cutoff = ++now;
  recordFixtureForecast(history, owner, north, mapReference, 26, now, valid);
  recordFixtureForecast(history, owner, south, mapReference, 33, now, valid);
  now += hour;
  recordFixtureForecast(history, owner, north, mapReference, 31, now, valid);
  const later = now;

  async function plan(at: number) {
    const page = (await tool('get_factor_history', {start_at: iso(at), end_at: iso(at + 1), fields: {mobility: ['endpoints']}})).sources.mobility;
    assert.equal(page.entries.length, 1);
    return {kind: 'plan', plan_ref: page.entries[0].plan_ref};
  }
  async function selected(label: string) {
    const {matches} = await lookup(label);
    assert.equal(matches.length, 1);
    return {kind: 'place', place_ref: matches[0].place_ref};
  }
  const device = (body?: unknown) => fetch(url + '/api/place-associations', {method: body === undefined ? 'GET' : 'POST',
    headers: {Authorization: 'Bearer ' + token.device, 'Content-Type': 'application/json',
      'X-G2-Location-Owner': owner, 'X-G2-Paired-Runtime': pairedRuntime},
    body: body === undefined ? undefined : JSON.stringify(body)});
  type Entry = {id: string; version: string};
  type Target = Awaited<ReturnType<typeof plan | typeof selected>> | ReturnType<typeof point>;
  async function propose(label: string, description: string, target: Target, who = owner) {
    const utterance_id = randomUUID();
    questions.set(utterance_id, {owner: who, createdAt: ++now});
    return tool('propose_place_association', {utterance_id, label, description, target});
  }
  async function confirm(label: string, description: string, target: Target, mode?: {correct: Entry} | {alongside: Entry}): Promise<Entry> {
    assert.equal((await propose(label, description, target)).status, 'awaiting_owner_confirmation');
    const panel = await (await device()).json();
    assert.equal(panel.proposals.length, 1);
    const proposal = panel.proposals[0].id;
    const action = mode && 'correct' in mode ? {action: 'correct', ...mode.correct} :
      {action: 'save', ...(mode && 'alongside' in mode ? {alongside: mode.alongside.id, version: mode.alongside.version} : {})};
    const response = await device({...action, proposal, revision: panel.revision});
    assert.equal(response.status, 200);
    const {entries} = await response.json();
    const entry = entries.find((e: Entry) => !panel.entries.some((prior: Entry) => prior.id === e.id && prior.version === e.version));
    assert(entry);
    return {id: entry.id, version: entry.version};
  }
  const meeting = 'Monthly exhibition meetup', venue = 'Ticketed venue entrance', planOnly = 'Walking-only meetup';
  async function forecast(label: string, known = cutoff) {
    const place = await selected(label);
    return tool('read_related_context', {kind: 'saved_place', reference: place.place_ref, via: ['designated_destination', 'forecast_at'],
      window: {start_at: iso(valid), end_at: iso(valid + 1000), known_at: iso(known)}, fields: ['temperature']});
  }
  function editions(page: {evidence: {available_at: string; forecast: {temperature_c: number}[]}[]}) {
    return [...page.evidence].sort((a, b) => Date.parse(a.available_at) - Date.parse(b.available_at))
      .flatMap(e => e.forecast.map(sample => sample.temperature_c));
  }
  async function expectForecast(label: string, expected: number[], known = cutoff) {
    const page = await forecast(label, known);
    assert.equal(page.status, expected.length ? 'complete' : 'empty');
    assert.deepEqual(editions(page), expected);
  }
  let venueEntry = await confirm(venue, 'North entrance listed for the venue', point(north));
  const venueLink = await confirm(meeting, 'Use the entrance confirmed for the venue', await selected(venue));
  let planLink = await confirm(meeting, 'Endpoint of the selected walking plan', await plan(northPlan), {alongside: venueLink});

  await t.test('two independent paths agree', async () => {
    const match = (await lookup(meeting)).matches[0];
    assert.equal(match.grounds.length, 2);
    assert.deepEqual(match.grounds.map((g: {kind: string}) => g.kind).sort(), ['place', 'plan']);
    await expectForecast(meeting, [26]);
  });
  await t.test('corrected to the other venue entrance and plan', async () => {
    venueEntry = await confirm(venue, 'South entrance listed for the venue', point(south), {correct: venueEntry});
    planLink = await confirm(meeting, 'Revised selected walking plan', await plan(southPlan), {correct: planLink});
    await expectForecast(meeting, [33]);
  });
  await t.test('only venue and entrance are supplied', async () => {
    venueEntry = await confirm(venue, 'North entrance listed for the venue', point(north), {correct: venueEntry});
    await confirm('Venue-only meetup', 'Follow the ticketed venue', await selected(venue));
    await expectForecast('Venue-only meetup', [26]);
  });
  await t.test('only designated plan is supplied', async () => {
    await confirm(planOnly, 'The selected walking endpoint', await plan(southPlan));
    await expectForecast(planOnly, [33]);
  });
  await t.test('disagreeing confirmed origins', async () => {
    const match = (await lookup(meeting)).matches[0];
    assert.equal(match.status, 'ambiguous');
    const page = await tool('read_related_context', {kind:'saved_place', reference:match.place_ref,
      via:['designated_destination','forecast_at'], window:{start_at:iso(valid),end_at:iso(valid + 1000),known_at:iso(cutoff)},
      fields:['temperature']});
    assert.equal(page.status, 'ambiguous');
    const anchors = new Map<string, string>(match.grounds.map((g:{point_tag:string;kind:string}) => [g.point_tag, g.kind]));
    assert.equal(anchors.size, 2);
    const assigned = Object.fromEntries(page.evidence.toReversed().map((row:{applies_to_point:string; forecast:{temperature_c:number}[]}) =>
      [anchors.get(row.applies_to_point), row.forecast[0].temperature_c]));
    assert.deepEqual(assigned, {place:26, plan:33});
    const fresh = (await lookup(meeting)).matches[0];
    assert(fresh.grounds.every((g:{point_tag:string}) => !anchors.has(g.point_tag)), 'tags cannot join separate lookups');
    planLink = await confirm(meeting, 'Archived plan with a different requested point', await plan(wrongPlan), {correct: planLink});
    assert.equal((await forecast(meeting)).status, 'ambiguous', 'only one entrance having a forecast must not settle the disagreement');
  });
  await t.test('no explicit tie, two actual plans, same display label', async () => {
    await confirm('Entrance', 'Venue entrance', point(north));
    await confirm('Entrance', 'Walking endpoint', await plan(southPlan));
    const matches = await lookup('Entrance');
    assert.equal(matches.status, 'ambiguous');
    assert(matches.matches.filter((m: {grounds: {purpose: string}[]}) => m.grounds.some(g => g.purpose === 'Entrance')).length >= 2);
    assert.deepEqual((await lookup('Exhibition without a designation')).matches, []);
  });
  await t.test('same map reference from wrong coordinates', async () => {
    await confirm('Different entrance', 'Same map reference at an unforecast point', await plan(wrongPlan));
    await expectForecast('Different entrance', []);
  });
  await t.test('later forecast known now', async () => {
    planLink = await confirm(meeting, 'Returned to the selected northern plan', await plan(northPlan), {correct: planLink});
    await expectForecast(meeting, [26, 31], later);
  });
  await t.test('route access stopped, independent venue path intact', async () => {
    await changeGrant('mobility', false);
    assert.deepEqual((await lookup(meeting)).matches[0].grounds.map((g: {kind: string}) => g.kind), ['place']);
    await expectForecast(meeting, [26]);
  });
  await t.test('route access stopped, only route path supplied', async () => {
    assert.deepEqual((await lookup(planOnly)).matches, []);
  });
  await t.test('forecast consent stopped while fresh', async () => {
    await changeGrant('weather', false);
    const page = await forecast(meeting);
    assert.equal(page.status, 'unavailable');
    assert.deepEqual(page.evidence, []);
  });
  await changeGrant('weather', true);
  await changeGrant('mobility', true);
  await confirm('Time-limited meetup', 'Use this archive-backed endpoint', await plan(northPlan));
  await expectForecast('Time-limited meetup', [26]);
  await t.test('other owner and expired confirmations', async () => {
    const unauthorized = await propose('Time-limited meetup', 'Another household’s entrance', point(south), foreign);
    assert.notEqual(unauthorized.status, 'awaiting_owner_confirmation');
    assert.deepEqual((await (await device()).json()).proposals, []);
    now += 8 * 24 * hour;
    assert.deepEqual((await lookup('Time-limited meetup')).matches, []);
  });
  await t.test('forecast expired, independently known place', async () => {
    assert.equal((await lookup(meeting)).matches[0].grounds.length, 1);
    await expectForecast(meeting, []);
  });
});
