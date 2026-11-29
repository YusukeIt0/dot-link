import type { RoutingDecision } from '../server/routing-diagnostics.ts';
export type { RoutingDecision } from '../server/routing-diagnostics.ts';
import { t, type TranslationKey } from './i18n.ts';

const reasonKeys: Record<RoutingDecision['reason'], TranslationKey> = {
  in_case: 'even.case_inside', outside_case: 'even.route_outside', deadline: 'even.route_deadline',
  no_unique_peer: 'even.route_no_peer', relay_closed: 'even.route_stopped', reading_changed: 'even.route_changed',
  reported_available: 'even.route_available', reported_unavailable: 'even.route_unavailable',
};
const sourceKeys: Record<RoutingDecision['source'], TranslationKey> = {
  companion: 'even.route_source_companion', stale_answer: 'even.route_source_stale',
  unanswered: 'even.route_source_unanswered', no_challenge: 'even.route_source_none',
};
function stamp(at?: number): string {
  return typeof at === 'number' && Number.isSafeInteger(at) && at >= 0 && at <= 8.64e15
    ? new Date(at).toISOString().replace('T', ' ') : '—';
}

/** Only the current pairing's view lives in the companion, for this session. */
export class ConnectionDiagnostics {
  private rows?: RoutingDecision[];
  private receivedAt?: number;
  private interruptedAt?: number;
  private recoveredAt?: number;
  reset() {
    this.rows = undefined;
    this.receivedAt = undefined;
    this.interruptedAt = undefined;
    this.recoveredAt = undefined;
  }
  interrupted(now = Date.now()) {
    if (this.interruptedAt === undefined || this.recoveredAt !== undefined) this.interruptedAt = now;
    this.recoveredAt = undefined;
  }
  receive(rows?: RoutingDecision[], now = Date.now()) {
    if (this.interruptedAt !== undefined) this.recoveredAt ??= now;
    this.rows = Array.isArray(rows) ? rows.slice(0, 5) : undefined;
    this.receivedAt = this.rows ? now : undefined;
  }
  text(online: boolean, now = Date.now()) {
    const lines: string[] = [];
    if (this.receivedAt !== undefined && now - this.receivedAt >= 48 * 60 * 60 * 1000) {
      this.rows = undefined;
      this.receivedAt = undefined;
    }
    if (this.interruptedAt !== undefined) lines.push(t('even.route_phone', {
      interrupted: stamp(this.interruptedAt), resumed: stamp(this.recoveredAt),
    }));
    if (!this.rows || this.receivedAt === undefined) return [...lines, t('even.route_missing')].join('\n');
    const fresh = online && (this.interruptedAt === undefined || this.recoveredAt !== undefined) && now - this.receivedAt <= 30_000;
    lines.push(t(fresh ? 'even.route_received' : 'even.route_cached', {at: stamp(this.receivedAt)}));
    if (!this.rows.length) lines.push(t('even.route_empty'));
    for (const row of this.rows) {
      if (!row || !Object.hasOwn(reasonKeys, row.reason) || !Object.hasOwn(sourceKeys, row.source)) continue;
      lines.push('', `${stamp(row.at)} · ${row.destination === 'g2' ? 'G2' : 'ChatGPT'} · ${t(reasonKeys[row.reason])}`,
        t('even.route_check', {ms: row.waitMs, count: row.rechecks, source: t(sourceKeys[row.source]), age: row.answerAgeMs ?? '—'}),
        t('even.route_polls', {last: stamp(row.lastPollAt), next: stamp(row.nextPollAt)}));
      if (row.interruptedAt !== undefined) lines.push(t('even.route_relay', {interrupted: stamp(row.interruptedAt), resumed: stamp(row.resumedAt)}));
      lines.push(`Mac ${row.macVersion ?? '—'} / Even ${row.evenVersion ?? '—'}`);
    }
    return lines.join('\n');
  }
}
