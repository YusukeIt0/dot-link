import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Bridge } from '../server/bridge.ts';
import { deviceServer } from '../server/device.ts';
import { bridgeServer } from '../server/http.ts';
import { PairingAuthority } from '../server/pairing-authority.ts';
import { SwitchBotContext } from '../server/switchbot/context.ts';
import { SwitchBotProvider } from '../server/switchbot/provider.ts';
import { WebhookSender } from '../server/webhook.ts';
import { SwitchBotSharing } from '../src/switchbot-sharing.ts';

test('paired companion controls SwitchBot reads and commands on the existing MCP connection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'switchbot-paired-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const device = randomBytes(32).toString('hex'), mcp = randomBytes(32).toString('hex');
  const origin = 'https://device.test';
  const pairing = new PairingAuthority(join(dir, 'pairs'));
  const session = pairing.exchange(pairing.issue('https://relay.example.ts.net', origin).code, origin)!;
  const generation = randomUUID();
  const activity: string[] = [];
  const bridge = new Bridge(join(dir, 'messages.json'), new WebhookSender(async () => ({status: 200, body: '{}'})), []);
  const home = new SwitchBotContext(join(dir, 'home.json'), {
    ownerAuthorized: owner => pairing.authorizedSubject(owner), generation: () => generation,
    credentials: async () => ({token: 'example', secret: 'example', generation}),
    provider: keys => new SwitchBotProvider(keys, async (input, init) => {
      const path = new URL(String(input)).pathname;
      activity.push(init!.method + ' ' + path);
      const body = path.endsWith('/status') ? {temperature: 24, humidity: 55} :
        path.endsWith('/commands') ? {} : {deviceList: [
          {deviceId: 'meter-1', deviceName: 'Hall', deviceType: 'Meter'},
          {deviceId: 'blind-1', deviceName: 'Study', deviceType: 'Curtain'},
        ], infraredRemoteList: []};
      return Response.json({statusCode: 100, body});
    }),
  });
  async function listen(server: Server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));});
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  }
  const relay = await listen(bridgeServer(bridge, {device, mcp}, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, home));
  const gateway = await listen(deviceServer({token: device, origin, pairing, directory: dir, bridgeURL: relay, transcribe: async () => ''}));
  const phone = (path: string, body?: unknown, token = session.token): Promise<{code: number; json: any}> =>
    new Promise((resolve, reject) => {
      const req = request(gateway + path, {method: body ? 'POST' : 'GET',
        headers: {Host: 'device.test', Origin: origin, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json'}},
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => resolve({code: res.statusCode!, json: JSON.parse(Buffer.concat(chunks).toString())}));
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
  const tool = async (name: string, args: unknown) => {
    const response = await fetch(relay + '/mcp', {method: 'POST', headers: {Authorization: 'Bearer ' + mcp},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}})});
    const rpc = await response.json();
    return rpc.error ?? rpc.result.structuredContent;
  };
  const setting = new SwitchBotSharing({target: () => origin, changed() {}, api: async body => {
    const result = await phone('/api/switchbot', body);
    assert.equal(result.code, 200);
    return result.json;
  }});
  setting.receive((await phone('/api/status')).json);
  assert.equal((await phone('/api/switchbot', {}, device)).code, 403);
  assert.equal((await tool('get_switchbot_context', {})).data.reason, 'switchbot_access_changed');
  assert.equal(activity.length, 0);

  const legacy = await phone('/api/switchbot', {
    protocol: 1, epoch: (await phone('/api/status')).json.switchbotEpoch, enabled: true, operations: false,
  });
  assert.equal(legacy.code, 200);
  assert.equal(legacy.json.switchbotEnabled, false);
  assert.equal(legacy.json.switchbotOperations, false);
  assert.equal((await tool('get_switchbot_context', {})).data.reason, 'switchbot_access_changed');
  assert.equal(activity.length, 0);

  setting.receive(legacy.json);
  await setting.set(true);
  const list = await tool('get_switchbot_context', {});
  const observation = await tool('get_switchbot_context', {device_ref: list.devices[0].device_ref});
  assert.deepEqual(observation.state, {temperature: 24, humidity: 55});
  assert.equal(list.operations_enabled, true);
  assert.equal(activity.some(line => line.startsWith('POST')), false);
  const decision = await tool('respond_to_context', {...observation.response_context.arguments, disposition: 'silent'});
  assert.equal(decision.disposition, 'silent');

  const command = {device_ref: list.devices[1].device_ref, command: 'turnOn'};
  assert.equal((await tool('operate_switchbot_device', command)).physical_execution, 'unverified');
  assert.equal((await tool('operate_switchbot_device', command)).status, 'accepted');
  assert.deepEqual(activity.filter(line => line.startsWith('POST')), ['POST /v1.1/devices/blind-1/commands']);

  await setting.set(false);
  const calls = activity.length;
  assert.equal((await tool('get_switchbot_context', {})).data.reason, 'switchbot_access_changed');
  assert.equal((await tool('operate_switchbot_device', command)).data.reason, 'switchbot_access_changed');
  assert.equal(activity.length, calls);
});
