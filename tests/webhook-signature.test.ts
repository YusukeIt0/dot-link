import test from 'node:test';
import assert from 'node:assert/strict';
import { signWebhook } from '../server/webhook.ts';
import { verifyWebhook } from './webhook-verifier.ts';
import { Webhook as ReleasedStandIn } from './fixtures/released-standardwebhooks/index.js';

// Expected values were produced by the standardwebhooks package (1.3.0 and 1.4.1
// agree), which Dot Link used before signing with node:crypto. The first is the
// Standard Webhooks specification's example.
const vectors = [
  ['whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}',
    'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE='],
  ['whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=', 'msg_1', 1765000000, '{"a":"日本語","b":1}',
    'v1,DqHKEuxF3wk5rcRGz/s/nb27thloMP3cypaPUoToOaw='],
] as const;

test('webhook signatures match the Standard Webhooks v1 format byte for byte', () => {
  for (const [secret, id, seconds, body, expected] of vectors) {
    assert.equal(signWebhook(secret, id, new Date(seconds * 1000 + 999), body), expected);
    assert.equal(new ReleasedStandIn(secret).sign(id, new Date(seconds * 1000 + 999), body), expected, 'compatibility-test stand-in');
    const headers = { 'webhook-id': id, 'webhook-timestamp': String(seconds), 'webhook-signature': expected };
    assert.deepEqual(verifyWebhook(secret, body, headers, seconds * 1000), JSON.parse(body));
  }
});

test('the test verifier rejects altered bodies, other keys and stale timestamps', () => {
  const [secret, id, seconds, body, signature] = vectors[1];
  const headers = { 'webhook-id': id, 'webhook-timestamp': String(seconds), 'webhook-signature': signature };
  assert.throws(() => verifyWebhook(secret, body.replace('1', '2'), headers, seconds * 1000), /No matching/);
  assert.throws(() => verifyWebhook(vectors[0][0], body, headers, seconds * 1000), /No matching/);
  assert.throws(() => verifyWebhook(secret, body, headers, (seconds + 301) * 1000), /tolerance/);
  assert.throws(() => signWebhook('whsec_short', id, new Date(), body), /Invalid signing secret/);
});
