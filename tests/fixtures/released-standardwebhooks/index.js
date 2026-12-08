// Test-only stand-in for the standardwebhooks package, which Dot Link no longer
// depends on (#581). Released code exercised by compatibility tests imports it and
// only calls `new Webhook(secret).sign(id, date, body)`. This produces the same
// Standard Webhooks v1 bytes; tests/webhook-signature.test.ts pins the vectors.
import { createHmac } from 'node:crypto';

export class Webhook {
  #key;
  constructor(secret) {
    this.#key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
  }
  sign(id, at, body) {
    return 'v1,' + createHmac('sha256', this.#key).update(`${id}.${Math.floor(at.getTime() / 1000)}.${body}`).digest('base64');
  }
}
