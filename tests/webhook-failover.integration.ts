import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Webhook } from 'standardwebhooks';
import { Bridge } from '../server/bridge.ts';
import { safePost, WebhookSender } from '../server/webhook.ts';

test('a signed conversation reaches an IPv4-only receiver after an IPv6 connection fails', {timeout: 15_000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dot-webhook-tls-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const host = 'callback.example.test';
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=' + host,
    '-addext', 'subjectAltName=DNS:' + host, '-keyout', 'key.pem', '-out', 'cert.pem'], {cwd: dir, stdio: 'ignore'});
  const cert = readFileSync(join(dir, 'cert.pem'));
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const verifier = new Webhook(secret);
  const input = {id: randomUUID(), text: 'One question'};
  const posts: string[] = [];
  let answerReceived!: () => void, receiverFailed!: (error: unknown) => void;
  const answered = new Promise<void>((resolve, reject) => { answerReceived = resolve; receiverFailed = reject; });
  const server = createServer({key: readFileSync(join(dir, 'key.pem')), cert}, async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/events');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const headers = Object.fromEntries(Object.entries(req.headersDistinct).map(([k, v]) => [k, v!.join(',')]));
      const event = verifier.verify(Buffer.concat(chunks), headers) as {type?: string; challenge?: string; name?: string; data?: {utterance_id: string}};
      posts.push(headers['webhook-id']);
      if (event.type === 'verification') {
        res.end(JSON.stringify({challenge: event.challenge}));
        return;
      }
      assert.equal(event.name, 'utterance.created');
      assert.equal(event.data?.utterance_id, input.id);
      res.writeHead(202).end();
      const [question] = bridge.pending().utterances;
      assert.equal(question.utterance_id, input.id);
      await bridge.reply({utterance_id: question.utterance_id, text: 'One answer'});
      answerReceived();
    } catch (error) {
      if (!res.headersSent) res.writeHead(500).end();
      receiverFailed(error);
    }
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const port = address.port;

  const publicAddresses = [{family: 6, address: '2606:4700:4700::1111'}, {family: 4, address: '1.1.1.1'}];
  const connections: string[][] = [];
  const post = safePost([host], {
    lookup: async () => publicAddresses,
    request(target, options, receive) {
      // Translate only the test's vetted candidates into their loopback equivalents.
      // Real Node TCP selection, TLS hostname/certificate checks, and HTTP stay active.
      const req = request(target, {...options, ca: cert, port, lookup(name, opts, done) {
        options.lookup!(name, opts, (error, candidates) => {
          assert.ifError(error);
          assert.deepEqual(candidates, publicAddresses);
          done(null, [{family: 6, address: '::1'}, {family: 4, address: '127.0.0.1'}]);
        });
      }}, receive);
      req.once('socket', socket => socket.once('secureConnect', () => {
        connections.push(socket.autoSelectFamilyAttemptedAddresses);
      }));
      return req;
    },
  });
  const bridge = new Bridge(join(dir, 'bridge.json'), new WebhookSender(post), [host]);
  t.after(() => bridge.close());
  await Promise.all([answered, (async () => {
    await bridge.subscribe({name: 'utterance.created', arguments: {session_id: 'personal-g2'},
      delivery: {mode: 'webhook', url: 'https://' + host + '/events', secret}});
    assert.equal((await bridge.submit(input)).status, 'accepted');
    await bridge.submit(input);
  })()]);
  assert.equal(posts.length, 2);
  assert.match(posts[0], /^verify_/);
  assert.equal(posts[1], 'evt_' + input.id);
  assert.deepEqual(connections, Array(2).fill(['::1:' + port, '127.0.0.1:' + port]));
  assert.deepEqual(bridge.pending().utterances, []);
  assert.equal(bridge.history()[0].reply, 'One answer');
});
