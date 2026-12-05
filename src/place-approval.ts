import { getLanguage, message, t } from './i18n.ts';
import type { ApprovalCard } from './designation-approval.ts';

type Description = {label: string; description: string; detail: string};
type Approval = Description & {
  id: string; revision: string; action: 'save' | 'correct' | 'alongside' | 'forget';
  kind: 'point' | 'plan' | 'place'; expiresAt: number; previous?: Description;
};

function described(value: unknown): value is Description {
  const item = value as Partial<Description> | null;
  return !!item && typeof item.label === 'string' && !!item.label.trim() &&
    typeof item.description === 'string' && typeof item.detail === 'string' && !!item.detail.trim();
}

function approval(value: unknown, now: number): Approval | undefined {
  if (!described(value)) return;
  const item = value as Partial<Approval>;
  if (typeof item.id !== 'string' || !item.id || typeof item.revision !== 'string' || !item.revision ||
      typeof item.expiresAt !== 'number' || !Number.isFinite(item.expiresAt) || item.expiresAt <= now ||
      !['point', 'plan', 'place'].includes(item.kind ?? '')) return;
  switch (item.action) {
    case 'save':
      if (item.previous !== undefined) return;
      break;
    case 'correct':
    case 'alongside':
      if (!described(item.previous)) return;
      break;
    case 'forget':
      if (item.previous !== undefined && (!described(item.previous) || item.previous.label !== item.label ||
          item.previous.description !== item.description || item.previous.detail !== item.detail)) return;
      break;
    default: return;
  }
  return item as Approval;
}

const prompt = {save: 'even.places_confirm_save', correct: 'even.places_confirm_correct', alongside: 'even.places_confirm_alongside', forget: 'even.places_confirm_forget'} as const;
const positive = {save: 'even.places_save', correct: 'even.places_correct', alongside: 'even.places_alongside', forget: 'even.places_forget'} as const;
const retention = {point: 'even.places_point', plan: 'even.places_plan', place: 'even.places_reference'} as const;
const describe = (item: Description) => [item.label, item.description, item.detail].filter(Boolean).join(' · ');

export function placeApprovalCard(value: unknown): ApprovalCard | undefined {
  const item = approval(value, Date.now());
  if (!item) return;
  return {id: item.id, revision: item.revision, expiresAt: item.expiresAt, source: 'place',
    prompt: () => message(prompt[item.action], getLanguage(), {
      place: describe(item), current: item.previous ? describe(item.previous) : '',
    }), scope: () => t(item.action === 'forget' ? 'even.places_erasure' : retention[item.kind]), positive: () => t(positive[item.action])};
}
