import { t } from './i18n.ts';

export interface ApprovalCard {
  id: string; revision: string; expiresAt: number; source: string;
  prompt: () => string; scope: () => string; positive: () => string;
}
export type ApprovalChoice = {source: string; action: 'approve' | 'dismiss'; proposal: string; revision: string};

/** A private fallback offered by the Mac on an authenticated conversation update.
 * Ordinary conversations do not request suggestions or render a prompt. */
export function bindDesignationApproval(doc: Document, submit: (target: string, command: ApprovalChoice) => Promise<unknown>,
    refresh: () => void) {
  const element = (id: string) => doc.getElementById('place-approval' + id)!;
  const panel = element(''), summary = element('-prompt'), scope = element('-scope'), notice = element('-notice');
  const accept = element('-accept') as HTMLButtonElement, dismiss = element('-dismiss') as HTMLButtonElement;
  let target: string | undefined, current: ApprovalCard | undefined, pending: object | undefined;
  let retry: string | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const consumed = new Map<string, number>();
  const identity = (item: ApprovalCard) => item.source + '/' + item.id;
  const key = (item: ApprovalCard) => identity(item) + '/' + item.revision;
  // A refresh between touch-down and release must never approve the replacement.
  let pressed: {target?: string; key?: string} | undefined;
  for (const button of [accept, dismiss]) {
    const start = () => { pressed = {target, key: current && key(current)}; };
    button.onpointerdown = start;
    button.onkeydown = event => { if (event.key === 'Enter' || event.key === ' ') start(); };
    button.onpointercancel = () => { pressed = undefined; };
  }
  function render() {
    clearTimeout(timer);
    if (current && Date.now() >= current.expiresAt) current = undefined;
    const item = current, owner = target;
    panel.hidden = !item;
    // Clear the text and handlers when the pairing changes or the suggestion expires.
    summary.textContent = item?.prompt() ?? '';
    scope.textContent = item?.scope() ?? '';
    notice.hidden = !item || retry !== key(item);
    notice.textContent = notice.hidden ? '' : t('even.approval_retry');
    accept.textContent = item?.positive() ?? '';
    dismiss.textContent = item ? t('even.approval_dismiss') : '';
    accept.disabled = dismiss.disabled = !item || !!pending;
    accept.onclick = dismiss.onclick = null;
    if (!item || !owner) return;
    timer = setTimeout(render, Math.min(item.expiresAt - Date.now(), 2_147_483_647));
    accept.onclick = () => choose('approve', owner, item);
    dismiss.onclick = () => choose('dismiss', owner, item);
  }
  async function choose(action: ApprovalChoice['action'], owner: string, item: ApprovalCard) {
    const began = pressed;
    pressed = undefined;
    if (began && (began.target !== owner || began.key !== key(item))) return;
    if (target !== owner || !current || key(current) !== key(item) || pending) return;
    if (Date.now() >= current.expiresAt) { render(); return; }
    const attempt = {};
    pending = attempt;
    retry = undefined;
    render();
    try {
      await submit(owner, {source: item.source, action, proposal: item.id, revision: item.revision});
      if (pending !== attempt) return;
      consumed.set(identity(item), item.expiresAt);
      if (current && identity(current) === identity(item)) current = undefined;
    } catch {
      if (pending !== attempt) return;
      // The acknowledgement may have been lost after commit. Only a fresh
      // snapshot can offer the same choice again; never replay an owner action.
      if (current && key(current) === key(item)) {
        retry = key(current);
        current = undefined;
      }
      refresh();
    } finally {
      if (pending === attempt) { pending = undefined; render(); }
    }
  }
  function receive(nextTarget?: string, card?: ApprovalCard) {
    if (nextTarget !== target) {
      consumed.clear(); pending = undefined; retry = undefined;
      target = nextTarget;
    }
    const now = Date.now();
    for (const [id, until] of consumed) if (until <= now) consumed.delete(id);
    current = target && card && card.expiresAt > now && !consumed.has(identity(card)) ? card : undefined;
    if (current && retry !== key(current)) retry = undefined;
    render();
  }
  render();
  return {receive, render};
}
