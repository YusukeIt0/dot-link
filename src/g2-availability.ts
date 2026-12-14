import { EvenAppMethod, type EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { SIGNAL_EVENT_LIMIT, SIGNAL_LIMIT_MS, type CaseSignals, type Flag } from './case-signals.ts';
export type { CaseSignals } from './case-signals.ts';

export type DeliveryAvailability = 'available' | 'unavailable' | 'unknown';
type CasePosition = 'inside' | 'outside' | 'unknown';
/** A Mac that can store the reading's inputs offers `signals: 1`. */
export interface AvailabilityChallenge { id: string; signals?: unknown }
type NativeBridge = Pick<EvenAppBridge, 'callEvenApp'>;
interface StatusEvent { connectType: string; isInCase?: boolean; isCharging?: boolean; sn?: string }
type CaseSource = 'startup' | 'event' | 'delivery' | 'pageshow' | 'offline';
type CaseObserver = (source: CaseSource | 'probe' | 'sdk-g2' | 'sdk-other' | 'sdk-unmatched', signals: CaseSignals) => void;
const availabilityByCase = {inside: 'unavailable', outside: 'available', unknown: 'unknown'} as const;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function flag(value: unknown): Flag {
  return value === true ? 'true' : value === false ? 'false' : value === undefined ? 'absent' : 'other';
}
function battery(value: unknown): CaseSignals['battery'] {
  if (value === undefined) return 'absent';
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return 'other';
  return value >= 100 ? '100' : value >= 90 ? '90_99' : value >= 20 ? '20_89' : 'under_20';
}
const links = new Set(['none', 'connecting', 'connected', 'disconnected', 'connectionFailed']);
function elapsed(ms: number): number { return Math.min(SIGNAL_LIMIT_MS, Math.max(0, Math.round(ms))); }

/** The SDK supplies false for missing flags. Only a fresh, explicit case flag
 * from the connected G2 can select a destination, including after a restart. */
export class GlassesAvailability {
  private reportedCase: CasePosition = 'unknown';
  private serial?: string;
  private revision = 0;
  private lastEvent?: string;
  private readonly hints = new Map<string, {disconnected: boolean; inCase: boolean; until: number}>();
  private lastChallenge?: AvailabilityChallenge;
  private readonly caseChanged?: () => void;
  private events = 0;
  private lastEventAt?: number;

  private readonly observer?: CaseObserver;
  constructor(caseChanged?: () => void, observer?: CaseObserver) {
    this.caseChanged = caseChanged;
    this.observer = observer;
  }

  private trace(source: Parameters<CaseObserver>[0], signals: CaseSignals): void {
    try { this.observer?.(source, signals); } catch { /* Diagnostics cannot affect a reading. */ }
  }

  /** An explicit comparison in the test build must never update the header,
   * retire a delivery check or change the known device and event hints. */
  async probe(bridge: NativeBridge): Promise<void> {
    if (!this.observer) return;
    const revision = this.revision;
    try {
      const device = await bridge.callEvenApp(EvenAppMethod.GetGlassesInfo);
      if (this.revision === revision) this.trace('probe', this.signals('ok', device));
    } catch {
      if (this.revision === revision) this.trace('probe', this.signals('failed'));
    }
  }
  get reportedCasePosition(): CasePosition { return this.reportedCase; }

  private showCase(position: CasePosition): void {
    if (this.reportedCase === position) return;
    this.reportedCase = position;
    this.lastEvent = undefined;
    this.caseChanged?.();
  }

  cancelReading(): void {
    this.revision++;
    this.lastChallenge = undefined;
    this.lastEvent = undefined;
  }

  invalidate(): void {
    this.cancelReading();
    this.hints.clear();
    this.serial = undefined;
    this.showCase('unknown');
  }

  private position(device: unknown): CasePosition {
    if (!object(device) || device.model !== 'g2' || !object(device.status) || device.status.connectType !== 'connected') {
      this.serial = undefined;
      return 'unknown';
    }
    const status = device.status;
    const serial = device.sn || status.sn;
    this.serial = typeof serial === 'string' && serial ? serial : undefined;
    // A native event may arrive just before the getter catches up. Ignore
    // other accessories and never make the user repeat a missed transition.
    let conflict = false;
    for (const [source, hint] of this.hints) {
      // A confirmed insertion event from this G2 cannot turn into evidence
      // of removal just because the getter disagreed for several seconds.
      const pairedInsertion = !!source && source === this.serial && hint.inCase;
      if (!pairedInsertion && hint.until <= performance.now()) { this.hints.delete(source); continue; }
      if (source && this.serial && source !== this.serial) continue;
      if (hint.disconnected) return 'unknown';
      if (status.isInCase === true) this.hints.delete(source);
      else conflict = true;
    }
    if (status.isInCase === true) return 'inside';
    if (status.isInCase === false && status.isCharging !== true && !conflict) return 'outside';
    return 'unknown';
  }

  /** The native values behind a reading, without the SDK's false defaults. */
  signals(read: CaseSignals['read'], device?: unknown): CaseSignals {
    const timing = {events: Math.min(SIGNAL_EVENT_LIMIT, this.events), openMs: elapsed(performance.now()),
      ...(this.lastEventAt === undefined ? {} : {lastEventMs: elapsed(performance.now() - this.lastEventAt)})};
    if (read !== 'ok' && read !== 'superseded') return {read, ...timing};
    const status = object(device) && object(device.status) ? device.status : undefined;
    const link = status?.connectType;
    return {read, device: !object(device) || device.model === undefined ? 'absent' : device.model === 'g2' ? 'g2' : 'other',
      link: link === undefined ? 'absent' : typeof link === 'string' && links.has(link) ? link as CaseSignals['link'] : 'other',
      inCase: flag(status?.isInCase), charging: flag(status?.isCharging), wearing: flag(status?.isWearing),
      battery: battery(status?.batteryLevel), ...timing};
  }

  async sample(bridge: NativeBridge, source: CaseSource = 'delivery'): Promise<{state: DeliveryAvailability; signals: CaseSignals}> {
    const revision = ++this.revision;
    let position: CasePosition = 'unknown', signals: CaseSignals;
    try {
      const device = await bridge.callEvenApp(EvenAppMethod.GetGlassesInfo);
      if (revision !== this.revision) {
        signals = this.signals('superseded', device);
        this.trace(source, signals);
        return {state: 'unknown', signals};
      }
      position = this.position(device);
      signals = this.signals('ok', device);
    } catch {
      if (revision !== this.revision) return {state: 'unknown', signals: this.signals('failed')};
      this.lastEvent = undefined;
      signals = this.signals('failed');
    }
    this.showCase(position);
    this.trace(source, signals);
    return {state: availabilityByCase[position], signals};
  }

  async read(bridge: NativeBridge, source: CaseSource = 'startup'): Promise<DeliveryAvailability> { return (await this.sample(bridge, source)).state; }

  refreshCase(bridge: NativeBridge, source: CaseSource): void { void this.read(bridge, source); }

  statusChanged(bridge: NativeBridge, status: StatusEvent): void {
    this.events++;
    this.lastEventAt = performance.now();
    const source = status.sn || '';
    // SDK event flags may include false defaults. Label them separately from native reads.
    if (this.observer) this.trace(!source || !this.serial ? 'sdk-unmatched' : source === this.serial ? 'sdk-g2' : 'sdk-other',
      this.signals('ok', {status}));
    if (status.connectType !== 'connected' && !source) { this.invalidate(); return; }
    const key = JSON.stringify([source, status.connectType, status.isInCase, status.isCharging]);
    const caution = status.connectType !== 'connected' || status.isInCase === true || status.isCharging === true;
    if (caution) {
      if (this.hints.size >= 8 && !this.hints.has(source)) {
        for (const [id, hint] of this.hints) {
          if (id !== this.serial && (hint.until <= performance.now() || (this.serial && id))) this.hints.delete(id);
        }
        if (this.hints.size >= 8) { this.invalidate(); return; }
      }
      const inCase = status.isInCase === true || this.hints.get(source)?.inCase === true;
      this.hints.set(source, {disconnected: status.connectType !== 'connected', inCase, until: performance.now() + 2500});
      if (status.connectType !== 'connected' && source === this.serial) this.showCase('unknown');
    } else if (!this.hints.get(source)?.inCase || (status.isInCase === false && status.isCharging === false)) {
      this.hints.delete(source);
    }
    if (key === this.lastEvent) return;
    this.lastEvent = key;
    this.refreshCase(bridge, 'event');
  }

  async answer(challenge: AvailabilityChallenge,
    read: () => Promise<DeliveryAvailability | {state: DeliveryAvailability; signals?: CaseSignals}>,
    current: () => boolean,
    post: (id: string, state: DeliveryAvailability, signals?: CaseSignals) => Promise<unknown>): Promise<void> {
    if (this.lastChallenge?.id === challenge.id || !current()) return;
    const request = {id: challenge.id};
    this.lastChallenge = request;
    const result = await read();
    const reading = typeof result === 'string' ? {state: result} : result;
    // An older Mac rejects unknown fields, so send them only when offered.
    if (this.lastChallenge === request && current())
      await post(request.id, reading.state, challenge.signals === 1 ? reading.signals : undefined);
  }
}
