import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ToolRejection } from '../tool-response.ts';
import type { WeatherPoint } from '../weather/types.ts';
import { ArchiveAuthority, type ArchiveLease } from './archive-authority.ts';
import type { ArchiveInput, ArchiveQuery, ArchiveRecord } from './archive-store.ts';
import { archivedPlanDestination, environmentFields, forecastForSpecifiedPoint, projectEnvironment } from './environment-fields.ts';
import type { HistoryPageInput, SelectedHistoryReader } from './factor-tool.ts';
import { SEVEN_DAYS_MS } from './retention.ts';

type Source = 'weather' | 'mobility';
type Capture = ((row: ArchiveInput) => void) & {readonly since: number};
type Reference = {lease: ArchiveLease; issuedAt: number; expires: number};
type Window = {start: number; end: number};
type Selection = Reference & {source: Source; fields: readonly string[]; window: Window; query: ArchiveQuery; destinationKey?: string};
type Cursor = Selection & {query: ArchiveQuery & {cursor: string}};
type Version = {id: string; digest: string};
type Receipt = Reference & {evidenceExpiry: number; selections?: string[]; versions?: Version[]};
type PlanReference = Reference & {version: Version; receiptId: string};
type Destination = {owner: string; point: WeatherPoint; key: string};
type ForecastWindow = {start_at: string; end_at: string; known_at: string};
type ForecastPage = {status: 'available' | 'partial' | 'unavailable' | 'empty'; entries: object[]; receiptIds: string[]; next_cursor: string | null};

const lifetime = 5 * 60_000;
const pageBytes = 48 * 1024;
const maximumSourceRecords = 10;
const unavailable = () => ({status: 'unavailable', entries: [], next_cursor: null});
const changed = () => new ToolRejection('history_access_changed', 'Historical access changed. Use the currently authorized evidence.');
const invalid = () => new ToolRejection('invalid_arguments', 'Choose supported fields and a bounded interval for this source.');
const byteSize = (data: object) => Buffer.byteLength(JSON.stringify(data));
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const instant = z.string().max(40).datetime({offset: true});
const planBindingPurpose = 'requested-plan-destination';
const planMetadata = z.object({label: z.string().trim().min(1).max(120), description: z.string().trim().min(1).max(500)}).strict();
const planVersion = z.object({id: z.string().min(1).max(1024), digest: z.string().regex(/^[a-f0-9]{64}$/),
  metadata: planMetadata.optional()}).strict();

function designatedPoint(row: ArchiveRecord) {
  const point = archivedPlanDestination(row);
  if (!point) return;
  const time = z.object({requested_at: instant}).safeParse(row.payload);
  return {...point, ...(time.success ? {requestedAt: time.data.requested_at} : {})};
}

function remember<T extends Reference>(map: Map<string, T>, value: T, now: number, maximum: number) {
  for (const [id, entry] of map) if (entry.expires <= now) map.delete(id);
  while (map.size >= maximum) map.delete(map.keys().next().value!);
  const id = randomUUID();
  map.set(id, value);
  return id;
}

/** Keep bounded evidence useful if an exceptionally detailed result cannot fit.
 * Only explicitly requested fields are eligible, including on the fallback. */
function project(source: Source, row: ArchiveRecord, fields: readonly string[], window: Window, budget: number) {
  const full = projectEnvironment(source, row, fields, window);
  if (!full || byteSize(full) <= budget) return {entry: full, reduced: false};
  const kept: string[] = [];
  let subset: object | null = null;
  for (const field of fields) {
    const candidate = projectEnvironment(source, row, [...kept, field], window);
    if (candidate && byteSize(candidate) < budget - 512) { kept.push(field); subset = candidate; }
  }
  const basis = subset ?? {data_kind: 'kind' in full ? full.kind : 'unknown',
    available_at: new Date(row.availableAtMs).toISOString()};
  return {entry: {...basis, omitted_fields: fields.filter(field => !kept.includes(field)),
    detail_status: 'requested_fields_exceed_page_budget'}, reduced: true};
}

/** Archive reads rely on their own owner grant. Acquiring providers and their
 * live permissions belong to the existing weather and mobility contexts. */
export class EnvironmentHistory {
  private readonly authority: ArchiveAuthority;
  private readonly now: () => number;
  private readonly cursors = new Map<string, Cursor>();
  private readonly receipts = new Map<string, Receipt>();
  private readonly plans = new Map<string, PlanReference>();
  private readonly captureFault = new Map<Source, string>();

  constructor(authority: ArchiveAuthority, now: () => number = Date.now) {
    this.authority = authority;
    this.now = now;
  }

  capture(owner: string, source: Source): Capture | undefined {
    let lease: ArchiveLease | undefined;
    try { lease = this.authority.capture(owner, source); } catch { return; }
    if (!lease) return;
    const grant = lease;
    return Object.assign((row: ArchiveInput) => {
      try { this.authority.put(grant, row); }
      catch {
        // An optional archive must not break the live reply. A genuine storage
        // failure under this grant makes subsequent coverage visibly partial.
        if (this.authority.allows(grant)) this.captureFault.set(source, grant.stamp);
      }
    }, {since: grant.since});
  }

  reader(source: Source) {
    return {
      historyOwner: () => this.authority.historyOwner(source),
      readSelectedHistory: input => this.read(source, input),
      responseGuard: id => () => this.receipts.get(id)?.lease.source === source && !!this.responseContext(id),
    } satisfies SelectedHistoryReader;
  }

  materializedRead(id: string, source: Source, kind: string) {
    const receipt = this.receipts.get(id);
    return receipt?.lease.source === source && !!receipt.selections?.includes(kind) && !!this.responseContext(id);
  }

  responseContext(id: string) {
    const receipt = this.receipts.get(id);
    if (!receipt) return;
    const guard = () => {
      if (this.receipts.get(id) !== receipt) return false;
      if (this.allowed(receipt) && this.versionsMatch(receipt)) return true;
      this.receipts.delete(id);
      return false;
    };
    if (guard()) return {owner: receipt.lease.owner, guard, recallAllowed: () =>
      this.now() >= receipt.issuedAt && this.now() < receipt.evidenceExpiry &&
      this.authority.allows(receipt.lease) && this.versionsMatch(receipt)};
  }

  private versionsMatch(receipt: Receipt) {
    const versions = receipt.versions;
    if (!versions) return true;
    try {
      // Empty destination pages still depend on an accessible archive.
      const rows = this.authority.recordsById(receipt.lease, versions.map(version => version.id));
      return versions.every((version, index) => rows[index] && digest(rows[index]) === version.digest);
    } catch { return false; }
  }

  planDestination(reference: string) {
    const plan = this.plans.get(reference);
    if (!plan) return;
    if (!this.allowed(plan)) { this.plans.delete(reference); return; }
    const receipt = this.responseContext(plan.receiptId);
    if (!receipt || receipt.owner !== plan.lease.owner) return;
    try {
      const [row] = this.authority.recordsById(plan.lease, [plan.version.id]);
      if (!row || digest(row) !== plan.version.digest) return;
      const point = designatedPoint(row);
      if (!point) return;
      const guard = () => this.plans.get(reference) === plan && receipt.guard();
      return {owner: receipt.owner, ...point, receiptId: plan.receiptId, guard};
    } catch { return; }
  }

  sealPlan(reference: string) {
    const point = this.planDestination(reference);
    const plan = this.plans.get(reference);
    if (!point || !plan) return;
    const binding = this.sealPlanVersion(plan.lease, plan.version);
    if (binding) return {owner: point.owner, latitude: point.latitude, longitude: point.longitude,
      requestedAt: point.requestedAt, binding, guard: point.guard};
  }

  private sealPlanVersion(lease: ArchiveLease, version: z.infer<typeof planVersion>) {
    const plain = Buffer.from(JSON.stringify(version));
    try { return this.authority.sealBinding(lease, planBindingPurpose, plain); }
    catch { return; }
    finally { plain.fill(0); }
  }

  private resolveDesignatedPlan(owner: string, binding: string) {
    const opened = this.authority.openBinding(owner, 'mobility', planBindingPurpose, binding);
    if (typeof opened === 'string') return opened;
    try {
      const version = planVersion.parse(JSON.parse(opened.plain.toString('utf8')));
      const [row] = this.authority.recordsById(opened.lease, [version.id]);
      if (!row || digest(row) !== version.digest) return 'retired';
      if (this.now() < row.availableAtMs) return 'unavailable';
      const point = designatedPoint(row);
      if (!point) return 'unavailable';
      return {point, lease: opened.lease, version: {id: version.id, digest: version.digest}, metadata: version.metadata, evidenceExpiry: row.expiresAtMs};
    } catch { return 'unavailable'; }
    finally { opened.plain.fill(0); }
  }

  compareDesignatedPlans(owner:string,first:string,second:string) {
    const a=this.resolveDesignatedPlan(owner,first), b=this.resolveDesignatedPlan(owner,second);
    if(typeof a==='string' || typeof b==='string') return;
    return a.version.id===b.version.id ? 'same' : 'different';
  }

  bindingStatus(owner: string, binding: string): 'current' | 'retired' | 'unavailable' {
    const result = this.resolveDesignatedPlan(owner, binding);
    return typeof result === 'string' ? result : 'current';
  }

  inspectDesignatedPlan(owner: string, binding: string) {
    const result = this.resolveDesignatedPlan(owner, binding);
    if (typeof result !== 'string') return result.point;
  }

  withPlanLabel(owner: string, binding: string, label: string, description: string) {
    const metadata = planMetadata.safeParse({label, description});
    if (!metadata.success) return;
    const result = this.resolveDesignatedPlan(owner, binding);
    if (typeof result !== 'string') return this.sealPlanVersion(result.lease, {...result.version, metadata: metadata.data});
  }

  planLabel(owner: string, binding: string) {
    const result = this.resolveDesignatedPlan(owner, binding);
    if (typeof result !== 'string' && result.metadata) return {...result.point, ...result.metadata};
  }

  readDesignatedPlan(owner: string, binding: string) {
    const plan = this.resolveDesignatedPlan(owner, binding);
    if (typeof plan === 'string') return;
    const now = this.now();
    const expires = Math.min(now + lifetime, plan.evidenceExpiry);
    const receiptId = remember(this.receipts, {lease: plan.lease, issuedAt: now, expires,
      evidenceExpiry: plan.evidenceExpiry, versions: [plan.version]}, now, 96);
    return {owner, ...plan.point, receiptId, guard: () => !!this.responseContext(receiptId)};
  }

  forecastsForDestination(point: WeatherPoint, owner: string, window: ForecastWindow, fields: readonly string[], cursor?: string): ForecastPage {
    if (![window.start_at, window.end_at, window.known_at].every(time => instant.safeParse(time).success) ||
        Date.parse(window.end_at) - Date.parse(window.start_at) > SEVEN_DAYS_MS) throw invalid();
    const key = digest([owner, point.latitude, point.longitude, window.start_at, window.end_at, window.known_at, fields]);
    const page = this.read('weather', cursor === undefined ? {...window, fields: [...fields], limit: maximumSourceRecords} : {cursor},
      {owner, point, key});
    if (!('response_context' in page) || !page.response_context) return {...unavailable(), status: 'unavailable', receiptIds: []};
    return {status: page.next_cursor || page.status === 'partial' ? 'partial' : page.entries.length ? 'available' : 'empty',
      entries: page.entries, receiptIds: page.response_context.arguments.archive_read_ids, next_cursor: page.next_cursor};
  }

  private allowed(ref: Reference) {
    const now = this.now();
    return ref.issuedAt <= now && now < ref.expires && this.authority.allows(ref.lease);
  }

  private select(source: Source, input: HistoryPageInput, destinationKey?: string): Selection | undefined {
    if ('cursor' in input) {
      const saved = this.cursors.get(input.cursor);
      if (!saved || saved.source !== source || saved.destinationKey !== destinationKey) throw changed();
      if (!this.allowed(saved)) { this.cursors.delete(input.cursor); throw changed(); }
      return saved;
    }
    const now = this.now();
    const start = Date.parse(input.start_at), end = Date.parse(input.end_at);
    const known = input.known_at === undefined ? now : Date.parse(input.known_at);
    const supported: readonly string[] = environmentFields[source];
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end || end - start > 366 * 86_400_000 ||
        !Number.isSafeInteger(known) || known > now || (input.known_at !== undefined && source !== 'weather') ||
        !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 50 ||
        !input.fields.length || new Set(input.fields).size !== input.fields.length ||
        !input.fields.every(field => supported.includes(field))) throw invalid();
    const owner = this.authority.historyOwner(source);
    const lease = owner && this.authority.capture(owner, source);
    if (!lease) return;
    return {lease, source, fields: [...input.fields], window: {start, end}, issuedAt: now, expires: now + lifetime, destinationKey,
      query: {fromMs: start, toMs: end, knownAtMs: known, limit: Math.min(input.limit, maximumSourceRecords), maxBytes: 16 * 1024}};
  }

  private read(source: Source, input: HistoryPageInput, destination?: Destination) {
    const selection = this.select(source, input, destination?.key);
    if (!selection || (destination && selection.lease.owner !== destination.owner)) return unavailable();
    const {lease, fields, window, query} = selection;
    let expires = selection.expires;
    let evidenceExpiry = Infinity;
    let bytesLeft = pageBytes - 1536;
    let unsupported = 0, reduced = 0, unreadable = 0, capacityOmitted = false;
    const entries: object[] = [];
    const versions: Version[] = [];
    const plans: {entry: object; version: Version}[] = [];
    let position = query.cursor;
    // Different fields can occupy separate parts of one forecast or route.
    // Skip unrelated parts locally, keeping a firm work bound on sparse windows.
    for (let scan = 0; scan < 4; scan++) {
      let batch: ReturnType<ArchiveAuthority['read']>;
      try { batch = this.authority.read(lease, {...query, cursor: position}); }
      catch {
        if (!this.authority.allows(lease) || 'cursor' in input) throw changed();
        return unavailable();
      }
      capacityOmitted ||= batch.capacityOmitted;
      for (const [index, row] of batch.records.entries()) {
        expires = Math.min(expires, row.expiresAtMs);
        evidenceExpiry = Math.min(evidenceExpiry, row.expiresAtMs);
        if (row.version !== 1) { unsupported++; continue; }
        try {
          if (destination && !forecastForSpecifiedPoint(row, destination.point)) continue;
          const budget = bytesLeft - 512 * (batch.records.length - index - 1);
          const {entry, reduced: limited} = project(source, row, fields, window, budget);
          if (!entry) continue;
          entries.push(entry);
          bytesLeft -= byteSize(entry) + 1;
          if (destination || (source === 'mobility' && 'endpoints' in entry && archivedPlanDestination(row))) {
            const version = {id: row.id, digest: digest(row)};
            versions.push(version);
            if (source === 'mobility') plans.push({entry, version});
          }
          if (limited) reduced++;
        } catch { unreadable++; }
      }
      position = batch.nextCursor ?? undefined;
      if (entries.length || !position) break;
    }
    const selections = new Set<string>();
    for (const entry of entries) {
      const row = entry as {
        kind?: string; forecast?: unknown[]; satellite_precipitation?: {areas?: unknown[]};
        plan?: {candidates?: unknown[]}; geometry?: {value?: string}; steps?: {values?: unknown[]};
        terrain_status?: string; terrain?: object; terrain_details?: object;
      };
      if (row.kind === 'model_forecast' && row.forecast?.length) selections.add(row.kind);
      if (row.kind === 'satellite_precipitation_rate_estimate' && row.satellite_precipitation?.areas?.length) selections.add(row.kind);
      if (row.plan?.candidates?.length || row.geometry?.value || row.steps?.values?.length) selections.add('plan');
      if ((row.terrain || row.terrain_details) && ['available', 'partial', 'endpoint_models_only'].includes(row.terrain_status ?? '')) {
        selections.add('terrain');
      }
    }
    const ref = {lease, issuedAt: selection.issuedAt, expires, evidenceExpiry, selections: [...selections],
      ...(destination || versions.length ? {versions} : {})};
    if (!this.allowed(ref)) throw changed();
    const now = this.now();
    const id = remember(this.receipts, ref, now, 96);
    for (const {entry, version} of plans) {
      const plan = {lease, issuedAt: ref.issuedAt, expires, version, receiptId: id};
      Object.assign(entry, {plan_ref: remember(this.plans, plan, now, 96)});
    }
    const next = position ? remember(this.cursors, {...selection, expires, query: {...query, cursor: position}}, now, 40) : null;
    const failed = this.captureFault.get(source) === lease.stamp;
    const partial = capacityOmitted || failed || unsupported > 0 || unreadable > 0 || reduced > 0 || (!entries.length && !!next);
    return {
      status: partial ? 'partial' : entries.length ? 'available' : 'empty',
      entries, next_cursor: next,
      coverage: {returned_records: entries.length, capacity_omitted: capacityOmitted, capture_error_this_grant_since_restart: failed,
        unsupported_version_records: unsupported, unreadable_records: unreadable, reduced_records: reduced, more_pages: !!next,
        known_at: new Date(query.knownAtMs!).toISOString(), scope: 'retained_authorized_records_only'},
      response_context: {tool: 'respond_to_context', arguments: {archive_read_ids: [id]}, expires_no_later_than: new Date(expires).toISOString()},
    };
  }
}
