import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { callbackUrl, CallbackDestinationError, CallbackNotSentError, safePost, WebhookSender } from '../server/webhook.ts';

const hostname = 'callback.example';
const url = 'https://' + hostname + '/events';
const ipv4 = {family: 4, address: '1.1.1.1'};
const ipv6 = {family: 6, address: '2606:4700:4700::1111'};
const errorWith = code => Object.assign(new Error('transport failed'), {code});

function transport(addresses, connect, dnsError) {
  const requests = [], writes = [];
  let resolutions = 0;
  const post = safePost([hostname], {
    async lookup(host, options) {
      resolutions++;
      assert.equal(host, hostname);
      assert.equal(options.all, true);
      if (dnsError) throw dnsError;
      return addresses;
    },
    request(target, options, receive) {
      assert.equal(target.href, url);
      const req = new EventEmitter(), socket = new EventEmitter();
      req.end = body => writes.push(body);
      requests.push(options);
      queueMicrotask(() => {
        req.emit('socket', socket);
        connect({req, socket, receive});
      });
      return req;
    },
  });
  return {post: () => post(url, 'signed event', {}), requests, writes, resolutions: () => resolutions};
}

for (const addresses of [[ipv6, ipv4], [ipv4, ipv6], [ipv6], [ipv4]]) {
  test('passes the whole pinned address set to Node and writes once for ' + addresses.map(a => a.family), async () => {
    const path = transport(addresses, ({socket, receive}) => {
      assert.deepEqual(path.writes, []);
      socket.emit('secureConnect');
      const response = Object.assign(new EventEmitter(), {statusCode: 202});
      receive(response);
      response.emit('end');
    });
    assert.deepEqual(await path.post(), {status: 202, body: ''});
    assert.equal(path.resolutions(), 1);
    assert.equal(path.requests.length, 1);
    assert.deepEqual(path.writes, ['signed event']);
    const [options] = path.requests;
    assert.equal(options.autoSelectFamily, true);
    assert.equal(options.autoSelectFamilyAttemptTimeout, 250);
    assert.equal(options.rejectUnauthorized, true);
    options.lookup(hostname, {all: true}, (error, pinned) => {
      assert.equal(error, null);
      assert.deepEqual(pinned, addresses);
    });
    assert.equal(path.resolutions(), 1);
  });
}

test('rejects empty and partly disallowed DNS answers before every send attempt', async () => {
  for (const addresses of [[], [ipv6, {family: 4, address: '127.0.0.1'}]]) {
    const path = transport(addresses);
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(path.post(), error => error instanceof CallbackNotSentError &&
        error.cause.message === 'Callback DNS has no exclusively public address set');
    }
    assert.equal(path.resolutions(), 2);
    assert.equal(path.requests.length, 0);
  }
});

test('a disallowed stored URL is an unsent delivery while subscription validation reports the configuration error', async () => {
  assert.throws(() => callbackUrl(url, []), CallbackDestinationError);
  const post = safePost([], {lookup: assert.fail, request: assert.fail});
  await assert.rejects(post(url, 'signed event', {}), error =>
    error instanceof CallbackNotSentError && error.cause instanceof CallbackDestinationError);
});

test('payload and signing failures precede the POST; a failed POST retains its own outcome', async () => {
  const destination = {id: 'test-subscription', url, secret: 'whsec_' + Buffer.alloc(32, 1).toString('base64')};
  let posts = 0;
  const transportFailure = new Error('HTTP acknowledgement unavailable');
  const sender = new WebhookSender(async () => { posts++; throw transportFailure; });
  for (const [target, payload] of [[{...destination, secret: 'invalid'}, {}], [destination, 1n], [destination, 'x'.repeat(262_144)]]) {
    await assert.rejects(sender.send(target, 'test-event', payload), CallbackNotSentError);
  }
  assert.equal(posts, 0);
  await assert.rejects(sender.send(destination, 'test-event', {}), error => error === transportFailure);
  assert.equal(posts, 1);
});

test('DNS and connection errors before TLS can report an unsent event', async () => {
  const dns = transport([], undefined, errorWith('EAI_AGAIN'));
  await assert.rejects(dns.post(), CallbackNotSentError);
  assert.equal(dns.requests.length, 0);
  const tcp = transport([ipv4], ({req}) => req.emit('error', errorWith('ETIMEDOUT')));
  await assert.rejects(tcp.post(), CallbackNotSentError);
  assert.deepEqual(tcp.writes, []);
});

test('a DNS lookup completing after the overall deadline never starts the POST', async t => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 10_000);
    return timeout.signal;
  });
  let finishLookup;
  let requests = 0;
  const post = safePost([hostname], {
    lookup: () => new Promise(resolve => { finishLookup = resolve; }),
    request: () => { requests++; },
  });
  const result = post(url, 'signed event', {});
  timeout.abort();
  await assert.rejects(result, CallbackNotSentError);
  finishLookup([ipv4]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 0);
});

test('a TLS trust failure preserves the policy failure', async () => {
  const failure = errorWith('CERT_HAS_EXPIRED');
  const path = transport([ipv4], ({req}) => req.emit('error', failure));
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(path.post(), error => error instanceof CallbackNotSentError && error.cause === failure);
  }
  assert.ok(path.requests.every(options => options.rejectUnauthorized));
  assert.deepEqual(path.writes, []);
});

test('an error once the body may have been sent remains ambiguous', async () => {
  const failure = errorWith('ECONNRESET');
  const path = transport([ipv4, ipv6], ({req, socket}) => {
    socket.emit('secureConnect');
    req.emit('error', failure);
  });
  await assert.rejects(path.post(), error => error === failure);
  assert.deepEqual(path.writes, ['signed event']);
  assert.equal(path.requests.length, 1);
});
