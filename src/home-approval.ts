import { getLanguage, message, t } from './i18n.ts';
import type { ApprovalCard } from './designation-approval.ts';

interface Assignment { room: string; name: string; description: string }
type Action = 'save' | 'correct' | 'forget';
interface HomeApproval {
  proposal: string; revision: string; status: string; expiresAt: number; action: Action;
  previous?: Assignment; proposed?: Assignment;
}

function describe(value: unknown) {
  const item = value as Partial<Assignment> | undefined;
  if (!item || typeof item.room !== 'string' || !item.room.trim() || typeof item.name !== 'string' ||
      !item.name.trim() || typeof item.description !== 'string') return;
  return [item.room,item.name,item.description].filter(Boolean).join(' · ');
}

const prompts = {save:'even.home_confirm_save',correct:'even.home_confirm_correct',forget:'even.home_confirm_forget'} as const;

export function homeApprovalCard(value: unknown): ApprovalCard | undefined {
  const item = value as Partial<HomeApproval> | undefined;
  if (!item || item.status !== 'awaiting_owner_confirmation' || typeof item.proposal !== 'string' || !item.proposal ||
      typeof item.revision !== 'string' || !item.revision || typeof item.expiresAt !== 'number' || !Number.isFinite(item.expiresAt) ||
      item.expiresAt <= Date.now() || !item.action || !Object.hasOwn(prompts,item.action)) return;
  const action = item.action, previous = describe(item.previous), proposed = describe(item.proposed);
  if ((action !== 'save' && !previous) || (action !== 'forget' && !proposed)) return;
  return {id:item.proposal,revision:item.revision,expiresAt:item.expiresAt,source:'home',
    prompt:()=>message(prompts[action],getLanguage(),{previous:previous??'',proposed:proposed??''}),
    scope:()=>t('even.home_confirm_scope'),positive:()=>t('even.home_confirm_action')};
}
