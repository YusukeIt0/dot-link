export interface SwitchBotStatus {
  switchbotProtocol?: number;
  switchbotEpoch?: string | null;
  switchbotConfigured?: boolean;
  switchbotEnabled?: boolean;
  switchbotOperations?: boolean;
}

export type SwitchBotMode = 'off' | 'observe' | 'operate';

interface Options {
  target(): string | undefined;
  api(input: unknown): Promise<unknown>;
  changed(): void;
  now?: () => number;
}

export class SwitchBotSharing {
  private current: SwitchBotStatus = {};
  private target?: string;
  private seenAt = -Infinity;
  private pending = false;
  private failed = false;
  private options: Options;

  constructor(options: Options) { this.options = options; }
  receive(status: SwitchBotStatus) {
    this.target = this.options.target();
    this.seenAt = (this.options.now ?? Date.now)();
    this.current = status;
    this.options.changed();
  }
  reset() {
    this.failed = false;
    this.pending = false;
    this.receive({});
  }
  status() {
    const current = this.current;
    const supported = !!this.target && this.target === this.options.target() &&
      (this.options.now ?? Date.now)() - this.seenAt < 45_000 &&
      current.switchbotProtocol === 1 && typeof current.switchbotEpoch === 'string';
    const mode: SwitchBotMode = current.switchbotEnabled ? (current.switchbotOperations ? 'operate' : 'observe') : 'off';
    return { supported, mode, configured: current.switchbotConfigured === true, pending: this.pending, failed: this.failed };
  }
  async set(mode: SwitchBotMode) {
    if (this.pending) return;
    const target = this.target;
    this.failed = false;
    if (!this.status().supported) { this.failed = true; this.options.changed(); return; }
    this.pending = true;
    this.options.changed();
    try {
      const result = await this.options.api({
        protocol: 1, epoch: this.current.switchbotEpoch,
        enabled: mode !== 'off', operations: mode === 'operate',
      });
      if (target === this.options.target()) this.receive(result as SwitchBotStatus);
    } catch {
      if (target === this.options.target()) this.failed = true;
    } finally {
      if (target === this.options.target()) { this.pending = false; this.options.changed(); }
    }
  }
}
