import { getLanguage, message, t, type TranslationKey } from './i18n.ts';

interface Place {
  id: string;
  label: string;
  description: string;
  kind: 'point' | 'plan' | 'place';
  detail: string;
}
interface Proposal extends Place { expiresAt: number }
interface Entry extends Place { version: string; confirmedAt: number }
interface PlaceList { protocol: 1; revision: string; proposals: Proposal[]; entries: Entry[] }
type Edits = {label?: string; description?: string};
type PlaceAction =
  | ({action: 'save'; proposal: string; alongside?: string; version?: string} & Edits)
  | ({action: 'correct'; proposal: string; id: string; version: string} & Edits)
  | {action: 'forget'; id: string; version: string};
type Request = (command?: PlaceAction & {revision: string}) => Promise<unknown>;

function place(value: unknown): value is Place {
  const item = value as Partial<Place> | null;
  return !!item && typeof item.id === 'string' && typeof item.label === 'string' && typeof item.description === 'string' &&
    typeof item.detail === 'string' && (item.kind === 'point' || item.kind === 'plan' || item.kind === 'place');
}
function readList(value: unknown): PlaceList {
  const list = value as Partial<PlaceList> | null;
  if (!list || list.protocol !== 1 || typeof list.revision !== 'string' ||
      !Array.isArray(list.proposals) || !list.proposals.every(p => place(p) && Number.isFinite(p.expiresAt)) ||
      !Array.isArray(list.entries) || !list.entries.every(e => place(e) && typeof e.version === 'string' && Number.isFinite(e.confirmedAt))) {
    throw new Error('Invalid place settings');
  }
  return list as PlaceList;
}

export class PlaceAssociationSettings {
  private request: Request;
  private changed: () => void;
  private target?: string;
  private open = false;
  private sequence = 0;
  private list?: PlaceList;
  private pending = false;
  private notice?: 'failed' | 'review' | 'updated';
  constructor(request: Request, changed: () => void) { this.request = request; this.changed = changed; }
  status() { return {list: this.list, supported: !!this.target, pending: this.pending, notice: this.notice}; }
  receive(target: string | undefined) {
    if (target === this.target) return;
    this.target = target;
    return this.reset();
  }
  setOpen(open: boolean) {
    if (open === this.open) return;
    this.open = open;
    return this.reset();
  }
  private reset() {
    ++this.sequence;
    this.list = undefined;
    this.pending = false;
    this.notice = undefined;
    this.changed();
    if (this.open && this.target) return this.refresh();
  }
  refresh() { return this.load(); }
  change(revision: string, action: PlaceAction) {
    const list = this.list;
    if (!list || list.revision !== revision) return;
    if ('proposal' in action && !list.proposals.some(p => p.id === action.proposal && p.expiresAt > Date.now())) return this.refresh();
    const id = 'id' in action ? action.id : action.alongside;
    if (id && !list.entries.some(e => e.id === id && e.version === action.version)) return;
    return this.load({...action, revision});
  }
  private async load(command?: PlaceAction & {revision: string}) {
    if (!this.target || !this.open || this.pending) return;
    const sequence = ++this.sequence;
    this.pending = true;
    this.notice = undefined;
    this.changed();
    try {
      const list = readList(await this.request(command));
      if (sequence !== this.sequence) return;
      this.list = list;
      if (command) this.notice = 'updated';
    } catch {
      if (sequence !== this.sequence) return;
      this.list = undefined;
      this.notice = 'failed';
      // A lost reply may follow a committed change. Re-read the Mac without
      // resubmitting the command or carrying its confirmation to a new target.
      if (command) try {
        const list = readList(await this.request());
        if (sequence !== this.sequence) return;
        this.list = list;
        this.notice = 'review';
      } catch { /* Refresh is available while the Mac is paired. */ }
    } finally {
      if (sequence === this.sequence) { this.pending = false; this.changed(); }
    }
  }
}

const consequence: Record<Place['kind'], TranslationKey> = {
  point: 'even.places_point', plan: 'even.places_plan', place: 'even.places_reference',
};
const caption = (p: Place) => {
  const summary = [p.label, p.description, p.detail].filter(Boolean).join(' · ');
  if (summary || !('confirmedAt' in p) || typeof p.confirmedAt !== 'number') return summary;
  return [t('even.places_inactive'), new Date(p.confirmedAt).toLocaleString(getLanguage())].join(' · ');
};

export function bindPlaceAssociationPanel(document: Document, confirm: (text:string)=>boolean, request: Request) {
  const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const panel = element<HTMLDetailsElement>('place-panel');
  const sharing = element<HTMLDetailsElement>('location-settings');
  const proposalSelect = element<HTMLSelectElement>('place-proposal');
  const entrySelect = element<HTMLSelectElement>('place-entry');
  const name = element<HTMLInputElement>('place-label');
  const description = element<HTMLInputElement>('place-description');
  const button = (id: string) => element<HTMLButtonElement>('place-' + id);
  const settings = new PlaceAssociationSettings(request, render);
  let legacy = false;
  const renderIntro = () => { element('place-intro').textContent = t(legacy ? 'even.places_legacy_intro' : 'even.places_intro'); };
  let rendered: PlaceList | undefined;
  let editing: Proposal | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  function choices(select: HTMLSelectElement, items: Place[], prompt?: string) {
    const previous = select.value;
    select.replaceChildren();
    const options = items.map(item => ({caption:caption(item), value:item.id}));
    if (prompt) options.unshift({caption:prompt, value:''});
    for (const item of options) {
      const option = document.createElement('option');
      option.value = item.value;
      option.textContent = item.caption;
      select.append(option);
    }
    if (items.some(item => item.id === previous)) select.value = previous;
  }

  function render() {
    renderIntro();
    const {list, pending, notice, supported} = settings.status();
    const changed = list !== rendered;
    rendered = list;
    clearTimeout(expiryTimer);
    const now = Date.now();
    const proposals = list?.proposals.filter(p => p.expiresAt > now) ?? [];
    if (proposals.length) {
      const expiresAt = Math.min(...proposals.map(p => p.expiresAt));
      expiryTimer = setTimeout(render, Math.min(expiresAt - now, 2_147_483_647));
    }
    const entries = list?.entries ?? [];
    const firstView = changed && !editing && !proposalSelect.value;
    choices(proposalSelect, proposals, t('even.places_choose_proposal'));
    if (firstView && proposals.length === 1) proposalSelect.value = proposals[0].id;
    choices(entrySelect, entries, t('even.places_choose'));
    const p = proposals.find(item => item.id === proposalSelect.value);
    const e = entries.find(item => item.id === entrySelect.value);
    if (p !== editing || changed) {
      name.value = p?.label ?? '';
      description.value = p?.description ?? '';
      editing = p;
    }
    const selected = !!p && !!e;
    element('place-controls').hidden = !list;
    element('place-proposal-fields').hidden = !p;
    element('place-entry-fields').hidden = !e;
    element('place-proposal-empty').hidden = !!proposals.length;
    element('place-entry-empty').hidden = !!entries.length;
    proposalSelect.hidden = !proposals.length;
    entrySelect.hidden = !entries.length;
    element('place-proposal-detail').textContent = p ? [p.detail, t(consequence[p.kind]),
      message('even.places_expires', getLanguage(), {time: new Date(p.expiresAt).toLocaleTimeString(getLanguage(), {hour: 'numeric', minute: '2-digit'})})].join('\n') : '';
    element('place-entry-detail').textContent = e ? [e.label, e.description, e.detail || t('even.places_inactive'), t(consequence[e.kind])].filter(Boolean).join('\n') : '';
    button('save').hidden = !p;
    button('correct').hidden = button('alongside').hidden = !selected;
    button('refresh').hidden = !supported;
    button('refresh').disabled = pending;
    element<HTMLFieldSetElement>('place-controls').disabled = pending;
    element('place-status').textContent = !supported ? t('even.places_unavailable') :
      pending ? t('even.archive_loading') : notice === 'failed' ? t('even.places_failed') :
      notice === 'review' ? t('even.places_review') : notice === 'updated' ? t('even.places_updated') : '';

    function act(mode: 'save' | 'alongside' | 'correct' | 'forget') {
      if (!list || pending) return;
      if (mode === 'forget' && e) {
        // Use uncached formatting for private designations.
        if (confirm(message('even.places_confirm_forget', getLanguage(), {place: caption(e)}))) {
          void settings.change(list.revision, {action: 'forget', id: e.id, version: e.version});
        }
        return;
      }
      if (!p) return;
      for (const field of [name, description]) {
        field.value = field.value.trim();
        if (!field.reportValidity()) { field.focus(); return; }
      }
      const label = name.value;
      const details = description.value;
      const edits = {...(label === p.label ? {} : {label}), ...(details === p.description ? {} : {description: details})};
      const proposed = caption({...p, label, description: details}) + '\n' + t(consequence[p.kind]);
      if (mode === 'save') {
        if (confirm(message('even.places_confirm_save', getLanguage(), {place: proposed}))) {
          void settings.change(list.revision, {action: 'save', proposal: p.id, ...edits});
        }
      } else if (e) {
        const key = mode === 'correct' ? 'even.places_confirm_correct' : 'even.places_confirm_alongside';
        if (!confirm(message(key, getLanguage(), {current: caption(e), place: proposed}))) return;
        if (mode === 'correct') void settings.change(list.revision, {action: 'correct', proposal: p.id, id: e.id, version: e.version, ...edits});
        else void settings.change(list.revision, {action: 'save', proposal: p.id, alongside: e.id, version: e.version, ...edits});
      }
    }
    for (const action of ['save', 'correct', 'alongside', 'forget'] as const) button(action).onclick = () => act(action);
  }
  const visibility = () => { void settings.setOpen(panel.open && sharing.open); };
  panel.addEventListener('toggle', visibility);
  sharing.addEventListener('toggle', visibility);
  proposalSelect.onchange = entrySelect.onchange = render;
  button('refresh').onclick = () => { void settings.refresh(); };
  render();
  return {receive(target: string | undefined, conversationAvailable = false) {
    const previous = legacy;
    legacy = !!target && !conversationAvailable;
    if (legacy !== previous) renderIntro();
    return settings.receive(target);
  }, render};
}
