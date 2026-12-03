import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { ChangeSignal } from '../changes.ts';
import { ToolRejection } from '../tool-response.ts';
import { SwitchBotProvider, SwitchBotProviderError, type SwitchBotCredentials, type SwitchBotDevice } from './provider.ts';
import { operationArguments, readArguments } from './tools.ts';

const ownerId = z.string().regex(/^[a-f0-9]{64}$/);
const consentSchema = z.discriminatedUnion('enabled', [
  z.object({version: z.literal(1), enabled: z.literal(false)}).strict(),
  z.object({version: z.literal(1), enabled: z.literal(true), owner: ownerId, generation: z.string().uuid(), operations: z.boolean()}).strict(),
]);
type Consent = z.infer<typeof consentSchema>;
type Lease = Extract<Consent, {enabled: true}>;
const stopped: Consent = {version: 1, enabled: false};
const controls = z.object({
  protocol: z.literal(1), epoch: z.string().uuid(), enabled: z.boolean(), operations: z.boolean(),
}).strict();
const ttl = 5 * 60_000;
type Receipt = {owner: string; expires: number; lease: Lease};
type DeviceRead = Receipt & {
  device: SwitchBotDevice;
  attempt?: {command: string; parameter?: string; result: Promise<OperationResult>};
};
type OperationResult = {
  status: 'accepted'; physical_execution: 'unverified';
  response_context: {tool: string; arguments: {switchbot_read_ids: string[]}; expires_no_later_than: string};
};
type Provider = Pick<SwitchBotProvider, 'list' | 'status' | 'command'>;
interface Options {
  ownerAuthorized: (owner: string) => boolean;
  ownerRevoked?: (owner: string) => boolean;
  credentials: () => Promise<(SwitchBotCredentials & {generation: string}) | undefined>;
  generation: () => string | undefined;
  provider?: (credentials: SwitchBotCredentials, signal: AbortSignal) => Provider;
  now?: () => number;
}
const unavailable = () => new ToolRejection('switchbot_access_changed', 'SwitchBot sharing stopped, expired, or changed. Continue with permitted context.');
const credentialsUnavailable = () => new ToolRejection('switchbot_credentials_unavailable', 'SwitchBot credentials are unavailable on the Mac. Reconnect in Mac settings.');
const invalid = () => new ToolRejection('invalid_arguments', 'Use the declared SwitchBot tool arguments.');
const stale = () => new ToolRejection('switchbot_reference_expired', 'This reference expired or its access changed. Re-read if useful. Never obtain a new reference to retry an uncertain operation.');
const messages: Record<string, string> = {
  SWITCHBOT_ACCESS_OR_QUOTA: 'The provider denied access. Credentials or a shared API limit may be involved.',
  SWITCHBOT_RATE_LIMITED: 'SwitchBot rate-limited this request. Wait before reading again.',
  SWITCHBOT_OFFLINE: 'The device is reported offline.',
  SWITCHBOT_HUB_OFFLINE: 'The hub is reported offline.',
  SWITCHBOT_DEVICE_NOT_FOUND: 'SwitchBot could not find this device in the connected account.',
  SWITCHBOT_UNSUPPORTED: 'This device does not support the requested operation.',
  SWITCHBOT_MODE_UNSUPPORTED: 'SwitchBot did not report the mode required by this operation. No command was sent. Read the device state and its operation requirements before proposing another action.',
  SWITCHBOT_INVALID_PARAMETER: 'The parameter does not match the supported operation.',
  SWITCHBOT_INVALID_RESPONSE: 'SwitchBot returned an unusable response.',
  SWITCHBOT_UNAVAILABLE: 'SwitchBot is unavailable.',
  SWITCHBOT_COMMAND_UNCERTAIN: 'The command outcome is unknown. Do not repeat the command with a new reference.',
};

export class SwitchBotContext {
  readonly changes = new ChangeSignal();
  private readonly options: Options;
  private readonly path: string;
  private readonly now: () => number;
  private consent: Consent = stopped;
  private epoch: string = randomUUID();
  private accountGeneration?: string;
  private closed = false;
  private storageAvailable = true;
  private controller = new AbortController();
  private devices = new Map<string, DeviceRead>();
  private reads = new Map<string, Receipt>();

  constructor(path: string, options: Options) {
    this.path = path;
    this.accountGeneration = options.generation();
    this.options = options;
    this.now = options.now ?? Date.now;
    try {
      const stat = lstatSync(path, {throwIfNoEntry: false});
      if (stat) {
        if (!stat.isFile() || stat.size > 2048) throw new Error();
        const saved = consentSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
        // Earlier companions could grant observations alone. Stop that grant
        // until the owner explicitly shares again under the combined setting.
        if (saved.enabled && !saved.operations) this.save(stopped);
        else this.consent = saved;
      }
    } catch { this.storageAvailable = false; }
  }
  private invalidate(changeSettings = true) {
    this.controller.abort();
    this.controller = new AbortController();
    this.devices.clear();
    this.reads.clear();
    if (changeSettings) this.epoch = randomUUID();
    this.changes.emit();
  }
  private save(next: Consent) {
    const temp = this.path + '.' + randomUUID() + '.tmp';
    try {
      mkdirSync(dirname(this.path), {recursive: true, mode: 0o700});
      writeFileSync(temp, JSON.stringify(next), {mode: 0o600, flag: 'wx'});
      renameSync(temp, this.path);
      this.consent = next;
    } catch {
      this.storageAvailable = false;
      this.consent = stopped;
      throw new ToolRejection('switchbot_storage_unavailable', 'The Mac could not save SwitchBot sharing permissions.');
    } finally {
      this.invalidate();
      rmSync(temp, {force: true});
    }
  }
  private maintain() {
    const generation = this.options.generation();
    const changed = generation !== this.accountGeneration;
    this.accountGeneration = generation;
    if (this.consent.enabled && (this.consent.generation !== generation || this.options.ownerRevoked?.(this.consent.owner))) {
      // The optional integration cannot block status for other sources when
      // local storage fails. save() has already disabled this process's grant.
      try { this.save(stopped); } catch { /* Report unavailable via status. */ }
    } else if (changed) {
      this.invalidate();
    }
    const now = this.now();
    for (const map of [this.reads, this.devices]) {
      for (const [key, entry] of map) if (entry.expires <= now) map.delete(key);
    }
  }
  private current(lease: Lease) {
    return lease.operations && this.consent === lease && !this.closed && this.storageAvailable &&
      this.options.generation() === lease.generation && this.options.ownerAuthorized(lease.owner);
  }
  private check(lease: Lease) {
    if (!this.current(lease)) throw unavailable();
  }
  status(owner?: string) {
    this.maintain();
    const owns = !!owner && this.options.ownerAuthorized(owner) && (!this.consent.enabled || owner === this.consent.owner);
    const enabled = owns && this.consent.enabled && this.current(this.consent);
    return {switchbotProtocol: 1, switchbotEpoch: owns && this.storageAvailable && !this.closed ? this.epoch : null,
      switchbotConfigured: owns && !!this.options.generation(), switchbotEnabled: enabled,
      switchbotOperations: enabled};
  }
  async control(raw: unknown, owner: string) {
    const p = controls.safeParse(raw);
    if (!p.success || (!p.data.enabled && p.data.operations)) throw invalid();
    const {epoch, enabled, operations} = p.data;
    const authorize = () => {
      if (!ownerId.safeParse(owner).success || epoch !== this.status(owner).switchbotEpoch) throw unavailable();
    };
    authorize();
    // A legacy request for observations alone may only reduce access.
    if (!enabled || !operations) {
      this.save(stopped);
    } else {
      const generation = this.options.generation();
      if (!generation) throw credentialsUnavailable();
      const key = await this.options.credentials().catch(() => undefined);
      authorize();
      if (!key || key.generation !== generation || generation !== this.options.generation()) {
        if (this.consent.enabled) this.retireEvidence(this.consent);
        throw credentialsUnavailable();
      }
      this.save({version: 1, enabled: true, owner, generation, operations});
    }
    return this.status(owner);
  }
  revokeOwner(owner: string) {
    if (this.consent.enabled && this.consent.owner === owner) this.save(stopped);
  }
  close() {
    this.closed = true;
    this.invalidate();
  }
  private lease() {
    this.maintain();
    if (!this.consent.enabled) throw unavailable();
    this.check(this.consent);
    return this.consent;
  }
  private async client(lease: Lease) {
    this.check(lease);
    const key = await this.options.credentials().catch(() => undefined);
    this.check(lease);
    if (!key || key.generation !== lease.generation) {
      this.retireEvidence(lease);
      throw credentialsUnavailable();
    }
    return this.options.provider?.(key, this.controller.signal) ?? new SwitchBotProvider(key, fetch, this.controller.signal);
  }
  private retireEvidence(lease: Lease) {
    if (this.consent !== lease) return;
    // A later successful read may recover without changing the local settings.
    // Earlier responses, recall guards, and in-flight operations lose authority.
    this.consent = {...lease};
    this.invalidate(false);
  }
  private providerError(error: unknown, lease: Lease, afterDispatch = false): never {
    if (error instanceof ToolRejection) throw error;
    const code = error instanceof SwitchBotProviderError ? error.code : afterDispatch ? 'SWITCHBOT_COMMAND_UNCERTAIN' : 'SWITCHBOT_UNAVAILABLE';
    if (code === 'SWITCHBOT_ACCESS_OR_QUOTA') this.retireEvidence(lease);
    throw new ToolRejection(code.toLowerCase(), messages[code] ?? messages.SWITCHBOT_UNAVAILABLE);
  }
  private registerReceipt(lease: Lease) {
    this.check(lease);
    const id = randomUUID(), expires = this.now() + ttl;
    this.reads.set(id, {owner: lease.owner, lease, expires});
    while (this.reads.size > 1024) this.reads.delete(this.reads.keys().next().value!);
    return {tool: 'respond_to_context', arguments: {switchbot_read_ids: [id]}, expires_no_later_than: new Date(expires).toISOString()};
  }
  responseContext(id: string) {
    const read = this.reads.get(id);
    if (!read || !this.current(read.lease) || read.expires <= this.now()) throw stale();
    const guard = () => this.reads.has(id) && this.current(read.lease) && this.now() < read.expires;
    return {owner: read.owner, guard, recallAllowed: () => this.current(read.lease)};
  }
  private deviceRef(id: string, lease: Lease) {
    const ref = this.devices.get(id);
    if (!ref || ref.lease !== lease || ref.expires <= this.now()) throw stale();
    return ref;
  }
  async read(raw: unknown) {
    const args = readArguments.safeParse(raw === undefined ? {} : raw);
    if (!args.success) throw invalid();
    const lease = this.lease();
    const ref = args.data.device_ref && this.deviceRef(args.data.device_ref, lease);
    try {
      const client = await this.client(lease);
      this.check(lease);
      if (ref && args.data.device_ref) {
        this.deviceRef(args.data.device_ref, lease);
        if (!ref.device.readable) throw new ToolRejection('switchbot_status_unsupported', 'This device offers no readable state.');
        const state = await client.status(ref.device);
        this.check(lease);
        return {status: Object.keys(state).length ? 'available' : 'no_observations', source: 'SwitchBot', device_ref: args.data.device_ref, state, status_note: ref.device.statusNote,
          retrieved_at: new Date(this.now()).toISOString(), response_context: this.registerReceipt(lease)};
      }
      const inventory = await client.list();
      this.check(lease);
      const expires = this.now() + ttl;
      const devices = inventory.map(device => {
        const device_ref = randomUUID();
        this.devices.set(device_ref, {owner: lease.owner, device, lease, expires});
        return {device_ref, name: device.name, type: device.type, kind: device.kind, readable: device.readable,
          observable_fields: device.statusFields ?? [], status_note: device.statusNote, operations: device.operations};
      });
      while (this.devices.size > 4096) this.devices.delete(this.devices.keys().next().value!);
      return {status: 'available', source: 'SwitchBot', devices, operations_enabled: true,
        retrieved_at: new Date(this.now()).toISOString(), response_context: this.registerReceipt(lease)};
    } catch (error) { this.providerError(error, lease); }
  }
  async operate(raw: unknown) {
    const p = operationArguments.safeParse(raw);
    if (!p.success) throw invalid();
    const {device_ref, command, parameter} = p.data;
    const lease = this.lease();
    const read = this.deviceRef(device_ref, lease);
    if (read.attempt) {
      if (read.attempt.command !== command || read.attempt.parameter !== parameter) {
        throw new ToolRejection('switchbot_operation_conflict', 'This reference already identifies a different operation.');
      }
      await this.client(lease);
      this.check(lease);
      this.deviceRef(device_ref, lease);
      return read.attempt.result;
    }
    if (!read.device.operations.some(item => item.command === command)) {
      throw new ToolRejection('switchbot_unsupported', messages.SWITCHBOT_UNSUPPORTED);
    }
    const result = this.dispatch(lease, device_ref, read.device, command, parameter);
    read.attempt = {command, parameter, result};
    return result;
  }
  private async dispatch(lease: Lease, ref: string, device: SwitchBotDevice, command: string, parameter?: string): Promise<OperationResult> {
    let sent = false;
    try {
      const client = await this.client(lease);
      this.check(lease);
      const inventory = await client.list();
      const currentDevice = inventory.find(item => item.id === device.id && item.kind === device.kind && item.type === device.type && item.name === device.name);
      this.check(lease);
      this.deviceRef(ref, lease);
      if (!currentDevice || !currentDevice.operations.some(op => op.command === command)) throw stale();
      sent = true;
      await client.command(currentDevice, command, parameter, () => {
        this.check(lease);
        this.deviceRef(ref, lease);
      });
      this.check(lease);
      return {status: 'accepted', physical_execution: 'unverified', response_context: this.registerReceipt(lease)};
    } catch (error) { this.providerError(error, lease, sent); }
  }
}
