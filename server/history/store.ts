import { DatabaseSync } from 'node:sqlite';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ChangeSignal } from '../changes.ts';
import { ToolRejection } from '../tool-response.ts';
import type { LocationFix } from '../../src/location-fix.ts';
import type { GeographicEvidence } from '../geography/types.ts';
import { HISTORY_RETENTION_MS, LocationHistoryIndex, grantedExpiry, historyObservationSchema, type HistoryEntry, type HistoryObservation } from './replay.ts';
import { installPhoneTimeIndex, readStoredPhoneTime, type PhoneTimeRead } from './phone-time.ts';
import { historyExpiry } from './retention.ts';
import { LocationArchive } from './location-archive.ts';
import { installLocationContinuity, locationContinuity, type LocationArchiveChange } from './location-continuity.ts';
import type { ArchiveAuthority } from './archive-authority.ts';
import type { ObservedPoint } from './tool.ts';
import type { HistoryPageInput } from './factor-tool.ts';

const MAXIMUM = 50_000;
const pointFingerprint = (point:Pick<HistoryObservation,'id'|'latitude'|'longitude'|'accuracy'|'measured_at'>) =>
  createHash('sha256').update(JSON.stringify([point.id,point.latitude,point.longitude,point.accuracy,point.measured_at])).digest('hex');
const MAX_OBSERVED_POINTS = 512;
type ProjectedPoint = Partial<Pick<HistoryObservation,'id'|'source'|'latitude'|'longitude'|'accuracy'|'measured_at'>> & {geography?:{status:string};point_ref?:string};

const consentSchema = z.object({ version: z.literal(1), owner: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  enabled: z.boolean(), capacityOmitted: z.boolean().default(false), consentAt: z.number().finite(), recordingEpoch: z.number().int().nonnegative(),
  lastSession: z.string().optional() });
type Consent = z.infer<typeof consentSchema>;
const controlSchema = z.object({ protocol: z.literal(1), epoch: z.string().uuid(),
  action: z.enum(['enable', 'disable', 'delete']) }).strict();
export const historyUploadSchema = z.object({ protocol: z.literal(1), epoch: z.string().uuid(),
  timezone: z.string().max(80).optional(), utc_offset_minutes: z.number().int().min(-840).max(840).optional() }).strict();
const failure = () => new ToolRejection('history_access_changed', 'Historical access changed. Continue the conversation using authorized context; do not resend a stale historical answer.');
const emptyConsent = (): Consent => ({version: 1, enabled: false, capacityOmitted: false, consentAt: 0, recordingEpoch: 0});

function installHistoryExpiry(db: DatabaseSync) {
  // Keep the v1 observation JSON readable by older builds. Their named-column
  // inserts omit expires_at, so SQLite assigns the original grant for them.
  db.exec('BEGIN IMMEDIATE');
  try {
    const hasExpiry = db.prepare("SELECT 1 FROM pragma_table_info('observations') WHERE name='expires_at'").get();
    if (!hasExpiry) {
      db.exec('ALTER TABLE observations ADD COLUMN expires_at INTEGER');
      db.prepare('UPDATE observations SET expires_at=measured+?').run(HISTORY_RETENTION_MS);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS observation_expiry ON observations(expires_at);
      CREATE TRIGGER IF NOT EXISTS legacy_observation_expiry AFTER INSERT ON observations
      WHEN NEW.expires_at IS NULL BEGIN
        UPDATE observations SET expires_at=NEW.measured+${HISTORY_RETENTION_MS} WHERE id=NEW.id;
      END;`);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

/** One SQLite owner per Mac. App updates replace code, never this data directory. */
export class LocationHistoryStore {
  readonly changes = new ChangeSignal();
  private db: DatabaseSync;
  private readonly path: string;
  private consent: Consent;
  private epoch = randomUUID();
  private index: LocationHistoryIndex;
  private reads = new Map<string, {epoch: string; expires: number; evidenceExpiry: number; guard?: () => boolean}>();
  private readonly points = new Map<string, {expires:number; open:()=>ObservedPoint|undefined}>();
  private readonly archive?: LocationArchive;
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private healthy = true;
  private now: () => number;
  private ownerAuthorized: (owner: string) => boolean;
  private ownerRevoked: (owner: string) => boolean;
  private announce: (input: {message_id: string; text: string; utterance_id: string}, guard: () => boolean) => Promise<unknown>;
  constructor(directory: string, options: {now?: () => number; archive?: () => ArchiveAuthority | undefined; ownerAuthorized: (owner: string) => boolean; ownerRevoked?: (owner: string) => boolean;
    announce: (input: {message_id: string; text: string; utterance_id: string}, guard: () => boolean) => Promise<unknown>}) {
    this.now = options.now ?? Date.now;
    this.ownerAuthorized = options.ownerAuthorized; this.ownerRevoked = options.ownerRevoked ?? (() => false); this.announce = options.announce;
    mkdirSync(directory, {recursive: true, mode: 0o700});
    const directoryInfo = lstatSync(directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) throw new Error('Invalid history directory');
    chmodSync(directory, 0o700);
    const path = this.path = join(directory, 'history.sqlite');
    try { const info = lstatSync(path); if (!info.isFile() || info.isSymbolicLink()) throw new Error('Invalid history file'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    this.db = new DatabaseSync(path); chmodSync(path, 0o600);
    this.db.exec('PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000; PRAGMA max_page_count=65536;');
    const version = Number((this.db.prepare('PRAGMA user_version').get() as {user_version: number}).user_version);
    if (version !== 0 && version !== 1) { this.db.close(); throw new Error('Unsupported history schema'); }
    this.db.exec('CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS observations (id TEXT PRIMARY KEY, measured INTEGER NOT NULL, data TEXT NOT NULL, geography TEXT); CREATE INDEX IF NOT EXISTS observation_order ON observations(measured,id); PRAGMA user_version=1;');
    installHistoryExpiry(this.db);
    installPhoneTimeIndex(this.db);
    if (options.archive) {
      installLocationContinuity(this.db);
      this.archive = new LocationArchive(this.db, options.archive, this.now);
    }
    const row = this.db.prepare('SELECT data FROM state WHERE id=1').get() as {data: string} | undefined;
    this.consent = row ? consentSchema.parse(JSON.parse(row.data)) : emptyConsent();
    // Retire the old Beta-only table; schema parsing drops its scenario metadata.
    this.db.exec('DROP TABLE IF EXISTS simulation');
    this.consent.lastSession = undefined; // A restart is a recording boundary.
    this.save(this.consent);
    const geography = this.db.prepare('SELECT geography FROM observations WHERE id=?');
    this.index = new LocationHistoryIndex({now: this.now, source: 'phone_location', geography: entry => {
      const value = geography.get(entry.id)?.geography;
      return typeof value === 'string' ? JSON.parse(value) as GeographicEvidence : undefined;
    }});
    this.index.setReadable(this.consent.enabled);
    this.maintain();
    this.timer = setInterval(() => { try { this.maintain(); } catch { this.fail(); } }, 60_000); this.timer.unref();
  }
  private save(next: Consent) {
    // Neutral legacy fields allow a rollback to read the same real-history state.
    this.db.prepare('INSERT INTO state(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(JSON.stringify({...next, scenario: null, reference: null}));
    this.consent = next;
  }
  private readWindow(start: number, end: number) {
    const statement = this.db.prepare('SELECT id, measured, data, expires_at FROM observations WHERE measured>=? AND measured<? ORDER BY measured,id LIMIT ?');
    const points: HistoryEntry[] = [];
    let previousMeasured: number | undefined, tied = false;
    for (const row of statement.iterate(start, end, MAXIMUM + 1)) {
      if (points.length === MAXIMUM) throw new Error('History capacity exceeded');
      const {recording_epoch, ...raw} = JSON.parse(row.data as string);
      const fix = historyObservationSchema.parse(raw);
      const measured = Date.parse(fix.measured_at);
      if (fix.source !== 'phone_location' || fix.id !== row.id || measured !== row.measured ||
          !Number.isSafeInteger(recording_epoch) || recording_epoch < 0) throw new Error('Invalid history observation');
      points.push({...fix, recording_epoch, expires_at: grantedExpiry(measured, row.expires_at as number)});
      if (measured === previousMeasured) tied = true;
      previousMeasured = measured;
    }
    // Legacy entries can share a measurement instant. Preserve the previous
    // locale ordering of their IDs even when SQLite's binary collation differs.
    if (tied) points.sort((a,b) => Date.parse(a.measured_at)-Date.parse(b.measured_at) || a.id.localeCompare(b.id));
    return points;
  }
  continuity() {
    if (this.archive && !this.closed && this.healthy) {
      try { return {...locationContinuity(this.db), revision:this.epoch}; }
      catch { return undefined; }
    }
  }
  reconcileArchive() { this.archive?.reconcile(); }
  private changed() { this.points.clear(); this.archive?.clear(); this.epoch = randomUUID(); this.reads.clear(); this.index.setReadable(this.consent.enabled); this.index.invalidate(); this.changes.emit(); }
  private fail() { this.points.clear(); this.healthy = false; this.reads.clear(); this.index?.setReadable(false); this.changes.emit(); }
  private authorized() { return !this.closed && this.healthy && this.consent.enabled && !!this.consent.owner && this.ownerAuthorized(this.consent.owner); }
  private checkOwner() {
    if (this.consent.owner && this.ownerRevoked(this.consent.owner)) {
      this.db.exec('DELETE FROM observations'); this.save(emptyConsent()); this.changed();
    }
  }
  maintain() {
    if (this.closed) return;
    this.checkOwner();
    try { this.reconcileArchive(); } catch { /* Optional protected storage cannot interrupt the seven-day store. */ }
    const now = this.now();
    // Separate index ranges keep maintenance on a narrow read from scanning
    // every retained row. The deletion is still one atomic statement.
    const a = this.db.prepare(`DELETE FROM observations WHERE rowid IN (
      SELECT rowid FROM observations WHERE expires_at<=?
      UNION ALL SELECT rowid FROM observations WHERE measured<=?
      UNION ALL SELECT rowid FROM observations WHERE measured>?
    )`).run(now, now - HISTORY_RETENTION_MS, now);
    // Retention changes the data revision, not consent: keep negotiated uploads
    // and unrelated recent reads usable while their own evidence is retained.
    if (a.changes) { this.index.invalidate(); this.changes.emit(); }
  }
  status(owner?: string) {
    try { this.maintain(); } catch { this.fail(); }
    const owns = !!owner && (!this.consent.owner || owner === this.consent.owner) && this.ownerAuthorized(owner);
    const count = owns && this.healthy ? Number((this.db.prepare('SELECT COUNT(*) AS n FROM observations').get() as {n: number}).n) : 0;
    return { historyProtocol: this.healthy ? 1 : 0, historyEpoch: owns && this.healthy ? this.epoch : null,
      historyEnabled: owns && this.authorized(), historyCount: count, historyRetentionHours: 168 };
  }
  control(raw: unknown, owner: string) {
    const input = controlSchema.parse(raw); this.maintain();
    if (!this.healthy || !this.ownerAuthorized(owner) || input.epoch !== this.epoch || (this.consent.owner && this.consent.owner !== owner)) throw failure();
    const next: Consent = input.action === 'delete' ? emptyConsent() : {...this.consent, owner};
    if (input.action === 'enable') { next.enabled = true; next.consentAt = this.now(); next.lastSession = undefined; }
    if (input.action === 'disable' || input.action === 'delete') { next.enabled = false; next.lastSession = undefined; }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (input.action === 'delete') { this.db.exec('DELETE FROM observations'); next.capacityOmitted = false; }
      this.save(next); this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); this.fail(); throw error; }
    this.changed(); return this.status(owner);
  }
  /** The authenticated common panel explicitly grants both location horizons.
   * Legacy clients continue to write only their original seven-day consent. */
  async controlArchive(owner: string, epoch: string, change: LocationArchiveChange) {
    this.maintain();
    const archive = this.archive;
    if (!archive || this.closed || !this.healthy || !this.ownerAuthorized(owner) ||
        (this.consent.owner && this.consent.owner !== owner)) throw failure();
    const legacyEpoch = this.epoch;
    const initial = locationContinuity(this.db);
    let committed: Consent | undefined;
    return archive.control(owner, epoch, change, {
      path: this.path,
      apply: db => {
        const before = locationContinuity(db, true);
        if (this.closed || !this.healthy || legacyEpoch !== this.epoch || !this.ownerAuthorized(owner) ||
            before.erased !== initial.erased || before.stopped !== initial.stopped) throw failure();
        const row = db.prepare('SELECT data FROM legacy_history.state WHERE id=1').get();
        if (typeof row?.data !== 'string') throw failure();
        const prior = consentSchema.parse(JSON.parse(row.data));
        if (prior.owner && prior.owner !== owner) throw failure();
        const erase = change.action === 'delete';
        const enable = change.action === 'set' && change.enabled;
        if (!erase && prior.enabled === enable) return {changed:false, marker:before};
        let next: Consent;
        if (erase) {
          const deleted = db.prepare('DELETE FROM legacy_history.observations').run();
          if (!deleted.changes && !prior.owner) return {changed:false, marker:before};
          next = emptyConsent();
        } else {
          next = {...prior, owner, enabled:enable, lastSession:undefined, ...(enable ? {consentAt:this.now()} : {})};
        }
        db.prepare('UPDATE legacy_history.state SET data=? WHERE id=1').run(JSON.stringify({...next, scenario:null, reference:null}));
        committed = next;
        return {changed:true, marker:locationContinuity(db, true)};
      },
      committed: () => {
        if (committed) { this.consent = committed; this.changed(); }
      },
    });
  }

  ingest(fix: LocationFix, sharingId: string, raw: unknown, owner: string) {
    this.maintain(); const input = historyUploadSchema.parse(raw);
    if (!this.authorized() || this.consent.owner !== owner || input.epoch !== this.epoch) return false;
    const measured = Date.parse(fix.measured_at);
    const expiresAt = historyExpiry(measured, '7d');
    if (measured < this.consent.consentAt || measured > this.now()) return false;
    let active: ReturnType<LocationArchive['active']>;
    try { active = this.archive?.active(owner); } catch { /* Preserve the legacy grant if extension keys are unavailable. */ }
    const recent = expiresAt > this.now();
    if (!recent && !active) return false;
    const id = createHash('sha256').update(`${owner}:${fix.measured_at}`).digest('hex');
    const next = {...this.consent};
    if (next.lastSession !== sharingId) { next.lastSession = sharingId; next.recordingEpoch++; }
    const observation = historyObservationSchema.parse({id, source: 'phone_location', ...fix,
      received_at: new Date(this.now()).toISOString(), ...(input.timezone ? {timezone: input.timezone} : {}),
      ...(input.utc_offset_minutes === undefined ? {} : {utc_offset_minutes: input.utc_offset_minutes})});
    const entry = {...observation, recording_epoch: next.recordingEpoch};
    if (!recent) {
      // A first upload can arrive outside the legacy period. Only an independent,
      // already active archive grant can accept it at its original measurement time.
      if (!active || this.archive?.put(active, observation, next.recordingEpoch) !== 'stored') return false;
      this.save(next);
      this.changes.emit();
      return true;
    }
    let evicted: {measured: number}[];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare('INSERT OR IGNORE INTO observations(id,measured,data,expires_at) VALUES(?,?,?,?)').run(id, measured, JSON.stringify(entry), expiresAt);
      if (!result.changes) { this.db.exec('ROLLBACK'); return false; }
      if (active && this.archive?.put(active, observation, next.recordingEpoch)) {
        this.db.prepare('UPDATE observations SET archive_generation=?,archive_stamp=? WHERE id=?').run(active.generation, active.lease.stamp, id);
      }
      evicted = this.db.prepare('DELETE FROM observations WHERE id IN (SELECT id FROM observations ORDER BY measured DESC,id DESC LIMIT -1 OFFSET ?) RETURNING measured').all(MAXIMUM) as {measured: number}[];
      if (evicted.length) next.capacityOmitted = true;
      this.save(next); this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); this.fail(); throw error; }
    this.index.invalidateAt(measured);
    for (const row of evicted) this.index.invalidateAt(row.measured);
    this.changes.emit(); return true;
  }
  attachGeography(fix: LocationFix, evidence: GeographicEvidence, owner: string) {
    if (!this.authorized() || this.consent.owner !== owner) return;
    const id = createHash('sha256').update(`${owner}:${fix.measured_at}`).digest('hex');
    const references = (items: GeographicEvidence['lines']) => items.slice(0, 2).map(item => ({id: item.id.slice(0, 100), kind: item.kind.slice(0, 50),
      ...(item.name ? {name: item.name.slice(0, 100)} : {}), relation: item.relation, distance_m: item.distance_m}));
    const bounded: GeographicEvidence = {source: evidence.source.slice(0, 120), release: evidence.release.slice(0, 80),
      attribution: evidence.attribution.slice(0, 250), license_url: evidence.license_url.slice(0, 250), areas: references(evidence.areas),
      lines: references(evidence.lines), landmarks: references(evidence.landmarks), limitations: evidence.limitations.slice(0, 2).map(x => x.slice(0, 150))};
    const text = JSON.stringify(bounded); if (Buffer.byteLength(text) > 4096) return;
    this.db.prepare('UPDATE observations SET geography=? WHERE id=?').run(text, id);
    this.archive?.attach(id, bounded, owner);
  }
  revokeOwner(owner: string) { if (this.consent.owner === owner) { this.db.exec('DELETE FROM observations'); this.save(emptyConsent()); this.changed(); } }
  readPhoneTime(dates: string[], owner: string): PhoneTimeRead {
    try {
      this.maintain();
      if (!this.authorized() || this.consent.owner !== owner || !dates.length) return {evidence:{status:'unavailable'}};
      let active: ReturnType<LocationArchive['active']>;
      try { active = this.archive?.active(owner); } catch { return {evidence:{status:'unavailable'}}; }
      const extra = active ? this.archive!.guard(active) : undefined;
      const {evidence, earliestExpiry} = readStoredPhoneTime(this.db, dates, active ? ranges => {
        try { return this.archive!.clocks(active, ranges); }
        catch { return undefined; }
      } : undefined);
      if (extra && !extra()) return {evidence:{status:'unavailable'}};
      if (earliestExpiry === undefined && (!extra || evidence.status !== 'empty')) return {evidence};
      const epoch = this.epoch;
      const now = this.now();
      if (earliestExpiry !== undefined && earliestExpiry <= now) return {evidence:{status:'unavailable'}};
      const evidenceExpiry = earliestExpiry ?? Infinity;
      const expires = Math.min(now + 5 * 60_000, evidenceExpiry);
      return {evidence, expiresAt: expires, allowed: (purpose = 'deliver') => {
        const deadline = purpose === 'recall' ? evidenceExpiry : expires;
        try { this.maintain(); return this.authorized() && this.consent.owner === owner && this.epoch === epoch && this.now() >= now && this.now() < deadline && (!extra || extra()); }
        catch { this.fail(); return false; }
      }};
    } catch { this.fail(); return {evidence:{status:'unavailable'}}; }
  }
  /** Used only inside the relay to prevent historical data from different pairings being joined. */
  historyOwner(): string | undefined {
    try { this.maintain(); return this.authorized() ? this.consent.owner : undefined; }
    catch { this.fail(); return undefined; }
  }
  read(raw: unknown = {}) { return this.readHistory(raw, false); }
  readSelectedHistory(input: HistoryPageInput) {
    if (!this.archive || ('cursor' in input && !this.archive.hasPage(input.cursor))) return this.readHistory(input, true);
    this.maintain();
    if (!this.authorized()) return {status: 'unavailable', entries: [], next_cursor: null};
    try {
      const owner = this.consent.owner!;
      const active = this.archive.active(owner);
      if (active) {
        const page = this.archive.read(input, owner, active, this.consent.capacityOmitted);
        const {protectedPoints, readProtectedPoint} = page;
        return this.presentPage(page.result,page.expires,page.evidenceExpiry,page.grantAllowed,
          id => protectedPoints.has(id) ? readProtectedPoint(id) : this.recentPoint(id));
      }
    } catch (error) {
      if (error instanceof ToolRejection || 'cursor' in input) throw error;
      const fallback = this.readHistory(input, true);
      return {...fallback, status:'partial', protected_history:'unavailable'};
    }
    return this.readHistory(input, true);
  }
  private recentPoint(id: string) {
    const row = this.db.prepare('SELECT data FROM observations WHERE id=? AND expires_at>?').get(id, this.now());
    if (typeof row?.data !== 'string') return;
    const {recording_epoch: _, ...raw} = JSON.parse(row.data);
    return historyObservationSchema.parse(raw);
  }

  private presentPage<T extends {entries: ProjectedPoint[]}>(page: T, expires: number, evidenceExpiry: number,
    extra?: () => boolean, load: (id: string) => HistoryObservation | undefined = id => this.recentPoint(id)) {
    const receipt = this.receipt(expires, evidenceExpiry, extra);
    const owner = this.consent.owner!, issued = this.now();
    const recall = this.recallGuard(receipt.history_context_id);
    for (const row of page.entries) {
      if (row.source !== 'phone_location' || !row.id || typeof row.latitude !== 'number' ||
          typeof row.longitude !== 'number' || typeof row.accuracy !== 'number' || !row.measured_at) continue;
      const id = row.id, geographySelected = row.geography?.status === 'available';
      // Retain a fingerprint, then read the immutable position from its original store.
      // A replacement or removed row cannot authorize another provider request or recollection.
      const expected = pointFingerprint({id, latitude:row.latitude, longitude:row.longitude, accuracy:row.accuracy, measured_at:row.measured_at});
      const current = () => {
        try {
          if (this.now() < issued || this.consent.owner !== owner || !recall()) return;
          const fix = load(id);
          return fix?.source === 'phone_location' && pointFingerprint(fix) === expected ? fix : undefined;
        } catch { return; }
      };
      const reference = randomUUID();
      const guard = () => this.now() < expires && this.points.has(reference) && !!current();
      const open = (): ObservedPoint | undefined => {
        const fix = this.now() < expires && current();
        if (fix) return {owner, measured_at:fix.measured_at, latitude:fix.latitude, longitude:fix.longitude,
          accuracy:fix.accuracy, geographySelected, expires, guard, recallAllowed:() => !!current()};
      };
      this.points.set(reference, {expires, open});
      row.point_ref = reference;
    }
    while (this.points.size > MAX_OBSERVED_POINTS) this.points.delete(this.points.keys().next().value!);
    return {...page, ...receipt};
  }

  observedPoint(reference: string) {
    const point = this.points.get(reference);
    if (!point) return;
    if (this.now() >= point.expires) {this.points.delete(reference); return;}
    return point.open();
  }

  private receipt(expires: number, evidenceExpiry: number, guard?: () => boolean) {
    const id = randomUUID(); this.reads.set(id, {epoch:this.epoch, expires, evidenceExpiry, guard});
    while (this.reads.size > 50) this.reads.delete(this.reads.keys().next().value!);
    return {history_context_id:id, response_context:{tool:'respond_to_context', arguments:{history_context_ids:[id]}, expires_no_later_than:new Date(expires).toISOString()}};
  }
  private readHistory(raw: unknown, selected: boolean) {
    this.maintain();
    if (!this.authorized()) return {status: 'unavailable', entries: [], next_cursor: null};
    const {result, expiresAt} = this.index.readWithExpiry(raw, {
      window: (start, end) => this.readWindow(start, end), capacityOmitted: this.consent.capacityOmitted,
    }, selected);
    const now = this.now();
    if (expiresAt <= now) throw failure();
    const expires = Math.min(now + 5 * 60_000, expiresAt);
    return this.presentPage(result,expires,expiresAt);
  }
  recallGuard(contextId: string) {
    const record = this.reads.get(contextId);
    return () => !!record && this.authorized() && this.epoch === record.epoch && this.now() < record.evidenceExpiry && (!record.guard || record.guard());
  }
  responseGuard(contextId: string) {
    const record = this.reads.get(contextId);
    return () => { this.maintain(); if (!record || !this.authorized() || record.epoch !== this.epoch || record.expires <= this.now() || (record.guard && !record.guard())) throw failure(); return true; };
  }
  respond(raw: unknown) {
    const input = z.object({history_context_id: z.string().uuid(), utterance_id: z.string().uuid(), text: z.string().trim().min(1).max(2000)}).strict().parse(raw);
    const guard = this.responseGuard(input.history_context_id);
    guard();
    // A context may support several question-linked replies; identical retries
    // retain one ID. UUIDv8 carries a bounded deterministic SHA-256 identity.
    const bytes = createHash('sha256').update(JSON.stringify([input.history_context_id, input.utterance_id, input.text])).digest().subarray(0, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x80; bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    const message_id = `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
    return this.announce({message_id, utterance_id: input.utterance_id, text: input.text}, guard);
  }
  close() { if (this.closed) return; this.closed = true; clearInterval(this.timer); this.archive?.clear(); this.reads.clear(); this.points.clear(); this.index.clear(); this.db.close(); }
}
