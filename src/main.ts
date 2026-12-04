import { bindDesignationApproval } from './designation-approval.ts';
import { homeApprovalCard } from './home-approval.ts';
import { placeApprovalCard } from './place-approval.ts';
import { bindPlaceAssociationPanel } from './place-association-settings.ts';
import { FactorHistorySettings, historySources, historyPeriods, type HistoryPeriod, type HistorySource } from './factor-history-settings.ts';
import { SwitchBotSharing, type SwitchBotStatus } from './switchbot-sharing.ts';
import { HealthSharing, healthStatusKey, type HealthStatus } from './health-sharing.ts';
import { connectionFailure, connectionFailureCaption, connectionFailureHint } from './connection-failure.ts';
import { WeatherSharing, type WeatherStatus } from './weather-sharing.ts';
import { DisconnectJournal, DisconnectRetry } from './disconnect-journal.ts';
import { RuntimeNative } from './runtime-native.ts';
import { GlassesAvailability, type AvailabilityChallenge } from './g2-availability.ts';
import { AudioInputSource, CreateStartUpPageContainer, ImuReportPace, OsEventTypeList, TextContainerProperty,
  TextContainerUpgrade, waitForEvenAppBridge, type EvenAppBridge } from '@evenrealities/even_hub_sdk';
import { readSTTProvider, speechDevice, speechStatus, type STTProvider } from './speech-status.ts';
import { sttErrorMessage } from './stt-errors.ts';
import { VoiceInput, type WakeState } from './voice-input.ts';
import { loadWakeDetector } from './wake-detector.ts';
import { OperationPreferences } from './operation-preferences.ts';
import { WakeNamePreferences } from './wake-name-preferences.ts';
import { validateWakeName } from './wake-name.ts';
import { wakeTranscript } from './wake-transcript.ts';
import { TimingTracker } from './timing.ts';
import { ConversationState, type ConversationMessage as Message } from './conversation-state.ts';
import { definitelyUnsent, conversationText, conversationHudText, receiptCaption, newReplyCaption } from './conversation-display.ts';
import { wrapHudText } from './hud-text.ts';
import { withoutMessageUrls } from './message-links.ts';
import { LiveUpdates } from './live-updates.ts';
import { Pairing } from './pairing.ts';
import { InteractionStatus } from './interaction-status.ts';
import { DisplayStandby, HeadRaiseDetector, type DisplayPreferences } from './display-standby.ts';
import { DisplayPreferenceStore } from './display-preferences.ts';
import { t, getLanguage, setLanguage, chooseLanguage, translateLabel, speechLocale, supportedLanguages, languageName, message, type TranslationKey } from './i18n.ts';
import { RelaySettings, PendingUtterance } from './relay-connection.ts';
import { selectPhoto, MAX_PHOTOS, type PhotoAttachment } from './photo-attachments.ts';
import { parseInvite, type PairingInvite } from './relay-origin.ts';
import { LanguagePreferences, isLanguagePreference } from './language-preferences.ts';
import { HistorySharing, type HistoryStatus } from './history-sharing.ts';
import { LocationSharing, type LocationRelayStatus } from './location-sharing.ts';
import { installKeyboardViewport } from './keyboard-viewport.ts';
import { installTranscriptSize } from './transcript-size.ts';
import { SpeechPlayback } from './speech-playback.ts';
import { ReadAloudPreferences } from './read-aloud-preferences.ts';
import { G2Display } from './g2-display.ts';
import { RelaySession } from './relay-session.ts';
import { RuntimeEffects } from './runtime-effects.ts';
import { ConnectionTransitions } from './connection-transitions.ts';
import { ExitDiagnostics } from './exit-diagnostics.ts';
import { ConnectionDiagnostics, type RoutingDecision } from './connection-diagnostics.ts';
import './style.css';

installKeyboardViewport(document.querySelector<HTMLElement>('main')!);

const languagePreferences = new LanguagePreferences(() => localStorage);
const staticLabels = [...document.querySelectorAll<HTMLElement>('[data-i18n]')].map(element => ({
  element, key: element.dataset.i18n as TranslationKey,
}));
setLanguage(chooseLanguage(navigator.language, languagePreferences.value));
document.documentElement.lang = getLanguage();
for (const { element, key } of staticLabels) element.textContent = t(key);
function renderStaticAccessibility(): void {
  for (const element of document.querySelectorAll<HTMLElement>('[data-i18n-aria-label]')) {
    const key = element.dataset.i18nAriaLabel as TranslationKey | undefined;
    if (key) element.setAttribute('aria-label', t(key));
  }
}
renderStaticAccessibility();

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const displayPreferences = new DisplayPreferenceStore(() => localStorage);
const operationPreferences = new OperationPreferences(() => localStorage);
const readAloudPreferences = new ReadAloudPreferences(() => localStorage);
const wakeNamePreferences = new WakeNamePreferences(() => localStorage);
let wakeState: WakeState = 'off';
const headRaise = new HeadRaiseDetector(displayPreferences.value);
let standby: DisplayStandby | undefined;
el('app-version').textContent = `v${import.meta.env.VITE_APP_VERSION}`;
const connection = el('connection');
const notice = el('notice');
const pairingNotice = el('pair-notice');
const recordButton = el<HTMLButtonElement>('record');
const discardButton = el<HTMLButtonElement>('discard');
const sendButton = el<HTMLButtonElement>('send');
const photos: PhotoAttachment[] = [];
let photoRevision = 0;
let photoSelecting = false;
let photosSupported = false;
let conversationDeleteSupported = false;
let placeConversationSupported = false;
let deletingConversation = false;
let deletionNotice: 'pending' | 'deleted' | 'failed' | undefined;
const transcript = el<HTMLTextAreaElement>('transcript');
const resizeTranscript = installTranscriptSize(transcript, document.querySelector<HTMLElement>('main')!);
const pairingInput = el<HTMLTextAreaElement>('pair-code');
const disconnectJournal = new DisconnectJournal(() => localStorage);
let disconnectRestoreReady = false;
let explicitConnection = false;
let pairingExchange = false;
let disconnectRestoreFailures = 0;
let relayRestoreFlight: Promise<void> | undefined;
let disconnectRestoreTimer: ReturnType<typeof setTimeout> | undefined;
let showDisconnectState = disconnectJournal.pending.length > 0;
const relaySettings = new RelaySettings(() => localStorage);
const pairing = new Pairing(() => localStorage, () => sessionStorage);
const runtimeNative = new RuntimeNative();
const session = new RelaySession({
  appVersion: import.meta.env.VITE_APP_VERSION,
  settings: relaySettings, legacyToken: pairing.read(), appOrigin: location.origin,
  fetch: (input, init) => fetch(input, init),
  rejected: reason => forgetPairing(reason === 'expired'
    ? t('even.pairing_expired_or_was_revoked_on_your_mac_connect_using')
    : t('even.pairing_has_expired_or_been_revoked_create_a_new_pairing')),
  superseded: () => retireSupersededRuntime(),
  persistenceFailed: () => { notice.textContent = t('even.could_not_confirm_saving_pairing_in_even_you_may_need'); },
});
if (session.credentials && disconnectJournal.blocks(session.credentials)) session.use(undefined);
const disconnectRetry = new DisconnectRetry({
  journal: disconnectJournal, fetch: (input, init) => fetch(input, init),
  durable: () => { if (!session.token) relaySettings.forget(); },
  changed: ({ pending, durable }) => {
    if (exited || session.token || !showDisconnectState) return;
    if (!pending) relaySettings.forget();
    pairingNotice.textContent = !pending ? t('even.pairing_revoked_and_removed') : durable
      ? t('even.stopped_on_this_device_removal_on_your_mac_will_complete')
      : t('even.stopped_on_this_device_but_the_disconnect_could_not_be');
  },
});
const setupPanel = el<HTMLDetailsElement>('mac-setup');
let copyToastTimer: ReturnType<typeof setTimeout> | undefined;
function showCopyToast(message: string): void {
  clearTimeout(copyToastTimer);
  el('copy-toast').textContent = message;
  copyToastTimer = setTimeout(() => { el('copy-toast').textContent = ''; }, 2500);
}
el('copy-mac-url').onclick = async () => {
  const url = el('mac-download-url').textContent?.trim() ?? '';
  const status = el('mac-copy-status');
  status.textContent = '';
  try {
    await navigator.clipboard.writeText(url);
    status.textContent = t('even.url_copied_open_it_in_a_browser_on_your_mac');
    showCopyToast(t('even.copied'));
  } catch {
    status.textContent = t('even.could_not_copy_enter_the_displayed_url_in_your_mac');
    showCopyToast(t('even.could_not_copy'));
  }
};
// Hide the fixed display-settings action bar while working in setup.
setupPanel.addEventListener('toggle', () => {
  if (setupPanel.open) el<HTMLDetailsElement>('display-settings').open = false;
  else if (session.token) pairingNotice.textContent = '';
});
function showSetup(unpaired: boolean): void {
  document.body.dataset.pairState = unpaired ? 'unpaired' : 'paired';
  setupPanel.open = unpaired;
  el('forget-pairing').hidden = unpaired;
  el('pair').hidden = !offeredInvite;
  if (unpaired) el<HTMLDetailsElement>('display-settings').open = false;
}
let pendingDelivery = new PendingUtterance(() => localStorage, session.credentials?.origin ?? location.origin);
let exited = false;
let relayRestored = !session.credentials?.resumeToken;
let glassesReady = false;
const glassesAvailability = new GlassesAvailability(renderConnectionHeader);
let availabilityMenuOpen = false;
let stopAvailabilityEvents: (() => void) | undefined;
let startupStage: 'bridge' | 'page' | 'ready' = 'bridge';
let startupResult: number | undefined;
let offeredInvite: PairingInvite | undefined;
const pairingToken = new URLSearchParams(location.hash.slice(1)).get('pair');
if (!session.credentials && pairingToken && /^[A-Za-z0-9_-]{43}$/.test(pairingToken)) {
  session.use(undefined, pairingToken); pairing.save(session.token);
  history.replaceState(null, '', location.pathname + location.search);
}
el('app-origin').textContent = location.origin;
const connectionDiagnostics = new ConnectionDiagnostics();
el('show-diagnostics').onclick = () => {
  const details = el('connection-diagnostics'); details.hidden = !details.hidden;
  el('show-diagnostics').setAttribute('aria-expanded', String(!details.hidden));
  renderConnectionHeader();
};
const exitDiagnostics = new ExitDiagnostics({
  enabled: import.meta.env.VITE_EXIT_DIAGNOSTICS === '1', storage: () => localStorage,
  changed: text => { const panel = el('exit-diagnostic'); panel.hidden = false; panel.textContent = text; },
  log: text => console.info(text),
});
exitDiagnostics.record('boot');
const language = el<HTMLSelectElement>('language');
function renderLanguageOptions(): void {
  const escape = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  language.innerHTML = `<option value="auto">${escape(t('even.automatic'))}</option>` + supportedLanguages.map(locale => `<option value="${locale}">${escape(languageName(locale))}</option>`).join('');
  language.value = languagePreferences.value;
}
renderLanguageOptions();
renderPhoneLabels();
renderRecordControl('idle');
language.onchange = () => {
  if (busy || recorder.state !== 'idle') { language.value = languagePreferences.value; notice.textContent = t('even.please_wait_for_the_current_task_to_finish'); return; }
  if (!isLanguagePreference(language.value) || language.value === languagePreferences.value) return;
  setReadAloud(false);
  void languagePreferences.save(language.value).then(saved => {
    if (!saved && !exited) notice.textContent = t('even.settings_could_not_be_saved_here_they_may_reset_when');
  });
  applyLanguage();
};
const progress = new InteractionStatus();
progress.connection = session.token ? 'connecting' : 'unpaired';
let hostName = t('even.relay');
let namedHost = false;
let clientVersion: string | undefined;
let hasCurrentMacStatus = false;
let baseStatus = t('even.hold_to_speak');
let renderBaseStatus: () => string = () => t('even.hold_to_speak');
let statusTimer: ReturnType<typeof setInterval> | undefined;
let selectedSTT: STTProvider | undefined;
let selectedSTTModel: unknown;
const ttsDevice = speechDevice(navigator.userAgent, navigator.maxTouchPoints);
const speechCaption = () => speechStatus(selectedSTT, progress.connection === 'online', tts, 'speechSynthesis' in window, ttsDevice, selectedSTTModel);
// Keep the divider in the text frame so standby clears and restores it with the status.
const speechDisplayCaption = () => `${'─'.repeat(24)}\n${speechCaption()}`;
let pageActive = true;
const historySharing = new HistorySharing({
  target: () => session.token ? session.credentials?.origin ?? location.origin : undefined,
  api: input => session.location('/api/location/history', input), changed: () => renderHistoryStatus(),
});
function renderHistoryStatus() {
  if (exited) return;
  const s = historySharing.status();
  const toggle = el<HTMLInputElement>('history-share'); toggle.checked = s.historyEnabled === true;
  toggle.disabled = !s.supported || s.pending;
  el<HTMLButtonElement>('history-delete').disabled = !s.supported || s.pending;
  el('history-status').textContent = s.failed ? t('even.history_failed') : !s.supported ? t('even.history_unavailable') :
    s.historyEnabled ? t('even.history_count', {count: s.historyCount ?? 0}) : t('even.history_off');
}
el<HTMLInputElement>('history-share').onchange = () => { void historySharing.control(el<HTMLInputElement>('history-share').checked ? 'enable' : 'disable'); };
el<HTMLButtonElement>('history-delete').onclick = () => { if (confirm(t('even.history_delete_confirm'))) void historySharing.control('delete'); };
const archivePanel = el<HTMLDetailsElement>('factor-history-panel');
const archiveSettings = new FactorHistorySettings({
  request: command => command ? api('/api/factor-history', 'POST', JSON.stringify(command)) : api('/api/factor-history'),
  changed: renderArchiveSettings,
});
function renderArchiveSettings() {
  if (exited) return;
  const {settings, supported, pending, failed} = archiveSettings.status();
  const period = el<HTMLSelectElement>('factor-history-period');
  period.disabled = !settings || pending;
  if (settings) period.value = settings.period;
  else period.selectedIndex = -1;
  el('factor-history-controls').hidden = !supported;
  const recent = historySharing.status();
  el('legacy-history-controls').hidden = supported && (!recent.historyEnabled || settings?.sources.location === true);
  el('factor-history-status').textContent = failed ? t('even.history_failed') : pending ? t('even.archive_loading') : '';
  for (const source of historySources) {
    const toggle = el<HTMLInputElement>('archive-' + source);
    const enrolled = settings?.sources[source];
    toggle.checked = enrolled === true;
    toggle.disabled = pending || typeof enrolled !== 'boolean' ||
      (source === 'polar' && (!settings?.polarEpoch || (!enrolled && settings.polarAvailable === false)));
    const del = el<HTMLButtonElement>('archive-' + source + '-delete');
    del.disabled = pending || typeof enrolled !== 'boolean' || (source === 'polar' && !settings?.polarEpoch);
    del.setAttribute('aria-label', t('even.archive_delete') + ' · ' + archiveLabel(source));
  }
}
const archiveLabel = (source: HistorySource) => t(({
  location: 'even.archive_location', polar: 'even.archive_polar', weather: 'even.archive_weather', mobility: 'even.archive_mobility',
} as const)[source]);
archivePanel.ontoggle = () => { if (archivePanel.open) void archiveSettings.refresh(); };
for (const source of historySources) {
  const toggle = el<HTMLInputElement>('archive-' + source);
  toggle.onchange = () => { void archiveSettings.change({action: 'set', source, enabled: toggle.checked}); };
  el<HTMLButtonElement>('archive-' + source + '-delete').onclick = () => {
    if (confirm(t('even.archive_confirm', {source: archiveLabel(source)}))) void archiveSettings.change({action: 'delete', source});
  };
}
el<HTMLSelectElement>('factor-history-period').onchange = event => {
  const value = (event.currentTarget as HTMLSelectElement).value as HistoryPeriod;
  if (historyPeriods.includes(value)) void archiveSettings.change({action: 'period', period: value});
};
renderArchiveSettings();
const places = bindPlaceAssociationPanel(document, text => confirm(text), command => command
  ? api('/api/place-associations', 'POST', JSON.stringify(command)) : api('/api/place-associations'));
const pairedPlaceTarget = () => session.token && session.credentials ? session.version + ':' + session.credentials.origin : undefined;
const placeApproval = bindDesignationApproval(document, async (target, {source, ...command}) => {
  if ((source !== 'place' && source !== 'home') || target !== pairedPlaceTarget() || exited || !pageActive || document.hidden || navigator.onLine === false) throw new Error('Connection changed');
  return api(source === 'home' ? '/api/home-designations/confirm' : '/api/place-associations', 'POST', JSON.stringify(command));
}, () => { if (!exited && session.token && relayRestored) updates.start(); });
const weatherSharing = new WeatherSharing({
  target: () => session.token ? session.credentials?.origin ?? location.origin : undefined,
  api: input => session.location('/api/weather', input), changed: () => renderWeatherStatus(),
  upgrade: {
    pairing: () => session.credentials?.resumeToken ?? session.token,
    sessionVersion: () => session.version,
    foreground: () => !exited && pageActive && !document.hidden && navigator.onLine !== false &&
      relayRestored && progress.connection === 'online',
  },
});
function renderWeatherStatus() {
  if (exited) return;
  const s = weatherSharing.status();
  const toggle = el<HTMLInputElement>('weather-share'); toggle.checked = s.weatherEnabled === true;
  toggle.disabled = !s.supported || s.pending || (s.awaitingSatelliteStatus && !s.weatherEnabled);
  const forecastsOnly = s.satelliteSupported && s.weatherEnabled === true && s.satelliteEnabled === false;
  el('weather-checkbox-field').hidden = forecastsOnly;
  el('weather-mode-field').hidden = !forecastsOnly;
  const mode = el<HTMLSelectElement>('weather-mode');
  mode.disabled = !forecastsOnly || s.pending;
  el<HTMLOptionElement>('weather-mode-combined').disabled = s.awaitingSatelliteStatus;
  mode.value = 'forecast';
  el('weather-satellite-disclosure').hidden = !s.satelliteSupported;
  const offer = weatherSharing.upgradeOffer();
  el('weather-upgrade').hidden = !offer;
  const upgradeError = el('weather-upgrade-error');
  upgradeError.hidden = !offer || !s.satelliteFailed;
  upgradeError.textContent = upgradeError.hidden ? '' : t('even.weather_satellite_failed');
  el<HTMLButtonElement>('weather-upgrade-accept').onclick = offer ? () => { void offer.accept(); } : null;
  el<HTMLButtonElement>('weather-upgrade-keep').onclick = offer ? () => offer.dismiss() : null;
  el('weather-status').textContent = s.failed ? t('even.weather_failed') : !s.supported ? t('even.weather_unavailable') :
    s.satelliteFailed ? t('even.weather_satellite_failed') : !s.weatherEnabled ? t('even.weather_off') :
    s.satelliteSupported ? t(s.satelliteEnabled ? 'even.weather_combined_on' : 'even.weather_forecast_on') : t('even.weather_on');
}
el<HTMLInputElement>('weather-share').onchange = () => {
  const enabled = el<HTMLInputElement>('weather-share').checked;
  const combined = enabled && weatherSharing.status().satelliteSupported;
  if (enabled && !confirm(t(combined ? 'even.weather_accept_combined' : 'even.weather_accept'))) {renderWeatherStatus(); return;}
  void weatherSharing.control(enabled, combined);
};
el<HTMLSelectElement>('weather-mode').onchange = event => {
  const mode = event.currentTarget as HTMLSelectElement;
  const selection = mode.value;
  mode.value = 'forecast';
  if (mode.disabled) return;
  if (selection === 'off') void weatherSharing.control(false);
  if (selection === 'combined' && confirm(t('even.weather_upgrade_prompt'))) void weatherSharing.control(true, true);
};
renderWeatherStatus();
const healthSharing = new HealthSharing({
  target: () => session.token ? session.credentials?.origin ?? location.origin : undefined,
  api: input => session.location('/api/health', input), changed: () => renderHealthStatus(),
});
function renderHealthStatus() {
  if (exited) return;
  const s = healthSharing.status();
  const toggle = el<HTMLInputElement>('health-share'); toggle.checked = s.healthEnabled === true;
  toggle.disabled = !s.supported || !s.healthConfigured || s.pending;
  el<HTMLButtonElement>('health-delete').disabled = !s.supported || !s.healthConfigured || s.pending;
  el<HTMLButtonElement>('health-refresh').disabled = !s.supported || !s.healthEnabled || s.pending || s.healthPending === true;
  el('health-status').textContent = t(healthStatusKey(s));
}
el<HTMLInputElement>('health-share').onchange = () => { void healthSharing.control(el<HTMLInputElement>('health-share').checked ? 'enable' : 'disable'); };
el<HTMLButtonElement>('health-delete').onclick = () => { if (confirm(t('even.health_delete_confirm'))) void healthSharing.control('delete'); };
el<HTMLButtonElement>('health-refresh').onclick = () => { void healthSharing.control('refresh'); };
renderHealthStatus();
const switchbotSharing = new SwitchBotSharing({
  target: () => session.token ? String(session.version) + ':' + (session.credentials?.origin ?? location.origin) : undefined,
  api: input => session.location('/api/switchbot', input),
  changed: () => renderSwitchBotStatus(),
});
function renderSwitchBotStatus() {
  if (exited) return;
  const status = switchbotSharing.status();
  const toggle = el<HTMLInputElement>('switchbot-share');
  toggle.checked = status.enabled;
  toggle.disabled = !status.supported || status.pending || (!status.configured && !status.enabled);
  el('switchbot-status').textContent = status.failed ? t('even.switchbot_failed') :
    status.pending ? t('even.health_pending') : !status.supported ? t('even.health_unavailable') :
    !status.configured ? t('even.switchbot_setup') :
    status.previousReadOnly ? t('even.switchbot_previous_read_only') : '';
}
el<HTMLInputElement>('switchbot-share').onchange = event => {
  void switchbotSharing.set((event.currentTarget as HTMLInputElement).checked);
};
renderSwitchBotStatus();
const locationSharing = new LocationSharing({
  historyUpload: () => historySharing.upload(),
  storage: () => localStorage,
  target: () => session.token ? session.credentials?.origin ?? location.origin : undefined,
  api: async (path, body) => {
    const input = body as {enabled?: boolean; fix?: unknown};
    exitDiagnostics.record(path === '/api/location/control' ? (input.enabled ? 'share-enable' : 'share-disable') : (input.fix ? 'share-fix' : 'share-heartbeat'));
    const target = session.token ? session.credentials?.origin ?? location.origin : undefined;
    try {
      const result = await session.location(path, body);
      if (path === '/api/location/update') historySharing.receiveUpload(result, target);
      exitDiagnostics.record('share-ok'); return result;
    }
    catch (error) { exitDiagnostics.record('share-failed'); throw error; }
  },
  changed: () => renderLocationStatus(),
});
function renderLocationStatus(): void {
  if (exited) return;
  const s = locationSharing.status();
  el<HTMLInputElement>('location-share').checked = s.enabled;
  el<HTMLInputElement>('mobility-share').checked=s.mobility&&s.mobilitySupported===true;
  el<HTMLInputElement>('mobility-share').disabled=s.mobilitySupported!==true||(!s.enabled&&!s.mobility);
  el('mobility-status').textContent=s.mobilitySupported===false?t('even.walking_terrain_update_mac'):'';
  const labels = {
    off: 'even.not_sharing', starting: 'even.starting_location_sharing',
    waiting: 'even.waiting_for_a_current_location', sharing: 'even.sharing_your_current_location',
    stale: 'even.waiting_for_a_fresh_location',
    unavailable: 'even.location_is_unavailable_check_location_permission_for_the_even_app',
    offline: 'even.reconnecting_location_sharing_to_your_mac',
    stopping: 'even.sharing_has_stopped_on_this_device_waiting_to_confirm_the',
  } as const;
  el('location-status').textContent = t(labels[s.state]) + (!s.saved ? (t('even.settings_could_not_be_saved')) : '');
  el('location-dot-status').textContent = !s.enabled ? '' : s.dotSubscribed ?
    (t('even.dot_is_ready_to_receive_location_changes_and_decide_whether')) :
    (t('even.waiting_for_dot_to_connect_to_location_sharing'));
  el('location-diagnostic').textContent = `${t('even.location')}: ${s.state} · ${t('even.received')} ${s.receivedCount ?? 0} · ${t('even.announcements')} ${s.announcementCount ?? 0}${s.accuracy === undefined ? '' : ` · ±${Math.round(s.accuracy)}m`}${s.receivedAt ? ` · ${new Date(s.receivedAt).toLocaleTimeString()}` : ''}`;
}
el<HTMLInputElement>('location-share').onchange = () => locationSharing.setEnabled(el<HTMLInputElement>('location-share').checked);
el<HTMLInputElement>('mobility-share').onchange = () => locationSharing.setMobilityEnabled(el<HTMLInputElement>('mobility-share').checked);
const connectionTransitions = new ConnectionTransitions({
  session,
  stopUpdates: () => {
    updates.stop(); places.receive(undefined); placeApproval.receive();
    placeConversationSupported = false; draftReplyTo = transcript.value.trim() ? null : undefined;
    recordedReplyTo = null; pendingReplyTo = undefined;
    conversationDeleteSupported = false; deletingConversation = false; deletionNotice = undefined;
  },
  cancelPlayback: () => playback.cancel(),
  stopLocation: () => { historySharing.reset(); weatherSharing.reset(); healthSharing.reset(); switchbotSharing.reset(); archiveSettings.receive(undefined, false); locationSharing.setEnabled(false); }, clearLegacyPairing: () => pairing.forget(),
  resetInteraction: (pairing, newIdentity) => {
    transcriptionController?.abort(); transcriptionController = undefined;
    photoRevision++; photoSelecting = false;
    busy = pairing; clearClip(); audioTraceId = undefined; discarding = false;
    el<HTMLButtonElement>('pair').disabled = pairing; sendButton.disabled = pairing || !transcript.value.trim();
    if (newIdentity) { progress.reset(); timing.reset(); } else progress.setPhase('idle');
  },
  resetConversation: () => conversation.reset(),
  resetDelivery: (origin, clearRetry) => {
    pendingDelivery = new PendingUtterance(() => localStorage, origin ?? location.origin);
    if (clearRetry) { pendingId = undefined; pendingText = undefined; clearPhotos(); }
  },
  resetConnectionInfo: () => {
    connectionDiagnostics.reset();
    subscribed = undefined; clientVersion = undefined; hasCurrentMacStatus = false;
    photosSupported = false; progress.dotConnected = false;
    hostName = t('even.relay'); namedHost = false; selectedSTT = readSTTProvider(undefined); selectedSTTModel = undefined;
  },
});
function forgetPairing(message: string, persist = true): void {
  connectionTransitions.forget(persist);
  pairingInput.value = ''; offeredInvite = undefined;
  showSetup(true);
  progress.connection = 'unpaired'; syncRuntimeEffects();
  display(() => t('even.reconnect_your_mac'), message);
  notice.textContent = ''; pairingNotice.textContent = message;
  setupPanel.open = true;
}
let busy = false;
let subscribed: boolean | undefined;
// Packaged origins can retain stale local ON values; wait for native restore.
let tts = false;
renderReadAloudControl();
const conversation = new ConversationState();
const timing = new TimingTracker();
let audioTraceId: string | undefined;

function restoreRelay(appBridge: EvenAppBridge): Promise<void> {
  if (relayRestoreFlight) return relayRestoreFlight;
  const operation = restoreRelayAttempt(appBridge).then(() => { if (relayRestored && !exited) attachLocation(); }).finally(() => { if (relayRestoreFlight === operation) relayRestoreFlight = undefined; });
  relayRestoreFlight = operation;
  return operation;
}
async function restoreRelayAttempt(appBridge: EvenAppBridge): Promise<void> {
  const version = session.version;
  clearTimeout(disconnectRestoreTimer);
  const ready = await disconnectJournal.attach(runtimeNative.storage(appBridge));
  if (exited) return;
  if (version !== session.version) {
    disconnectRestoreTimer = setTimeout(() => { void restoreRelay(appBridge); }, 0);
    return;
  }
  if (!ready) {
    if (!explicitConnection) {
      relayRestored = false;
      connectionTransitions.beginPairing();
      progress.connection = 'connecting'; syncRuntimeEffects();
      pairingNotice.textContent = t('even.could_not_verify_saved_connection_settings_retrying_before_restoring_the');
    }
    const delay = Math.min(10000, 2000 * 2 ** Math.min(disconnectRestoreFailures++, 3));
    disconnectRestoreTimer = setTimeout(() => { void restoreRelay(appBridge); }, delay);
    return;
  }
  const wasSuspended = disconnectRestoreFailures > 0;
  disconnectRestoreFailures = 0;
  disconnectRestoreReady = true;
  // A freshly issued pairing cannot match an older disconnect entry. Never
  // replace an explicit connection with credentials read later from storage.
  if (explicitConnection) {
    if (disconnectJournal.pending.length) void disconnectRetry.run();
    return;
  }
  let saved = await relaySettings.attach(runtimeNative.storage(appBridge));
  if (version !== session.version || exited) return;
  relayRestored = true;
  if (pairingNotice.textContent === t('even.could_not_verify_saved_connection_settings_retrying_before_restoring_the')) pairingNotice.textContent = '';
  if (saved && disconnectJournal.blocks(saved)) saved = undefined;
  if (disconnectJournal.pending.length) {
    showDisconnectState = true;
    if (!saved) forgetPairing(t('even.stopped_on_this_device_removal_on_your_mac_will_complete'), false);
    void disconnectRetry.run();
  }
  // Legacy development credentials are separate from packaged pairing.
  if (!saved && !session.credentials) {
    if (wasSuspended && session.token) updates.start(true);
    syncRuntimeEffects();
    return;
  }
  connectionTransitions.restore(saved);
  if (!saved) { showSetup(true); progress.connection = 'unpaired'; syncRuntimeEffects(); display(() => t('even.reconnect_your_mac'), () => t('even.check_the_mac_address_below_then_tap_connect')); return; }
  showSetup(false); progress.connection = 'connecting'; syncRuntimeEffects(); display(() => t('even.reconnecting'), idleVoicePrompt);
  updates.start(true);
}

class LocalizedRequestError extends Error {
  constructor(key: TranslationKey) { super(t(key)); }
}

async function api<T>(path: string, method = 'GET', body?: string | Uint8Array, trace?: string, requestSignal?: AbortSignal): Promise<T> {
  if (!relayRestored) throw new LocalizedRequestError('even.connecting');
  const version = session.version;
  const current = () => { if (exited || !session.isCurrent(version)) throw new Error('Connection changed'); };
  const response = await session.request(path, method, body, trace, requestSignal);
  current();
  if (!response.ok && path === '/api/utterances' && response.status === 422) {
    const failure = await response.json().catch(() => ({})); current();
    if (failure?.code === 'PHOTO_STORAGE_FULL') throw new LocalizedRequestError('even.photos_waiting_for_dot');
    if (failure?.code === 'DOT_NOT_SUBSCRIBED') throw new LocalizedRequestError('even.send_failed');
    throw new LocalizedRequestError('even.delivery_not_confirmed');
  }
  if (!response.ok && path === '/api/transcribe' && response.status === 422) {
    const failure = await response.json().catch(() => ({})); current();
    throw new Error(sttErrorMessage(failure.code) ?? t('even.could_not_complete_the_request_check_the_connection_or_recording'));
  }
  if (response.status === 401 && !session.credentials?.resumeToken) throw new LocalizedRequestError('even.create_a_new_pairing_code_on_your_mac_and_paste');
  if (!response.ok) throw new Error(t('even.could_not_complete_the_request_check_the_connection_or_recording'));
  const result = response.status === 204 ? undefined : await response.json();
  current();
  return result as T;
}

function reportTiming(id: string): void {
  const report = timing.report(id);
  if (report) void api('/api/timings', 'POST', JSON.stringify(report)).catch(() => {});
}

function showMessage(): void {
  const message = conversation.selectedForDisplay();
  if (!message) return;
  const id = message.id;
  const current = () => conversation.find(id);
  display(() => {
    const item = current();
    if (!item) return '';
    return item.reply || item.photosExpired || item.status === 'chat_handoff' || item.status === 'failed' ? `${conversation.position(item.id)}/${conversation.count}` :
      t('even.waiting_for_name', { name: wakeNamePreferences.assistantName });
  }, () => { const item = current(); return item ? conversationText(item, Date.now(), wakeNamePreferences.assistantName) : ''; }, id,
    () => { const item = current(); return item ? conversationHudText(item, Date.now(), wakeNamePreferences.assistantName) : ''; });
}
function reconcileRemovedRows(change: ReturnType<ConversationState['receive']>): void {
  for (const id of change.removedIds ?? []) {
    progress.stopWaiting(id);
    if (id === pendingId) {
      if (pendingText === draftIdentity(transcript.value.trim(), photos)) {
        transcript.value = ''; draftReplyTo = undefined; resizeTranscript(); clearPhotos();
      }
      clearPendingSend();
      if (progress.phase === 'sending') progress.setPhase('idle');
    }
  }
  playback.reconcile();
  if (change.removedVisible) {
    if (conversation.selected) showMessage();
    else display(() => t('even.g2_connected'), idleVoicePrompt);
  }
}
function currentReceipt(): string { return receiptCaption(conversation.visible); }
function currentNewReplies(): string { return newReplyCaption(conversation.unreadCount); }

interface Snapshot { revision: string; placeApproval?: unknown; homeApproval?:unknown; availabilityChallenge?: AvailabilityChallenge; routingDecisions?: RoutingDecision[]; status: { subscribed: boolean; clientVersion?: string; photoAttachments?: number; factorHistoryProtocol?: number; placeAssociationProtocol?: number; placeConversationProtocol?: number; homeConversationProtocol?: number; conversationDeleteProtocol?: number; deviceName?: string; sttProvider?: unknown; sttModel?: unknown } & LocationRelayStatus & HistoryStatus & WeatherStatus & HealthStatus & SwitchBotStatus; messages: Message[]; }
function receiveUpdate(snapshot: Snapshot, initial = false, resumed = false): void {
  if (exited) return;
  connectionDiagnostics.receive(snapshot.routingDecisions);
  if (snapshot.availabilityChallenge) {
    const version = session.version, native = bridge;
    const usable = () => native && glassesReady && pageActive && !availabilityMenuOpen && navigator.onLine !== false;
    void glassesAvailability.answer(snapshot.availabilityChallenge,
      () => native && usable() ? glassesAvailability.sample(native)
        : Promise.resolve({state: 'unknown' as const, signals: glassesAvailability.signals('inactive')}),
      () => !exited && session.isCurrent(version),
      (id, state, signals) => {
        const active = usable();
        const observed = signals && !active ? glassesAvailability.signals('inactive') : signals;
        return session.request('/api/g2-availability', 'POST', JSON.stringify({id, state: active ? state : 'unknown', ...(observed ? {signals: observed} : {})}));
      }
    ).catch(() => { /* The Mac expires unanswered checks. Ordinary updates continue. */ });
  }
  historySharing.receive(snapshot.status); weatherSharing.receive(snapshot.status); healthSharing.receive(snapshot.status); switchbotSharing.receive(snapshot.status);
  const supportedHistory = snapshot.status.factorHistoryProtocol === 1;
  const target = session.token ? session.version + ':' + (session.credentials?.origin ?? location.origin) : undefined;
  archiveSettings.receive(target, supportedHistory);
  conversationDeleteSupported = snapshot.status.conversationDeleteProtocol === 1 && !!session.credentials;
  const pairedPlaces = snapshot.status.placeAssociationProtocol === 1 ? pairedPlaceTarget() : undefined;
  places.receive(pairedPlaces, snapshot.status.placeConversationProtocol === 1);
  const pendingPlace = pairedPlaces ? placeApprovalCard(snapshot.placeApproval) : undefined;
  const pendingHome = snapshot.status.homeConversationProtocol === 1 ? homeApprovalCard(snapshot.homeApproval) : undefined;
  // Both sources start the same five-minute window at the owner's turn.
  const pending = pendingPlace && pendingHome && pendingHome.expiresAt > pendingPlace.expiresAt ? pendingHome : pendingPlace ?? pendingHome;
  placeApproval.receive(pageActive && !document.hidden ? pairedPlaceTarget() : undefined, pending);
  placeConversationSupported = (snapshot.status.placeConversationProtocol === 1 || snapshot.status.homeConversationProtocol === 1) && !!session.credentials;
  const archive = archiveSettings.status();
  if (archivePanel.open && supportedHistory && (resumed || (!archive.settings && !archive.failed)))
    void archiveSettings.refresh();
  renderArchiveSettings();
  locationSharing.receive(snapshot.status);
  subscribed = typeof snapshot.status.subscribed === 'boolean' ? snapshot.status.subscribed : undefined;
  const version = snapshot.status.clientVersion;
  hasCurrentMacStatus = pageActive;
  clientVersion = typeof version === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}(?: Beta)?$/.test(version) ? version : undefined;
  photosSupported = snapshot.status.photoAttachments === 1;
  selectedSTT = readSTTProvider(snapshot.status.sttProvider);
  selectedSTTModel = snapshot.status.sttModel;
  progress.connection = 'online'; progress.dotConnected = subscribed === true; attachLocation();
  if (snapshot.status.deviceName) { hostName = snapshot.status.deviceName; namedHost = true; }
  const update = conversation.receive(snapshot.messages, initial, message => locationSharing.acceptsAnnouncement(message));
  recheckReplyContext();
  reconcileRemovedRows(update);
  if (pendingId && !busy && progress.phase === 'error') settleDraft(conversation.find(pendingId));
  for (const message of snapshot.messages) {
    // A stored answer completes the request even when consent/freshness blocks
    // its announcement. Completion must not wake the display or start speech.
    if (message.reply) progress.complete(message.id);
    else if (message.photosExpired || message.status === 'chat_handoff' || message.status === 'failed') progress.stopWaiting(message.id);
  }
  for (const message of update.announcements) {
    timing.mark(message.id, 'reply_received');
    const spokenText = withoutMessageUrls(message.reply ?? '');
    if (tts && spokenText && 'speechSynthesis' in window) {
      const speech = new SpeechSynthesisUtterance(spokenText); speech.lang = speechLocale();
      const id = message.id;
      playback.speak(speech, () => {
        const current = conversation.find(id);
        return !!current && !current.historical_only && locationSharing.acceptsAnnouncement(current);
      });
    }
  }
  if (update.waiting) progress.restoreWaiting(update.waiting.id, update.waiting.createdAt, Date.now());
  flushPendingDisplay();
  updateRuntime();
}
function flushPendingDisplay(): void {
  const effect = conversation.flush({
    allowed: !busy && recorder.state === 'idle' && !['review', 'error'].includes(progress.phase),
    hidden: standby?.hidden ?? false,
    mayAnnounce: message => locationSharing.acceptsAnnouncement(message),
  });
  if (effect.display) showMessage();
  if (effect.wake) standby?.activity();
  updateRuntime();
}

const updates = new LiveUpdates<Snapshot>(async (revision, signal) => {
  try { return await session.updates<Snapshot>(revision, signal); }
  catch (error) {
    if (!signal.aborted && !exited && session.token) {
      connectionDiagnostics.interrupted();
      renderConnectionHeader();
    }
    throw error;
  }
}, receiveUpdate, error => {
  progress.connectionFailure = connectionFailure(error, navigator.onLine);
  places.receive(undefined); placeApproval.receive();
  progress.connection = 'offline'; updateRuntime();
});

function offerInvite(raw: string): void {
  offeredInvite = parseInvite(raw);
  el('pair-destination').textContent = offeredInvite.origin;
  el('pair').hidden = false;
  pairingNotice.textContent = t('even.check_the_mac_address_below_then_tap_connect');
}
pairingInput.oninput = () => {
  offeredInvite = undefined; el('pair-destination').textContent = ''; el('pair').hidden = true;
  try { offerInvite(pairingInput.value); } catch { pairingNotice.textContent = t('even.the_pairing_code_is_invalid_or_expired_create_a_new'); }
};
el('pair').onclick = async () => {
  if (busy || recorder.state !== 'idle' || exited) return;
  let invite: PairingInvite;
  try { invite = parseInvite(offeredInvite ? JSON.stringify(offeredInvite) : pairingInput.value); }
  catch { pairingNotice.textContent = t('even.copy_the_pairing_code_on_your_mac_and_paste_the'); return; }
  explicitConnection = true; pairingExchange = true;
  el<HTMLButtonElement>('forget-pairing').disabled = true;
  busy = true; const button = el<HTMLButtonElement>('pair'); button.disabled = true;
  connectionTransitions.beginPairing();
  const version = session.version;
  progress.connection = 'connecting'; updateRuntime();
  let accepted = false;
  try {
    const credentials = await session.pair(invite);
    if (version !== session.version || exited) return;
    if (bridge) relaySettings.connectNative(runtimeNative.storage(bridge));
    const retained = connectionTransitions.paired(credentials); accepted = true; relayRestored = true;
    const snapshot = await session.updates<Snapshot>(undefined, new AbortController().signal); receiveUpdate(snapshot, true); updates.start(false, snapshot.revision);
    pairingInput.value = ''; offeredInvite = undefined;
    const nativeRetained = await relaySettings.nativeSaved();
    if (version !== session.version || exited) return;
    pairingNotice.textContent = '';
    notice.textContent = nativeRetained && credentials.resumeToken ? t('even.connected_update_recovery_details_are_saved_too') : retained ? t('even.connected_automatic_recovery_after_an_update_is_not_verified') : t('even.connected_but_storage_is_unavailable_pair_again_after_closing_the');
    el('diagnostic').textContent = t('even.connection_verified');
    showSetup(false);
  } catch (error) {
    if (version !== session.version || exited) return;
    if (!accepted) explicitConnection = false;
    progress.connectionFailure = connectionFailure(error, navigator.onLine);
    progress.connection = session.token ? 'offline' : 'unpaired'; updateRuntime();
    setupPanel.open = true;
    pairingNotice.textContent = t('even.your_mac_must_be_awake_and_online');
    el('diagnostic').textContent = t('even.check_tailscale_your_mac_and_code_expiry');
    if (session.token && relayRestored) updates.start(true);
  } finally { pairingExchange = false; el<HTMLButtonElement>('forget-pairing').disabled = false; if (!exited && session.isCurrent(version)) { busy = false; button.disabled = false; sendButton.disabled = !transcript.value.trim(); flushPendingDisplay(); } }
};
el('forget-pairing').onclick = () => {
  if (exited || pairingExchange) return;
  const credentials = session.credentials;
  if (credentials) disconnectJournal.add(credentials);
  showDisconnectState = true;
  forgetPairing(credentials ? t('even.stopped_on_this_device_confirming_removal_on_your_mac') : t('even.connection_settings_were_removed_from_this_device_mac_side_removal'), !credentials);
  busy = false;
  display(() => t('even.pair_with_your_mac'), () => t('even.open_setup_on_your_phone'));
  if (credentials) void disconnectRetry.run();
};
function setReadAloud(enabled: boolean): void {
  tts = enabled; renderReadAloudControl();
  void readAloudPreferences.save(tts).then(saved => {
    if (!saved && !exited) notice.textContent = t('even.settings_could_not_be_saved_here_they_may_reset_when');
  });
  if (tts && 'speechSynthesis' in window) { const speech = new SpeechSynthesisUtterance(t('even.read_aloud_is_on')); speech.lang = speechLocale(); playback.speak(speech); }
  else playback.cancel();
  updateRuntime();
}
el('tts').onclick = () => setReadAloud(!tts);
el('previous').onclick = () => { standby?.activity(); conversation.navigate(-1); showMessage(); recheckReplyContext(); };
el('next').onclick = () => { standby?.activity(); conversation.navigate(1); showMessage(); recheckReplyContext(); };
el('conversation-delete').onclick = async () => {
  const row = conversation.visible;
  const ref = row?.delete_ref;
  const version = session.version;
  if (!row || !ref || deletingConversation || !canDeleteVisible()) return;
  const snippet = (row.text || row.reply || t('even.photos_count', {count: row.photoCount ?? 0})).slice(0, 120);
  const prompt = ref.startsWith('question:') ? 'even.conversation_delete_question' : 'even.conversation_delete_message';
  if (!confirm(message(prompt, getLanguage(), {item: snippet})) || !session.isCurrent(version) ||
      conversation.visibleId !== row.id || conversation.visible?.delete_ref !== ref || deletingConversation || !canDeleteVisible()) return;
  deletingConversation = true; deletionNotice = 'pending'; renderPhoneStatus();
  try {
    const result = await api<{deleted: boolean}>('/api/conversations/delete', 'POST', JSON.stringify({delete_ref: ref}));
    if (!session.isCurrent(version) || exited) return;
    if (result?.deleted !== true) throw new Error('Deletion not confirmed');
    reconcileRemovedRows(conversation.removeConfirmed(ref));
    deletionNotice = 'deleted';
  } catch {
    if (!session.isCurrent(version) || exited) return;
    deletionNotice = 'failed';
  } finally {
    if (session.isCurrent(version) && !exited) {
      deletingConversation = false;
      // Replace even an earlier in-flight snapshot. An interrupted acknowledgement
      // may follow a committed delete, so reconcile with a fresh Mac read.
      updates.start();
      renderPhoneStatus();
    }
  }
};
function canDeleteVisible() {
  const row = conversation.visible;
  return typeof row?.delete_ref === 'string' && row.id === conversation.selected?.id && row.kind !== 'notification' &&
    (row.delete_ref.startsWith('question:') || row.delete_ref.startsWith('message:')) &&
    conversationDeleteSupported && !exited && progress.connection === 'online';
}
let pendingId: string | undefined;
let pendingText: string | undefined;
// A typed draft or recording can start before a new reply moves the thread.
// null means it began without a current reply, undefined means typing has not started.
let draftReplyTo: string | null | undefined;
let recordedReplyTo: string | null = null;
let pendingReplyTo: string | undefined;
function currentReply(id: string | null | undefined) {
  if (!id || !placeConversationSupported || !session.credentials || progress.connection !== 'online') return;
  const row = conversation.find(id);
  if (row?.reply && !row.historical_only && row.kind !== 'notification' && locationSharing.acceptsAnnouncement(row) &&
      conversation.selected?.id === id && conversation.position(id) === conversation.count &&
      (!conversation.visibleId || conversation.visibleId === id)) return id;
}
function recheckReplyContext() {
  if (draftReplyTo && !currentReply(draftReplyTo)) draftReplyTo = null;
  if (recordedReplyTo && !currentReply(recordedReplyTo)) recordedReplyTo = null;
  if (pendingReplyTo && !currentReply(pendingReplyTo)) pendingReplyTo = undefined;
}
function draftIdentity(text: string, attachments: PhotoAttachment[]): string {
  return attachments.length ? JSON.stringify({text, photos: attachments}) : text;
}
function clearPendingSend(): void {
  pendingDelivery.clear();
  pendingId = undefined;
  pendingText = undefined; pendingReplyTo = undefined;
}
function showSendProblem(message: string): void {
  progress.setPhase('error');
  notice.textContent = message;
  // The phone has a live notice. The glasses show the same text in their conversation area.
  display('', transcript.value, undefined, () => translateLabel(message));
}
// Only an explicit Mac outcome can settle a lost submission response. A pending row
// proves storage, and an older Mac's unqualified failure can still receive a reply.
function settleDraft(message?: Message): boolean {
  if (!message) return false;
  if (definitelyUnsent(message) || (message.photosExpired && !message.reply && message.status !== 'chat_handoff')) {
    clearPendingSend();
    showSendProblem(t(definitelyUnsent(message) ? 'even.send_failed' : 'even.photos_expired_resend'));
    return true;
  }
  if (!message.reply && !['accepted', 'replied', 'chat_handoff'].includes(message.status)) return false;
  if (pendingText === draftIdentity(transcript.value.trim(), photos)) {
    transcript.value = ''; draftReplyTo = undefined; resizeTranscript(); clearPhotos();
  }
  clearPendingSend();
  progress.waiting(message.id, message.createdAt, Date.now());
  const accepted = conversation.acceptSent(message);
  if (accepted.reply) progress.complete(message.id);
  else if (accepted.status === 'chat_handoff') progress.stopWaiting(message.id);
  if (locationSharing.acceptsAnnouncement(accepted)) showMessage();
  notice.textContent = '';
  return true;
}
function clearPhotos(): void { photoRevision++; photos.length = 0; photoSelecting = false; renderPhotos(); }
function renderPhotos(): void {
  const container = el('photo-previews'); container.textContent = '';
  for (const [index, photo] of photos.entries()) {
    const item = document.createElement('div'); item.className = 'photo-preview';
    const image = document.createElement('img'); image.src = `data:${photo.mimeType};base64,${photo.data}`;
    image.alt = t('even.photo_number', { count: index + 1 });
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'photo-remove'; remove.textContent = '×';
    remove.setAttribute('aria-label', t('even.remove_photo_number', { count: index + 1 })); remove.disabled = busy;
    remove.onclick = () => { if (busy || exited) return; photos.splice(index, 1); photoRevision++; renderPhotos(); updateRuntime(false); };
    item.append(image, remove); container.append(item);
  }
}
async function choosePhoto(source: 'camera' | 'album'): Promise<void> {
  if (exited || busy || recorder.state !== 'idle' || !bridge || !session.token) return;
  if (!photosSupported) { notice.textContent = t('even.update_mac_for_photos'); return; }
  if (photos.length >= MAX_PHOTOS) { notice.textContent = t('even.photo_limit', { count: MAX_PHOTOS }); return; }
  const version = session.version, revision = photoRevision;
  busy = true; photoSelecting = true; notice.textContent = ''; standby?.activity(); updateRuntime(false);
  try {
    const photo = await selectPhoto(source, bridge);
    if (exited || !session.isCurrent(version) || revision !== photoRevision) return;
    if (photo) {
      if (photos.some(existing => existing.data === photo.data)) notice.textContent = t('even.photo_already_added');
      else { photos.push(photo); photoRevision++; }
    }
  } catch {
    if (!exited && session.isCurrent(version)) notice.textContent = t('even.photo_unavailable');
  } finally {
    if (!exited && session.isCurrent(version)) { busy = false; photoSelecting = false; renderPhotos(); updateRuntime(false); }
  }
}
el('camera').onclick = () => void choosePhoto('camera');
el('photos').onclick = () => void choosePhoto('album');
sendButton.onclick = async () => {
  const text = transcript.value.trim(); if ((!text && !photos.length) || busy || recorder.state !== 'idle' || !session.token || exited) return;
  if (photos.length && !photosSupported) { notice.textContent = t('even.update_mac_for_photos'); return; }
  const attachments = photos.slice();
  const identity = draftIdentity(text, attachments);
  standby?.activity();
  busy = true; sendButton.disabled = true;
  updateRuntime(false);
  const version = session.version;
  let submittedId: string | undefined;
  try {
    if (definitelyUnsent(conversation.find(pendingId))) clearPendingSend();
    if (pendingText !== identity) {
      const firstId = audioTraceId ?? crypto.randomUUID();
      const preparedId = await pendingDelivery.prepare(identity, firstId, id => definitelyUnsent(conversation.find(id)));
      if (exited || !session.isCurrent(version)) return;
      // After relaunch the digest can recover the same outgoing ID, but it
      // cannot identify the original reply. Never bind that retry to a new one.
      pendingReplyTo = preparedId === firstId ? currentReply(draftReplyTo) : undefined;
      pendingId = preparedId; pendingText = identity; audioTraceId = undefined;
    }
    if (version !== session.version || exited) return;
    submittedId = pendingId!;
    progress.begin(submittedId, 'sending'); updateRuntime();
    timing.mark(submittedId, 'utterance_sent');
    pendingReplyTo = currentReply(pendingReplyTo);
    const message = await api<Message>('/api/utterances', 'POST', JSON.stringify({id:submittedId,text,
      ...(pendingReplyTo ? {reply_to: pendingReplyTo} : {}), ...(attachments.length ? {photos: attachments} : {})}));
    if (pendingId !== submittedId) return;
    timing.mark(submittedId, 'utterance_accepted');
    reportTiming(submittedId);
    if (!settleDraft(message) && !settleDraft(conversation.find(pendingId))) showSendProblem(t('even.delivery_not_confirmed'));
  } catch (error) {
    if (version !== session.version || exited || (submittedId && pendingId !== submittedId)) return;
    if (!settleDraft(conversation.find(pendingId))) {
      showSendProblem(error instanceof LocalizedRequestError ? error.message : t('even.delivery_not_confirmed'));
    }
  }
  finally { if (!exited && session.isCurrent(version)) { busy = false; sendButton.disabled = !transcript.value.trim(); flushPendingDisplay(); syncRuntimeEffects(); } }
};
transcript.oninput = () => {
  if (!transcript.value.trim()) draftReplyTo = undefined;
  else if (draftReplyTo === undefined) draftReplyTo = currentReply(conversation.visibleId) ?? null;
  sendButton.disabled = busy || !transcript.value.trim(); syncRuntimeEffects();
};

let bridge: EvenAppBridge | undefined;
let clip: Uint8Array | undefined;
let discarding = false;
let holdRecording = false;
let operationPreferencesReady = false;
let transcriptionController: AbortController | undefined;
let lastDisplayText = t('even.hold_to_speak');
let renderDisplayText: () => string = () => t('even.hold_to_speak');
let renderG2Text: () => string = () => withoutMessageUrls(renderDisplayText());

function syncRuntimeEffects(): void {
  runtimeEffects.sync();
  renderConnectionHeader();
  renderConnectionHint();
  const disabled = exited || busy || recorder.state !== 'idle' || !bridge || !session.token || !relayRestored;
  el<HTMLButtonElement>('camera').disabled = disabled;
  el<HTMLButtonElement>('photos').disabled = disabled;
  sendButton.disabled = exited || busy || recorder.state !== 'idle' || (!transcript.value.trim() && !photos.length);
  for (const button of el('photo-previews').querySelectorAll<HTMLButtonElement>('button')) button.disabled = busy || exited;
}
function renderConnectionHint(): void {
  const offline = !exited && !!session.token && progress.connection === 'offline';
  const hint = el('reconnect-hint');
  hint.hidden = !offline;
  hint.textContent = offline ? connectionFailureHint(progress.connectionFailure) : '';
}

function headerText(id: string, value: string): void {
  const field = el(id);
  if (field.textContent !== value) field.textContent = value;
}

function renderLink(id: string, device: string, connected: boolean | undefined): string {
  const state = connected === undefined ? 'unknown' : connected ? 'connected' : 'disconnected';
  headerText(id, {unknown: '—', connected: '✓', disconnected: '×'}[state]);
  el(id).dataset.link = state;
  return t(({unknown: 'even.link_unknown', connected: 'even.link_connected', disconnected: 'even.link_disconnected'} as const)[state], {device});
}

function renderConnectionHeader(): void {
  const awaitingStatus = progress.connection === 'online' && !hasCurrentMacStatus;
  const restoringPair = progress.connection === 'unpaired' && !disconnectRestoreReady;
  const connection = exited || !pageActive || awaitingStatus || restoringPair ? 'connecting' : progress.connection;
  const mac = connection === 'connecting' ? undefined : connection === 'online';
  if (!el('connection-diagnostics').hidden) headerText('routing-diagnostic', connectionDiagnostics.text(mac === true));
  const version = mac ? clientVersion : undefined;
  headerText('mac-version', version ? `v${version}` : '—');
  el('missing-version').hidden = !!version;
  el('mac-version').setAttribute('aria-hidden', String(!version));
  const macText = renderLink('mac-status', 'Mac', mac);
  const dotText = renderLink('dot-status', 'Dot', mac ? subscribed : undefined);
  const reported = exited || !pageActive ? 'unknown' : glassesAvailability.reportedCasePosition;
  const position = t(({inside: 'even.case_inside', outside: 'even.case_outside', unknown: 'even.case_unknown'} as const)[reported]);
  headerText('case-status', position);
  headerText('header-status-text', [macText, dotText, t('even.case_description', {position})].join(' · '));
}
function updateRuntime(sendToG2 = true): void {
  syncRuntimeEffects(); renderWeatherStatus(); refreshStatus(sendToG2);
}
function hudCaption(): string {
  return recorder.source === 'wake' && recorder.state === 'recording' ? t('even.go_ahead') : progress.caption(baseStatus, conversation.visibleId, wakeNamePreferences.assistantName);
}
function keepWakeConversation(): boolean {
  return recorder.source === 'wake' && !!conversation.visible;
}
function idleVoicePrompt(): string {
  const wake = operationPreferences.wakeWord && wakeState === 'listening';
  if (operationPreferences.disableHoldRecording) return wake ? wakeText('even.ready_for_wake') : t('even.type_a_message_on_your_phone');
  return wake ? wakeText('even.say_wake_or_hold_to_speak') : t('even.hold_to_speak');
}
function wakeText(key: Parameters<typeof t>[0]): string { return t(key, { wake: `Hey ${wakeNamePreferences.wakeName}` }); }
function renderWakeState(): void {
  const labels = { off: '', loading: wakeText('even.preparing_wake'), listening: '',
    paused: wakeText('even.wake_is_paused'), error: wakeText('even.wake_is_unavailable_turn_it_off_and_on_to_retry') };
  el('wake-status').textContent = labels[wakeState];
}
const playback = new SpeechPlayback({
  synthesis: () => window.speechSynthesis,
  canSpeak: () => recorder.state === 'idle' && !busy,
  changed: () => syncRuntimeEffects(),
  failed: () => { notice.textContent = t('even.read_aloud_failed_please_read_the_reply_on_screen'); },
  now: () => performance.now(), schedule: (callback, ms) => setTimeout(callback, ms), cancelTimer: timer => clearTimeout(timer),
});
const g2Display = new G2Display({
  ready: () => !!bridge && glassesReady,
  hidden: () => standby?.hidden ?? false,
  frame: () => ({status: hudCaption(), conversation: wrapHudText(renderG2Text()),
    help: recordingHint(), speech: speechDisplayCaption(), receipt: currentReceipt(), newReplies: currentNewReplies()}),
  writer: () => {
    const activeBridge = bridge!;
    return (containerID, containerName, content) => activeBridge.textContainerUpgrade(new TextContainerUpgrade({
      containerID, containerName, contentOffset: 0, contentLength: content.length, content,
    }));
  },
  failed: kind => {
    if (kind === 'status') connection.textContent = t('even.could_not_confirm_the_g2_display_update');
    else notice.textContent = t('even.could_not_update_the_g2_display_check_the_connection');
  },
  timing: (id, stage) => timing.mark(id, stage), report: reportTiming,
});

// These renderers only describe phone controls. Native actions, persistence and
// the shared HUD continue to use their existing owners and event handlers.
function phoneLabel(id: string, label: string): void {
  el(id).setAttribute('aria-label', label);
  el(id).title = label;
}
function renderPhoneLabels(): void {
  transcript.placeholder = t('even.message_dot');
  phoneLabel('transcript', t('even.message_to_dot'));
  phoneLabel('previous', t('even.previous_conversation'));
  phoneLabel('next', t('even.next_conversation'));
  phoneLabel('conversation-delete', t('even.conversation_delete'));
  phoneLabel('discard', t('even.discard_recording'));
  phoneLabel('send', t('even.send_to_dot'));
  phoneLabel('camera', t('even.take_photo'));
  phoneLabel('photos', t('even.choose_photo'));
}
function renderRecordControl(state: VoiceInput['state']): void {
  recordButton.dataset.recordState = state;
  phoneLabel('record', state === 'idle' ? t('even.start_recording') : state === 'stop-error' ? t('even.retry_stopping_the_microphone') : t('even.stop_recording'));
}
function renderReadAloudControl(): void {
  el('tts').setAttribute('aria-pressed', String(tts));
  phoneLabel('tts', `${t('even.read_aloud')} ${tts ? 'ON' : 'OFF'}`);
}
function renderPhoneStatus(): void {
  const remove = el<HTMLButtonElement>('conversation-delete');
  remove.hidden = !canDeleteVisible();
  remove.disabled = deletingConversation;
  const outcome = el('conversation-delete-status');
  const notice = deletionNotice === 'pending' ? t('even.conversation_deleting') :
    deletionNotice === 'failed' ? t('even.conversation_delete_failed') : deletionNotice === 'deleted' ? t('even.conversation_deleted') : '';
  if (outcome.textContent !== notice) outcome.textContent = notice;
  const selected = conversation.selected;
  const position = `${selected ? conversation.position(selected.id) : 0} / ${conversation.count}`;
  const counter = el('conversation-position');
  if (counter.textContent !== position) counter.textContent = position;
  const state = recorder.state;
  const status = state === 'stop-error' ? t('even.retry_stopping_the_microphone') : state === 'stopping' ? t('even.stopping_microphone') :
    state === 'starting' ? t('even.starting_microphone') : state === 'recording' ? `${t('even.recording')} · ${t('even.use_the_recording_button_to_stop')}` :
    progress.phase === 'recognizing' ? t('even.transcribing') : progress.phase === 'sending' ? t('even.sending') :
    photoSelecting ? t('even.choosing_photo') : photos.length ? t('even.photos_ready') : '';
  const caption = el('phone-control-status');
  caption.dataset.state = state;
  if (caption.textContent !== status) caption.textContent = status;
}

// A timer updates only the short status line. Keep at most one queued update
// and read its latest value when it runs, so slow BLE never queues old seconds.
function refreshStatus(sendToG2 = true): void {
  if (exited) return;
  renderPhoneStatus();
  baseStatus = renderBaseStatus();
  const nextText = renderDisplayText();
  if (nextText !== lastDisplayText) {
    lastDisplayText = nextText; el('hud-content').textContent = nextText;
    if (sendToG2) queueDisplayFrame();
  }
  const caption = hudCaption();
  const speech = speechCaption();
  el('speech-status').textContent = speech;
  // Connection failures have dedicated phone guidance. The glasses keep their own status caption.
  const repeated = caption === t('even.g2_connected') || caption === t('even.dot_disconnected') ||
    caption === connectionFailureCaption(progress.connectionFailure);
  const visible = conversation.visible;
  el('hud-state').textContent = repeated ? (visible ? `${conversation.position(visible.id)}/${conversation.count}` : '') : caption;
  el('hud-state').dataset.state = progress.state;
  const ticking = (progress.ticking || progress.protectWaiting) && !standby?.hidden;
  if (ticking && !statusTimer) statusTimer = setInterval(() => refreshStatus(), 1000);
  else if (!ticking && statusTimer) { clearInterval(statusTimer); statusTimer = undefined; }
  if (sendToG2) g2Display.refreshStatus();
}

function display(state: string | (() => string), text: string | (() => string), trace?: string, g2Text?: () => string): void {
  if (exited) return;
  renderBaseStatus = typeof state === 'function' ? state : () => state;
  renderDisplayText = typeof text === 'function' ? text : () => text;
  renderG2Text = g2Text ?? (() => withoutMessageUrls(renderDisplayText()));
  baseStatus = renderBaseStatus(); conversation.present(trace);
  if (trace && !timing.report(trace)) trace = undefined;
  refreshStatus(false);
  lastDisplayText = renderDisplayText();
  el('hud-content').textContent = lastDisplayText;
  queueDisplayFrame(trace);
}

function queueDisplayFrame(trace?: string): void { g2Display.render(trace); }

function applyLanguage(): void {
  language.value = languagePreferences.value;
  const next = chooseLanguage(navigator.language, languagePreferences.value);
  if (next === getLanguage()) return;
  setLanguage(next); document.documentElement.lang = next;
  renderLanguageOptions();
  renderStaticAccessibility();
  renderLocationStatus(); renderHistoryStatus(); renderWeatherStatus(); renderHealthStatus(); renderSwitchBotStatus(); renderArchiveSettings(); places.render(); placeApproval.render();
  for (const { element, key } of staticLabels) {
    // Runtime status/controls may have replaced the initial label.
    if (supportedLanguages.some(locale => element.textContent === message(key, locale))) element.textContent = t(key);
  }
  for (const id of ['connection', 'notice', 'pair-notice', 'display-settings-status', 'head-raise-status', 'mac-copy-status', 'copy-toast', 'wake-name-status', 'wake-name-save-status', 'hold-save-status', 'diagnostic']) {
    const element = el(id); element.textContent = translateLabel(element.textContent ?? '');
  }
  renderPhoneLabels(); renderRecordControl(recorder.state); renderPhotos();
  renderWakeState(); renderOperationSettings();
  renderReadAloudControl();
  if (!namedHost) hostName = t('even.relay');
  renderConnectionHeader();
  renderConnectionHint();
  baseStatus = renderBaseStatus(); lastDisplayText = renderDisplayText();
  el('hud-content').textContent = lastDisplayText;
  g2Display.invalidate();
  refreshStatus(false); queueDisplayFrame();
}
window.addEventListener('languagechange', () => { if (!exited && languagePreferences.value === 'auto') applyLanguage(); });

function clearClip(): void {
  clip?.fill(0); clip = undefined; discardButton.disabled = true;
}

const recorder = new VoiceInput({
  microphone: open => runtimeNative.control(() => bridge?.audioControl(open, AudioInputSource.Glasses) ?? Promise.resolve(false)),
  loadWake: loadWakeDetector,
  onWakeState: state => { if (exited) return; wakeState = state; renderWakeState(); },
  onClip: (wav, _seconds, source, capturedWakeName) => {
    if (exited || discarding || (source === 'manual' && operationPreferences.disableHoldRecording)) { wav.fill(0); return; }
    transcriptionController?.abort();
    const controller = new AbortController(); transcriptionController = controller;
    const version = session.version;
    audioTraceId ??= crypto.randomUUID();
    timing.mark(audioTraceId, 'audio_ready');
    clearClip(); clip = wav; discardButton.disabled = false;
    notice.textContent = '';
    progress.begin(audioTraceId, 'recognizing');
    busy = true; syncRuntimeEffects();
    if (keepWakeConversation()) updateRuntime();
    else display(() => t('even.transcribing'), () => t('even.host_processing', { host: hostName }));
    const trace = audioTraceId;
    timing.mark(trace, 'asr_sent');
    void api<{text:string}>('/api/transcribe', 'POST', wav, trace, controller.signal).then(result => {
      if (exited || version !== session.version || controller.signal.aborted) return;
      timing.mark(trace, 'asr_received');
      const text = source === 'wake' ? wakeTranscript(result.text, capturedWakeName) : result.text;
      if (!text.trim()) {
        busy = false; clearClip(); progress.setPhase('idle');
        if (keepWakeConversation()) updateRuntime();
        else display(() => t('even.g2_connected'), idleVoicePrompt);
        flushPendingDisplay();
        return;
      }
      draftReplyTo = recordedReplyTo; transcript.value = text; resizeTranscript(); sendButton.disabled = false;
      progress.review(); notice.textContent = '';
      display(() => t('even.transcribed'), text);
      busy = false; clearClip();
      if (el<HTMLInputElement>('auto-send').checked) sendButton.click();
      else flushPendingDisplay();
      updateRuntime();
    }).catch(error => { if (exited || version !== session.version || controller.signal.aborted) return; busy = false; clearClip(); progress.setPhase('error'); notice.textContent = error.message; display(() => t('even.could_not_transcribe_audio'), error.message); flushPendingDisplay(); })
      .finally(() => { if (transcriptionController === controller) transcriptionController = undefined; });
  },
  onState: state => {
    if (exited) return;
    try {
      if (state === 'idle') holdRecording = false;
      renderRecordControl(state);
      recordButton.disabled = !glassesReady || state === 'stopping' || (state === 'idle' && operationPreferences.disableHoldRecording);
      // Session loss stops capture too. Its completion must not overwrite the
      // reconnection explanation or re-enter recognition without a pairing.
      if (!session.token && (state === 'stopping' || state === 'idle')) {
        discarding = false;
        progress.setPhase('idle'); updateRuntime(); return;
      }
      if (state === 'stopping' && !discarding) { audioTraceId ??= crypto.randomUUID(); timing.mark(audioTraceId, 'recording_stop'); progress.begin(audioTraceId, 'recognizing'); updateRuntime(); }
      if (state === 'idle' && discarding) { showDiscarded(); return; }
      // A no-speech cancellation has no onClip callback to end recognition.
      // Leave the existing conversation container untouched so its native scroll
      // position survives cancellation; only the transient status needs resetting.
      if (state === 'idle' && !clip && !busy) {
        progress.setPhase('idle');
        if (keepWakeConversation()) updateRuntime();
        else display(() => t('even.g2_connected'), () => recorder.source === 'wake' ? idleVoicePrompt() : (operationPreferences.disableHoldRecording ? idleVoicePrompt() : t('even.no_audio_received_hold_to_speak_again')));
      }
      if (state === 'idle' && conversation.hasPendingDisplay) flushPendingDisplay();
      if (state === 'starting' || (state === 'recording' && recorder.source === 'wake')) {
        recordedReplyTo = currentReply(conversation.visibleId) ?? null;
      }
      if (state === 'starting') { progress.setPhase('microphone'); audioTraceId = undefined; clearClip(); display(() => t('even.starting_microphone'), () => holdRecording ? t('even.release_to_stop') : t('even.use_the_recording_button_to_stop')); }
      if (state === 'recording') {
        standby?.activity();
        discardButton.disabled = false;
        progress.setPhase('recording');
        if (recorder.source === 'wake') {
          audioTraceId = undefined; clearClip(); discardButton.disabled = false;
          if (keepWakeConversation()) updateRuntime();
          else display(() => t('even.go_ahead'), () => el<HTMLInputElement>('auto-send').checked ? t('even.sends_when_you_finish_speaking') : t('even.transcribes_when_you_finish_speaking'));
        } else display(() => t('even.recording'), () => `${holdRecording ? t('even.release_to_stop') : t('even.use_the_recording_button_to_stop')}\n${t('even.up_to_30_seconds')}`);
      }
    } finally { syncRuntimeEffects(); renderPhoneStatus(); }
  },
  onError: message => { if (exited) return; progress.setPhase('error'); syncRuntimeEffects(); notice.textContent = message; display(() => t('even.action_needed'), message); },
});

const runtimeEffects = new RuntimeEffects({
  state: () => ({exited, tts, ready: glassesReady && relayRestored, paired: !!session.token, subscribed: subscribed === true,
    online: progress.connection === 'online', busy, recording: recorder.state !== 'idle',
    draft: !!transcript.value.trim(), playbackBlocks: playback.blocksInput,
    phaseProtect: ['recognizing', 'sending'].includes(progress.phase), waitingMs: progress.waitingProtectionMs}),
  flushSpeech: () => playback.flush(),
  voiceContext: (available, blocked, active) => recorder.setContext(available, blocked, active),
  protectStandby: blocked => standby?.protect(blocked),
  schedule: (callback, ms) => setTimeout(callback, ms), cancel: timer => clearTimeout(timer),
});

let wakeNameEdited = false;
let wakeNameSaveVersion = 0;
let wakeNamePersistenceVersion = 0;
function renderWakeNameControls(): void {
  el<HTMLInputElement>('custom-wake-name').checked = wakeNamePreferences.value.custom;
  el<HTMLInputElement>('wake-name').value = wakeNamePreferences.value.name;
  el('wake-name-fields').hidden = !wakeNamePreferences.value.custom;
  renderWakeState();
}
async function saveWakeName(custom: boolean): Promise<void> {
  if (busy || recorder.state !== 'idle') {
    el('wake-name-status').textContent = t('even.please_wait_for_the_current_task_to_finish');
    if (!custom) el<HTMLInputElement>('custom-wake-name').checked = wakeNamePreferences.value.custom;
    return;
  }
  const checked = validateWakeName(custom ? el<HTMLInputElement>('wake-name').value : wakeNamePreferences.value.name);
  if (checked.error) {
    el<HTMLInputElement>('wake-name').setAttribute('aria-invalid', 'true');
    el('wake-name-status').textContent = t(checked.error === 'reserved' ? 'even.this_name_cannot_be_used' : 'even.use_1_24_english_letters_for_the_name');
    return;
  }
  wakeNameEdited = true;
  el<HTMLInputElement>('wake-name').removeAttribute('aria-invalid');
  const version = ++wakeNameSaveVersion;
  const persistenceVersion = ++wakeNamePersistenceVersion;
  const saved = wakeNamePreferences.save({custom, name: checked.name});
  renderWakeNameControls();
  const applying = recorder.setWakeName(wakeNamePreferences.wakeName);
  updateRuntime();
  const retained = await saved;
  // Draft edits only invalidate their own success message. Persistence failure
  // stays visible independently; a newer save alone supersedes this result.
  if (!exited && persistenceVersion === wakeNamePersistenceVersion) {
    el('wake-name-save-status').textContent = retained ? '' : t('even.settings_could_not_be_saved_here_they_may_reset_when');
  }
  await applying;
  if (exited || version !== wakeNameSaveVersion) return;
  renderWakeState(); updateRuntime();
  el('wake-name-status').textContent = retained ? t('even.name_saved') : '';
}
el<HTMLInputElement>('custom-wake-name').onchange = () => {
  wakeNameEdited = true; wakeNameSaveVersion++;
  const custom = el<HTMLInputElement>('custom-wake-name').checked;
  el('wake-name-status').textContent = '';
  if (!custom) { void saveWakeName(false); return; }
  el('wake-name-fields').hidden = false;
  el('wake-name-status').textContent = t('even.changes_not_saved');
  el<HTMLInputElement>('wake-name').focus();
};
el<HTMLInputElement>('wake-name').oninput = () => {
  wakeNameEdited = true; wakeNameSaveVersion++;
  const input = el<HTMLInputElement>('wake-name');
  const reserved = validateWakeName(input.value).error === 'reserved';
  if (reserved) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
  el('wake-name-status').textContent = t(reserved ? 'even.this_name_cannot_be_used' : 'even.changes_not_saved');
};
el<HTMLFormElement>('wake-name-form').onsubmit = event => {
  event.preventDefault(); void saveWakeName(el<HTMLInputElement>('custom-wake-name').checked);
};
renderWakeNameControls();
void recorder.setWakeName(wakeNamePreferences.wakeName);

function recordingHint(): string {
  return operationPreferences.disableHoldRecording ? t('even.hold_to_record_is_disabled') : t('even.hold_to_record_release_to_stop');
}
function renderOperationSettings(): void {
  el<HTMLInputElement>('disable-hold-recording').checked = operationPreferences.disableHoldRecording;
  recordButton.disabled = !glassesReady || recorder.state === 'stopping' || (recorder.state === 'idle' && (!operationPreferencesReady || operationPreferences.disableHoldRecording));
  el('recording-hint').textContent = recordingHint();
}
function refreshIdleVoicePrompt(): void {
  renderOperationSettings();
  if (recorder.state === 'idle' && progress.phase === 'idle' && !conversation.selected && !busy) {
    display(() => session.token ? t('even.g2_connected') : t('even.pair_with_your_mac'), () => session.token ? idleVoicePrompt() : t('even.open_setup_on_your_phone'));
  } else queueDisplayFrame();
}
renderOperationSettings();
el<HTMLInputElement>('disable-hold-recording').onchange = () => {
  const disabled = el<HTMLInputElement>('disable-hold-recording').checked;
  const saved = operationPreferences.saveDisableHoldRecording(disabled);
  if (disabled && recorder.source === 'manual' && recorder.state !== 'idle') {
    discarding = true;
    void recorder.stop(true);
  }
  refreshIdleVoicePrompt();
  void saved.then(saved => {
    if (!exited) el('hold-save-status').textContent = saved ? '' : t('even.could_not_save_settings');
  });
};

el<HTMLInputElement>('wake-word').checked = operationPreferences.wakeWord;
el<HTMLInputElement>('wake-word').onchange = () => {
  const enabled = el<HTMLInputElement>('wake-word').checked;
  const saved = operationPreferences.save(enabled);
  void recorder.setEnabled(enabled).then(() => { if (!exited) refreshIdleVoicePrompt(); });
  void saved.then(saved => {
    if (!exited) el('operation-save-status').textContent = saved ? '' : t('even.could_not_save_settings');
  });
};

function startRecording(fromHold = false): void {
  if (exited || !operationPreferencesReady || operationPreferences.disableHoldRecording) return;
  if (!glassesReady) { notice.textContent = t('even.check_that_g2_is_connected_and_available_then_reopen_dot'); return; }
  if (busy) { notice.textContent = t('even.please_wait_for_the_current_task_to_finish'); return; }
  if (!session.token || !subscribed || progress.connection !== 'online') { notice.textContent = t('even.check_host_connection', { host: hostName }); return; }
  standby?.activity();
  if (playback.active) playback.cancel();
  holdRecording = fromHold;
  void recorder.start();
}
recordButton.onclick = () => recorder.state === 'idle' ? startRecording() : void recorder.stop();
function showDiscarded(): void {
  discarding = false;
  clearClip(); notice.textContent = t('even.recording_discarded');
  progress.setPhase('idle');
  if (keepWakeConversation()) updateRuntime();
  else if (recorder.source === 'manual' && conversation.selected) showMessage();
  else display(() => t('even.g2_connected'), idleVoicePrompt);
  flushPendingDisplay();
}
discardButton.onclick = () => {
  if (transcriptionController) { transcriptionController.abort(); transcriptionController = undefined; busy = false; }
  clearClip();
  if (recorder.state !== 'idle') {
    discarding = true; notice.textContent = t('even.recording_discarded');
    void recorder.stop(true);
  } else showDiscarded();
};
// A hidden phone page is not an explicit glasses-app exit. Keep the receiver
// and app-level standby alive; physical display power remains OS-owned.
window.addEventListener('pagehide', () => {
  exitDiagnostics.record('pagehide'); pageActive = false; hasCurrentMacStatus = false; placeApproval.receive();
  glassesAvailability.invalidate(); updateRuntime(false);
});
function stopSession(): void {
  if (exited) return;
  exitDiagnostics.record('stop-session');
  stopAvailabilityEvents?.(); glassesAvailability.invalidate();
  void locationSharing.stop();
  places.receive(undefined); placeApproval.receive();
  exited = true; pageActive = false; session.stop(); clearPhotos(); pendingText = undefined;
  renderConnectionHeader();
  disconnectRetry.stop(); clearTimeout(disconnectRestoreTimer);
  updates.stop(); if (statusTimer) clearInterval(statusTimer); statusTimer = undefined;
  standby?.stop(); void syncHeadRaise();
  runtimeEffects.stop(); playback.stop(); g2Display.stop(); clearClip(); void recorder.dispose();
}

function retireSupersededRuntime(): void {
  if (exited) return;
  connectionDiagnostics.reset();
  stopAvailabilityEvents?.(); glassesAvailability.invalidate();
  runtimeNative.retire();
  disconnectRetry.stop(); clearTimeout(disconnectRestoreTimer);
  places.receive(undefined); placeApproval.receive();
  exited = true; pageActive = false; clearPhotos(); pendingText = undefined;
  session.stop(); updates.stop();
  if (statusTimer) clearInterval(statusTimer); statusTimer = undefined;
  if (imuWatchdog) clearTimeout(imuWatchdog); imuWatchdog = undefined;
  transcriptionController?.abort(); transcriptionController = undefined;
  locationSharing.abandon(); standby?.stop(); runtimeEffects.stop();
  g2Display.stop(); playback.stop(false); clearClip(); void recorder.dispose();
  // Keep an unsent text draft selectable; stop controls in the retained page.
  for (const control of document.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>('button, input, select')) control.disabled = true;
  for (const field of document.querySelectorAll<HTMLTextAreaElement>('textarea')) field.readOnly = true;
  renderConnectionHeader();
  connection.textContent = t('even.connection_moved_to_the_new_view');
  notice.textContent = t('even.this_view_has_stopped_continue_in_the_newly_opened_dot');
}
let locationAttached = false;
function attachLocation(): void {
  if (!bridge || exited || locationAttached) return;
  // Do not start shared native location until this runtime has acquired access.
  if (session.token && progress.connection !== 'online') return;
  locationAttached = true;
  void locationSharing.attach(bridge);
}

async function connect(): Promise<void> {
  const appBridge = await waitForEvenAppBridge();
  if (exited) return;
  void exitDiagnostics.attach(runtimeNative.storage(appBridge));
  void restoreRelay(appBridge);
  const nativeStorage = runtimeNative.storage(appBridge);
  weatherSharing.attachUpgradeStorage(nativeStorage);
  void languagePreferences.attach(nativeStorage).then(() => { if (!exited) applyLanguage(); });
  bridge = appBridge;
  startupStage = 'page';
  el('g2-diagnostic').textContent = 'G2_STARTUP_PENDING';
  const result = await appBridge.createStartUpPageContainer(new CreateStartUpPageContainer({
    containerTotalNum: 6,
    textObject: [
      new TextContainerProperty({ containerID: 1, containerName: 'status', xPosition: 8, yPosition: 8,
        width: 215, height: 36, content: 'Dot Link' }),
      new TextContainerProperty({ containerID: 2, containerName: 'conversation', xPosition: 8, yPosition: 50,
        width: 560, height: 130, isEventCapture: 1, content: t('even.connecting') }),
      new TextContainerProperty({ containerID: 3, containerName: 'help', xPosition: 8, yPosition: 244,
        width: 560, height: 36, content: recordingHint() }),
      new TextContainerProperty({ containerID: 4, containerName: 'speech', xPosition: 8, yPosition: 188,
        width: 560, height: 52, content: speechDisplayCaption() }),
      new TextContainerProperty({ containerID: 5, containerName: 'receipt', xPosition: 422, yPosition: 8,
        width: 146, height: 36, content: ' ' }),
      new TextContainerProperty({ containerID: 6, containerName: 'new', xPosition: 245, yPosition: 8,
        width: 145, height: 36, content: ' ' }),
    ],
  }));
  if (exited) return;
  startupResult = result;
  if (result !== 0) throw new Error('Glasses page initialization failed');
  startupStage = 'ready'; glassesReady = true; syncRuntimeEffects();
  try {
    stopAvailabilityEvents = appBridge.onDeviceStatusChanged(status => glassesAvailability.statusChanged(appBridge, status));
  } catch { /* Older Even hosts can still use ordinary conversation. */ }
  void glassesAvailability.read(appBridge);
  void readAloudPreferences.attach(nativeStorage).then(() => {
    if (exited) return;
    const wasEnabled = tts;
    tts = readAloudPreferences.value;
    renderReadAloudControl();
    if (wasEnabled && !tts) playback.cancel();
    updateRuntime();
  });
  exitDiagnostics.record('ready');
  void Promise.all([operationPreferences.attach(nativeStorage), wakeNamePreferences.attach(nativeStorage)]).then(async () => {
    if (exited) return;
    operationPreferencesReady = true;
    if (operationPreferences.disableHoldRecording && recorder.source === 'manual' && recorder.state !== 'idle') {
      discarding = true; void recorder.stop(true);
    }
    refreshIdleVoicePrompt();
    // Preserve an explicitly marked unsaved draft; the wake label below uses
    // the restored active name until the user saves the draft.
    if (!wakeNameEdited) renderWakeNameControls();
    await recorder.setWakeName(wakeNamePreferences.wakeName);
    if (exited) return;
    renderWakeState(); updateRuntime();
    el<HTMLInputElement>('wake-word').checked = operationPreferences.wakeWord;
    await recorder.setEnabled(operationPreferences.wakeWord);
    if (!exited) refreshIdleVoicePrompt();
  });
  standby?.start();
  void syncHeadRaise();
  void displayPreferences.attach(nativeStorage).then(restored => {
    if (exited) return;
    if (restored) applyDisplayPreferences();
    else void syncHeadRaise();
  });
  el('g2-diagnostic').textContent = 'G2_READY';
  g2Display.invalidate();
  connection.textContent = '';
  notice.textContent = '';
  renderOperationSettings();
  // History may finish loading before the Even bridge is ready. Repaint it
  // now: later polls with unchanged history otherwise never update the G2.
  if (conversation.selected) {
    showMessage();
  } else {
    display(() => session.token ? t('even.g2_connected') : t('even.pair_with_your_mac'), () => session.token ? idleVoicePrompt() : t('even.open_setup_on_your_phone'));
  }
  appBridge.onEvenHubEvent(event => {
    exitDiagnostics.observe(event, exited);
    if (exited) return;
    if (event.audioEvent && event.audioEvent.source !== AudioInputSource.Phone) recorder.append(event.audioEvent.audioPcm, event.audioEvent.speakerRole);
    const eventType = event.sysEvent?.eventType ?? event.textEvent?.eventType ?? event.listEvent?.eventType;
    if (eventType === OsEventTypeList.SYSTEM_EXIT_EVENT) exitDiagnostics.record('system-exit');
    if (eventType === OsEventTypeList.ABNORMAL_EXIT_EVENT) exitDiagnostics.record('abnormal-exit');
    if (eventType === OsEventTypeList.FOREGROUND_ENTER_EVENT) exitDiagnostics.record('foreground-enter');
    if (eventType === OsEventTypeList.FOREGROUND_EXIT_EVENT) exitDiagnostics.record('foreground-exit');
    if (eventType === OsEventTypeList.SYSTEM_EXIT_EVENT || eventType === OsEventTypeList.ABNORMAL_EXIT_EVENT) { stopSession(); return; }
    if (eventType === OsEventTypeList.IMU_DATA_REPORT || event.sysEvent?.imuData) {
      if (event.sysEvent?.imuData && headRaise.sample(event.sysEvent.imuData, performance.now()) && standby?.hidden) standby.activity();
      updateHeadRaiseStatus();
      return;
    }
    // Foreground events describe the system menu overlay, not screen power.
    if (eventType === OsEventTypeList.FOREGROUND_EXIT_EVENT || eventType === OsEventTypeList.FOREGROUND_ENTER_EVENT) {
      availabilityMenuOpen = eventType === OsEventTypeList.FOREGROUND_ENTER_EVENT;
      glassesAvailability.cancelReading();
      return;
    }
    const hasInput = !!(event.sysEvent || event.textEvent || event.listEvent);
    const isSingle = hasInput && (eventType === OsEventTypeList.CLICK_EVENT || eventType === undefined);
    const isGesture = isSingle || [OsEventTypeList.DOUBLE_CLICK_EVENT, OsEventTypeList.SCROLL_TOP_EVENT,
      OsEventTypeList.SCROLL_BOTTOM_EVENT, OsEventTypeList.LONG_PRESS_EVENT, OsEventTypeList.LONG_PRESS_RELEASE_EVENT].includes(eventType!);
    if (!isGesture) return;
    // Ignore both edges before waking the display or touching any recording.
    if ((eventType === OsEventTypeList.LONG_PRESS_EVENT || eventType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT)
      && (!operationPreferencesReady || operationPreferences.disableHoldRecording)) return;
    if (isSingle || eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      if (standby?.tap(isSingle ? 'single' : 'double')) return;
    } else if (standby?.hidden && eventType !== OsEventTypeList.LONG_PRESS_EVENT && eventType !== OsEventTypeList.LONG_PRESS_RELEASE_EVENT) return;
    if (hasInput) standby?.activity();
    if (eventType === OsEventTypeList.LONG_PRESS_EVENT) startRecording(true);
    if (eventType === OsEventTypeList.SCROLL_TOP_EVENT) el('previous').click();
    if (eventType === OsEventTypeList.SCROLL_BOTTOM_EVENT) el('next').click();
    if (eventType === OsEventTypeList.DOUBLE_CLICK_EVENT) {
      exitDiagnostics.record('dialog-request');
      void appBridge.shutDownPageContainer(1).then(ok => { exitDiagnostics.record(ok ? 'dialog-opened' : 'dialog-failed'); if (!ok) notice.textContent = t('even.could_not_open_the_system_exit_dialog'); }).catch(() => { exitDiagnostics.record('dialog-failed'); notice.textContent = t('even.could_not_open_the_system_exit_dialog'); });
    }
    if (eventType === OsEventTypeList.LONG_PRESS_RELEASE_EVENT) void recorder.stop();
  });
}

let imuActive = false;
let imuChain = Promise.resolve();
let imuWatchdog: ReturnType<typeof setTimeout> | undefined;
let headStatusAt = -Infinity;
let displaySaveVersion = 0;
function updateHeadRaiseStatus(): void {
  if (!displayPreferences.value.headRaise || exited) return;
  const now = performance.now();
  if (now - headStatusAt < 250 || headRaise.calibration(now) === undefined) return;
  headStatusAt = now;
  if (imuWatchdog) clearTimeout(imuWatchdog);
  const angle = Math.round(headRaise.angle ?? 0);
  el('head-raise-status').textContent = t('even.current_angle', { angle });
}
function syncHeadRaise(): Promise<void> {
  imuChain = imuChain.then(async () => {
    const enabled = displayPreferences.value.headRaise && glassesReady && !exited;
    if (!bridge || !runtimeNative.active || enabled === imuActive) return;
    if (imuWatchdog) clearTimeout(imuWatchdog);
    headRaise.reset(); headStatusAt = -Infinity;
    if (enabled) el('head-raise-status').textContent = t('even.waiting_for_head_motion');
    try {
      const ok = await runtimeNative.control(() => bridge!.imuControl(enabled, ImuReportPace.P200));
      if (!runtimeNative.active) return;
      if (!ok) throw new Error('IMU control failed');
      imuActive = enabled;
      if (enabled && !exited && displayPreferences.value.headRaise) {
        imuWatchdog = setTimeout(() => {
          if (headRaise.calibration(performance.now()) === undefined) el('head-raise-status').textContent = t('even.head_motion_is_unavailable_you_can_still_use_your_selected');
        }, 4000);
      }
    } catch {
      el('head-raise-status').textContent = t('even.head_motion_is_unavailable_you_can_still_use_your_selected');
    }
  });
  return imuChain;
}
function applyDisplayPreferences(): void {
  const p = displayPreferences.value;
  el<HTMLInputElement>('display-idle').value = String(p.idleSeconds);
  el<HTMLSelectElement>('display-wake-tap').value = p.wakeTap;
  el<HTMLInputElement>('display-head-raise').checked = p.headRaise;
  el<HTMLInputElement>('display-head-angle').value = String(p.headAngle);
  el<HTMLInputElement>('display-head-angle').disabled = !p.headRaise;
  el<HTMLButtonElement>('display-calibrate').disabled = !p.headRaise;
  headRaise.configure(p); standby?.configure(p);
  el('head-raise-status').textContent = p.headRaise ? t('even.waiting_for_head_motion') : t('even.head_up_wake_is_off');
  void syncHeadRaise();
}
async function saveDisplayPreferences(p: DisplayPreferences, calibrated = false): Promise<void> {
  const version = ++displaySaveVersion;
  const saved = displayPreferences.save(p);
  applyDisplayPreferences();
  const retained = await saved;
  if (version !== displaySaveVersion || exited) return;
  el('display-settings-status').textContent = retained ? (calibrated ? t('even.forward_gaze_angle_saved') : t('even.display_settings_saved')) : t('even.settings_could_not_be_saved_here_they_may_reset_when');
}
function initializeDisplaySettings(): void {
  applyDisplayPreferences();
  el<HTMLFormElement>('display-settings-form').onsubmit = event => {
    event.preventDefault();
    const idleSeconds = Number(el<HTMLInputElement>('display-idle').value);
    const headAngle = Number(el<HTMLInputElement>('display-head-angle').value);
    if (!Number.isInteger(idleSeconds) || (idleSeconds !== 0 && (idleSeconds < 5 || idleSeconds > 3600))) {
      el('display-settings-status').textContent = t('even.choose_0_or_5_3600_seconds'); return;
    }
    if (!Number.isInteger(headAngle) || headAngle < 5 || headAngle > 60) {
      el('display-settings-status').textContent = t('even.choose_a_head_up_angle_from_5_60'); return;
    }
    const wakeTap = el<HTMLSelectElement>('display-wake-tap').value === 'single' ? 'single' : 'double';
    void saveDisplayPreferences({ ...displayPreferences.value, idleSeconds, wakeTap, headAngle, headRaise: el<HTMLInputElement>('display-head-raise').checked });
  };
  el<HTMLInputElement>('display-head-raise').onchange = () => {
    el<HTMLInputElement>('display-head-angle').disabled = !el<HTMLInputElement>('display-head-raise').checked;
  };
  el('display-calibrate').onclick = () => {
    const neutralPitch = headRaise.calibration(performance.now());
    if (!displayPreferences.value.headRaise || neutralPitch === undefined) {
      el('display-settings-status').textContent = t('even.check_the_g2_connection_and_enable_head_up_wake_then'); return;
    }
    void saveDisplayPreferences({ ...displayPreferences.value, neutralPitch }, true);
  };
  transcript.addEventListener('input', () => standby?.activity());
}

standby = new DisplayStandby(displayPreferences.value, hidden => {
  document.body.dataset.displayHidden = String(hidden);
  refreshStatus(false); queueDisplayFrame();
});
initializeDisplaySettings();
renderLocationStatus();
showSetup(!session.token);
if (session.token && !session.credentials?.resumeToken) updates.start(true);
updateRuntime(false);
window.addEventListener('pageshow', event => {
  exitDiagnostics.record('pageshow');
  if (exited) return;
  pageActive = true; standby?.check(); updateRuntime();
  if (!event.persisted) return;
  if (bridge) glassesAvailability.refreshCase(bridge);
  if (session.token && relayRestored) updates.start();
});
window.addEventListener('online', () => { if (!exited) { if (!disconnectRestoreReady && bridge) void restoreRelay(bridge); else if (disconnectJournal.pending.length) void disconnectRetry.run(); } if (session.token && relayRestored && !exited) {
  if (progress.connection === 'offline') { progress.connectionFailure = 'unreachable'; updateRuntime(); }
  updates.start();
} });
window.addEventListener('offline', () => {
  if (exited || !session.token) return;
  connectionDiagnostics.interrupted();
  if (bridge && pageActive) {
    glassesAvailability.cancelReading();
    glassesAvailability.refreshCase(bridge);
  } else glassesAvailability.invalidate();
  places.receive(undefined); placeApproval.receive();
  progress.connectionFailure = 'phone'; progress.connection = 'offline'; updateRuntime();
});
document.addEventListener('visibilitychange', () => { exitDiagnostics.record(document.hidden ? 'hidden' : 'visible'); if (exited) return; if (document.hidden) placeApproval.receive(); standby?.check(); updateRuntime(); if (!document.hidden) { if (!disconnectRestoreReady && bridge) void restoreRelay(bridge); else if (disconnectJournal.pending.length) void disconnectRetry.run(); if (session.token && relayRestored) updates.start(); } });

void connect().catch(() => {
  if (exited) return;
  const nativeReady = startupStage !== 'bridge';
  connection.textContent = nativeReady ? t('even.could_not_initialize_the_g2_display') : t('even.could_not_initialize_the_even_app_connection');
  notice.textContent = nativeReady ? t('even.check_that_g2_is_connected_and_available_then_reopen_dot') : t('even.the_even_app_connection_is_not_ready_close_and_reopen');
  el('g2-diagnostic').textContent = nativeReady ? `G2_STARTUP_${startupResult ?? 'REQUEST_FAILED'}` : 'EVEN_BRIDGE_UNAVAILABLE';
});
