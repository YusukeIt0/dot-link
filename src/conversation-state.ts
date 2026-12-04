import { reconcileHistory, NewReplyQueue } from './message-history.ts';
import { waitingAge, type DisplayMessage } from './conversation-display.ts';

export interface ConversationMessage extends DisplayMessage {
  delete_ref?: string;
  historical_only?: boolean;
  location_sharing_id?: string;
  location_expires_at?: string;
}

/** Owns conversation decisions; returns effects without touching UI, speech or timers. */
export class ConversationState {
  private messages: ConversationMessage[] = [];
  private index = -1;
  private spoken = new Set<string>();
  private unread = new NewReplyQueue();
  private browsing = false;
  private pending = false;
  private restoreId: string | undefined;
  private restoring = false;
  private wakePending = new Set<string>();
  private showingReply = false;
  private displayedId: string | undefined;

  get selected(): ConversationMessage | undefined { return this.messages[this.index]; }
  get visibleId(): string | undefined { return this.displayedId; }
  get visible(): ConversationMessage | undefined { return this.find(this.displayedId); }
  get count(): number { return this.messages.length; }
  get unreadCount(): number { return this.unread.count; }
  get hasPendingDisplay(): boolean { return this.pending; }
  find(id: string | undefined): ConversationMessage | undefined { return this.messages.find(message => message.id === id); }
  position(id: string): number { return this.messages.findIndex(message => message.id === id) + 1; }

  receive(snapshot: readonly ConversationMessage[], initial: boolean,
    mayAnnounce: (message: ConversationMessage) => boolean) {
    const selectedId = this.selected?.id;
    const previousIndex = this.index;
    const previousVisible = this.visible;
    const update = reconcileHistory(this.messages, snapshot, initial, mayAnnounce);
    const announcements: ConversationMessage[] = [];
    for (const message of update.replies) {
      if (!message.reply || this.spoken.has(message.id)) continue;
      this.spoken.add(message.id); this.wakePending.add(message.id); announcements.push(message);
    }
    const byId = new Map(update.messages.map(message => [message.id, message]));
    const removedIds = this.messages.map(message => message.id).filter(id => !byId.has(id));
    this.messages = update.messages;
    for (const id of this.wakePending) {
      const row = byId.get(id);
      if (!row || row.historical_only) this.wakePending.delete(id);
    }
    const removedVisible = !!previousVisible && !byId.has(previousVisible.id);
    if (removedVisible) this.present();
    this.unread.retain(this.messages);
    if (initial) this.unread.clear(); else this.unread.receive(update.replies);
    if (selectedId) {
      const index = this.messages.findIndex(message => message.id === selectedId);
      this.index = index < 0 ? Math.min(previousIndex, this.messages.length - 1) : index;
    }
    while (this.spoken.size > 200) this.spoken.delete(this.spoken.values().next().value!);
    const latest = this.messages.at(-1);
    const waiting = initial && latest && !latest.historical_only && waitingAge(latest) !== undefined ? latest : undefined;
    if (this.restoring && this.restoreId && !byId.has(this.restoreId)) this.restoreId = latest?.id;
    if (initial && update.displayId) { this.restoreId = update.displayId; this.restoring = true; this.browsing = false; }
    this.pending = true;
    return { announcements, waiting, ...(removedIds.length ? {removedIds} : {}), ...(removedVisible ? {removedVisible: true} : {}) };
  }

  flush(options: { allowed: boolean; hidden: boolean; mayAnnounce: (message: ConversationMessage) => boolean }): { display: boolean; wake: boolean } {
    if (!this.pending || !options.allowed) return { display: false, wake: false };
    this.pending = false;
    const target = this.restoring ? this.restoreId : this.unread.next(this.messages,
      this.showingReply ? this.visible : undefined, {
        hidden: options.hidden, browsingHistory: this.browsing,
        mayAnnounce: message => { const current = this.find(message.id); return !!current && options.mayAnnounce(current); },
      });
    this.restoreId = undefined;
    if (target) this.index = this.messages.findIndex(message => message.id === target);
    else if (this.visible?.reply) { this.unread.seen(this.displayedId!); this.showingReply = true; }
    this.restoring = false;
    const wake = this.wakePending.size > 0; this.wakePending.clear();
    return { display: !!target, wake };
  }

  navigate(direction: -1 | 1): void {
    this.index = direction < 0 ? Math.max(0, this.index - 1) : Math.min(this.messages.length - 1, this.index + 1);
    this.browsing = this.index < this.messages.length - 1;
  }
  selectedForDisplay(): ConversationMessage | undefined {
    const message = this.selected;
    if (message) this.unread.seen(message.id);
    return message;
  }
  present(id?: string): void {
    this.displayedId = id; this.showingReply = !!this.find(id)?.reply;
  }
  acceptSent(message: ConversationMessage): ConversationMessage {
    const saved = this.find(message.id);
    if (!saved) this.messages = reconcileHistory(this.messages, [...this.messages, message], true, () => true).messages;
    else if (!saved.reply) Object.assign(saved, message);
    this.index = this.messages.findIndex(item => item.id === message.id);
    this.browsing = false;
    return this.selected!;
  }

  removeConfirmed(ref: string) {
    return this.receive(this.messages.filter(message => message.delete_ref !== ref), false, () => false);
  }

  reset(): void {
    this.messages = []; this.index = -1; this.spoken.clear(); this.unread.clear();
    this.browsing = false; this.pending = false; this.restoreId = undefined; this.restoring = false;
    this.wakePending.clear(); this.showingReply = false; this.displayedId = undefined;
  }
}
