import { createHash } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { caseSignals, type CheckDetails } from './g2-availability.ts';
import type { DeliveryAvailability } from '../src/g2-availability.ts';

const limit = 32;
const lifetime = 48 * 60 * 60 * 1000;
const time = z.number().int().nonnegative().max(8.64e15);
const version = z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}(?: Beta)?$/);
const decision = z.object({
  at: time, destination: z.enum(['g2', 'owner_chat']), state: z.enum(['available', 'unavailable', 'unknown']),
  reason: z.enum(['outside_case', 'in_case', 'reported_available', 'reported_unavailable', 'deadline', 'no_unique_peer', 'relay_closed', 'reading_changed']),
  source: z.enum(['companion', 'stale_answer', 'unanswered', 'no_challenge']),
  waitMs: time, rechecks: time, answerAgeMs: time.optional(),
  lastPollAt: time.optional(), interruptedAt: time.optional(), resumedAt: time.optional(), nextPollAt: time.optional(),
  signals: caseSignals.optional(),
  evenVersion: version.optional(), macVersion: z.string().regex(/^\d{1,6}\.\d{1,6}\.\d{1,6}(?: Beta)?(?: \(\d{1,10}\))?$/).optional(),
}).strict();
export type RoutingDecision = z.infer<typeof decision>;
const entry = z.object({scope: z.string().regex(/^[a-f0-9]{64}$/).nullable(), decision}).strict();
type Entry = z.infer<typeof entry>;
// Damage to an optional diagnostic reference must not invalidate a saved reply.
export const routingFingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/).optional().catch(undefined);
type Contact = {at: number; evenVersion?: string; interruptedAt?: number; resumedAt?: number};

// This digest only separates paired readers. It never appears in the companion view.
function scopeOf(owner: string) { return createHash('sha256').update('routing-diagnostics\0').update(owner).digest('hex'); }
function fingerprint(row: Entry) {
  // Later polls and newly added diagnostic fields cannot change this reference.
  const {at, destination, reason, source} = row.decision;
  const fields = [row.scope, at, destination, reason, source];
  return createHash('sha256').update('question-routing-v1\0').update(JSON.stringify(fields)).digest('hex');
}

/** A delivery commits independently of this file. Only a subsequent authenticated
 * poll can complete the timeline of an unresolved, addressed delivery. */
export class RoutingDiagnostics {
  private rows: Entry[] = [];
  private historyReadable = true;
  private contacts = new Map<string, Contact>();
  private timer?: NodeJS.Timeout;
  private readonly path: string;
  private readonly macVersion?: string;
  private readonly now: () => number;
  constructor(path: string, macVersion?: string, now = Date.now) {
    this.path = path; this.macVersion = macVersion; this.now = now;
    try {
      if (statSync(path).size > 64 * 1024) this.historyReadable = false;
      else this.rows = z.array(entry).max(limit).parse(JSON.parse(readFileSync(path, 'utf8')));
    } catch (error) { this.historyReadable = (error as NodeJS.ErrnoException).code === 'ENOENT'; }
    this.discardTemporary();
    this.expire();
  }
  private discardTemporary() {
    try { rmSync(this.path + '.tmp', {force: true}); } catch { /* Owner storage may be unavailable. */ }
  }
  private save() {
    try {
      writeFileSync(this.path + '.tmp', JSON.stringify(this.rows), {mode: 0o600});
      renameSync(this.path + '.tmp', this.path);
    } catch { this.discardTemporary(); }
  }
  private expire() {
    clearTimeout(this.timer);
    const now = this.now(), kept = this.rows.filter(row => row.decision.at > now - lifetime && row.decision.at <= now);
    if (kept.length !== this.rows.length) { this.rows = kept; this.save(); }
    if (kept.length) {
      const oldest = Math.min(...kept.map(row => row.decision.at));
      this.timer = setTimeout(() => this.expire(), Math.max(1, oldest + lifetime - now));
      this.timer.unref();
    }
  }
  close() { clearTimeout(this.timer); }
  poll(owner: string, evenVersion?: string) {
    const scope = scopeOf(owner), at = this.now(), old = this.contacts.get(scope);
    this.contacts.delete(scope);
    const contact: Contact = {at, evenVersion: version.safeParse(evenVersion).data,
      interruptedAt: old?.interruptedAt, resumedAt: old?.interruptedAt !== undefined ? old.resumedAt ?? at : undefined};
    this.contacts.set(scope, contact);
    if (this.contacts.size > limit) this.contacts.delete(this.contacts.keys().next().value!);
    let changed = false;
    for (const row of this.rows) {
      if (row.scope === scope && row.decision.reason === 'deadline' && row.decision.nextPollAt === undefined && at >= row.decision.at) {
        row.decision.nextPollAt = at;
        changed = true;
      }
    }
    if (changed) this.save();
    return () => {
      if (this.contacts.get(scope) === contact) {
        contact.interruptedAt = this.now();
        delete contact.resumedAt;
      }
    };
  }
  record(owner: string | undefined, state: DeliveryAvailability, destination: RoutingDecision['destination'], details: CheckDetails) {
    this.prepare(owner, state, destination, details)?.commit();
  }
  prepare(owner: string | undefined, state: DeliveryAvailability, destination: RoutingDecision['destination'], details: CheckDetails) {
    const scope = owner ? scopeOf(owner) : null;
    const latest = scope ? this.contacts.get(scope) : undefined;
    const contact = latest && latest.at > details.at - lifetime ? latest : undefined;
    // Include an interruption still open at dispatch or resolved near this wait.
    const relevantInterruption = contact?.interruptedAt !== undefined && contact.interruptedAt > details.at - lifetime &&
      (contact.resumedAt === undefined || contact.resumedAt >= details.at - details.waitMs - 25_000);
    const {end, ...timing} = details;
    let reason: RoutingDecision['reason'];
    if (state === 'available') reason = contact?.evenVersion ? 'outside_case' : 'reported_available';
    else if (state === 'unavailable') reason = contact?.evenVersion ? 'in_case' : 'reported_unavailable';
    else reason = end === 'answered' ? 'reading_changed' : end;
    const parsed = decision.safeParse({state, destination, reason, ...timing,
      lastPollAt: contact?.at, interruptedAt: relevantInterruption ? contact.interruptedAt : undefined,
      resumedAt: relevantInterruption ? contact.resumedAt : undefined,
      macVersion: this.macVersion, evenVersion: contact?.evenVersion});
    if (!parsed.success) return;
    const row = {scope, decision: parsed.data};
    return {
      fingerprint: scope ? fingerprint(row) : undefined,
      commit: () => {
        this.rows = [...this.rows, row].slice(-limit);
        this.expire();
        this.save();
      },
    };
  }
  questionDecision(owner: string | undefined, destination: RoutingDecision['destination'], reference?: string) {
    if (!owner || !reference) return;
    const scope = scopeOf(owner), now = this.now();
    const row = this.rows.find(item => item.scope === scope && item.decision.destination === destination &&
      item.decision.at > now - lifetime && item.decision.at <= now && fingerprint(item) === reference);
    if (row) return {reason: row.decision.reason, at: new Date(row.decision.at).toISOString()};
  }
  recent(owner: string): RoutingDecision[] | undefined {
    const scope = scopeOf(owner), now = this.now();
    const rows = this.rows.filter(row => row.scope === scope && row.decision.at > now - lifetime && row.decision.at <= now)
      .slice(-5).reverse().map(row => row.decision);
    return this.historyReadable || rows.length ? rows : undefined;
  }
}
