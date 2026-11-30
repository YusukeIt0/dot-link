/** Shared by the companion and the Mac relay. Keep this module free of the
 * Even SDK so the relay never loads phone-only code. */
export type Flag = 'true' | 'false' | 'absent' | 'other';
/** Fixed codes for the native values behind one delivery-time reading. They
 * hold no serial number, conversation, location or continuous history. */
export interface CaseSignals {
  read: 'ok' | 'failed' | 'superseded' | 'inactive';
  device?: 'g2' | 'other' | 'absent';
  link?: 'none' | 'connecting' | 'connected' | 'disconnected' | 'connectionFailed' | 'other' | 'absent';
  inCase?: Flag;
  charging?: Flag;
  wearing?: Flag;
  battery?: 'under_20' | '20_89' | '90_99' | '100' | 'absent' | 'other';
  events: number;
  lastEventMs?: number;
  openMs: number;
}
export const SIGNAL_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;
export const SIGNAL_EVENT_LIMIT = 999;
