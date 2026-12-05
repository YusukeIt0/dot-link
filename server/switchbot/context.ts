import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import { ChangeSignal } from '../changes.ts';
import { ToolRejection } from '../tool-response.ts';
import { SwitchBotProvider, SwitchBotProviderError, type SwitchBotCredentials, type SwitchBotDevice } from './provider.ts';
import { commandParameter, deviceProfile } from './catalog.ts';
import { operationArguments, readArguments, type SwitchBotOperationIntent } from './tools.ts';

const ownerId = z.string().regex(/^[a-f0-9]{64}$/);
const consentSchema = z.discriminatedUnion('enabled', [
  z.object({version: z.literal(1), enabled: z.literal(false)}).strict(),
  z.object({version: z.literal(1), enabled: z.literal(true), owner: ownerId, generation: z.string().uuid(), grant: z.uuid().optional(), operations: z.boolean()}).strict(),
]);
type Consent = z.infer<typeof consentSchema>;
type Lease = Extract<Consent, {enabled: true}>;
const stopped: Consent = {version: 1, enabled: false};
const controls = z.object({
  protocol: z.literal(1), epoch: z.string().uuid(), enabled: z.boolean(), operations: z.boolean(),
}).strict();
const ttl = 5 * 60_000;
const binding = z.object({
  accountGeneration: z.uuid(), grant: z.uuid(), id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  kind: z.enum(['physical','ir']), type: z.string().min(1).max(120),
}).strict();
/** Private to the Home source and its encrypted owner assertions. */
export type SwitchBotBinding = z.infer<typeof binding>;
export const validateSwitchBotBinding = (value:unknown) => binding.parse(value);
type Receipt = {owner: string; expires: number; lease: Lease; sourceGuard?: () => boolean};
type DeviceRead = Receipt & {
  device: SwitchBotDevice;
  designationVersion?: string;
  names?:OperationNames;
  attempt?: {command: string; parameter?: string; intent?: string; result: Promise<OperationResult>};
};
export type OperationNames={inventory:readonly string[];selected:number};
export type HomeOperationScope={owner:string;key:string;version:string;names?:OperationNames;command:string;parameter:string;parameterFormat:string;commands:string[]};
export type HomeOperationGuard = (() => boolean) & {singleUse?: boolean};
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
  // A new device reference cannot repeat a one-off, pending or uncertain command.
  private scopedAttempts = new Map<string, {deviceRef: string; active: () => boolean; state: 'pending'|'accepted'|'uncertain'}>();
  private boundDevices = new Map<string, Pick<SwitchBotDevice,'kind'|'type'>>();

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
        else if (saved.enabled && !saved.grant) this.save({...saved, grant: randomUUID()});
        else this.consent = saved;
      }
    } catch { this.storageAvailable = false; }
  }
  private invalidate(changeSettings = true) {
    this.controller.abort();
    this.controller = new AbortController();
    this.devices.clear();
    this.reads.clear();
    this.boundDevices.clear();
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
      this.options.generation() === lease.generation && this.options.ownerAuthorized(lease.owner) && !this.options.ownerRevoked?.(lease.owner);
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
      const grant = this.consent.enabled && this.consent.owner === owner && this.consent.generation === generation
        ? this.consent.grant : undefined;
      this.save({version: 1, enabled: true, owner, generation, grant: grant ?? randomUUID(), operations});
    }
    return this.status(owner);
  }
  revokeOwner(owner: string) {
    if (this.consent.enabled && this.consent.owner === owner) this.save(stopped);
  }
  close() {
    this.closed = true;
    this.scopedAttempts.clear();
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
  private registerReceipt(lease: Lease, sourceGuard?: () => boolean) {
    this.check(lease);
    if (sourceGuard && !sourceGuard()) throw stale();
    const id = randomUUID(), expires = this.now() + ttl;
    this.reads.set(id, {owner: lease.owner, lease, expires, sourceGuard});
    while (this.reads.size > 1024) this.reads.delete(this.reads.keys().next().value!);
    return {tool: 'respond_to_context', arguments: {switchbot_read_ids: [id]}, expires_no_later_than: new Date(expires).toISOString()};
  }
  responseContext(id: string) {
    const read = this.reads.get(id);
    if (!read) throw stale();
    const recallAllowed = () => this.current(read.lease) && (!read.sourceGuard || read.sourceGuard());
    const guard = () => this.reads.has(id) && this.now() < read.expires && recallAllowed();
    if (!guard()) throw stale();
    return {owner: read.owner, guard, recallAllowed};
  }
  private deviceRef(id: string, lease: Lease) {
    const ref = this.devices.get(id);
    if (!ref || ref.lease !== lease || ref.expires <= this.now() || (ref.sourceGuard && !ref.sourceGuard())) throw stale();
    return ref;
  }
  /** Discovery validates a reference the caller already holds without querying the provider. */
  selectableDevice(id: string, source: 'inventory'|'designation', evidence: 'state'|'operations') {
    try {
      const selected = this.deviceRef(id, this.lease());
      if ((source === 'designation') !== Boolean(selected.sourceGuard)) return false;
      return evidence === 'state' ? selected.device.readable : selected.device.operations.length > 0;
    } catch { return false; }
  }
  private describe(device: SwitchBotDevice, lease: Lease, sourceGuard?: () => boolean, designationVersion?: string, names?:OperationNames) {
    const device_ref = randomUUID();
    this.devices.set(device_ref, {owner:lease.owner, device, lease, expires:this.now()+ttl, sourceGuard, designationVersion, names});
    while (this.devices.size > 4096) this.devices.delete(this.devices.keys().next().value!);
    return {device_ref, name:device.name, type:device.type, kind:device.kind, readable:device.readable,
      observable_fields:device.statusFields ?? [], status_note:device.statusNote, operations:device.operations};
  }
  /** Provider IDs never cross the public tool or companion boundary. A new box
   * with the same name and an ID reused for another kind are different targets. */
  private match(inventory: readonly SwitchBotDevice[], expected: Pick<SwitchBotDevice,'id'|'kind'|'type'>) {
    const matches = inventory.filter(row => row.id === expected.id);
    if (matches.length === 1 && matches[0].kind === expected.kind && matches[0].type === expected.type) return matches[0];
  }
  private matching(inventory: readonly SwitchBotDevice[], expected: Pick<SwitchBotDevice,'id'|'kind'|'type'>) {
    const device=this.match(inventory,expected);
    if (!device) throw stale();
    return device;
  }
  private async inventory(client: Provider, lease: Lease) {
    const inventory = await client.list();
    this.check(lease);
    if (this.boundDevices.size) {
      const byId = new Map<string, SwitchBotDevice | undefined>();
      for (const device of inventory) byId.set(device.id, byId.has(device.id) ? undefined : device);
      for (const [id,known] of this.boundDevices) {
        const device = byId.get(id);
        if (!device || device.kind !== known.kind || device.type !== known.type) this.boundDevices.delete(id);
      }
    }
    return inventory;
  }
  private track(device: SwitchBotDevice) {
    let current = this.boundDevices.get(device.id);
    if (!current) {
      current = {kind:device.kind,type:device.type};
      this.boundDevices.set(device.id,current);
      if (this.boundDevices.size > 4096) this.boundDevices.delete(this.boundDevices.keys().next().value!);
    }
    return () => this.boundDevices.get(device.id) === current;
  }
  bindingStatus(owner: string, target: SwitchBotBinding): 'active' | 'unavailable' | 'retired' {
    this.maintain();
    if (this.closed || !this.storageAvailable) return 'unavailable';
    const lease = this.consent;
    if (!lease.enabled || lease.owner !== owner || lease.generation !== target.accountGeneration || lease.grant !== target.grant)
      return 'retired';
    return this.current(lease) ? 'active' : 'unavailable';
  }
  designationReceipt(owner:string,target:SwitchBotBinding,versionGuard:()=>boolean) {
    const lease=this.lease();
    if (this.bindingStatus(owner,target)!=='active') throw stale();
    return this.registerReceipt(lease,versionGuard);
  }
  /** An explicitly selected, current inventory reference is the sole way to
   * establish the source binding retained by the owner's designation. */
  async bindDesignation(owner: string, ref: string, identifies?: (device:SwitchBotDevice)=>boolean) {
    const [device]=await this.bindDesignations(owner,[{ref,identifies}]);
    return device;
  }
  async bindDesignations(owner:string, choices:readonly {ref:string;identifies?:(device:SwitchBotDevice)=>boolean}[]) {
    const lease=this.lease();
    if(lease.owner!==owner || !lease.grant || !choices.length || choices.length>4) throw unavailable();
    const grant=lease.grant;
    const selected=choices.map(choice=>this.deviceRef(choice.ref,lease));
    try {
      const client=await this.client(lease);
      this.check(lease);
      const inventory=await this.inventory(client,lease);
      return choices.map(({ref,identifies},index)=>{
        const prior=selected[index],device=this.matching(inventory,prior.device);
        if(identifies) {
          const named=inventory.filter(identifies);
          if(named.length!==1 || named[0]!==device) {
            throw new ToolRejection('designation_part_unverified','The quoted target must identify this device uniquely in the current household.');
          }
        }
        const stillPresent=this.track(device);
        const guard=()=>this.current(lease) && stillPresent() && this.devices.get(ref)===prior &&
          this.now()<prior.expires && (!prior.sourceGuard || prior.sourceGuard());
        if(!guard()) throw stale();
        const binding:SwitchBotBinding={accountGeneration:lease.generation,grant,id:device.id,kind:device.kind,type:device.type};
        return {binding,name:device.name,guard};
      });
    } catch(error) {this.providerError(error,lease);}
  }
  /** Rebind only inside this grant using current inventory. Neither the name
   * nor an owner-provided room description serves as a provider identity. */
  async resolveDesignation(owner: string, target: SwitchBotBinding, versionGuard: () => boolean) {
    const [device] = await this.resolveDesignations(owner,[{target,versionGuard}]);
    if (!device) throw stale();
    return device;
  }
  async resolveDesignations(owner: string, requests: readonly {target: SwitchBotBinding; versionGuard: () => boolean; designationVersion?: string}[]) {
    const lease = this.lease();
    if (requests.length > 8 || requests.some(({target,versionGuard}) =>
      this.bindingStatus(owner,target) !== 'active' || !versionGuard())) throw stale();
    if (!requests.length) return [];
    try {
      const client = await this.client(lease);
      this.check(lease);
      const inventory = await this.inventory(client,lease);
      const names=inventory.map(device=>device.name);
      return requests.map(({target,versionGuard,designationVersion}) => {
        if (!versionGuard()) throw stale();
        const device=this.match(inventory,target);
        if (!device) return undefined;
        const stillPresent = this.track(device);
        const guard = () => stillPresent() && versionGuard();
        const selectedNames={inventory:names,selected:inventory.indexOf(device)};
        return {...this.describe(device,lease,guard,designationVersion,selectedNames),response_context:this.registerReceipt(lease,guard)};
      });
    } catch (error) { this.providerError(error,lease); }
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
        const selected = ref.sourceGuard ? this.matching(await this.inventory(client,lease),ref.device) : ref.device;
        this.check(lease);
        this.deviceRef(args.data.device_ref,lease);
        if (!selected.readable) throw new ToolRejection('switchbot_status_unsupported', 'This device offers no readable state.');
        const state = await client.status(selected);
        this.check(lease);
        this.deviceRef(args.data.device_ref,lease);
        return {status: Object.keys(state).length ? 'available' : 'no_observations', source: 'SwitchBot', device_ref: args.data.device_ref, state, status_note: selected.statusNote,
          retrieved_at: new Date(this.now()).toISOString(), response_context: this.registerReceipt(lease,ref.sourceGuard)};
      }
      const inventory = await this.inventory(client,lease);
      this.check(lease);
      const devices = inventory.map(device => this.describe(device,lease));
      return {status: 'available', source: 'SwitchBot', devices, operations_enabled: true,
        retrieved_at: new Date(this.now()).toISOString(), response_context: this.registerReceipt(lease)};
    } catch (error) { this.providerError(error, lease); }
  }
  /** An internal comparison key. It is never a public device ID or an operation permit. */
  operationScope(id: string, command: string, parameter = 'default'):HomeOperationScope|undefined {
    const lease = this.lease();
    const selected = this.deviceRef(id,lease);
    const {device, designationVersion} = selected;
    const profile = deviceProfile(device.type,device.kind);
    if (!designationVersion || !selected.sourceGuard || !profile?.commands ||
        !Object.hasOwn(profile.commands,command) || !device.operations.some(item=>item.command===command) ||
        commandParameter(profile.commands[command],parameter)===undefined) return;
    const identity=JSON.stringify([lease.owner, lease.generation, lease.grant, designationVersion,
      device.id, device.kind, device.type, command, parameter]);
    return {owner:lease.owner,key:createHash('sha256').update(identity).digest('base64url'),version:designationVersion,
      names:selected.names,command,parameter,parameterFormat:profile.commands[command],
      commands:device.operations.map(operation=>operation.command)};
  }

  async operate(raw: unknown, authority?:(owner:string,intent:SwitchBotOperationIntent,scope?:HomeOperationScope)=>HomeOperationGuard) {
    const p = operationArguments.safeParse(raw);
    if (!p.success) throw invalid();
    const {device_ref, command, parameter,operation_intent} = p.data;
    const lease = this.lease();
    const read = this.deviceRef(device_ref, lease);
    // A repeat of the complete original request only reads its outcome. Keep
    // the source lease and designation current, even if the original is pending.
    const intentId = operation_intent && createHash('sha256').update(JSON.stringify(operation_intent)).digest('base64url');
    if (read.attempt) {
      if (read.attempt.command !== command || read.attempt.parameter !== parameter || read.attempt.intent !== intentId) {
        throw new ToolRejection('switchbot_operation_conflict', 'This reference already identifies a different operation.');
      }
      if (operation_intent && !authority) throw new ToolRejection('switchbot_operation_intent_unavailable','Home operation evidence is unavailable.');
      try {
        return await read.attempt.result;
      } finally {
        await this.client(lease);
        this.check(lease);
        this.deviceRef(device_ref, lease);
      }
    }
    const retained = operation_intent && 'instruction_ref' in operation_intent ? operation_intent.instruction_ref : undefined;
    const scope = operation_intent && read.designationVersion ? this.operationScope(device_ref,command,parameter) : undefined;
    const acceptIntent = operation_intent && authority ? authority(lease.owner,operation_intent,scope) : undefined;
    const checkIntent = () => {
      if ((read.sourceGuard || operation_intent) && !acceptIntent?.())
        throw new ToolRejection('switchbot_operation_intent_unavailable','This Home operation needs a current applicable owner request or standing instruction.');
    };
    checkIntent();
    if (!read.device.operations.some(item => item.command === command)) {
      throw new ToolRejection('switchbot_unsupported', messages.SWITCHBOT_UNSUPPORTED);
    }
    const attemptId = retained ?? (operation_intent?.kind==='current_request' && scope
      ? JSON.stringify([operation_intent.utterance_id,scope.key]) : undefined);
    if (attemptId && acceptIntent) {
      for (const [id, attempt] of this.scopedAttempts) if (!attempt.active()) this.scopedAttempts.delete(id);
      const prior=this.scopedAttempts.get(attemptId);
      if (prior?.state==='accepted') throw new ToolRejection('switchbot_operation_consumed','This one-time operation was already accepted.');
      if (prior) throw new ToolRejection('switchbot_command_uncertain','The prior operation is pending or uncertain. Keep its original reference.');
      if (this.scopedAttempts.size>=96) throw unavailable();
      this.scopedAttempts.set(attemptId,{deviceRef:device_ref,active:acceptIntent,state:'pending'});
    }
    const result = this.dispatch(lease, device_ref, read.device, command, parameter, checkIntent);
    if (attemptId) {
      const settle=(outcome:'accepted'|'uncertain'|'failed')=>{
        const attempt=this.scopedAttempts.get(attemptId);
        if (attempt?.deviceRef!==device_ref) return;
        if (outcome==='uncertain' || (outcome==='accepted' && (acceptIntent?.singleUse || operation_intent?.kind==='current_request'))) {
          attempt.state=outcome;
        } else this.scopedAttempts.delete(attemptId);
      };
      void result.then(()=>settle('accepted'),error=>{
        settle(error instanceof ToolRejection && error.reason==='switchbot_command_uncertain' ? 'uncertain' : 'failed');
      });
    }
    read.attempt = {command, parameter, intent:intentId, result};
    return result;
  }
  private async dispatch(lease: Lease, ref: string, device: SwitchBotDevice, command: string, parameter: string|undefined,checkIntent:()=>void): Promise<OperationResult> {
    let sent = false;
    try {
      const client = await this.client(lease);
      this.check(lease);
      const inventory = await this.inventory(client,lease);
      this.check(lease);
      const reference = this.deviceRef(ref, lease);
      const currentDevice = this.matching(inventory,device);
      if ((!reference.sourceGuard && currentDevice.name !== device.name) ||
          !currentDevice.operations.some(op => op.command === command)) throw stale();
      checkIntent();
      sent = true;
      await client.command(currentDevice, command, parameter, () => {
        this.check(lease);
        this.deviceRef(ref, lease);
        checkIntent();
      });
      this.check(lease);
      return {status: 'accepted', physical_execution: 'unverified', response_context: this.registerReceipt(lease,reference.sourceGuard)};
    } catch (error) { this.providerError(error, lease, sent); }
  }
}
