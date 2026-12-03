import { createHmac, randomUUID } from 'node:crypto';
import { commandParameter, describeParameter, deviceProfile, type SwitchBotKind } from './catalog.ts';

export interface SwitchBotCredentials { token: string; secret: string }
export interface SwitchBotDevice {
  /** Internal provider ID, never publish in a tool response. */
  id: string;
  name: string;
  type: string;
  kind: SwitchBotKind;
  readable: boolean;
  statusFields?: string[];
  statusNote?: string;
  operations: { command: string; parameter: string; required_device_mode?: string }[];
}

type ErrorCode = 'SWITCHBOT_ACCESS_OR_QUOTA' | 'SWITCHBOT_RATE_LIMITED' | 'SWITCHBOT_OFFLINE' |
  'SWITCHBOT_HUB_OFFLINE' | 'SWITCHBOT_DEVICE_NOT_FOUND' | 'SWITCHBOT_UNSUPPORTED' | 'SWITCHBOT_INVALID_PARAMETER' |
  'SWITCHBOT_MODE_UNSUPPORTED' | 'SWITCHBOT_INVALID_RESPONSE' | 'SWITCHBOT_UNAVAILABLE' | 'SWITCHBOT_COMMAND_UNCERTAIN';

export class SwitchBotProviderError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) { super(code); this.code = code; }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function safeText(value: unknown, length: number): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= length && !/[\u0000-\u001f\u007f]/u.test(value);
}
function providerId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function discovered(raw: unknown, kind: SwitchBotKind): SwitchBotDevice | undefined {
  if (!record(raw) || !providerId(raw.deviceId)) return;
  const type = kind === 'physical' ? raw.deviceType : raw.remoteType;
  if (!safeText(type, 120)) return;
  const profile = raw.enableCloudService === false ? undefined : deviceProfile(type, kind);
  const name = safeText(raw.deviceName, 160) && raw.deviceName !== raw.deviceId ? raw.deviceName : type;
  return {
    id: raw.deviceId, name, type, kind, readable: !!profile?.fields.length, statusFields: profile?.fields ?? [],
    statusNote: profile?.statusNote,
    operations: Object.entries(profile?.commands ?? {}).map(([command, spec]) => ({
      command, parameter: describeParameter(spec), required_device_mode: profile?.commandModes?.[command],
    })),
  };
}

async function responseJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024) { await reader.cancel(); throw new Error(); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export class SwitchBotProvider {
  readonly #credentials: SwitchBotCredentials;
  readonly #fetch: typeof fetch;
  readonly #signal?: AbortSignal;
  constructor(credentials: SwitchBotCredentials, request: typeof fetch = fetch, signal?: AbortSignal) {
    this.#credentials = credentials;
    this.#fetch = request;
    this.#signal = signal;
  }
  async #request(path: string, command?: { command: string; parameter: unknown; commandType: 'command' }) {
    const { token, secret } = this.#credentials;
    const t = Date.now().toString(), nonce = randomUUID();
    const sign = createHmac('sha256', secret).update(token + t + nonce).digest('base64');
    const timeout = AbortSignal.timeout(15_000);
    let response: Response;
    try {
      response = await this.#fetch('https://api.switch-bot.com/v1.1/devices' + path, {
        method: command ? 'POST' : 'GET', redirect: 'error',
        signal: this.#signal ? AbortSignal.any([timeout, this.#signal]) : timeout,
        headers: { Authorization: token, sign, t, nonce, 'Content-Type': 'application/json' },
        body: command ? JSON.stringify(command) : undefined,
      });
    } catch { throw new SwitchBotProviderError(command ? 'SWITCHBOT_COMMAND_UNCERTAIN' : 'SWITCHBOT_UNAVAILABLE'); }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 401 || response.status === 403) throw new SwitchBotProviderError('SWITCHBOT_ACCESS_OR_QUOTA');
      if (response.status === 429) throw new SwitchBotProviderError('SWITCHBOT_RATE_LIMITED');
      throw new SwitchBotProviderError(command ? 'SWITCHBOT_COMMAND_UNCERTAIN' : 'SWITCHBOT_UNAVAILABLE');
    }
    let result;
    try { result = await responseJson(response); } catch {}
    if (!record(result) || typeof result.statusCode !== 'number') {
      throw new SwitchBotProviderError(command ? 'SWITCHBOT_COMMAND_UNCERTAIN' : 'SWITCHBOT_INVALID_RESPONSE');
    }
    switch (result.statusCode) {
      case 100: return result.body;
      case 151: case 160: throw new SwitchBotProviderError('SWITCHBOT_UNSUPPORTED');
      case 152: throw new SwitchBotProviderError('SWITCHBOT_DEVICE_NOT_FOUND');
      case 161: throw new SwitchBotProviderError('SWITCHBOT_OFFLINE');
      case 171: throw new SwitchBotProviderError('SWITCHBOT_HUB_OFFLINE');
      default: throw new SwitchBotProviderError(command ? 'SWITCHBOT_COMMAND_UNCERTAIN' : 'SWITCHBOT_UNAVAILABLE');
    }
  }

  async list(): Promise<SwitchBotDevice[]> {
    const raw = await this.#request('');
    if (!record(raw) || !Array.isArray(raw.deviceList) || !Array.isArray(raw.infraredRemoteList)) {
      throw new SwitchBotProviderError('SWITCHBOT_INVALID_RESPONSE');
    }
    const rows = [
      ...raw.deviceList.map(value => discovered(value, 'physical')),
      ...raw.infraredRemoteList.map(value => discovered(value, 'ir')),
    ];
    const counts = new Map<string, number>();
    for (const row of rows) if (row) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
    return rows.filter((row): row is SwitchBotDevice => !!row && counts.get(row.id) === 1);
  }

  async status(device: SwitchBotDevice): Promise<Record<string, string | number | boolean>> {
    const profile = deviceProfile(device.type, device.kind);
    if (!device.readable || !profile?.fields.length || !providerId(device.id)) throw new SwitchBotProviderError('SWITCHBOT_UNSUPPORTED');
    const raw = await this.#request('/' + device.id + '/status');
    if (!record(raw) || (raw.deviceId !== undefined && raw.deviceId !== device.id)) throw new SwitchBotProviderError('SWITCHBOT_INVALID_RESPONSE');
    if (raw.online === false || (typeof raw.onlineStatus === 'string' && raw.onlineStatus.toLowerCase() === 'offline')) {
      throw new SwitchBotProviderError('SWITCHBOT_OFFLINE');
    }
    const fields: Record<string, string | number | boolean> = {};
    for (const field of profile.fields) {
      const requiredMode = profile.fieldModes?.[field];
      if (requiredMode && raw.deviceMode !== requiredMode) continue;
      const value = raw[field];
      if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) || safeText(value, 120)) fields[field] = value;
    }
    return fields;
  }

  async command(device: SwitchBotDevice, command: string, parameter = 'default', beforeSend?: () => void): Promise<void> {
    const profile = deviceProfile(device.type, device.kind);
    const commands = profile?.commands;
    if (!providerId(device.id) || !commands || !Object.hasOwn(commands, command) ||
      !device.operations.some(operation => operation.command === command)) throw new SwitchBotProviderError('SWITCHBOT_UNSUPPORTED');
    const value = typeof parameter === 'string' ? commandParameter(commands[command], parameter) : undefined;
    if (value === undefined) throw new SwitchBotProviderError('SWITCHBOT_INVALID_PARAMETER');
    const requiredMode = profile.commandModes?.[command];
    const currentMode = requiredMode && (await this.status(device)).deviceMode;
    // Authority and the original reference can expire while the mode is read.
    beforeSend?.();
    if (this.#signal?.aborted) throw new SwitchBotProviderError('SWITCHBOT_UNAVAILABLE');
    if (requiredMode && currentMode !== requiredMode) throw new SwitchBotProviderError('SWITCHBOT_MODE_UNSUPPORTED');
    await this.#request('/' + device.id + '/commands', { commandType: 'command', command, parameter: value });
  }
}
