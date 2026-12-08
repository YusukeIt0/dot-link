import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readdir, rm, symlink } from 'node:fs/promises';
import { request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// This release contains Mac 0.5.19 (143) and the shipped Even 0.4.17 transport.
// CI checks out the complete repository. Use those implementations directly.
const release = '88a2e4224cc37a782400b6c1191703ed8e96c878';
const host = 'relay.example.ts.net', origin = 'http://127.0.0.1:53001';
async function listen(server: Server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}
async function close(server: Server) {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
}
function http(url: string, method: string, headers: Record<string,string>, body?: string) {
  return new Promise<Response>((resolve, reject) => {
    const req = request(url, {method, headers: {Host:host, Origin:origin, ...headers}}, res => {
      const parts: Buffer[] = [];
      res.on('data', part => parts.push(part)); res.on('error', reject);
      res.on('end', () => resolve(new Response(parts.length ? Buffer.concat(parts) : null, {status:res.statusCode,
        headers: {'access-control-allow-origin': String(res.headers['access-control-allow-origin'] ?? ''),
          'access-control-allow-headers': String(res.headers['access-control-allow-headers'] ?? '')}})));
    });
    req.on('error', reject); req.end(body);
  });
}

// The first 0.5.0 Beta added a history media type to the 0.4.17 wire format.
function shippedBetaAccept(path: string) {
  const history = 'application/json, application/vnd.dotlink.chat-handoff+json, application/vnd.dotlink.conversation-history+json';
  if (path === '/api/updates') return history + ', application/vnd.dotlink.routing-details+json;version=0.5.0-beta';
  if (path === '/api/utterances') return history + ', application/vnd.dotlink.terminal-send-failure+json';
  return history;
}

test('existing pairings can send a question, receive its reply and reopen it in either update order', async t => {
  const root = await mkdtemp(join(tmpdir(), 'even-update-order-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const previous = join(root, 'released');
  await mkdir(previous);
  const archive = join(root, 'released.tar');
  execFileSync('git', ['archive', '-o', archive, release, 'src', 'server', 'localization', 'package.json']);
  execFileSync('tar', ['-xf', archive, '-C', previous]);
  // Share the current packages. The released code also imports standardwebhooks,
  // which Dot Link no longer ships (#581); a byte-compatible stand-in replaces it.
  const modules = join(previous, 'node_modules');
  await mkdir(modules);
  for (const entry of await readdir(resolve('node_modules'))) await symlink(resolve('node_modules', entry), join(modules, entry));
  await symlink(resolve('tests/fixtures/released-standardwebhooks'), join(modules, 'standardwebhooks'));
  const current = resolve('.');
  const load = (root: string, file: string) => import(pathToFileURL(join(root,file)).href);
  const [{Bridge:ReleasedBridge},{PairingAuthority:ReleasedPairing},{RelaySettings:ReleasedSettings}] = await Promise.all([
    load(previous,'server/bridge.ts'),load(previous,'server/pairing-authority.ts'),load(previous,'src/relay-connection.ts')]);
  for (const [name, phone, mac, beta] of [
    ['updated Even with Mac 0.5.19 build 143', current, previous, false],
    ['Even 0.4.17 with updated Mac', previous, current, false],
    ['shipped Even 0.5.0 Beta wire format with updated Mac', previous, current, true],
    ['updated Even with updated Mac', current, current, false],
  ] as const) await t.test(name, async t => {
    const [{RelaySession}, {RelaySettings}, {ConversationState}, {Bridge}, {WebhookSender}, {bridgeServer}, {deviceServer}, {PairingAuthority}] = await Promise.all([
      load(phone,'src/relay-session.ts'), load(phone,'src/relay-connection.ts'), load(phone,'src/conversation-state.ts'), load(mac,'server/bridge.ts'), load(mac,'server/webhook.ts'),
      load(mac,'server/http.ts'), load(mac,'server/device.ts'), load(mac,'server/pairing-authority.ts')]);
    const dir = await mkdtemp(join(root, 'pair-'));
    const tokens = {mcp:randomUUID(),device:randomBytes(32).toString('base64url')};
    const callback = new WebhookSender(async (_url: string, body: string) => {
      const event = JSON.parse(body);
      return event.type === 'verification' ? {status:200,body:JSON.stringify({challenge:event.challenge})} : {status:202,body:'{}'};
    });
    const relayState = join(dir,'state.json'), pairState = join(dir,'authority');
    const originalPairing = new ReleasedPairing(pairState);
    const saved = originalPairing.exchange(originalPairing.issue('https://'+host,origin).code, origin);
    assert(saved?.resumeToken);
    const storage = new Map<string,string>();
    const local = () => ({getItem:(key:string)=>storage.get(key) ?? null,setItem:(key:string,value:string)=>storage.set(key,value),removeItem:(key:string)=>storage.delete(key)});
    new ReleasedSettings(local).save({...saved,origin:'https://'+host,appOrigin:origin});
    const before = new ReleasedBridge(relayState,callback,['example.test']);
    await before.subscribe({name:'utterance.created',arguments:{session_id:'personal-g2'},
      delivery:{mode:'webhook',url:'https://example.test/events',secret:'whsec_'+randomBytes(32).toString('base64')}});
    const retained = randomUUID(), oldReply = 'The earlier reply is still here.';
    await before.submit({id:retained,text:'An earlier question'},originalPairing.subject(saved.token,origin));
    await before.reply({utterance_id:retained,text:oldReply});
    before.close();
    const bridge = new Bridge(relayState,callback,['example.test']);
    const upstream = bridgeServer(bridge,tokens);
    const bridgeURL = await listen(upstream);
    const pairing = new PairingAuthority(pairState);
    const gateway = deviceServer({token:tokens.device, origin:'https://'+host, pairing, directory:dir, bridgeURL, transcribe:async()=>''});
    const base = await listen(gateway);
    t.after(async () => { await close(gateway); await close(upstream); bridge.close(); });
    const transport = async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      assert.notEqual(path,'/api/pair', 'updating must reuse the existing pairing');
      const headers = new Headers(init.headers);
      if (beta && ['/api/utterances','/api/messages','/api/updates'].includes(path)) headers.set('Accept', shippedBetaAccept(path));
      const method = init.method ?? 'GET';
      const accept = headers.get('accept') ?? '';
      const requested = headers.has('authorization') ? ['authorization'] : [];
      if (headers.has('content-type')) requested.push('content-type');
      if (headers.has('x-g2-revision')) requested.push('x-g2-revision');
      if (Buffer.byteLength(accept) > 128) requested.push('accept');
      const check = await http(base+path,'OPTIONS',{'Access-Control-Request-Method':method,'Access-Control-Request-Headers':requested.join(',')});
      assert.equal(check.status,204,path);
      assert.equal(check.headers.get('access-control-allow-origin'),origin);
      const allowed = check.headers.get('access-control-allow-headers')!.toLowerCase().split(/,\s*/);
      assert(requested.every(item => allowed.includes(item)));
      return http(base+path,method,Object.fromEntries(headers),init.body as string | undefined);
    };
    const settings = new RelaySettings(local);
    settings.connectNative({getLocalStorage:async (key:string)=>storage.get(key) ?? '',setLocalStorage:async(key:string,value:string)=>{storage.set(key,value); return true;}});
    const session = new RelaySession({settings,legacyToken:'',appOrigin:origin,fetch:transport,
      appVersion:phone===current ? '0.5.1 Beta' : beta ? '0.5.0 Beta' : '0.4.17', rejected:()=>assert.fail('valid pairing rejected'),
      persistenceFailed:()=>assert.fail('paired session was not retained')});
    t.after(() => session.stop());
    const signal = new AbortController().signal;
    const initial = await session.updates(undefined,signal);
    assert.equal(initial.status.subscribed,true);
    assert.equal(initial.messages.find((row:{id:string})=>row.id===retained)?.reply,oldReply);
    const id = randomUUID(), text = 'Which room is ready?', reply = 'The study is ready.';
    const submitted = await session.request('/api/utterances','POST',JSON.stringify({id,text}));
    assert.equal(submitted.status,200);
    assert.equal((await submitted.json()).id,id);
    assert.equal(bridge.pending().utterances[0].text,text);
    await bridge.reply({utterance_id:id,text:reply});
    const updated = await session.updates(initial.revision,signal);
    const view = new ConversationState();
    view.receive(initial.messages,true,()=>true);
    assert.equal(view.receive(updated.messages,false,()=>true).announcements[0].reply,reply);
    const history = await session.request('/api/messages');
    assert.equal(history.status,200);
    const reopened = new ConversationState();
    assert.deepEqual(reopened.receive(await history.json(),true,()=>true).announcements,[]);
    assert.equal(reopened.find(retained)?.reply,oldReply);
    reopened.present(id);
    assert.equal(reopened.visible?.id,id);
    assert.equal(reopened.visible?.reply,reply);
  });
});
