interface Options {
  synthesis: () => SpeechSynthesis | undefined;
  canSpeak: () => boolean;
  changed: () => void;
  failed: () => void;
  now: () => number;
  schedule: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelTimer: (timer: ReturnType<typeof setTimeout> | undefined) => void;
}

interface SpeechItem { speech: SpeechSynthesisUtterance; allowed: () => boolean; }

/** Owns playback and the quiet interval before wake input may resume. */
export class SpeechPlayback {
  private options: Options;
  private current?: SpeechItem;
  private queuedAt = 0;
  private cooldownUntil = 0;
  private recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  private cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  private deferred: SpeechItem[] = [];
  private stopped = false;

  constructor(options: Options) { this.options = options; }
  get active(): boolean {
    const synthesis = this.options.synthesis();
    return !!this.current || !!synthesis?.speaking || !!synthesis?.pending;
  }
  get blocksInput(): boolean { return this.active || this.options.now() < this.cooldownUntil; }

  speak(speech: SpeechSynthesisUtterance, allowed: () => boolean = () => true): void {
    if (this.stopped || !allowed()) return;
    this.deferred.push({speech, allowed});
    this.flush();
  }
  flush(): void {
    if (this.stopped || this.current || !this.options.canSpeak()) return;
    let item: SpeechItem | undefined;
    while ((item = this.deferred.shift())) {
      if (item.allowed()) { this.play(item); break; }
    }
  }
  /** Keep the native queue at one item so erasing a reply cannot cancel another. */
  private play(item: SpeechItem): void {
    this.current = item;
    this.queuedAt = this.options.now();
    this.options.changed();
    if (this.current !== item) return;
    item.speech.onend = () => this.complete(item);
    item.speech.onerror = () => {
      if (this.current !== item) return;
      this.options.failed(); this.complete(item);
    };
    try { this.options.synthesis()!.speak(item.speech); } catch { this.complete(item); }
    if (this.current === item) this.monitorCompletion();
  }
  private complete(item: SpeechItem): void {
    if (this.current !== item) return;
    this.current = undefined; this.finishCooldown(); this.flush();
  }
  reconcile(): void {
    this.deferred = this.deferred.filter(item => item.allowed());
    if (this.current && !this.current.allowed()) {
      this.current = undefined;
      this.options.synthesis()?.cancel();
      this.finishCooldown(); this.flush();
    }
  }
  cancel(): void {
    if (this.stopped) return;
    this.deferred.length = 0; this.current = undefined;
    this.options.synthesis()?.cancel(); this.finishCooldown();
  }
  stop(cancelNative = true): void {
    if (this.stopped) return;
    this.stopped = true;
    this.options.cancelTimer(this.cooldownTimer); this.options.cancelTimer(this.recoveryTimer);
    this.current = undefined; this.deferred.length = 0;
    if (cancelNative) this.options.synthesis()?.cancel();
  }
  private monitorCompletion(): void {
    this.options.cancelTimer(this.recoveryTimer);
    this.recoveryTimer = this.options.schedule(() => {
      this.recoveryTimer = undefined;
      if (!this.current) return;
      const synthesis = this.options.synthesis();
      if (this.options.now() - this.queuedAt > 1500 && !synthesis?.speaking && !synthesis?.pending) {
        this.complete(this.current);
      } else this.monitorCompletion();
    }, 500);
  }
  private finishCooldown(): void {
    this.options.cancelTimer(this.recoveryTimer); this.recoveryTimer = undefined;
    this.cooldownUntil = this.options.now() + 600;
    this.options.cancelTimer(this.cooldownTimer);
    this.cooldownTimer = this.options.schedule(() => this.options.changed(), 650);
    this.options.changed();
  }
}
