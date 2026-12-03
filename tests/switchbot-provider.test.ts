import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { SwitchBotProvider, SwitchBotProviderError } from '../server/switchbot/provider.ts';

const key = {token: 'test-only-token', secret: 'test-only-secret'};
const endpoint = 'https://api.switch-bot.com/v1.1/devices';
function reply(body: unknown, code = 100) { return Response.json({statusCode: code, body}); }
function inventory() {
  return reply({
    deviceList: [
      {deviceId: 'm1', deviceName: 'Study', deviceType: 'MeterPlus'},
      {deviceId: 'b1', deviceName: 'Reading light', deviceType: 'Color Bulb'},
      {deviceId: 'c1', deviceName: 'Window', deviceType: 'Curtain3'},
      {deviceId: 'f1', deviceName: 'Unknown model', deviceType: 'Future Color Bulb'},
      {deviceId: 's1', deviceName: 'Safe', deviceType: 'Smart Lock', keyList: [{password: 'redact'}]},
      {deviceId: 'b2', deviceName: 'Guest light', deviceType: 'Color Bulb', enableCloudService: false},
    ],
    infraredRemoteList: [
      {deviceId: 'r1', deviceName: 'Climate', remoteType: 'Air Conditioner'},
      {deviceId: 'r2', deviceName: 'Other', remoteType: 'Others'},
      {deviceId: 'r3', deviceName: 'Other bulb', remoteType: 'Color Bulb'},
    ],
  });
}

test('discovers documented capabilities for actual inventory types with exact physical and IR matching', async () => {
  const api = new SwitchBotProvider(key, async () => inventory());
  const [meter, bulb, curtain, future, lock, disabled, remote, custom, misleading] = await api.list();
  assert.equal(meter.readable, true);
  assert.deepEqual(meter.operations, []);
  assert.ok(bulb.operations.some(op => op.command === 'setBrightness' && op.parameter === '1..100'));
  assert.ok(curtain.operations.some(op => op.command === 'setPosition'));
  assert.ok(lock.readable);
  assert.deepEqual(lock.operations, []);
  assert.equal(remote.readable, false);
  assert.ok(remote.operations.some(op => op.command === 'setAll'));
  for (const device of [future, disabled, custom, misleading]) {
    assert.equal(device.readable, false);
    assert.deepEqual(device.operations, []);
  }
  assert.equal(JSON.stringify(lock).includes('redact'), false);
});

test('signs each live request including commands and shares only model-appropriate scalar observations', async () => {
  const nonces = new Set<string>();
  const requests: {url: string; method: string | undefined; body?: unknown}[] = [];
  const api = new SwitchBotProvider(key, async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    assert.equal(headers.get('authorization'), key.token);
    assert.match(headers.get('t')!, /^\d{13}$/);
    const nonce = headers.get('nonce')!;
    assert.ok(nonce && !nonces.has(nonce));
    nonces.add(nonce);
    assert.equal(headers.get('sign'), createHmac('sha256', key.secret).update(key.token + headers.get('t') + nonce).digest('base64'));
    requests.push({url, method: init?.method, body: init?.body && JSON.parse(String(init.body))});
    if (url === endpoint) return inventory();
    if (url.endsWith('/status')) return reply({deviceId: 'm1', temperature: 23.1, humidity: 45, keyList: ['redact'], hubDeviceId: 'private', imageUrl: 'private', brightness: 5});
    return reply({commandId:'private'});
  });
  const [meter, bulb, curtain, , , , remote] = await api.list();
  assert.deepEqual(await api.status(meter), {temperature: 23.1, humidity: 45});
  await api.command(bulb, 'setBrightness', '50');
  await api.command(curtain, 'setPosition', '0,ff,30');
  await api.command(remote, 'setAll', '26,2,1,on');
  assert.equal(requests[2].url, endpoint + '/b1/commands');
  assert.equal(requests[2].method, 'POST');
  assert.deepEqual(requests[2].body, {commandType: 'command', command: 'setBrightness', parameter: '50'});
  assert.equal(requests[4].url, endpoint + '/r1/commands');
  await assert.rejects(api.command(meter,'turnOn'), /SWITCHBOT_UNSUPPORTED/);
  await assert.rejects(api.status(remote), /SWITCHBOT_UNSUPPORTED/);
  await assert.rejects(api.command(bulb,'toString'), /SWITCHBOT_UNSUPPORTED/);
  for (const input of ['0','101','1e2','50,0']) await assert.rejects(api.command(bulb,'setBrightness',input), /SWITCHBOT_INVALID_PARAMETER/);
  await assert.rejects(api.command(curtain, 'setPosition', '0,ff,101'), /SWITCHBOT_INVALID_PARAMETER/);
  await assert.rejects(api.command(remote, 'setAll', '26,2,1,sometimes'), /SWITCHBOT_INVALID_PARAMETER/);
  assert.equal(requests.length, 5);
});

test('avoids ambiguous targets and ignores malformed ids', async () => {
  const physical = (id: string) => ({deviceId:id,deviceType:'Plug'});
  const provider = new SwitchBotProvider(key, async () => reply({
    deviceList: [physical('same'),physical('../secret'),physical('solo')],
    infraredRemoteList: [{deviceId:'same',remoteType:'TV'}],
  }));
  assert.deepEqual((await provider.list()).map(d => d.id), ['solo']);
});

test('publishes mode requirements and sends only Bot commands compatible with fresh status', async () => {
  let mode: string | undefined = 'switchMode';
  const posted: string[] = [];
  const api = new SwitchBotProvider(key, async (input, init) => {
    if (String(input) === endpoint) return reply({
      deviceList: [{deviceId: 'actuator', deviceName: 'Table lamp', deviceType: 'Bot'}], infraredRemoteList: [],
    });
    if (String(input).endsWith('/status')) return reply({deviceMode: mode, power: 'off'});
    posted.push(JSON.parse(String(init?.body)).command);
    return reply({});
  });
  const [bot] = await api.list();
  assert.deepEqual(Object.fromEntries(bot.operations.map(op => [op.command, op.required_device_mode])),
    {press: 'pressMode', turnOff: 'switchMode', turnOn: 'switchMode'});
  assert.match(bot.statusNote!, /attached appliance/i);
  assert.deepEqual(await api.status(bot), {deviceMode: 'switchMode', power: 'off'});
  await api.command(bot, 'turnOn');
  await api.command(bot, 'turnOff');
  await assert.rejects(api.command(bot, 'press'), /SWITCHBOT_MODE_UNSUPPORTED/);
  mode = 'pressMode';
  assert.deepEqual(await api.status(bot), {deviceMode: 'pressMode'});
  await api.command(bot, 'press');
  await assert.rejects(api.command(bot, 'turnOn'), /SWITCHBOT_MODE_UNSUPPORTED/);
  await assert.rejects(api.command(bot, 'turnOff'), /SWITCHBOT_MODE_UNSUPPORTED/);
  for (mode of ['customizeMode', 'futureMode', undefined]) {
    assert.equal((await api.status(bot)).power, undefined);
    for (const op of bot.operations) await assert.rejects(api.command(bot, op.command), /SWITCHBOT_MODE_UNSUPPORTED/);
  }
  assert.deepEqual(posted, ['turnOn', 'turnOff', 'press']);
});

test('enforces the official CLI temperature range before sending infrared AC commands', async () => {
  const posted: string[] = [];
  const provider = new SwitchBotProvider(key, async (url, init) => {
    if (String(url) === endpoint) return inventory();
    posted.push(JSON.parse(String(init?.body)).parameter);
    return reply({});
  });
  const remote = (await provider.list()).find(d => d.type === 'Air Conditioner')!;
  assert.match(remote.operations.find(op => op.command === 'setAll')!.parameter, /16\.\.30/);
  for (const temp of ['15','31','99','016','16.5']) {
    await assert.rejects(provider.command(remote, 'setAll', temp + ',2,1,on'), /SWITCHBOT_INVALID_PARAMETER/);
  }
  await provider.command(remote, 'setAll', '16,2,1,on');
  await provider.command(remote, 'setAll', '30,5,4,off');
  assert.deepEqual(posted, ['16,2,1,on','30,5,4,off']);
});

test('classifies provider failures without leaking bodies, headers or retrying writes', async () => {
  let requests = 0;
  let response: () => Response = inventory;
  const api = new SwitchBotProvider(key, async () => { requests++; return response(); });
  const [, bulb] = await api.list();
  for (const [status, code, expected] of [
    [200,161,'SWITCHBOT_OFFLINE'], [200,171,'SWITCHBOT_HUB_OFFLINE'], [200,160,'SWITCHBOT_UNSUPPORTED'], [200,152,'SWITCHBOT_DEVICE_NOT_FOUND'],
    [401,0,'SWITCHBOT_ACCESS_OR_QUOTA'], [429,0,'SWITCHBOT_RATE_LIMITED'], [500,0,'SWITCHBOT_COMMAND_UNCERTAIN'],
  ] as const) {
    response = () => Response.json({statusCode: code, message:'private details'}, {status});
    await assert.rejects(api.command(bulb,'turnOff'), (e: unknown) => e instanceof SwitchBotProviderError && e.message === expected);
  }
  response = () => { throw new Error('private transport exception'); };
  await assert.rejects(api.command(bulb,'turnOff'), /SWITCHBOT_COMMAND_UNCERTAIN/);
  response = () => new Response('unexpected');
  await assert.rejects(api.command(bulb,'turnOff'), /SWITCHBOT_COMMAND_UNCERTAIN/);
  assert.equal(requests, 10);
});

test('structured device-specific parameters reach the provider as validated objects', async () => {
  const expected = {mode: 1, fanGear: 2};
  let posted = 0;
  const api = new SwitchBotProvider(key, async (url, init) => {
    if (String(url) === endpoint) return reply({
      deviceList: [{deviceId:'p1',deviceType:'Air Purifier VOC'}], infraredRemoteList: [],
    });
    assert.deepEqual(JSON.parse(String(init?.body)).parameter, expected);
    posted++;
    return reply({});
  });
  const [p] = await api.list();
  await api.command(p,'setMode',JSON.stringify(expected));
  for (const value of ['{"mode":2,"fanGear":2}','{"mode":1,"fanGear":9}','{"mode":1,"extra":"field"}','garbage']) {
    await assert.rejects(api.command(p,'setMode',value), /SWITCHBOT_INVALID_PARAMETER/);
  }
  assert.equal(posted, 1);
});

test('readback refuses wrong device identity, offline data and oversized responses', async () => {
  let get = inventory;
  const api = new SwitchBotProvider(key, async () => get());
  const [meter] = await api.list();
  get = () => reply({deviceId:'other', temperature:20});
  await assert.rejects(api.status(meter), /SWITCHBOT_INVALID_RESPONSE/);
  get = () => reply({onlineStatus:'offline',temperature:20});
  await assert.rejects(api.status(meter), /SWITCHBOT_OFFLINE/);
  get = () => reply({temperature:'x'.repeat(1024 * 1024)});
  await assert.rejects(api.status(meter), /SWITCHBOT_INVALID_RESPONSE/);
});
