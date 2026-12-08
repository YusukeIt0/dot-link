import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Receiver-side Standard Webhooks v1 verification, written independently of
 * server/webhook.ts so tests check the wire format rather than the sender's own code.
 */
export function verifyWebhook(secret: string, body: string | Buffer, headers: Record<string, string>, now = Date.now()): unknown {
  const lower = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));
  const id = lower['webhook-id'], timestamp = lower['webhook-timestamp'], signatures = lower['webhook-signature'];
  if (!id || !timestamp || !signatures) throw new Error('Missing required headers');
  const seconds = Number(timestamp);
  if (!/^\d+$/.test(timestamp) || Math.abs(now / 1000 - seconds) > 300) throw new Error('Timestamp outside tolerance');
  if (!secret.startsWith('whsec_')) throw new Error('Unexpected secret format');
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : body;
  const expected = createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${timestamp}.${text}`).digest();
  const matched = signatures.split(' ').some(entry => {
    const [version, value] = entry.split(',', 2);
    const actual = Buffer.from(value ?? '', 'base64');
    return version === 'v1' && actual.length === expected.length && timingSafeEqual(actual, expected);
  });
  if (!matched) throw new Error('No matching signature');
  return JSON.parse(text);
}
