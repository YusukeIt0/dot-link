import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import * as sdk from '@evenrealities/even_hub_sdk';
import { catalogs, localeMetadata } from '../src/localization-catalogs.ts';
import { SATELLITE_TERMS, WEATHER_TERMS } from '../src/weather-terms.ts';

const mainUrl = new URL('../src/main.ts', import.meta.url);
const source = await readFile(mainUrl, 'utf8');
const dependencies = { ...sdk };
for (const match of source.matchAll(/import\s+\{[^}]*\}\s+from\s+'(\.\/[^']+)'/g)) {
  Object.assign(dependencies, await import(new URL(match[1], mainUrl).href));
}
const script = stripTypeScriptTypes(source
  .replace(/import\s+[\s\S]*?from\s+'[^']+';\n/g, '')
  .replace(/import '\.\/style.css';/, '')
  .replaceAll('import.meta.env.VITE_APP_VERSION', "'test'")
  .replace('import.meta.env.VITE_EXIT_DIAGNOSTICS', 'exitDiagnosticsFlag'));
const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };

async function launch(options = {}) {
  let now = 0, timerId = 0, receiver, statusReceiver;
  const epoch = Date.now();
  const timers = new Map(); const elements = new Map(); const listeners = new Map();
  const calls = []; const networkCalls = []; const requests = []; const physical = new Map();
  const saved = new Map(options.nativePairing ? [] : [['g2-device-token', 'x'.repeat(43)]]);
  const nativeSaved = new Map(options.nativePairing ? [['dot-relay-native-v1', JSON.stringify(options.nativePairing)]] : []);
  for (const [key, value] of options.nativeState ?? []) nativeSaved.set(key, value);
  if (options.savedLanguage) saved.set('dot-language', options.savedLanguage);
  if (options.nativeLanguage) nativeSaved.set('dot-language-preference-v1', options.nativeLanguage);
  if (options.nativeReadAloud !== undefined) nativeSaved.set('dot-read-aloud-preference-v1', String(options.nativeReadAloud));
  if (options.localReadAloud !== undefined) saved.set('dot-read-aloud-preference-v1', String(options.localReadAloud));
  let resumeAttempts = 0;
  let writeGate;
  const schedule = (callback, ms, repeat = false) => {
    const id = ++timerId; timers.set(id, { callback, at: now + ms, ms, repeat }); return id;
  };
  const clock = {now: () => now, schedule, cancel: id => timers.delete(id)};
  const element = id => {
    if (!elements.has(id)) elements.set(id, {textContent: '', value: '', dataset: {}, checked: false, disabled: false,
      get ownerDocument() { return {createTextNode: text => ({textContent:text}), createElement: tag => element(`created-${tag}-${elements.size}`)}; },
      replaceChildren(...items) { this.children = items; this.textContent = items.map(item => item.textContent).join(''); },
      before() {}, after() {}, children: [], append(...items) { this.children.push(...items); }, querySelectorAll() { return this.children.flatMap(item => item.children ?? []).filter(item => item.type === 'button'); }, attributes: new Map(),
      setAttribute(name, value) { this.attributes.set(name, String(value)); },
      getAttribute(name) { return this.attributes.get(name) ?? null; },
      removeAttribute(name) { this.attributes.delete(name); }, focus() {}, close() {}, pause() {}, showModal() {},
      listeners: new Map(), addEventListener(type, callback) { this.listeners.set(type, callback); },
      dispatchEvent(event) { this.listeners.get(event.type)?.(event); },
      click() { if (!this.disabled) return this.onclick?.(); }});
    return elements.get(id);
  };
  const listen = (name, callback) => { listeners.set(name, callback); };
  const bridge = {
    ...(options.glassesInfo && {
      callEvenApp: async method => { assert.equal(method, sdk.EvenAppMethod.GetGlassesInfo); return options.glassesInfo(); },
      onDeviceStatusChanged: callback => { statusReceiver = callback; return () => { statusReceiver = undefined; }; },
    }),
    async createStartUpPageContainer(page) { calls.push(['create']); for (const c of page.textObject) physical.set(c.containerID, c.content); return 0; },
    async textContainerUpgrade(update) {
      calls.push(['text', update.containerID, update.content]);
      if (writeGate) { const gate = writeGate; writeGate = undefined; await gate; }
      physical.set(update.containerID, update.content); return true;
    },
    onEvenHubEvent(callback) { receiver = callback; },
    async audioControl(open) { calls.push(['mic', open]); return options.microphone?.(open) ?? true; },
    async imuControl(open) { calls.push(['imu', open]); return true; },
    async shutDownPageContainer(mode) { calls.push(['exit', mode]); return true; },
    async getLocalStorage(k) { return options.nativeRead?.(k) ?? nativeSaved.get(k) ?? ''; },
    async setLocalStorage(k, v) { const result = await (options.nativeWrite?.(k, v) ?? true); if (result) nativeSaved.set(k, v); return result; },
    onAppLocationChanged() { return () => {}; },
    async startAppLocationUpdates() { calls.push(['location-start']); return true; },
    async stopAppLocationUpdates() { calls.push(['location-stop']); return true; },
    async getAppLocation() { return {latitude: 10, longitude: 20, accuracy: 5, timestamp: epoch + now}; },
  };
  const staticLabel = element('static-test-label'); staticLabel.textContent = '表示設定'; staticLabel.dataset.i18n = 'even.display_settings';
  const local = {getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v), removeItem: k => saved.delete(k)};
  const context = vm.createContext({ ...dependencies,
    LocationSharing: class extends dependencies.LocationSharing { constructor(options) { super({...options, now: () => epoch + now, automatic: false}); } },
    selectPhoto: options.selectPhoto ?? dependencies.selectPhoto,
    loadWakeDetector: options.loadWake ?? dependencies.loadWakeDetector,
    exitDiagnosticsFlag: options.exitDiagnostics ? '1' : '0',
    // This harness models G2 lifecycle, not DOM geometry; viewport behavior has its own tests.
    installKeyboardViewport: () => () => {},
    installTranscriptSize: () => () => {},
    InteractionStatus: class extends dependencies.InteractionStatus { constructor() { super(() => now); } },
    Date: class extends Date { static now() { return epoch + now; } },
    DisplayStandby: class extends dependencies.DisplayStandby { constructor(p, changed) { super(p, changed, clock); } },
    waitForEvenAppBridge: async () => bridge,
    document: {documentElement: {}, body: {dataset: {}}, hidden: false, getElementById: element, createElement: tag => element(`created-${tag}-${elements.size}`),
      querySelector: element, querySelectorAll: selector => selector === '[data-i18n]' ? [staticLabel] : selector === 'textarea' ? [element('transcript'), element('pair-code')] : [...elements.values()], createComment: element, addEventListener: listen},
    window: {addEventListener: listen, speechSynthesis: {cancel() { options.cancelSpeech?.(); }, speak(speech) { calls.push(['speech', speech.text, speech.lang]); options.speak?.(speech); }}},
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    navigator: {language: options.language ?? 'ja', userAgent: options.userAgent ?? 'iPhone', maxTouchPoints: 5},
    localStorage: local, sessionStorage: local, location: {origin: options.nativePairing ? 'http://127.0.0.1:57157' : 'https://test.invalid', hash: '', pathname: '/', search: ''},
    history: {replaceState() {}}, performance: {now: () => now}, crypto, console, URLSearchParams, AbortController, AbortSignal, Uint8Array, Blob, TextEncoder,
    setTimeout: (fn, ms) => schedule(fn, ms), clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => schedule(fn, ms, true), clearInterval: id => timers.delete(id),
    fetch: (url, init) => {
      networkCalls.push(String(url));
      const custom = options.request?.(String(url), init);
      if (custom !== undefined) return custom;
      if (String(url).includes('/api/location/')) {
        calls.push(['location-api', String(url), JSON.parse(init.body)]);
        return Promise.resolve({status: 200, ok: true, json: async () => ({locationSharing: true, locationFresh: true})});
      }
      if (options.typedInput && String(url).endsWith('/api/utterances')) {
        const value = JSON.parse(init.body);
        return Promise.resolve({status: 200, ok: true, json: async () => ({...value, status: 'accepted', createdAt:new Date(epoch + now).toISOString()})});
      }
      if (String(url).endsWith('/api/pair/resume')) {
        if (JSON.parse(init.body).runtime?.action === 'inspect') return Promise.resolve({status: 400, ok: false, json: async () => ({error: 'Invalid pairing request'})});
        resumeAttempts++;
        assert.equal(JSON.parse(init.body).resumeToken, options.nativePairing.resumeToken);
        calls.push(['resume']);
        if (options.failResumeOnce && resumeAttempts === 1) return Promise.reject(new Error('Temporary offline'));
        return Promise.resolve({status:200,ok:true,json:async()=>({...options.nativePairing,token:'n'.repeat(43)})});
      }
      if (String(url).endsWith('/api/timings')) return Promise.resolve({status: 204, ok: true});
      assert.equal(url, options.nativePairing ? `${options.nativePairing.origin}/api/updates` : '/api/updates', 'fixture must never access another API');
      if (options.nativePairing) assert.equal(init.headers.Authorization, `Bearer ${'n'.repeat(43)}`, 'only resumed token reaches data API');
      return new Promise((resolve, reject) => requests.push(Object.assign(resolve, {reject})));
    },
  });
  vm.runInContext(script, context); await flush();
  assert.equal(element('g2-diagnostic').textContent, 'G2_READY');
  const snapshot = (messages = []) => ({revision: 'same', status: {subscribed: true, photoAttachments: options.legacyPhotos ? undefined : 1, deviceName: 'Test Mac', sttProvider: options.provider}, messages});
  const deliver = async value => {
    assert.ok(requests.length, 'receiver must still be waiting');
    requests.shift()({ok: true, status: 200, json: async () => structuredClone(value)}); await flush();
  };
  if (!options.failResumeOnce && !options.skipInitialUpdate) await deliver(snapshot(options.initialMessages ?? []));
  const advance = async ms => {
    const end = now + ms;
    while (true) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > end) break;
      now = next[1].at;
      if (next[1].repeat) next[1].at += next[1].ms; else timers.delete(next[0]);
      next[1].callback(); await flush();
    }
    now = end; await flush();
  };
  return {now: () => epoch + now, calls, networkCalls, physical, element, saved, nativeSaved, timers, snapshot, deliver, advance, context,
    browserEvent: async name => {listeners.get(name)?.({persisted: false}); await flush();},
    failUpdate: async () => {assert.ok(requests.length); requests.shift().reject(new Error('Network unavailable')); await flush();},
    emit: async event => {receiver(event); await flush();},
    deviceStatus: async status => { statusReceiver?.(status); await flush(); },
    evaluate: async code => {vm.runInContext(code, context); await flush();},
    gate: () => {let release; writeGate = new Promise(resolve => {release = resolve;}); return release;},
    close: async () => {vm.runInContext('stopSession()', context); await flush();},
    locale: async value => {context.navigator.language = value; listeners.get('languagechange')?.(); await flush();},
    hidden: () => vm.runInContext('standby.hidden', context),
  };
}

const doubleTap = {textEvent: {eventType: sdk.OsEventTypeList.DOUBLE_CLICK_EVENT}};
const singleTap = {textEvent: {}}; // zero enum omitted by the native host
const proactive = id => ({id, text: '', reply: `Synthetic message ${id}`, status: 'replied', kind: 'proactive'});

test('phone header and delivery use the same fresh case position on first launch', async t => {
  let flags = {isInCase: false, isCharging: false, isWearing: false};
  const replies = [];
  const app = await launch({skipInitialUpdate: true, savedLanguage: 'ja',
    glassesInfo: () => ({model: 'g2', sn: 'test-g2', status: {connectType: 'connected', ...flags}}),
    request: (url, init) => {
      if (url.endsWith('/api/g2-availability')) {
        replies.push(JSON.parse(init.body));
        return Promise.resolve({ok: true, status: 200});
      }
    },
  });
  t.after(app.close);
  const value = id => app.element(id).textContent;
  assert.equal(value('mac-status'), '—');
  assert.equal(value('dot-status'), '—');
  assert.equal(value('case-status'), '着用中');
  const snapshot = app.snapshot();
  await app.deliver({...snapshot, availabilityChallenge: {id: 'fresh-start'},
    status: {...snapshot.status, clientVersion: '0.5.8 Beta', subscribed: false}});
  assert.deepEqual(replies.at(-1), {id: 'fresh-start', state: 'available'});
  assert.equal(value('mac-version'), 'v0.5.8 Beta');
  assert.equal(value('mac-status'), '✓'); assert.equal(value('dot-status'), '×');
  assert.match(value('header-status-text'), /Mac 接続済み.*Dot 未接続.*着用中/);
  await app.deliver(snapshot); // Older Mac omits the optional field.
  assert.equal(value('mac-version'), '—'); assert.equal(value('dot-status'), '✓');
  flags = {isInCase: true};
  await app.deviceStatus({connectType: 'connected', sn: 'test-g2', ...flags});
  assert.equal(value('case-status'), 'ケース内');
  flags = {isWearing: true}; // A normalized SDK event can still supply a default false.
  await app.deviceStatus({connectType: 'connected', sn: 'test-g2', isInCase: false, ...flags});
  assert.equal(value('case-status'), '不明');
  await app.browserEvent('offline');
  assert.equal(value('mac-status'), '×'); assert.equal(value('dot-status'), '—');
  assert.equal(value('case-status'), '不明');
});

test('the Wearing label appears in the visible and accessible header in every supported language', async t => {
  for (const [language, catalog] of Object.entries(catalogs)) {
    const app = await launch({savedLanguage:language, glassesInfo:() => ({
      model:'g2', status:{connectType:'connected',isInCase:false},
    })});
    t.after(app.close);
    const wearing = catalog['even.case_outside'];
    assert.equal(app.element('case-status').textContent, wearing, language);
    const description = catalog['even.case_description'].replace('{position}',wearing);
    assert.ok(app.element('header-status-text').textContent.includes(description), language);
  }
});

test('the existing Connection details panel shows the paired decision and its last-known status in every language', async t => {
  for (const [language, catalog] of Object.entries(catalogs)) {
    const app = await launch({savedLanguage: language});
    t.after(app.close);
    const panel = app.element('connection-diagnostics'), report = app.element('routing-diagnostic');
    panel.hidden = true;
    const decision = {at: app.now(), destination: 'owner_chat', reason: 'deadline', state: 'unknown',
      waitMs: 10001, rechecks: 2, source: 'unanswered', macVersion: '0.5.11 (133)', evenVersion: '0.4.7 Beta'};
    await app.deliver({...app.snapshot(), routingDecisions: [decision]});
    app.element('show-diagnostics').click();
    assert.equal(panel.hidden, false);
    assert.ok(report.textContent.includes(catalog['even.route_deadline']), language);
    assert.ok(report.textContent.includes(catalog['even.route_source_unanswered']), language);
    assert.match(report.textContent, /ChatGPT/);
    assert.match(report.textContent, /10001/);
    assert.match(report.textContent, /Mac 0\.5\.11 \(133\) \/ Even 0\.4\.7 Beta/);
    await app.browserEvent('offline');
    assert.ok(report.textContent.includes(catalog['even.route_cached'].split('{at}')[0]), language);
    assert.ok(report.textContent.includes(catalog['even.route_deadline']), language);
    await app.deliver(app.snapshot());
    assert.ok(report.textContent.includes(catalog['even.route_missing']), language);
    assert.ok(!report.textContent.includes('ChatGPT'), language);
  }
});

test('a running Even WebView answers while the phone is hidden and invalidates readings on unload', async t => {
  const responses = [];
  let inCase = true;
  const status = () => ({sn:'fixture-g2', connectType:'connected', isInCase:inCase, isCharging:inCase, isWearing:false});
  const app = await launch({
    glassesInfo: () => ({model:'g2', sn:'fixture-g2', status:status()}),
    request: (url, init) => {
      if (!url.endsWith('/api/g2-availability')) return;
      responses.push(JSON.parse(init.body)); return Promise.resolve({ok: true, status: 200});
    },
  });
  t.after(app.close);
  const deliver = id => app.deliver({...app.snapshot(), availabilityChallenge: {id}});
  app.context.document.hidden = true; await app.browserEvent('visibilitychange');
  await deliver('hidden-in-case');
  assert.deepEqual(responses.at(-1), {id: 'hidden-in-case', state: 'unavailable'});
  inCase = false;
  await deliver('outside-before-event');
  assert.deepEqual(responses.at(-1), {id:'outside-before-event', state:'available'});
  await app.deviceStatus({...status(), sn:'fixture-ring'});
  await deliver('unrelated-event');
  assert.deepEqual(responses.at(-1), {id:'unrelated-event', state:'available'});
  await app.deviceStatus(status());
  await deliver('removed-on-desk');
  assert.deepEqual(responses.at(-1), {id:'removed-on-desk', state:'available'});
  await app.deviceStatus({...status(), sn:'fixture-ring', isCharging:true});
  await deliver('ring-charging');
  assert.deepEqual(responses.at(-1), {id:'ring-charging', state:'available'});
  await app.deviceStatus({...status(), sn:'fixture-ring', connectType:'disconnected'});
  await deliver('ring-disconnected');
  assert.deepEqual(responses.at(-1), {id:'ring-disconnected', state:'available'});
  await app.emit({sysEvent:{eventType:sdk.OsEventTypeList.FOREGROUND_ENTER_EVENT}});
  await deliver('menu-open');
  assert.deepEqual(responses.at(-1), {id:'menu-open', state:'unknown'});
  await app.emit({sysEvent:{eventType:sdk.OsEventTypeList.FOREGROUND_EXIT_EVENT}});
  await deliver('menu-closed');
  assert.deepEqual(responses.at(-1), {id:'menu-closed', state:'available'});
  await app.browserEvent('pagehide'); await deliver('unloaded');
  assert.deepEqual(responses.at(-1), {id:'unloaded', state:'unknown'});
  await app.browserEvent('pageshow'); await deliver('fresh-after-return');
  assert.deepEqual(responses.at(-1), {id:'fresh-after-return', state:'available'});
  await app.emit({sysEvent:{eventType:sdk.OsEventTypeList.CLICK_EVENT, eventSource:sdk.EventSourceType.TOUCH_EVENT_FROM_RING}});
  await deliver('ring-input');
  assert.deepEqual(responses.at(-1), {id:'ring-input', state:'available'});
  await app.emit({sysEvent:{eventType:sdk.OsEventTypeList.CLICK_EVENT, eventSource:sdk.EventSourceType.TOUCH_EVENT_FROM_GLASSES_L}});
  await deliver('temple-input');
  assert.deepEqual(responses.at(-1), {id:'temple-input', state:'available'});
  await app.browserEvent('offline');
  await app.failUpdate();
  await app.browserEvent('online');
  await deliver('network-restored');
  assert.deepEqual(responses.at(-1), {id:'network-restored', state:'available'});
  inCase = true;
  await deliver('back-in-case');
  assert.deepEqual(responses.at(-1), {id:'back-in-case', state:'unavailable'});
  inCase = false;
  await app.deviceStatus(status());
  await deliver('removed-after-network-return');
  assert.deepEqual(responses.at(-1), {id:'removed-after-network-return', state:'available'});
  await app.deviceStatus({...status(), sn:'fixture-ring', isCharging:true});
  await app.deviceStatus({...status(), isCharging:true});
  await deliver('g2-charge-event-precedes-getter');
  assert.deepEqual(responses.at(-1), {id:'g2-charge-event-precedes-getter', state:'unknown'});
  assert.equal(app.networkCalls.some(url => url.includes('/api/utterances')), false);
});

for (const language of ['en', 'ja']) {
 for (const autoSend of [false, true]) {
  test(`phone record icon stops in place and preserves transcription/auto-send (${language}, auto=${autoSend})`, {timeout: 5000}, async t => {
   let finishTranscript, sent;
   const sentRequest = new Promise(resolve => { sent = resolve; });
   const app = await launch({language, typedInput: true, request: url => {
    if (url.endsWith('/api/transcribe')) return new Promise(resolve => { finishTranscript = resolve; });
    if (url.endsWith('/api/utterances')) sent();
   }}); t.after(app.close);
   const record = app.element('record'), discard = app.element('discard');
   app.element('auto-send').checked = autoSend;
   assert.equal(record.getAttribute('aria-label'), language === 'ja' ? '録音を開始' : 'Start recording');
   assert.equal(record.dataset.recordState, 'idle');
   assert.equal(app.element('transcript').placeholder, language === 'ja' ? 'Dotにメッセージ…' : 'Message Dot…');
   await record.click(); await flush();
   assert.equal(record.dataset.recordState, 'recording');
   assert.equal(record.getAttribute('aria-label'), language === 'ja' ? '録音を停止' : 'Stop recording');
   assert.equal(discard.disabled, false);
   assert.equal(discard.getAttribute('aria-label'), language === 'ja' ? '録音を破棄' : 'Discard recording');
   await app.emit({audioEvent: {audioPcm: new Uint8Array(3200)}});
   await record.click(); await flush();
   assert.equal(record.dataset.recordState, 'idle');
   assert.equal(app.element('phone-control-status').textContent, language === 'ja' ? '認識中' : 'Transcribing');
   assert.equal(discard.disabled, false, 'discard remains available during transcription');
   finishTranscript({ok: true, status: 200, json: async () => ({text: 'Synthetic transcript'})}); await flush();
   // Auto-send awaits a real Web Crypto digest; microtasks alone cannot settle it.
   if (autoSend) { await sentRequest; await flush(); }
   assert.equal(discard.disabled, true);
   assert.equal(app.networkCalls.filter(url => url.endsWith('/api/utterances')).length, autoSend ? 1 : 0);
   assert.equal(app.element('transcript').value, autoSend ? '' : 'Synthetic transcript');
   if (!autoSend) {
    app.element('transcript').value = 'Edited synthetic transcript'; app.element('transcript').oninput();
    await app.element('send').click(); await flush();
    assert.match(app.physical.get(2), /Edited synthetic transcript/);
   }
  });
 }
}

test('phone stop error keeps the retry action on the microphone and recovers its idle icon', async t => {
 let failStop = true;
 const app = await launch({language: 'en', microphone: open => open || !failStop}); t.after(app.close);
 await app.element('record').click(); await flush();
 await app.element('record').click(); await flush();
 assert.equal(app.element('record').dataset.recordState, 'stop-error');
 assert.equal(app.element('record').disabled, false);
 assert.equal(app.element('record').getAttribute('aria-label'), 'Retry stopping the microphone');
 assert.equal(app.element('phone-control-status').textContent, 'Retry stopping the microphone');
 failStop = false;
 await app.element('record').click(); await flush();
 assert.equal(app.element('record').dataset.recordState, 'idle');
 assert.equal(app.element('record').getAttribute('aria-label'), 'Start recording');
});

test('phone history count follows selection without changing G2 boundary navigation or blank history', async t => {
 const empty = await launch(); t.after(empty.close);
 assert.equal(empty.element('conversation-position').textContent, '0 / 0');
 const app = await launch({initialMessages: [proactive('first'), proactive('last')]}); t.after(app.close);
 assert.equal(app.element('conversation-position').textContent, '2 / 2');
 const previous = {textEvent: {eventType: sdk.OsEventTypeList.SCROLL_TOP_EVENT}};
 const next = {textEvent: {eventType: sdk.OsEventTypeList.SCROLL_BOTTOM_EVENT}};
 await app.emit(previous);
 const firstFrame = [...app.physical];
 assert.equal(app.element('conversation-position').textContent, '1 / 2');
 await app.advance(29_000);
 await app.emit(previous);
 assert.deepEqual([...app.physical], firstFrame);
 await app.advance(2000);
 assert.equal(app.hidden(), false, 'the boundary swipe still resets activity');
 await app.emit(next);
 const lastFrame = [...app.physical];
 assert.equal(app.element('conversation-position').textContent, '2 / 2');
 await app.emit(next);
 assert.deepEqual([...app.physical], lastFrame);
 assert.equal(app.element('previous').disabled, false);
 assert.equal(app.element('next').disabled, false);
});

for (const browseHistory of [false, true]) {
 test(`manual discard restores the ${browseHistory ? 'browsed' : 'latest'} conversation without replay or submission`, async t => {
  const app = await launch({initialMessages: [proactive('first'), proactive('second')]}); t.after(app.close);
  if (browseHistory) await app.element('previous').click();
  const expected = app.element('hud-content').textContent;
  app.element('transcript').value = 'Unsent draft';
  await app.evaluate('tts = true;');
  await app.element('record').click(); await flush();
  assert.equal(vm.runInContext('recorder.state', app.context), 'recording');
  assert.equal(app.element('record').dataset.recordState, 'recording');
  assert.equal(app.element('discard').disabled, false);
  await app.element('discard').click(); await flush();
  assert.equal(app.element('record').dataset.recordState, 'idle');
  assert.equal(app.element('discard').disabled, true);
  await app.advance(1000);
  assert.equal(app.element('hud-content').textContent, expected);
  assert.equal(app.physical.get(2), expected);
  assert.equal(app.element('notice').textContent, '録音を破棄しました。');
  assert.equal(app.element('transcript').value, 'Unsent draft');
  assert.equal(app.calls.filter(c => c[0] === 'speech').length, 0);
  assert.equal(app.networkCalls.some(url => /\/api\/(?:transcribe|utterances)$/.test(url)), false);
 });
}

test('manual discard without history keeps the idle prompt', async t => {
 const app = await launch(); t.after(app.close);
 await app.element('record').click(); await flush();
 await app.element('discard').click(); await flush();
 assert.equal(app.element('hud-content').textContent, '長押しで話してください');
 assert.equal(app.physical.get(2), '長押しで話してください');
});

test('discard during transcription restores the conversation and ignores a late transcript', async t => {
 let resolveTranscript, signal;
 const response = new Promise(resolve => { resolveTranscript = resolve; });
 const app = await launch({initialMessages: [proactive('previous')], request: (url, init) => {
  if (!url.endsWith('/api/transcribe')) return;
  signal = init.signal;
  return response;
 }}); t.after(app.close);
 app.element('auto-send').checked = true;
 await app.element('record').click(); await flush();
 await app.emit({audioEvent: {audioPcm: new Uint8Array(3200)}});
 await app.element('record').click(); await flush();
 assert.equal(vm.runInContext('busy', app.context), true);
 await app.element('discard').click(); await flush();
 assert.equal(signal.aborted, true);
 assert.equal(app.physical.get(2), 'Synthetic message previous');
 resolveTranscript({ok: true, status: 200, json: async () => ({text: 'Cancelled speech'})}); await flush();
 assert.equal(app.element('hud-content').textContent, 'Synthetic message previous');
 assert.equal(app.element('transcript').value, '');
 assert.equal(app.networkCalls.some(url => url.endsWith('/api/utterances')), false);
});

test('stale local ON cannot speak a fresh reply while native OFF is still restoring', async t => {
  let restore;
  const app = await launch({localReadAloud: true, nativeReadAloud: false,
    nativeRead: key => key === 'dot-read-aloud-preference-v1' ? new Promise(resolve => { restore = resolve; }) : undefined});
  t.after(app.close);
  assert.match(app.element('tts').getAttribute('aria-label'), /OFF$/);
  await app.deliver(app.snapshot([proactive('before-restore')]));
  assert.equal(app.calls.filter(c => c[0] === 'speech').length, 0);
  restore('false'); await flush();
  assert.match(app.element('tts').getAttribute('aria-label'), /OFF$/);
  await app.deliver(app.snapshot([proactive('before-restore'), proactive('after-restore')]));
  assert.equal(app.calls.filter(c => c[0] === 'speech').length, 0);
});

test('read-aloud choice persists through reopen without enable speech or history replay', async t => {
  const first = await launch(); t.after(first.close);
  await first.element('tts').click(); await flush();
  assert.equal(first.nativeSaved.get('dot-read-aloud-preference-v1'), 'true');
  await first.close();
  const history = [proactive('old')];
  const reopened = await launch({nativeReadAloud: true, initialMessages: history}); t.after(reopened.close);
  assert.match(reopened.element('tts').getAttribute('aria-label'), /ON$/);
  assert.equal(reopened.element('tts').getAttribute('aria-pressed'), 'true');
  assert.match(reopened.element('speech-status').textContent, /TTS:iPhone/);
  assert.equal(reopened.calls.filter(c => c[0] === 'speech').length, 0);
  await reopened.deliver(reopened.snapshot([...history, proactive('new')]));
  assert.deepEqual(reopened.calls.filter(c => c[0] === 'speech').map(c => c[1]), ['Synthetic message new']);
  await reopened.element('tts').click(); await flush();
  assert.equal(reopened.nativeSaved.get('dot-read-aloud-preference-v1'), 'false');
  await reopened.close();
  const off = await launch({nativeReadAloud: false, initialMessages: history}); t.after(off.close);
  assert.match(off.element('tts').getAttribute('aria-label'), /OFF$/);
  assert.equal(off.element('tts').getAttribute('aria-pressed'), 'false');
  await off.deliver(off.snapshot([...history, proactive('another')]));
  assert.equal(off.calls.filter(c => c[0] === 'speech').length, 0);
});

test('full app hides all 6 containers, keeps receiving, and wakes on a new autonomous message', async t => {
  const app = await launch(); t.after(app.close);
  await app.advance(30_000); assert.equal(app.hidden(), true);
  assert.deepEqual([...app.physical.values()], Array(6).fill(' '));
  const count = app.calls.length;
  for (let i = 0; i < 100; i++) await app.deliver(app.snapshot());
  assert.equal(app.calls.length, count, 'unchanged polls must not relight the display');
  await app.deliver(app.snapshot([proactive('one')]));
  assert.equal(app.hidden(), false); assert.match(app.physical.get(2), /Synthetic message one/);
  await app.advance(29_999); assert.equal(app.hidden(), false);
  await app.advance(1); assert.equal(app.hidden(), true);
  await app.advance(6 * 60_000);
  assert.equal(app.calls.some(c => c[0] === 'exit'), false, 'inactivity must never exit');
});

test('default double wake consumes the gesture; configurable single wake also swallows a trailing double', async t => {
  const app = await launch(); t.after(app.close);
  await app.deliver(app.snapshot([proactive('last')])); await app.advance(30_000);
  await app.emit(singleTap); assert.equal(app.hidden(), true);
  await app.emit(doubleTap); assert.equal(app.hidden(), false);
  assert.match(app.physical.get(2), /Synthetic message last/);
  await app.emit(doubleTap); assert.equal(app.calls.some(c => c[0] === 'exit'), false);
  await app.advance(700); await app.emit(doubleTap);
  assert.deepEqual(app.calls.filter(c => c[0] === 'exit'), [['exit', 1]], 'visible normal double keeps the existing exit dialog');
  app.element('display-wake-tap').value = 'single'; app.element('display-idle').value = '5';
  app.element('display-settings-form').onsubmit({preventDefault() {}}); await flush();
  assert.equal(JSON.parse(app.saved.get('dot-display-v1')).wakeTap, 'single');
  await app.advance(5000); await app.emit(singleTap); assert.equal(app.hidden(), false);
  await app.advance(100); await app.emit(doubleTap);
  assert.equal(app.calls.filter(c => c[0] === 'exit').length, 1);
});

test('recording and recognition stay protected; offline reply-wait releases protection after sixty seconds', async t => {
  const app = await launch(); t.after(app.close);
  await app.emit({sysEvent: {eventType: sdk.OsEventTypeList.LONG_PRESS_EVENT}});
  await app.advance(60_000); assert.equal(app.hidden(), false);
  assert.ok(app.calls.some(c => c[0] === 'mic' && c[1] === true));
  await app.emit({sysEvent: {eventType: sdk.OsEventTypeList.LONG_PRESS_RELEASE_EVENT}});
  for (const phase of ['recognizing', 'sending']) {
    await app.evaluate(`progress.begin('job', 'recognizing'); progress.setPhase('${phase}'); progress.connection='offline'; updateRuntime();`);
    await app.advance(90_000); assert.equal(app.hidden(), false);
  }
  await app.evaluate("progress.waiting('job'); updateRuntime();");
  await app.advance(59_999); assert.equal(app.hidden(),false);
  await app.advance(30_001); assert.equal(app.hidden(),true);
  await app.deliver(app.snapshot([{id: 'job', text: 'Synthetic request', reply: 'Synthetic reply', status: 'replied'}]));
  await app.advance(29_999); assert.equal(app.hidden(), false);
  await app.advance(1); assert.equal(app.hidden(), true);
});

test('IMU wakes only on a new head raise; holding the head up does not undo the idle timeout', async t => {
  const app = await launch(); t.after(app.close);
  assert.ok(app.calls.some(c => c[0] === 'imu' && c[1] === true));
  const imu = angle => ({sysEvent: {eventType: sdk.OsEventTypeList.IMU_DATA_REPORT,
    imuData: {x: Math.sin(angle * Math.PI / 180), y: 0, z: Math.cos(angle * Math.PI / 180)}}});
  await app.advance(30_000); await app.emit(imu(0)); await app.emit(imu(25));
  await app.advance(250); await app.emit(imu(25)); assert.equal(app.hidden(), false);
  for (let i = 0; i < 121; i++) { await app.advance(250); await app.emit(imu(25)); }
  assert.equal(app.hidden(), true);
  app.element('display-head-raise').checked = false;
  app.element('display-settings-form').onsubmit({preventDefault() {}}); await flush();
  assert.ok(app.calls.some(c => c[0] === 'imu' && c[1] === false));
  await app.advance(30_000); await app.emit(imu(0)); await app.emit(imu(30));
  await app.advance(250); await app.emit(imu(30)); assert.equal(app.hidden(), true);
});

test('new arrival wins a slow in-flight blank, with no later stale erase', async t => {
  const app = await launch(); t.after(app.close);
  const release = app.gate();
  await app.advance(30_000); assert.equal(app.hidden(), true);
  await app.deliver(app.snapshot([proactive('race')])); assert.equal(app.hidden(), false);
  release(); await flush();
  assert.match(app.physical.get(2), /Synthetic message race/);
  assert.notEqual(app.physical.get(3), ' ');
});


test('full app restores native pairing into empty updated WebView and resumes its changed port before reading data', async t => {
  const credentials = {origin:'https://mac.tailtest.ts.net',token:'o'.repeat(43),resumeToken:'r'.repeat(43),appOrigin:'http://127.0.0.1:55895',expiresAt:Date.now()+100000};
  const app = await launch({nativePairing:credentials}); t.after(app.close);
  assert.equal(app.calls.filter(c=>c[0]==='resume').length,1);
  assert.equal(JSON.parse(app.saved.get('dot-relay-v1')).appOrigin,'http://127.0.0.1:57157');
  assert.equal(JSON.parse(app.nativeSaved.get('dot-relay-native-v1')).token,'n'.repeat(43));
  assert.equal(app.element('dot-status').textContent,'✓');
  await app.deliver(app.snapshot([proactive('after-update')]));
  assert.match(app.physical.get(2),/after-update/);
});

test('temporary recovery failure preserves credentials and retries without asking for a new pairing code', async t => {
  const credentials = {origin:'https://mac.tailtest.ts.net',token:'o'.repeat(43),resumeToken:'r'.repeat(43),appOrigin:'http://127.0.0.1:55895',expiresAt:Date.now()+100000};
  const app = await launch({nativePairing:credentials,failResumeOnce:true}); t.after(app.close);
  assert.equal(JSON.parse(app.nativeSaved.get('dot-relay-native-v1')).resumeToken,credentials.resumeToken);
  // LiveUpdates is imported as a real module and owns its own retry timer.
  await new Promise(resolve=>setTimeout(resolve,1100)); await flush();
  assert.equal(app.calls.filter(c=>c[0]==='resume').length,2);
  await app.deliver(app.snapshot());
  assert.equal(app.element('dot-status').textContent,'✓');
});

test('IMU reports without coordinates and unknown system events are not user activity', async t => {
  const app = await launch(); t.after(app.close);
  for (let n=0; n<40; n++) {
    await app.emit({sysEvent:{eventType:sdk.OsEventTypeList.IMU_DATA_REPORT}});
    await app.emit({sysEvent:{eventType:99}});
    await app.advance(1000);
  }
  assert.equal(app.hidden(),true,'sensor/status reports must not keep resetting the 30-second idle deadline');
  assert.deepEqual([...app.physical.values()],Array(6).fill(' '));
});


test('head raises while already visible do not keep postponing the initial 30-second timeout', async t => {
  const app = await launch(); t.after(app.close);
  const imu = angle => ({sysEvent:{eventType:sdk.OsEventTypeList.IMU_DATA_REPORT,imuData:{x:Math.sin(angle*Math.PI/180),y:0,z:Math.cos(angle*Math.PI/180)}}});
  for(let n=0;n<29;n++) {
    await app.emit(imu(0)); await app.advance(400);
    await app.emit(imu(25)); await app.advance(200);
    await app.emit(imu(25)); await app.advance(400);
  }
  assert.equal(app.hidden(),false);
  await app.advance(1000); assert.equal(app.hidden(),true);
  await app.emit(imu(0)); await app.advance(400);
  await app.emit(imu(25)); await app.advance(200); await app.emit(imu(25));
  assert.equal(app.hidden(),false,'the same gesture still wakes when hidden');
});


for (const [language, text] of [['it', 'Il caffè è già pronto?'], ['es', '¿Dónde está el pingüino? ¡Mañana!']]) {
  test(`typed ${language} messages reach the relay verbatim`, async t => {
    const sent = [];
    const app = await launch({language, typedInput: true, request(url, init) {
      if (url.endsWith('/api/utterances')) sent.push(JSON.parse(init.body).text);
    }});
    t.after(app.close);
    app.element('transcript').value = text;
    app.element('transcript').oninput();
    await app.element('send').click();
    await flush();
    assert.deepEqual(sent, [text]);
  });
}

test('actual text-entry handler only sends text; current STT and client TTS labels update without audio calls', async t => {
  const app = await launch({typedInput: true, provider: 'soniox'}); t.after(app.close);
  assert.equal(app.element('speech-status').textContent, 'STT:Soniox stt-rt-v5 / TTS:OFF');
  assert.equal(app.physical.get(4), '─'.repeat(24) + '\n' + 'STT:Soniox stt-rt-v5 / TTS:OFF');
  app.element('transcript').value = 'Synthetic typed input';
  app.element('transcript').oninput();
  await app.element('send').click(); await flush();
  assert.equal(app.networkCalls.filter(path => path.endsWith('/api/utterances')).length, 1);
  assert.equal(app.networkCalls.filter(path => path.endsWith('/api/transcribe')).length, 0);
  assert.equal(app.calls.filter(call => call[0] === 'mic').length, 0);
  await app.element('tts').click(); await flush();
  assert.equal(app.element('speech-status').textContent, 'STT:Soniox stt-rt-v5 / TTS:iPhone');
  assert.equal(app.physical.get(4), '─'.repeat(24) + '\n' + 'STT:Soniox stt-rt-v5 / TTS:iPhone');
  const state = app.snapshot(); state.status.sttProvider = 'whisper';
  await app.deliver(state);
  assert.equal(app.physical.get(4), '─'.repeat(24) + '\n' + 'STT:Whisper small / TTS:iPhone');
  delete state.status.sttProvider; await app.deliver(state);
  assert.equal(app.physical.get(4), '─'.repeat(24) + '\n' + 'STT:— / TTS:iPhone');
  await app.evaluate("progress.connection = 'offline'; updateRuntime()");
  assert.equal(app.element('speech-status').textContent, 'STT:— / TTS:iPhone');
});


test('all provider and actual model labels reach both phone and G2 through status updates', async t => {
  const app = await launch({provider: 'whisper'}); t.after(app.close);
  for (const [provider, label] of Object.entries({whisper:'Whisper small',soniox:'Soniox stt-rt-v5',elevenlabs:'ElevenLabs scribe_v2',microsoft:'Microsoft MAI-Transcribe-2',openai:'OpenAI gpt-transcribe',assemblyai:'AssemblyAI universal-3-5-pro'})) {
    const state = app.snapshot(); state.status.sttProvider = provider;
    await app.deliver(state);
    assert.equal(app.element('speech-status').textContent, `STT:${label} / TTS:OFF`);
    assert.equal(app.physical.get(4), '─'.repeat(24) + '\n' + `STT:${label} / TTS:OFF`);
  }
  const state = app.snapshot(); state.status.sttProvider = 'openai'; state.status.sttModel = 'fixture-model';
  await app.deliver(state);
  assert.equal(app.element('speech-status').textContent, 'STT:OpenAI fixture-model / TTS:OFF');
  assert.equal(app.physical.get(4), '─'.repeat(24) + '\nSTT:OpenAI fixture-model / TTS:OFF');
  assert.equal(app.calls.filter(call => call[0] === 'mic').length, 0);
});


test('manual language switches mute read-aloud and preserve the session, draft and history', async t => {
  const app = await launch({provider: 'elevenlabs'}); t.after(app.close);
  const first = {id: 'first', kind: 'voice', text: 'Display settings', reply: '長押しで話してください', status: 'replied'};
  await app.deliver(app.snapshot([first, proactive('second')]));
  await app.element('previous').click(); await flush();
  app.element('transcript').value = 'Unsent draft';
  await app.element('tts').click(); await flush();
  const credentials = app.saved.get('g2-device-token');
  const beforeRequests = app.networkCalls.length;
  app.element('pair-code').value = 'invalid'; app.element('pair-code').oninput();
  for (const locale of [...Object.keys(catalogs), 'en']) {
    if (app.element('tts').getAttribute('aria-pressed') !== 'true') await app.element('tts').click();
    app.element('language').value = locale; app.element('language').onchange(); await flush();
    assert.equal(app.context.document.documentElement.lang, locale);
    assert.equal(app.element('pair-notice').textContent, catalogs[locale]['even.the_pairing_code_is_invalid_or_expired_create_a_new']);
    assert.equal(app.element('static-test-label').textContent, catalogs[locale]['even.display_settings']);
    assert.match(app.element('tts').getAttribute('aria-label'), /OFF$/);
    assert.equal(app.element('tts').getAttribute('aria-pressed'), 'false');
    assert.equal(app.nativeSaved.get('dot-read-aloud-preference-v1'), 'false');
    assert.equal(app.element('record').getAttribute('aria-label'), catalogs[locale]['even.start_recording']);
    assert.equal(app.element('discard').getAttribute('aria-label'), catalogs[locale]['even.discard_recording']);
    assert.equal(app.element('transcript').placeholder, catalogs[locale]['even.message_dot']);
    assert.equal(app.element('record').disabled, false);
    assert.equal(app.element('transcript').value, 'Unsent draft');
    assert.match(app.physical.get(2), /Display settings\n\nDot: 長押しで話してください$/);
    assert.ok(app.physical.get(2).startsWith(catalogs[locale]['even.you'] + ': '));
    assert.match(app.physical.get(1), /1\/2/);
    assert.equal(app.element('g2-diagnostic').textContent, 'G2_READY');
  }
  assert.equal(app.calls.filter(c => c[0] === 'create').length, 1);
  assert.equal(app.calls.filter(c => c[0] === 'exit').length, 0);
  assert.equal(app.networkCalls.length, beforeRequests, 'language change never restarts the receiver or sends data');
  assert.equal(app.saved.get('g2-device-token'), credentials);
  assert.equal(app.nativeSaved.get('dot-language-preference-v1'), 'en');
  await app.deliver(app.snapshot([first, proactive('second'), proactive('third')]));
  assert.match(app.physical.get(2), /Display settings/);
  assert.equal(app.physical.get(6), '2 new');
  await app.element('next').click(); await flush();
  assert.equal(app.physical.get(2), 'Synthetic message second');
  await app.element('next').click(); await flush();
  assert.equal(app.physical.get(2), 'Synthetic message third');
});

test('manual language selection cancels speech and remains muted after native restore', async t => {
  let cancellations = 0;
  const app = await launch({nativeReadAloud: true, cancelSpeech: () => cancellations++});
  t.after(app.close);
  await app.deliver(app.snapshot([proactive('speaking')]));
  const spoken = app.calls.filter(c => c[0] === 'speech').length;
  const before = cancellations;
  app.element('language').value = 'de'; app.element('language').onchange(); await flush();
  assert.ok(cancellations > before, 'current playback is cancelled');
  await app.deliver(app.snapshot([proactive('speaking'), proactive('silent')]));
  assert.equal(app.calls.filter(c => c[0] === 'speech').length, spoken);
  const reopened = await launch({nativeState: [...app.nativeSaved]}); t.after(reopened.close);
  assert.equal(reopened.context.document.documentElement.lang, 'de');
  assert.equal(reopened.element('tts').getAttribute('aria-pressed'), 'false');
  await reopened.element('tts').click(); await flush();
  assert.equal(reopened.calls.filter(c => c[0] === 'speech').at(-1)[2], 'de-DE');
});

test('automatic language changes preserve read-aloud while explicit Automatic selection mutes it', async t => {
  const app = await launch({nativeReadAloud: true}); t.after(app.close);
  await app.locale('fr-FR');
  assert.equal(app.element('tts').getAttribute('aria-pressed'), 'true');
  app.element('language').value = 'fr'; app.element('language').onchange(); await flush();
  assert.equal(app.element('tts').getAttribute('aria-pressed'), 'false', 'same effective language is still an explicit selection');
  await app.element('tts').click(); await flush();
  app.element('language').value = 'auto'; app.element('language').onchange(); await flush();
  assert.equal(app.element('tts').getAttribute('aria-pressed'), 'false');
});

test('both read-aloud paths use the locale and preserve reply text', async t => {
  for (const [language, {speechLocale: locale}] of Object.entries(localeMetadata)) {
    const app = await launch({language, speak: speech => speech.onend()});
    t.after(app.close);
    await app.element('tts').click(); await flush();
    const reply = {...proactive('mixed'), reply: '日本語 English 한국어'};
    await app.deliver(app.snapshot([reply]));
    const speech = app.calls.filter(c => c[0] === 'speech');
    assert.equal(speech.length, 2);
    assert.equal(speech[0][2], locale);
    assert.deepEqual(speech[1], ['speech', reply.reply, locale]);
    await app.close();
  }
});

test('URLs remain plain text on the phone and absent from G2 and speech in every locale', async t => {
  for (const language of Object.keys(localeMetadata)) {
    const app = await launch({language, speak: speech => speech.onend()});
    t.after(app.close);
    await app.element('tts').click(); await flush();
    const reply = {...proactive('linked'), reply: 'Source [Guide](https://example.com/guide) https://example.org'};
    await app.deliver(app.snapshot([reply]));
    assert.equal(app.element('hud-content').textContent, reply.reply);
    assert.deepEqual(app.element('hud-content').children.filter(node => node.href), []);
    assert.equal(app.physical.get(2).replace(/\s/g, ''), `Source Guide ${catalogs[language]['even.link_on_phone']} ${catalogs[language]['even.link_on_phone']}`.replace(/\s/g, ''));
    assert.doesNotMatch(app.physical.get(2), /https?:|example\./);
    assert.equal(app.calls.filter(call => call[0] === 'speech').at(-1)[1], 'Source Guide');
    const speechCount = app.calls.filter(call => call[0] === 'speech').length;
    await app.deliver(app.snapshot([reply, {...proactive('url-only'), reply: 'https://example.net'}]));
    assert.equal(app.calls.filter(call => call[0] === 'speech').length, speechCount);
    await app.element('next').click(); await flush();
    assert.equal(app.physical.get(2), catalogs[language]['even.link_on_phone']);
    assert.equal(app.element('hud-content').textContent, 'https://example.net');
    await app.deliver(app.snapshot([reply]));
    assert.equal(app.calls.filter(call => call[0] === 'speech').length, speechCount);
    await app.close();
  }
});

test('unavailable Korean speech retains visible reply and reports the existing fallback', async t => {
  const app = await launch({language: 'ko', speak: speech => speech.onerror({error: 'language-unavailable'})});
  t.after(app.close);
  await app.element('tts').click(); await flush();
  assert.equal(app.element('notice').textContent, '읽어주기에 실패했습니다. 화면에서 답변을 확인하세요.');
  const reply = {...proactive('visible'), reply: '한국어 답변'};
  await app.deliver(app.snapshot([reply]));
  assert.equal(app.physical.get(2), reply.reply);
  assert.equal(app.element('notice').textContent, '읽어주기에 실패했습니다. 화면에서 답변을 확인하세요.');
  assert.equal(app.element('record').disabled, false);
});

test('automatic locale follows supported host changes without restart', async t => {
  const app = await launch({language: 'ar-SA'}); t.after(app.close);
  assert.equal(app.element('language').value, 'auto');
  assert.equal(app.context.document.documentElement.lang, 'en');
  await app.locale('ko-KR'); assert.equal(app.context.document.documentElement.lang, 'ko');
  await app.locale('ja-JP'); assert.equal(app.context.document.documentElement.lang, 'ja');
  app.element('language').value = 'en'; app.element('language').onchange(); await flush();
  await app.locale('ja-JP'); assert.equal(app.context.document.documentElement.lang, 'en');
  app.element('language').value = 'auto'; app.element('language').onchange(); await flush();
  assert.equal(app.context.document.documentElement.lang, 'ja');
  for (const [host, expected] of [['zh-CN', 'zh-Hans'], ['zh-TW', 'zh-Hant'], ['zh-Hans-HK', 'zh-Hans'], ['fr-CA', 'fr'], ['de-AT', 'de'], ['it-CH', 'it'], ['es-419', 'es'], ['ar-SA', 'en']]) {
    await app.locale(host); assert.equal(app.context.document.documentElement.lang, expected);
  }
  assert.equal(app.calls.filter(c => c[0] === 'create').length, 1);
});

test('language change keeps a hidden display blank and recording guard preserves preference', async t => {
  const app = await launch(); t.after(app.close);
  await app.advance(30_000);
  app.element('language').value = 'en'; app.element('language').onchange(); await flush();
  assert.equal(app.hidden(), true); assert.deepEqual([...app.physical.values()], Array(6).fill(' '));
  await app.emit(doubleTap);
  await app.emit({textEvent: {eventType: sdk.OsEventTypeList.LONG_PRESS_EVENT}});
  app.element('language').value = 'ja'; app.element('language').onchange(); await flush();
  assert.equal(app.element('language').value, 'en');
  assert.equal(app.context.document.documentElement.lang, 'en');
});

test('native languages restore into a new WebView without replacing G2 startup', async t => {
  for (const locale of Object.keys(catalogs)) {
    const app = await launch({language: 'en-US', nativeLanguage: locale}); t.after(app.close);
    assert.equal(app.context.document.documentElement.lang, locale);
    assert.equal(app.element('language').value, locale);
    assert.equal(app.calls.filter(c => c[0] === 'create').length, 1);
    await app.close();
  }
});

test('forecast-only owners can add nearby rain or stop later from the same weather setting', async t => {
  const forecasts = {weatherProtocol: 1, weatherEpoch: 'forecasts', weatherTerms: WEATHER_TERMS,
    satelliteTerms: SATELLITE_TERMS, weatherEnabled: true, satelliteEnabled: false};
  for (const choice of ['combined', 'off']) {
    await t.test(choice, async t => {
      const posts = [];
      const prompts = [];
      const markerRead = Promise.withResolvers();
      let accept = false;
      const app = await launch({
        language: 'en',
        // This pairing already saw the foreground invitation on an earlier launch.
        nativeRead: key => {
          if (/^dot-weather-[a-f0-9]{64}$/.test(key)) {markerRead.resolve(); return 'shown';}
        },
        request: (url, init) => {
          if (!url.endsWith('/api/weather')) return;
          assert.equal(init.method, 'POST');
          const body = JSON.parse(init.body);
          posts.push(body);
          return Promise.resolve({status: 200, ok: true, json: async () => ({...forecasts,
            weatherEpoch: 'changed', weatherEnabled: body.enabled, satelliteEnabled: body.satellite_terms === SATELLITE_TERMS})});
        },
      });
      t.after(app.close);
      app.context.confirm = prompt => {prompts.push(prompt); return accept;};
      const snapshot = app.snapshot();
      Object.assign(snapshot.status, forecasts);
      await app.deliver(snapshot);
      await markerRead.promise; await flush();
      assert.equal(app.element('weather-upgrade').hidden, true);
      assert.equal(app.element('weather-checkbox-field').hidden, true);
      assert.equal(app.element('weather-mode-field').hidden, false);
      const mode = app.element('weather-mode');
      assert.equal(mode.value, 'forecast');
      assert.equal(mode.disabled, false);
      const select = async value => {mode.value = value; mode.onchange({currentTarget: mode}); await flush();};

      await select('forecast');
      assert.deepEqual(prompts, []);
      assert.deepEqual(posts, []);
      if (choice === 'combined') {
        await select('combined'); // Decline the disclosure; the existing forecast grant stays active.
        assert.deepEqual(prompts, [catalogs.en['even.weather_upgrade_prompt']]);
        assert.deepEqual(posts, []);
        assert.equal(mode.value, 'forecast');
        accept = true;
      }
      await select(choice);
      assert.deepEqual(posts, [choice === 'combined'
        ? {protocol: 1, epoch: 'forecasts', enabled: true, terms: WEATHER_TERMS, satellite_terms: SATELLITE_TERMS}
        : {protocol: 1, epoch: 'forecasts', enabled: false}]);
      assert.equal(prompts.length, choice === 'combined' ? 2 : 0);
      assert.equal(app.element('weather-mode-field').hidden, true);
      assert.equal(app.element('weather-checkbox-field').hidden, false);
      assert.equal(app.element('weather-share').checked, choice === 'combined');
    });
  }
});

test('location toggle reaches native/relay and an OFF blocks late announcements in the whole app', async t => {
  const app = await launch(); t.after(app.close);
  assert.equal(app.calls.some(c => c[0] === 'location-start'), false);
  app.element('location-share').checked = true;
  app.element('location-share').onchange(); await flush();
  assert.equal(app.calls.filter(c => c[0] === 'location-start').length, 1);
  const control = app.calls.find(c => c[0] === 'location-api' && c[2].enabled === true);
  assert.ok(control, JSON.stringify({calls: app.calls, network: app.networkCalls, state: app.element("location-status").textContent}));
  const message = {...proactive('location-first'), location_sharing_id: control[2].sharing_id,
    location_expires_at: new Date(Date.now() + 90_000).toISOString()};
  await app.deliver(app.snapshot([message]));
  assert.match(app.physical.get(2), /location-first/);
  app.element('location-share').checked = false;
  app.element('location-share').onchange(); await flush();
  assert.ok(app.calls.some(c => c[0] === 'location-stop'));
  assert.ok(app.calls.some(c => c[0] === 'location-api' && c[2].enabled === false));
  await app.advance(30_000); assert.equal(app.hidden(), true);
  await app.deliver(app.snapshot([message, {...message, id: 'late', reply: 'Late location announcement'}]));
  assert.equal(app.hidden(), true);
  assert.equal([...app.physical.values()].some(text => text.includes('Late location')), false);
});

test('whole app waits sixty seconds then uses configured idle interval, preserving late replies and all header fields', async t => {
  const app = await launch({typedInput:true,provider:'soniox'}); t.after(app.close);
  app.element('transcript').value = 'Synthetic waiting question'; app.element('transcript').oninput(); await app.element('send').click(); await flush();
  const message = vm.runInContext('JSON.parse(JSON.stringify(conversation.selected))',app.context);
  assert.match(app.physical.get(1), /^Dotの返信待ち \(0秒\)$/);
  assert.match(app.physical.get(5), /^未読 \d{2}:\d{2}$/);
  const time = app.physical.get(5).slice(3);
  const stt = app.physical.get(4);
  await app.advance(30_000); assert.equal(app.hidden(),false);
  await app.deliver(app.snapshot([{...message,readAt:new Date(app.now()).toISOString()}]));
  assert.equal(app.physical.get(5),`既読 ${time}`);
  assert.equal(app.physical.get(6),' ');
  await app.advance(29_999); assert.equal(app.hidden(),false);
  assert.match(app.physical.get(2), /Dot: 返信を待っています…$/);
  await app.advance(1);
  assert.match(app.physical.get(2), /Dot: 通常より返信に時間がかかっています…$/);
  assert.equal(app.physical.get(4),stt);
  await app.advance(29_999); assert.equal(app.hidden(),false);
  await app.advance(1); assert.equal(app.hidden(),true);
  assert.deepEqual([...app.physical.values()],Array(6).fill(' '));
  await app.deliver(app.snapshot([{...message,reply:'Synthetic late answer',repliedAt:new Date(app.now()).toISOString(),status:'replied'}]));
  assert.equal(app.hidden(),false);
  assert.match(app.physical.get(2), /Dot: Synthetic late answer$/);
  assert.match(app.physical.get(1), /^1\/1 90\.0秒$/);
  assert.equal(app.calls.some(c=>c[0]==='exit'),false);
});

test('operation after the delayed notice restarts idle time, including with the phone page hidden', async t => {
  const app = await launch({typedInput:true}); t.after(app.close);
  app.element('transcript').value='Synthetic question'; app.element('transcript').oninput(); await app.element('send').click(); await flush();
  await app.evaluate('document.hidden = true; pageActive = false; updateRuntime();');
  await app.advance(75_000); assert.equal(app.hidden(),false);
  await app.emit(singleTap);
  await app.advance(29_999); assert.equal(app.hidden(),false);
  await app.advance(1); assert.equal(app.hidden(),true);
});

test('a burst displays the first arrival once, counts later replies, and keeps the current body untouched on metadata polls', async t => {
  const app = await launch(); t.after(app.close);
  const first = {...proactive('one'),createdAt:'2026-10-12T12:00:00Z'};
  const second = {...proactive('two'),createdAt:'2026-10-12T12:00:01Z'};
  const third = {...proactive('three'),createdAt:'2026-10-12T12:00:02Z'};
  await app.deliver(app.snapshot([first,second]));
  assert.equal(app.physical.get(2),first.reply);
  assert.equal(app.physical.get(6),'新着1件');
  assert.equal(app.physical.get(5),' ');
  const bodyWrites = app.calls.filter(c=>c[0]==='text' && c[1]===2).length;
  await app.deliver(app.snapshot([first,second,third]));
  assert.equal(app.physical.get(2),first.reply);
  assert.equal(app.physical.get(6),'新着2件');
  assert.equal(app.calls.filter(c=>c[0]==='text' && c[1]===2).length,bodyWrites);
  for(let i=0;i<3;i++) await app.deliver(app.snapshot([first,second,third]));
  assert.equal(app.calls.filter(c=>c[0]==='text' && c[1]===2).length,bodyWrites);
  await app.element('next').click(); await flush();
  assert.equal(app.physical.get(2),second.reply); assert.equal(app.physical.get(6),'新着1件');
  await app.element('next').click(); await flush();
  assert.equal(app.physical.get(2),third.reply); assert.equal(app.physical.get(6),' ');
});

test('reopening an old pending message restores its receipt and delayed notice without restarting sixty-second protection', async t => {
  const message={id:'old-pending',text:'Synthetic old question',status:'accepted',createdAt:new Date(Date.now()-65_000).toISOString(),readAt:new Date(Date.now()-60_000).toISOString()};
  const app=await launch({initialMessages:[message]});t.after(app.close);
  assert.match(app.physical.get(5),/^既読 /);
  assert.match(app.physical.get(2),/Dot: 通常より返信に時間がかかっています…$/);
  await app.advance(29_999);assert.equal(app.hidden(),false);
  await app.advance(1);assert.equal(app.hidden(),true);
});

test('download URL copy uses displayed text and failure never focuses a field', async t => {
  const app = await launch(); t.after(app.close);
  const url = 'https://github.com/YusukeIt0/dot-link/releases/latest';
  const display = app.element('mac-download-url'); display.textContent = url;
  display.focus = display.select = display.setSelectionRange = () => { throw new Error('Display URL must never receive programmatic input focus'); };
  let copied;
  app.context.navigator.clipboard = {writeText: async value => {copied = value;}};
  await app.element('copy-mac-url').click();
  assert.equal(copied, url);
  assert.match(app.element('mac-copy-status').textContent, /URLをコピーしました/);
  app.context.navigator.clipboard.writeText = async () => {throw new Error('Denied');};
  await app.element('copy-mac-url').click();
  assert.match(app.element('mac-copy-status').textContent, /コピーできませんでした/);
  assert.match(app.element('copy-toast').textContent, /コピーできませんでした/);
});


test('native wake-name save failure remains visible after a newer draft, and a later successful save clears it', async t => {
  const writes = [];
  const app = await launch({nativeWrite: (key) => key === 'dot-wake-name-v1' ? new Promise(resolve => writes.push(resolve)) : true});
  t.after(app.close);
  app.element('custom-wake-name').checked = true;
  app.element('wake-name').value = 'Sakura';
  app.element('wake-name-form').onsubmit({preventDefault() {}}); await flush();
  app.element('wake-name').value = 'Nova'; app.element('wake-name').oninput();
  writes.shift()(false); await flush();
  assert.equal(app.element('wake-name').value, 'Nova');
  assert.match(app.element('wake-name-status').textContent, /変更はまだ保存されていません/);
  assert.match(app.element('wake-name-save-status').textContent, /設定を保存できません/);
  assert.equal(app.calls.some(c => c[0] === 'mic' && c[1]), false);
  app.element('wake-name-form').onsubmit({preventDefault() {}}); await flush();
  writes.shift()(true); await flush();
  assert.equal(app.element('wake-name-save-status').textContent, '');
  assert.equal(app.element('wake-name-status').textContent, '呼び名を保存しました');
});

test('a failed older name save cannot overwrite the result of a newer save', async t => {
  const writes = [];
  const app = await launch({nativeWrite: (key) => key === 'dot-wake-name-v1' ? new Promise(resolve => writes.push(resolve)) : true});
  t.after(app.close);
  app.element('custom-wake-name').checked = true;
  app.element('wake-name').value = 'Sakura';
  app.element('wake-name-form').onsubmit({preventDefault() {}}); await flush();
  app.element('wake-name').value = 'Nova'; app.element('wake-name').oninput();
  app.element('wake-name-form').onsubmit({preventDefault() {}}); await flush();
  writes.shift()(false); await flush();
  assert.equal(app.element('wake-name-save-status').textContent, '');
  writes.shift()(true); await flush();
  assert.equal(app.element('wake-name-save-status').textContent, '');
  assert.equal(app.element('wake-name-status').textContent, '呼び名を保存しました');
});

for (const exitType of [sdk.OsEventTypeList.SYSTEM_EXIT_EVENT, sdk.OsEventTypeList.ABNORMAL_EXIT_EVENT]) {
 test(`confirmed exit ${exitType} after OFF-ON stops the latest location session`, async t => {
  const app = await launch({exitDiagnostics: true}); t.after(app.close);
  for (const enabled of [true, false, true]) {
   app.element('location-share').checked = enabled;
   app.element('location-share').onchange(); await flush();
  }
  const enabled = app.calls.filter(c=>c[0]==='location-api' && c[2].enabled===true);
  assert.equal(enabled.length,2);
  assert.notEqual(enabled[0][2].sharing_id,enabled[1][2].sharing_id);
  await app.emit({sysEvent:{eventType:exitType}});
  assert.ok(app.calls.some(c=>c[0]==='location-api' && c[2].enabled===false && c[2].sharing_id===enabled[1][2].sharing_id));
  const trace = JSON.parse(app.saved.get('dot-exit-check-v1')).map(row => row.event);
  assert.ok(trace.includes(exitType === 7 ? 'system-exit' : 'abnormal-exit'));
  assert.ok(trace.includes('stop-session'));
  assert.equal(trace.filter(event => event === 'share-disable').length, 2);
  const count=app.calls.filter(c=>c[0]==='location-api').length;
  await app.advance(180000);
  assert.equal(app.calls.filter(c=>c[0]==='location-api').length,count);
 });
}

test('opening and cancelling the system exit dialog keeps sharing alive', async t => {
  const app = await launch(); t.after(app.close);
  app.element('location-share').checked = true;
  app.element('location-share').onchange(); await flush();
  await app.emit(doubleTap);
  assert.ok(app.calls.some(c => c[0] === 'exit' && c[1] === 1));
  await app.emit({sysEvent: {eventType: sdk.OsEventTypeList.FOREGROUND_ENTER_EVENT}});
  await app.emit({sysEvent: {eventType: sdk.OsEventTypeList.FOREGROUND_EXIT_EVENT}});
  const before = app.calls.filter(c => c[0] === 'location-api').length;
  await app.advance(31_000);
  await app.evaluate('void locationSharing.pump()');
  assert.ok(app.calls.filter(c => c[0] === 'location-api').length > before);
  assert.equal(app.calls.some(c => c[0] === 'location-api' && c[2].enabled === false), false);
});


test('a send response parsed after forgetting cannot restore history or release a newer busy operation', async t => {
 let releaseBody, parsing=false;
 const body=new Promise(resolve=>{releaseBody=resolve;});
 const app=await launch({typedInput:true,request:(url)=>url.endsWith('/api/utterances')
  ? Promise.resolve({ok:true,status:200,json:()=>{parsing=true;return body;}}) : undefined});
 t.after(app.close);
 app.element('transcript').value='Synthetic pending request'; app.element('transcript').oninput();
 const sending=app.element('send').click();
 for(let i=0;i<20&&!parsing;i++) await new Promise(resolve=>setImmediate(resolve));
 assert.equal(parsing,true);
 await app.evaluate("forgetPairing('Reconnect required'); busy=true; progress.connection='connecting';");
 releaseBody({id:'old',text:'Synthetic pending request',status:'accepted'});await sending;await flush();
 assert.equal(vm.runInContext('conversation.count',app.context),0);
 assert.equal(vm.runInContext('busy',app.context),true);
 assert.equal(app.element('pair-notice').textContent,'Reconnect required');
 assert.equal(app.element('notice').textContent,'');
 assert.equal(app.element('transcript').value,'Synthetic pending request');
});

test('forget clears the queued restore/wake state and preserves the unsent draft and user preferences', async t => {
 const app=await launch({initialMessages:[proactive('history')]});t.after(app.close);
 app.element('transcript').value='Unsent draft';
 await app.evaluate("tts=true; pendingId='old'; pendingText='old'; conversation.receive([{id:'queued',text:'',status:'replied',reply:'Old reply'}],false,()=>true);");
 await app.evaluate("forgetPairing('Reconnect required');");
 assert.equal(vm.runInContext('conversation.count',app.context),0);
 assert.equal(vm.runInContext('conversation.unreadCount',app.context),0);
 assert.equal(vm.runInContext('pendingId',app.context),undefined);
 assert.equal(vm.runInContext('pendingText',app.context),undefined);
 assert.equal(vm.runInContext('tts',app.context),true);
 assert.equal(app.element('transcript').value,'Unsent draft');
 await app.evaluate('conversation.receive([],true,()=>true); flushPendingDisplay();');
 assert.equal(vm.runInContext('conversation.visibleId',app.context),undefined);
});

test('pairing failure reopens setup if it was closed while the request was pending', async t => {
 const origin='https://relay.example.ts.net';
 let rejectPair;
 const app=await launch({request:url=>url===`${origin}/api/pair`
  ? new Promise((resolve,reject)=>{rejectPair=reject;}) : undefined});
 t.after(app.close);
 app.element('notice').textContent='Current runtime feedback';
 app.element('mac-setup').open=true;
 app.element('pair-code').value=JSON.stringify({version:1,origin,code:'c'.repeat(43),expiresAt:Date.now()+60000});
 const pending=app.element('pair').click(); await flush();
 assert.equal(typeof rejectPair,'function');
 app.element('mac-setup').open=false;
 app.element('mac-setup').dispatchEvent({type:'toggle'});
 rejectPair(new Error('Offline')); await pending; await flush();
 assert.equal(app.element('mac-setup').open,true);
 assert.equal(app.element('pair-notice').textContent,'Macが停止・スリープ・オフラインの場合は接続できません。');
 assert.equal(app.element('notice').textContent,'Current runtime feedback');
});

test('successful pairing releases the send control for a preserved draft', async t => {
 const origin='https://relay.example.ts.net';
 const app=await launch({request:url=>url===`${origin}/api/pair`
  ? Promise.resolve({ok:true,status:200,json:async()=>({token:'p'.repeat(43),expiresAt:Date.now()+86400000})})
  : url===`${origin}/api/updates`
   ? Promise.resolve({ok:true,status:200,json:async()=>({revision:'paired',status:{subscribed:true},messages:[]})}) : undefined});
 t.after(app.close);
 app.element('transcript').value='Preserved draft';
 app.element('pair-code').value=JSON.stringify({version:1,origin,code:'c'.repeat(43),expiresAt:Date.now()+60000});
 await app.element('pair').click(); await flush();
 assert.equal(vm.runInContext('session.credentials?.origin',app.context),origin);
 assert.equal(vm.runInContext('busy',app.context),false);
 assert.equal(app.element('send').disabled,false);
 assert.equal(app.element('transcript').value,'Preserved draft');
 assert.equal(app.element('mac-setup').open,false);
 assert.equal(app.element('pair-notice').textContent,'');
 assert.match(app.element('notice').textContent,/接続しました/);
});

for (const paired of [true, false]) {
 test(`closing setup ${paired ? 'dismisses paired' : 'preserves unpaired'} feedback`, async t => {
  const app=await launch(); t.after(app.close);
  if (!paired) await app.evaluate("forgetPairing('Reconnect required')");
  app.element('pair-notice').textContent='Previous pairing feedback';
  app.element('notice').textContent='Current runtime feedback';
  app.element('mac-setup').open=false;
  app.element('mac-setup').dispatchEvent({type:'toggle'});
  assert.equal(app.element('pair-notice').textContent,paired ? '' : 'Previous pairing feedback');
  assert.equal(app.element('notice').textContent,'Current runtime feedback');
 });
}

test('presentation refreshes do not flush speech or change input and standby policy', async t => {
 const app=await launch();t.after(app.close);
 await app.evaluate(`globalThis.effectCalls=[];
  const originalContext=recorder.setContext.bind(recorder);
  recorder.setContext=(...args)=>{effectCalls.push('voice');originalContext(...args);};
  const originalProtect=standby.protect.bind(standby);
  standby.protect=value=>{effectCalls.push('standby');originalProtect(value);};
  tts=true;busy=true;playback.speak(new SpeechSynthesisUtterance('Deferred synthetic reply'));busy=false;
  for(let i=0;i<20;i++) refreshStatus();
  display('Presentation only','Synthetic display');
  languagePreferences.value='en';applyLanguage();`);
 assert.equal(vm.runInContext('effectCalls.length',app.context),0);
 assert.equal(app.calls.filter(c=>c[0]==='speech').length,0);
 app.element('transcript').oninput();await flush();
 assert.equal(app.calls.filter(c=>c[0]==='speech').length,1);
 assert.ok(vm.runInContext("effectCalls.includes('voice') && effectCalls.includes('standby')",app.context));
});

test('offline waiting protection expires even with presentation refresh disabled',async t=>{
 const app=await launch();t.after(app.close);
 await app.evaluate(`progress.begin('wait','sending');progress.waiting('wait');progress.connection='offline';updateRuntime();
  clearInterval(statusTimer);statusTimer=undefined;refreshStatus=()=>{};`);
 await app.advance(59999);assert.equal(app.hidden(),false);
 await app.advance(1);assert.equal(app.hidden(),false);
 await app.advance(29999);assert.equal(app.hidden(),false);
 await app.advance(1);assert.equal(app.hidden(),true);
});

test('a reply deferred during recording is spoken once recording ends without presentation refresh',async t=>{
 const app=await launch();t.after(app.close);
 await app.evaluate('tts=true;');
 await app.emit({sysEvent:{eventType:sdk.OsEventTypeList.LONG_PRESS_EVENT}});
 assert.equal(vm.runInContext('recorder.state',app.context),'recording');
 await app.evaluate('refreshStatus=()=>{};');
 await app.deliver(app.snapshot([proactive('during-recording')]));
 assert.equal(app.calls.filter(c=>c[0]==='speech').length,0);
 await app.emit({sysEvent:{eventType:sdk.OsEventTypeList.LONG_PRESS_RELEASE_EVENT}});
 await flush();
 assert.equal(vm.runInContext('recorder.state',app.context),'idle');
 assert.equal(app.calls.filter(c=>c[0]==='speech').length,1);
 await app.advance(2000);
 assert.equal(app.calls.filter(c=>c[0]==='speech').length,1);
});

async function setHoldDisabled(app, disabled) {
  app.element('disable-hold-recording').checked = disabled;
  app.element('disable-hold-recording').onchange();
  await flush();
}
const holdEvent = {sysEvent:{eventType:sdk.OsEventTypeList.LONG_PRESS_EVENT}};
const releaseEvent = {sysEvent:{eventType:sdk.OsEventTypeList.LONG_PRESS_RELEASE_EVENT}};
test('disabled holds ignore every event envelope without waking the display; text still sends', async t => {
  const app=await launch({typedInput:true});t.after(app.close);
  await setHoldDisabled(app,true);
  assert.equal(app.element('record').disabled,true);
  assert.match(app.element('hud-content').textContent,/テキスト/);
  assert.equal(app.nativeSaved.get('dot-disable-hold-recording-v1'),'true');
  await app.advance(30000);assert.equal(app.hidden(),true);
  const before=app.calls.filter(c=>c[0]==='mic').length;
  for (const envelope of ['sysEvent','textEvent','listEvent']) {
    for (let i=0;i<3;i++) {
      await app.emit({[envelope]:{eventType:sdk.OsEventTypeList.LONG_PRESS_EVENT}});
      await app.emit({[envelope]:{eventType:sdk.OsEventTypeList.LONG_PRESS_RELEASE_EVENT}});
    }
  }
  assert.equal(app.hidden(),true);
  assert.equal(app.calls.filter(c=>c[0]==='mic').length,before);
  // Even an invoked handler cannot bypass the disabled phone button.
  await app.element('record').onclick();await flush();
  assert.equal(vm.runInContext('recorder.state',app.context),'idle');
  app.element('transcript').value='Synthetic text while holds disabled';app.element('transcript').oninput();
  await app.element('send').onclick();await flush();
  assert.ok(app.networkCalls.some(url=>url.endsWith('/api/utterances')));
  await setHoldDisabled(app,false);
  await app.emit(holdEvent);
  assert.equal(vm.runInContext('recorder.state',app.context),'recording');
  await app.emit(releaseEvent);
  assert.equal(vm.runInContext('recorder.state',app.context),'idle');
});

test('enabling the option discards an active manual recording without transcribing or sending', async t => {
  for (const fromPhone of [false,true]) {
    const app=await launch();t.after(app.close);
    if(fromPhone) await app.element('record').onclick();else await app.emit(holdEvent);
    await flush();assert.equal(vm.runInContext('recorder.state',app.context),'recording');
    await app.emit({audioEvent:{audioPcm:new Uint8Array(16000),source:sdk.AudioInputSource.Glasses}});
    await setHoldDisabled(app,true);
    assert.equal(vm.runInContext('recorder.state',app.context),'idle');
    assert.ok(app.calls.some(c=>c[0]==='mic'&&c[1]===false));
    assert.equal(app.networkCalls.some(url=>/transcribe|utterances/.test(url)),false);
    assert.equal(app.element('record').disabled,true);
    await app.emit(releaseEvent);
    assert.equal(vm.runInContext('recorder.state',app.context),'idle');
  }
});

test('wake input stays independent and disabled hold edges cannot take over or stop it', async t => {
  let wake;
  const detector={listen(){},cancel(){},hold(){assert.fail('disabled hold took over wake');},finish(){wake({type:'clip',seconds:1});},append(){},dispose(){}};
  const app=await launch({loadWake:async emit=>{wake=emit;return detector;}});t.after(app.close);
  await setHoldDisabled(app,true);
  assert.equal(vm.runInContext('operationPreferences.wakeWord',app.context),false);
  app.element('wake-word').checked=true;app.element('wake-word').onchange();await flush();
  assert.match(app.element('hud-content').textContent,/Hey dotで話せます/);
  wake({type:'wake'});await flush();
  assert.equal(vm.runInContext('recorder.source',app.context),'wake');
  assert.equal(vm.runInContext('recorder.state',app.context),'recording');
  await app.emit(holdEvent);await app.emit(releaseEvent);
  await setHoldDisabled(app,true);
  assert.equal(vm.runInContext('recorder.source',app.context),'wake');
  assert.equal(vm.runInContext('recorder.state',app.context),'recording');
  // Explicit stop remains available even though manual start is disabled.
  assert.equal(app.element('record').disabled,false);
  await app.element('record').onclick();await flush();
  assert.equal(vm.runInContext('recorder.state',app.context),'idle');
  assert.equal(app.element('record').disabled,true);
});

test('hold events are gated until native preferences restore and remain disabled after reopening', async t => {
  let restore;
  const app=await launch({nativeRead:key=>key==='dot-disable-hold-recording-v1'?new Promise(r=>{restore=r;}):''});t.after(app.close);
  await app.emit(holdEvent);
  assert.equal(vm.runInContext('recorder.state',app.context),'idle');
  restore('true');await flush();
  assert.equal(app.element('disable-hold-recording').checked,true);
  await app.emit(holdEvent);assert.equal(vm.runInContext('recorder.state',app.context),'idle');
  const reopened=await launch({language:'en',nativeRead:key=>app.nativeSaved.get(key)??app.saved.get(key)??''});t.after(reopened.close);
  assert.equal(reopened.element('disable-hold-recording').checked,true);
  assert.match(reopened.element('hud-content').textContent,/Type a message/);
  await reopened.emit(holdEvent);assert.equal(vm.runInContext('recorder.state',reopened.context),'idle');
});

test('a failed setting save reports failure while immediately preventing new recording', async t => {
  const app=await launch({nativeWrite:key=>key!=='dot-disable-hold-recording-v1'});t.after(app.close);
  await setHoldDisabled(app,true);
  assert.match(app.element('hold-save-status').textContent,/設定を保存できませんでした/);
  app.element('wake-word').checked=false;app.element('wake-word').onchange();await flush();
  assert.match(app.element('hold-save-status').textContent,/設定を保存できませんでした/);
  await app.emit(holdEvent);assert.equal(vm.runInContext('recorder.state',app.context),'idle');
});


test('disabling while microphone start or stop is pending never transcribes the manual clip', async t => {
  for (const pendingOpen of [true,false]) {
    let release;
    const app=await launch({microphone:open=>open===pendingOpen?new Promise(resolve=>{release=resolve;}):true});t.after(app.close);
    await app.emit(holdEvent);
    if(!pendingOpen) {
      await app.emit({audioEvent:{audioPcm:new Uint8Array(16000),source:sdk.AudioInputSource.Glasses}});
      await app.emit(releaseEvent);
    }
    assert.equal(vm.runInContext('recorder.state',app.context),pendingOpen?'starting':'stopping');
    await setHoldDisabled(app,true);
    release(true);await flush();
    assert.equal(vm.runInContext('recorder.state',app.context),'idle');
    assert.equal(app.networkCalls.some(url=>/transcribe|utterances/.test(url)),false);
    assert.equal(app.element('record').disabled,true);
  }
});

test('changing hold policy updates G2 help without replacing the displayed reply', async t => {
  const app=await launch();t.after(app.close);
  await app.deliver(app.snapshot([proactive('keep-reply')]));
  const reply=app.physical.get(2);
  await setHoldDisabled(app,true);
  assert.equal(app.physical.get(2),reply);
  assert.equal(app.physical.get(3),'長押し録音は無効です');
  await setHoldDisabled(app,false);
  assert.equal(app.physical.get(2),reply);
  assert.match(app.physical.get(3),/長押しで録音/);
});


test('full app retires a superseded runtime without changing shared pairing, consent or replacement resources', async t => {
  const credentials = {origin:'https://mac.tailtest.ts.net',token:'o'.repeat(43),resumeToken:'r'.repeat(43),appOrigin:'http://127.0.0.1:55895',expiresAt:Date.now()+100000};
  const app = await launch({nativePairing: credentials, request: (url, init) => {
    if (!url.endsWith('/api/pair/resume')) return;
    const runtime = JSON.parse(init.body).runtime;
    if (runtime.action === 'inspect') return Promise.resolve({status: 200, ok: true, json: async () => ({protocol: 1, generation: 0})});
    if (runtime.action === 'renew') return Promise.resolve({status: 409, ok: false, json: async () => ({code: 'runtime_superseded'})});
    return Promise.resolve({status: 200, ok: true, json: async () => ({...credentials, token: 'n'.repeat(43), protocol: 1, generation: 1})});
  }}); t.after(app.close);
  app.element('location-share').checked = true; await app.element('location-share').onchange(); await flush();
  app.element('transcript').value = 'Unsent draft';
  await app.element('record').click(); await flush();
  const native = [...app.nativeSaved], local = [...app.saved], count = app.calls.length;
  await assert.rejects(vm.runInContext('session.ensureOrigin(true)', app.context), /superseded/); await flush();
  assert.deepEqual([...app.nativeSaved], native); assert.deepEqual([...app.saved], local);
  assert.equal(app.element('transcript').value, 'Unsent draft'); assert.equal(app.element('transcript').readOnly, true);
  assert.equal(app.element('record').disabled, true);
  assert.match(app.element('connection').textContent, /引き継ぎ/);
  assert.equal(app.element('dot-status').textContent, '—');
  assert.equal(app.calls.slice(count).some(c => ['mic', 'imu', 'text', 'location-stop', 'location-api'].includes(c[0])), false);
  await app.emit(doubleTap); await app.advance(30000); await app.close();
  assert.equal(app.calls.slice(count).some(c => ['mic', 'imu', 'text', 'location-stop', 'location-api', 'exit'].includes(c[0])), false);
});


test('hidden app recovers after offline without relying on an online or foreground event', async t => {
  const app = await launch(); t.after(app.close);
  app.context.document.hidden = true; await app.browserEvent('visibilitychange');
  await app.browserEvent('offline');
  assert.equal(vm.runInContext('progress.connection', app.context), 'offline');
  await app.failUpdate();
  await new Promise(resolve => setTimeout(resolve, 1100)); await flush();
  await app.deliver(app.snapshot([proactive('background-recovered')]));
  assert.equal(vm.runInContext('progress.connection', app.context), 'online');
  assert.match(app.physical.get(2), /background-recovered/);
  assert.equal(app.context.document.hidden, true);
});


test('explicit disconnect stops a busy session before the revoke response and cannot erase a new pairing', async t => {
 const credentials={origin:'https://mac.tailtest.ts.net',token:'a'.repeat(43),resumeToken:'b'.repeat(43),expiresAt:Date.now()+100000};
 const fresh={...credentials,token:'c'.repeat(43),resumeToken:'d'.repeat(43)};
 const code='e'.repeat(43);
 let exchanged=false, freshSnapshot=false;
 let reply;
 const app=await launch({nativePairing:credentials,request:(url,init)=>{
  if(url.endsWith('/api/pair/revoke')) return new Promise(resolve=>{reply=resolve;});
  if(url.endsWith('/api/pair')) {
   assert.equal(JSON.parse(init.body).code,code);
   exchanged=true;
   return Promise.resolve({status:200,ok:true,json:async()=>fresh});
  }
  if(url.endsWith('/api/updates') && init.headers.Authorization===`Bearer ${fresh.token}`) {
   if(freshSnapshot) return new Promise(()=>{});
   freshSnapshot=true;
   return Promise.resolve({status:200,ok:true,json:async()=>({revision:'fresh',status:{subscribed:true},messages:[]})});
  }
 }});
 t.after(app.close);
 await app.evaluate('busy=true;');
 const before=app.networkCalls.filter(url=>url.endsWith('/api/pair/resume')).length;
 app.element('forget-pairing').click(); await flush();
 assert.equal(vm.runInContext('session.token',app.context),'');
 assert.equal(vm.runInContext('busy',app.context),false);
 assert.equal(app.element('forget-pairing').hidden,true);
 assert.equal(app.element('mac-setup').open,true);
 assert.match(app.element('pair-notice').textContent,/自動で完了/);
 assert.equal(app.networkCalls.filter(url=>url.endsWith('/api/pair/resume')).length,before,'disconnect never resumes');
 assert.equal(JSON.parse(app.nativeSaved.get('dot-disconnect-v1')).pending.length,1);
 app.element('pair-code').value=JSON.stringify({version:1,origin:credentials.origin,code,expiresAt:Date.now()+60000});
 await app.element('pair').click(); await flush();
 assert.equal(exchanged,true,'new pairing uses the real button and code exchange');
 assert.equal(freshSnapshot,true,'new credentials reach the data endpoint before old removal finishes');
 assert.equal(app.element('diagnostic').textContent,'接続確認成功');
 assert.equal(JSON.parse(app.nativeSaved.get('dot-disconnect-v1')).pending.length,1);
 reply({status:204,ok:true}); await flush();
 assert.equal(vm.runInContext('session.credentials.resumeToken',app.context),'d'.repeat(43));
 assert.equal(JSON.parse(app.nativeSaved.get('dot-relay-native-v1')).resumeToken,'d'.repeat(43));
 assert.equal(JSON.parse(app.nativeSaved.get('dot-disconnect-v1')).pending.length,0);
});

test('reopening with durable disconnect intent suppresses stale native pairing and retries only revocation', async t => {
 const credentials={origin:'https://mac.tailtest.ts.net',token:'a'.repeat(43),resumeToken:'b'.repeat(43),expiresAt:Date.now()+100000};
 const app=await launch({nativePairing:credentials,skipInitialUpdate:true,
  nativeState:[['dot-disconnect-v1',JSON.stringify({version:1,pending:[credentials]})]],
  request:url=>url.endsWith('/api/pair/revoke') ? Promise.resolve({status:204,ok:true}) : undefined});
 t.after(app.close);
 await flush();
 assert.equal(vm.runInContext('session.token',app.context),'');
 assert.equal(app.networkCalls.some(url=>/pair\/resume|api\/updates/.test(url)),false);
 assert.equal(app.element('forget-pairing').hidden,true);
 assert.equal(app.element('mac-setup').open,true);
 assert.equal(app.element('pair-notice').textContent,'接続を解除しました。');
});

test('offline disconnect with a native storage failure remains stopped and reports that durability failed', async t => {
 const credentials={origin:'https://mac.tailtest.ts.net',token:'a'.repeat(43),resumeToken:'b'.repeat(43),expiresAt:Date.now()+100000};
 const app=await launch({nativePairing:credentials,nativeWrite:key=>key==='dot-disconnect-v1' ? false : true,
  request:url=>url.endsWith('/api/pair/revoke') ? Promise.reject(new Error('offline')) : undefined});
 t.after(app.close);
 app.element('forget-pairing').click(); await flush();
 assert.equal(vm.runInContext('session.token',app.context),'');
 assert.match(app.element('pair-notice').textContent,/解除を保存できません/);
 assert.equal(JSON.parse(app.nativeSaved.get('dot-relay-native-v1')).resumeToken,credentials.resumeToken,'retry proof is not discarded before intent is durable');
 assert.equal(vm.runInContext('disconnectJournal.pending.length',app.context),1);
});

test('disconnect during recording closes the microphone and discards speech without transcription', async t => {
 const credentials={origin:'https://mac.tailtest.ts.net',token:'a'.repeat(43),resumeToken:'b'.repeat(43),expiresAt:Date.now()+100000};
 const app=await launch({nativePairing:credentials,request:url=>url.endsWith('/api/pair/revoke') ? Promise.reject(new Error('offline')) : undefined});
 t.after(app.close);
 await app.element('record').click(); await flush();
 assert.equal(vm.runInContext('recorder.state',app.context),'recording');
 app.element('forget-pairing').click(); await flush();
 assert.equal(vm.runInContext('recorder.state',app.context),'idle');
 assert.equal(app.calls.filter(call=>call[0]==='mic').at(-1)[1],false);
 assert.equal(app.networkCalls.some(url=>/api\/(transcribe|utterances)$/.test(url)),false);
});

test('a failed journal restore blocks data access and retries restoration after a short backoff', async t => {
 const credentials={origin:'https://mac.tailtest.ts.net',token:'a'.repeat(43),resumeToken:'b'.repeat(43),expiresAt:Date.now()+100000};
 let failed=true;
 const app=await launch({nativePairing:credentials,skipInitialUpdate:true,nativeRead:key=>{
  if (key==='dot-disconnect-v1' && failed) throw new Error('storage unavailable');
 }});
 t.after(app.close);
 assert.equal(vm.runInContext('progress.connection',app.context),'connecting');
 assert.equal(app.networkCalls.length,0);
 assert.match(app.element('pair-notice').textContent,/復元せずに再確認/);
 failed=false; await app.advance(2000);
 await app.deliver(app.snapshot());
 assert.equal(vm.runInContext('session.credentials.resumeToken',app.context),credentials.resumeToken);
});


test('a transient journal read failure preserves legacy credentials and resumes the suspended receive loop', async t => {
 let failed=true;
 const app=await launch({skipInitialUpdate:true,nativeRead:key=>{ if(key==='dot-disconnect-v1' && failed) throw new Error('read failed'); }});
 t.after(app.close);
 assert.equal(vm.runInContext('session.token',app.context),'x'.repeat(43));
 assert.equal(vm.runInContext('progress.connection',app.context),'connecting');
 assert.equal(app.element('forget-pairing').hidden,false);
 failed=false; await app.advance(2000);
 // Discard the response for the pre-suspension request, then deliver the new loop.
 await app.deliver(app.snapshot()); await app.deliver(app.snapshot());
 assert.equal(vm.runInContext('progress.connection',app.context),'online');
});

test('persistent journal read failure permits explicit new pairing without restoring or erasing old intent', async t => {
 const credentials={origin:'https://mac.tailtest.ts.net',token:'c'.repeat(43),resumeToken:'d'.repeat(43),expiresAt:Date.now()+100000};
 let failed=true;
 const app=await launch({nativePairing:{...credentials,token:'a'.repeat(43),resumeToken:'b'.repeat(43)},skipInitialUpdate:true,nativeRead:key=>{
  if(key==='dot-disconnect-v1' && failed) throw new Error('unavailable');
 },request:(url,init)=>url.endsWith('/api/pair/resume') ? (assert.equal(JSON.parse(init.body).resumeToken,credentials.resumeToken), Promise.resolve({ok:false,status:400,json:async()=>({error:'Invalid pairing request'})})) : url.endsWith('/api/pair') ? Promise.resolve({ok:true,json:async()=>credentials})
  : url.endsWith('/api/updates') ? Promise.resolve({ok:true,status:200,json:async()=>({revision:'test',status:{subscribed:true},messages:[]})}) : undefined});
 t.after(app.close);
 app.element('pair-code').value=JSON.stringify({version:1,origin:credentials.origin,code:'e'.repeat(43),expiresAt:Date.now()+100000});
 await app.element('pair').click(); await flush();
 assert.equal(vm.runInContext('session.credentials.resumeToken',app.context),credentials.resumeToken);
 assert.equal(vm.runInContext('relayRestored',app.context),true);
 assert.equal(JSON.parse(app.nativeSaved.get('dot-relay-native-v1')).resumeToken,credentials.resumeToken);
 await app.advance(2000);
 assert.equal(vm.runInContext('relayRestored',app.context),true,'retry must not suspend the explicit connection');
 assert.equal(app.networkCalls.filter(url=>url.endsWith('/api/pair')).length,1);
 assert.equal(app.nativeSaved.has('dot-disconnect-v1'),false,'unread journal must not be overwritten');
 failed=false; await app.advance(4000);
 assert.equal(vm.runInContext('session.credentials.resumeToken',app.context),credentials.resumeToken);
});

test('disconnect during journal attachment persists immediately after the read without a false warning', async t => {
 const credentials={origin:'https://mac.tailtest.ts.net',token:'a'.repeat(43),resumeToken:'b'.repeat(43),expiresAt:Date.now()+100000};
 let finish;
 const app=await launch({nativePairing:credentials,skipInitialUpdate:true,
  nativeRead:key=>key==='dot-disconnect-v1' ? new Promise(resolve=>{finish=resolve;}) : undefined,
  request:url=>url.endsWith('/api/pair/revoke') ? Promise.reject(new Error('offline')) : undefined});
 t.after(app.close);
 await app.evaluate(`session.use(${JSON.stringify(credentials)}); showSetup(false);`);
 app.element('forget-pairing').click(); await flush();
 assert.doesNotMatch(app.element('pair-notice').textContent,/解除を保存できません/);
 finish(''); await flush();
 assert.equal(JSON.parse(app.nativeSaved.get('dot-disconnect-v1')).pending.length,1);
 assert.match(app.element('pair-notice').textContent,/自動で完了/);
 assert.equal(vm.runInContext('session.token',app.context),'');
 assert.equal(app.networkCalls.some(url=>/pair\/resume|api\/updates/.test(url)),false);
});

test('disconnect does not interrupt a pairing exchange and becomes available when it finishes', async t => {
 const credentials={origin:'https://mac.tailtest.ts.net',token:'a'.repeat(43),resumeToken:'b'.repeat(43),expiresAt:Date.now()+100000};
 let finish;
 const app=await launch({nativePairing:credentials,request:url=>url.endsWith('/api/pair') ? new Promise(resolve=>{finish=resolve;}) : undefined});
 t.after(app.close);
 app.element('pair-code').value=JSON.stringify({version:1,origin:credentials.origin,code:'e'.repeat(43),expiresAt:Date.now()+100000});
 const pairing=app.element('pair').click(); await flush();
 const token=vm.runInContext('session.token',app.context);
 app.element('forget-pairing').click(); await flush();
 assert.equal(vm.runInContext('session.token',app.context),token);
 assert.equal(vm.runInContext('disconnectJournal.pending.length',app.context),0);
 finish({ok:false,status:500}); await pairing;
 assert.equal(vm.runInContext('pairingExchange',app.context),false);
 app.element('forget-pairing').click(); await flush();
 assert.equal(vm.runInContext('session.token',app.context),'');
});


test('photo selection does not send and image-only retry retains the same identity', async t => {
 const sent=[]; let fail=true;
 const app=await launch({selectPhoto:async()=>({mimeType:'image/jpeg',data:'synthetic-test-only'}),request:(url,init)=>{
  if (!url.endsWith('/api/utterances')) return;
  const body=JSON.parse(init.body); sent.push(body);
  if(fail) return Promise.reject(new Error('offline'));
  return Promise.resolve({ok:true,status:200,json:async()=>({...body,status:'accepted',createdAt:new Date().toISOString()})});
 }});t.after(app.close);
 app.element('auto-send').checked=true;
 app.element('photos').click();await flush();
 assert.equal(vm.runInContext('photos.length',app.context),1);
 assert.equal(app.element('auto-send').disabled,false);
 assert.equal(app.element('send').disabled,false);assert.equal(sent.length,0);
 await app.element('send').click();await flush();
 assert.equal(vm.runInContext('photos.length',app.context),1);
 fail=false;await app.element('send').click();await flush();
 assert.equal(sent.length,2); assert.equal(sent[0].id,sent[1].id);
 assert.equal(sent[0].text,'');assert.equal(sent[0].photos.length,1);
 assert.equal(vm.runInContext('photos.length',app.context),0);
 assert.equal(app.element('auto-send').disabled,false);assert.equal(app.element('auto-send').checked,true);
});

test('a confirmed unsent draft can be sent again using the ordinary send button in every language', async t => {
  for (const [language, catalog] of Object.entries(catalogs)) {
    const sent = [];
    const app = await launch({savedLanguage: language, request(url, init) {
      if (!url.endsWith('/api/utterances')) return;
      const body = JSON.parse(init.body);
      sent.push(body);
      const delivery = sent.length === 1 ? {status: 'failed', deliveryNotSent: true} : {status: 'accepted'};
      return Promise.resolve({ok: true, status: 200, json: async () => ({...body, ...delivery, createdAt: new Date().toISOString()})});
    }});
    t.after(app.close);
    app.element('transcript').value = 'test';
    app.element('transcript').oninput();
    await app.element('send').click();
    await flush();
    assert.equal(app.element('notice').textContent, catalog['even.send_failed']);
    assert.equal(app.physical.get(2), catalog['even.send_failed']);
    assert.equal(app.element('transcript').value, 'test');
    assert.equal(app.element('send').disabled, false);
    assert.equal(sent.length, 1);
    await app.element('send').click();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].text, sent[0].text);
    assert.notEqual(sent[1].id, sent[0].id);
    assert.equal(app.element('transcript').value, '');
  }
});

test('an uncertain send retains its identity until a matching Mac update confirms it was never sent', async t => {
  const sent = [];
  const app = await launch({savedLanguage: 'ja', request(url, init) {
    if (!url.endsWith('/api/utterances')) return;
    const body = JSON.parse(init.body);
    sent.push(body);
    if (sent.length === 1) return Promise.reject(new Error('network error'));
    // Older Macs return failed for uncertain attempts.
    return Promise.resolve({ok: true, status: 200, json: async () => ({...body, status: 'failed'})});
  }});
  t.after(app.close);
  app.element('transcript').value = 'test';
  app.element('transcript').oninput();
  await app.element('send').click();
  assert.equal(app.element('notice').textContent, catalogs.ja['even.delivery_not_confirmed']);
  await app.element('send').click();
  assert.equal(sent[1].id, sent[0].id);
  assert.equal(app.element('notice').textContent, catalogs.ja['even.delivery_not_confirmed']);
  await app.deliver(app.snapshot([{...sent[0], status: 'failed', deliveryNotSent: true}]));
  assert.equal(app.element('notice').textContent, '送信できませんでした。');
  assert.equal(sent.length, 2);
  await app.element('send').click();
  assert.notEqual(sent[2].id, sent[0].id);
});

test('an inactive Dot subscription shows the send error and a later attempt can submit the same draft', async t => {
  const sent = [];
  const app = await launch({savedLanguage: 'ja', request(url, init) {
    if (!url.endsWith('/api/utterances')) return;
    const body = JSON.parse(init.body);
    sent.push(body);
    if (sent.length === 1) return Promise.resolve({ok: false, status: 422, json: async () => ({})});
    if (sent.length === 2) return Promise.resolve({ok: false, status: 422, json: async () => ({code: 'DOT_NOT_SUBSCRIBED'})});
    return Promise.resolve({ok: true, status: 200, json: async () => ({...body, status: 'accepted', createdAt: new Date().toISOString()})});
  }});
  t.after(app.close);
  app.element('transcript').value = 'test';
  app.element('transcript').oninput();
  await app.element('send').click();
  assert.equal(app.element('notice').textContent, catalogs.ja['even.delivery_not_confirmed']);
  await app.element('send').click();
  assert.equal(app.element('notice').textContent, '送信できませんでした。');
  await app.element('send').click();
  assert.equal(new Set(sent.map(message => message.id)).size, 1);
  assert.equal(app.element('transcript').value, '');
});

test('a matching Mac acceptance or reply settles a lost POST response without erasing a later edit', async t => {
  for (const outcome of ['accepted', 'replied']) {
    for (const first of ['snapshot', 'request loss']) {
      let loseResponse, submitted;
      const started = new Promise(resolve => { submitted = resolve; });
      const app = await launch({savedLanguage: 'ja', request(url, init) {
        if (!url.endsWith('/api/utterances')) return;
        submitted(JSON.parse(init.body));
        return new Promise((_, reject) => { loseResponse = () => reject(new Error('response lost')); });
      }});
      t.after(app.close);
      app.element('transcript').value = 'first';
      app.element('transcript').oninput();
      const request = app.element('send').click();
      const body = await started;
      const row = {...body, status: outcome, createdAt: new Date().toISOString(), ...(outcome === 'replied' ? {reply: 'answer'} : {})};
      app.element('transcript').value = 'second draft';
      app.element('transcript').oninput();
      if (first === 'snapshot') await app.deliver(app.snapshot([row]));
      loseResponse();
      await request;
      if (first === 'request loss') await app.deliver(app.snapshot([row]));
      assert.equal(app.element('notice').textContent, '');
      assert.equal(app.element('transcript').value, 'second draft');
      assert.equal(vm.runInContext('progress.phase', app.context), outcome === 'replied' ? 'idle' : 'waiting');
      assert.equal(app.networkCalls.filter(path => path.endsWith('/api/utterances')).length, 1);
    }
  }
});

test('cancelled, failed, stale and unsupported photo selection cannot add or send attachments', async t => {
 let pick=()=>Promise.resolve(null), count=0;
 const app=await launch({selectPhoto:()=>{count++;return pick();}});t.after(app.close);
 app.element('camera').click();await flush();
 assert.equal(vm.runInContext('photos.length',app.context),0);
 pick=()=>Promise.reject(new Error('denied'));app.element('camera').click();await flush();
 assert.equal(vm.runInContext('busy',app.context),false);
 let resolve;pick=()=>new Promise(r=>{resolve=r;});app.element('photos').click();await flush();
 await app.evaluate("forgetPairing('Gone')");resolve({mimeType:'image/jpeg',data:'stale'});await flush();
 assert.equal(vm.runInContext('photos.length',app.context),0);
 assert.equal(count,3);
 const old=await launch({legacyPhotos:true,selectPhoto:async()=>{throw new Error('must not open');}});t.after(old.close);
 old.element('photos').click();await flush();assert.equal(vm.runInContext('photos.length',old.context),0);
 assert.ok(old.element('notice').textContent.includes('Mac'));
});

for (const source of ['manual','wake']) for (const automatic of [false, true]) test(`${source} dictation with photos follows automatic-send=${automatic}`, async t => {
 let finish, wake; const sent=[];
 const detector={listen(){},cancel(){},hold(){},finish(){wake({type:'clip',seconds:1,wav:new Uint8Array(3200)});},append(){},dispose(){}};
 const app=await launch({loadWake:async emit=>{wake=emit;return detector;},selectPhoto:async()=>({mimeType:'image/jpeg',data:'test'}),request:(url,init)=>{
  if(url.endsWith('/api/transcribe')) return new Promise(r=>{finish=r;});
  if(url.endsWith('/api/utterances')) { const body=JSON.parse(init.body);sent.push(body);return Promise.resolve({ok:true,status:200,json:async()=>({...body,status:'accepted',createdAt:new Date().toISOString()})}); }
 }});t.after(app.close);
 app.element('auto-send').checked=automatic;app.element('photos').click();await flush();
 assert.equal(sent.length,0);
 if(source==='wake') { app.element('wake-word').checked=true;app.element('wake-word').onchange();await flush();wake({type:'wake'});await flush(); }
 else await app.element('record').click();
 await app.emit({audioEvent:{audioPcm:new Uint8Array(3200)}});
 await app.element('record').click();await flush();
 finish({ok:true,status:200,json:async()=>({text:'Describe this photo'})});await flush();
 if(automatic) { for(let i=0;i<100&&!sent.length;i++) await new Promise(resolve=>setImmediate(resolve)); await flush(); }
 assert.equal(app.element('auto-send').checked,automatic);
 assert.equal(app.element('auto-send').disabled,false);
 assert.equal(sent.length,automatic?1:0);
 if(automatic) {
  assert.equal(sent[0].text,'Describe this photo');assert.equal(sent[0].photos[0].data,'test');
  assert.equal(vm.runInContext('photos.length',app.context),0);
 } else {
  assert.equal(app.element('transcript').value,'Describe this photo');
  assert.equal(vm.runInContext('photos.length',app.context),1);
 }
});

test('duplicate photos across camera and album are rejected, but removal permits reattachment', async t => {
 let data='same';let picks=0;
 const app=await launch({language:'en',selectPhoto:async()=>{picks++;return {mimeType:'image/jpeg',data};}});t.after(app.close);
 app.element('camera').click();await flush();
 app.element('photos').click();await flush();
 assert.equal(vm.runInContext('photos.length',app.context),1);
 assert.equal(app.element('notice').textContent,'This photo is already attached.');
 const buttons=app.element('photo-previews').querySelectorAll();buttons.at(-1).onclick();await flush();
 assert.equal(vm.runInContext('photos.length',app.context),0);
 app.element('photos').click();await flush();
 for (data of ['second','third','fourth']) {app.element('photos').click();await flush();}
 assert.equal(vm.runInContext('photos.length',app.context),4);
 data='fifth';app.element('photos').click();await flush();
 assert.equal(vm.runInContext('photos.length',app.context),4);assert.equal(picks,6);
 assert.equal(app.networkCalls.filter(url=>url.endsWith('/api/utterances')).length,0);
});

test('a full photo queue explains recovery without losing the draft', async t => {
 const app=await launch({language:'en',selectPhoto:async()=>({mimeType:'image/jpeg',data:'test'}),request:url=>url.endsWith('/api/utterances')?Promise.resolve({ok:false,status:422,json:async()=>({code:'PHOTO_STORAGE_FULL'})}):undefined});t.after(app.close);
 app.element('photos').click();await flush();await app.element('send').click();await flush();
 assert.equal(vm.runInContext('photos.length',app.context),1);
 assert.equal(app.element('notice').textContent,'Photo storage is full. Try again later.');
 assert.equal(app.element('send').disabled,false);
});

test('retrying an expired delivery keeps the draft and requires a new explicit send',async t=>{
 const sent=[];
 const app=await launch({language:'en',selectPhoto:async()=>({mimeType:'image/jpeg',data:'test'}),request:(url,init)=>{
  if(!url.endsWith('/api/utterances')) return;
  const body=JSON.parse(init.body);sent.push(body);
  return Promise.resolve({ok:true,status:200,json:async()=>({...body,status:'accepted',photoCount:1,photosExpired:sent.length===1,createdAt:new Date().toISOString()})});
 }});t.after(app.close);
 app.element('photos').click();await flush();await app.element('send').click();await flush();
 assert.equal(vm.runInContext('photos.length',app.context),1);
 assert.equal(sent.length,1);assert.equal(app.element('notice').textContent,'Photos expired. Please resend.');
 await app.element('send').click();await flush();assert.notEqual(sent[0].id,sent[1].id);
 assert.equal(vm.runInContext('photos.length',app.context),0);
});

test('photo expiry ends the waiting caption live and after reopening',async t=>{
 const app=await launch({language:'en',typedInput:true,selectPhoto:async()=>({mimeType:'image/jpeg',data:'test'})});t.after(app.close);
 app.element('photos').click();await flush();await app.element('send').click();await flush();
 assert.equal(vm.runInContext('progress.phase',app.context),'waiting');
 const expired=vm.runInContext('JSON.parse(JSON.stringify({...conversation.selected,photoCount:1,photosExpired:true}))',app.context);
 await app.deliver(app.snapshot([expired]));
 assert.equal(vm.runInContext('progress.phase',app.context),'idle');
 assert.doesNotMatch(app.physical.get(1),/Waiting/);
 assert.match(app.physical.get(2),/Photos expired\. Please resend\./);
 const reopened=await launch({language:'en',initialMessages:[expired]});t.after(reopened.close);
 assert.notEqual(vm.runInContext('progress.phase',reopened.context),'waiting');
 assert.doesNotMatch(reopened.physical.get(1),/Waiting/);
});

test('a suppressed location answer completes its question without speech or wake', async t => {
 for (const reason of ['sharing-off', 'expired']) {
  const app=await launch({language:'en',typedInput:true});t.after(app.close);
  await app.element('tts').click();await flush();
  assert.equal(app.element('tts').getAttribute('aria-pressed'),'true');
  app.element('location-share').checked=true;app.element('location-share').onchange();await flush();
  const control=app.calls.find(c=>c[0]==='location-api'&&c[2].enabled===true);
  app.element('transcript').value='Synthetic location question';app.element('transcript').oninput();
  await app.element('send').click();await flush();
  const question=vm.runInContext('JSON.parse(JSON.stringify(conversation.selected))',app.context);
  if(reason==='sharing-off') {
   app.element('location-share').checked=false;app.element('location-share').onchange();await flush();
  }
  await app.advance(90_000);
  assert.equal(app.hidden(),true);
  assert.equal(vm.runInContext('progress.phase',app.context),'waiting');
  const reply={...question,reply:'Synthetic location answer',status:'replied',repliedAt:new Date(app.now()).toISOString(),
   location_sharing_id:control[2].sharing_id,
   location_expires_at:new Date(reason==='expired'?app.now()-1:app.now()+90_000).toISOString()};
  const speechBefore=app.calls.filter(c=>c[0]==='speech').length;
  await app.deliver(app.snapshot([reply]));
  assert.equal(vm.runInContext('progress.phase',app.context),'idle',reason);
  assert.equal(app.hidden(),true,reason);
  assert.equal(app.calls.filter(c=>c[0]==='speech').length,speechBefore,reason);
  assert.equal(vm.runInContext('conversation.selected.reply',app.context),'Synthetic location answer');
 }
});

for (const source of ['manual', 'wake', 'takeover']) for (const automatic of [false, true]) test(`no-speech ${source} result never sends text or attached photos, auto-send=${automatic}`, async t => {
 let finish, wake;
 const detector={listen(){},cancel(){},hold(){},finish(){wake({type:'clip',seconds:1,wav:new Uint8Array(3200)});},append(){},dispose(){}};
 const app=await launch({loadWake:async emit=>{wake=emit;return detector;},selectPhoto:async()=>({mimeType:'image/jpeg',data:'test'}),request:(url)=>{
  if(url.endsWith('/api/transcribe')) return new Promise(r=>{finish=r;});
 }});t.after(app.close);
 app.element('auto-send').checked=automatic;
 app.element('photos').click();await flush();
 if(source!=='manual') { app.element('wake-word').checked=true;app.element('wake-word').onchange();await flush();wake({type:'wake'});await flush(); }
 else await app.element('record').click();
 if(source==='takeover') { vm.runInContext('recorder.start()',app.context);await flush(); }
 await app.emit({audioEvent:{audioPcm:new Uint8Array(3200)}});
 await app.element('record').click();await flush();
 assert.ok(finish,'recording must reach the shared transcription boundary');
 finish({ok:true,status:200,json:async()=>({text:''})});await flush();
 assert.equal(app.networkCalls.some(url=>url.endsWith('/api/utterances')),false);
 assert.equal(app.element('transcript').value,'');
 assert.equal(vm.runInContext('busy',app.context),false);
 assert.equal(vm.runInContext('clip',app.context),undefined);
 assert.equal(vm.runInContext('progress.phase',app.context),'idle');
 assert.equal(vm.runInContext('photos.length',app.context),1);
});

const deletionPairing = () => ({origin: 'https://fixture.tailtest.ts.net', token: 'o'.repeat(43),
  resumeToken: 'r'.repeat(43), appOrigin: 'https://fixture.example', expiresAt: Date.now() + 60000});
const questionRef = 'question:11111111-1111-4111-8111-111111111111';
const messageRef = 'message:22222222-2222-4222-8222-222222222222';
const deletionRows = [
  {id: 'question', text: 'Synthetic question', reply: 'Synthetic answer', status: 'replied', delete_ref: questionRef},
  {...proactive('followup'), delete_ref: questionRef},
  {...proactive('separate'), delete_ref: messageRef},
];
function deletionSnapshot(app, rows = deletionRows) {
  const value = app.snapshot(rows);
  return {...value, status: {...value.status, conversationDeleteProtocol: 1}};
}

test('only a current Mac and a visible owned conversation expose deletion', async t => {
  const app = await launch({nativePairing: deletionPairing(), language: 'en', skipInitialUpdate: true});
  t.after(app.close);
  await app.deliver(app.snapshot(deletionRows));
  const button = app.element('conversation-delete');
  assert.equal(button.hidden, true);
  await app.deliver(deletionSnapshot(app)); assert.equal(button.hidden, false);
  await app.deliver(deletionSnapshot(app, [proactive('unowned')]));
  assert.equal(button.hidden, true);
  await app.deliver(deletionSnapshot(app, [{...proactive('notification'), kind: 'notification', delete_ref: messageRef}]));
  assert.equal(button.hidden, true);
  const legacy = await launch({language: 'en', skipInitialUpdate: true});
  t.after(legacy.close);
  await legacy.deliver(deletionSnapshot(legacy)); assert.equal(legacy.element('conversation-delete').hidden, true);
});

test('cancel and failed removal preserve the visible text and a successful group removal respects later navigation', async t => {
  const posted = [];
  let complete;
  const app = await launch({nativePairing: deletionPairing(), language: 'en', skipInitialUpdate: true, request(url, init) {
    if (!url.endsWith('/api/conversations/delete')) return;
    posted.push(JSON.parse(init.body));
    return new Promise(resolve => { complete = resolve; });
  }});
  t.after(app.close);
  await app.deliver(deletionSnapshot(app));
  const button = app.element('conversation-delete');
  const body = () => app.element('hud-content').textContent;
  const status = () => app.element('conversation-delete-status').textContent;
  let confirm = false;
  app.context.confirm = prompt => { assert.match(prompt, /Synthetic message separate/); return confirm; };
  await button.click(); assert.deepEqual(posted, []); assert.match(body(), /separate/);
  confirm = true;
  const failed = button.click(); await flush();
  assert.equal(button.disabled, true);
  complete({ok: false, status: 500}); await failed; await flush();
  assert.match(body(), /separate/); assert.match(status(), /confirm deletion/);
  await app.deliver(deletionSnapshot(app, [])); // Ignore the superseded long poll.
  assert.match(body(), /separate/);
  await app.deliver(deletionSnapshot(app)); // Fresh authoritative history after failure.
  app.element('previous').click();
  assert.match(body(), /followup/);
  app.context.confirm = prompt => { assert.match(prompt, /question, its answer and linked follow-ups/); return true; };
  const removing = button.click(); await flush();
  app.element('next').click(); assert.match(body(), /separate/);
  complete({status: 200, ok: true, json: async () => ({deleted: true})}); await removing; await flush();
  assert.deepEqual(posted, [{delete_ref: messageRef}, {delete_ref: questionRef}]);
  assert.match(body(), /separate/); assert.equal(app.element('conversation-position').textContent, '1 / 1');
  await app.deliver(deletionSnapshot(app)); // The old revision cannot resurrect the removed group.
  await app.deliver(deletionSnapshot(app, [deletionRows[2]]));
  assert.equal(app.element('conversation-position').textContent, '1 / 1');
  await app.deliver(deletionSnapshot(app, []));
  assert.doesNotMatch(body(), /separate|Synthetic/); assert.doesNotMatch(app.physical.get(2), /separate|Synthetic/);
  assert.equal(app.element('conversation-position').textContent, '0 / 0'); assert.equal(button.hidden, true);
});

test('a delete response arriving after pairing changes cannot change the replacement session', async t => {
  let complete;
  const app = await launch({nativePairing: deletionPairing(), language: 'en', skipInitialUpdate: true,
    request: url => url.endsWith('/api/conversations/delete') ? new Promise(resolve => { complete = resolve; }) : undefined});
  t.after(app.close);
  await app.deliver(deletionSnapshot(app));
  app.context.confirm = () => true;
  const removing = app.element('conversation-delete').click(); await flush();
  await app.evaluate("forgetPairing('Replacement session');");
  complete({status: 200, ok: true, json: async () => ({deleted: true})}); await removing; await flush();
  assert.equal(app.element('conversation-delete').hidden, true);
  assert.equal(app.element('conversation-delete-status').textContent, '');
  assert.equal(app.element('pair-notice').textContent, 'Replacement session');
});

test('removing an unanswered question also ends the wait, and a delayed send acknowledgement cannot restore it', async t => {
  const pending = {id: 'waiting', status: 'accepted', text: 'Pending synthetic question',
    createdAt: new Date().toISOString(), delete_ref: questionRef};
  let release, submitted;
  const app = await launch({nativePairing: deletionPairing(), language: 'en', skipInitialUpdate: true,
    request(url, init) {
      if (url.endsWith('/api/utterances')) {
        submitted = JSON.parse(init.body);
        return new Promise(resolve => { release = resolve; });
      }
    }});
  t.after(app.close);
  await app.deliver(deletionSnapshot(app, [pending]));
  assert.equal(vm.runInContext('progress.phase',app.context), 'waiting');
  await app.deliver(deletionSnapshot(app, []));
  assert.equal(vm.runInContext('progress.phase',app.context), 'idle');
  const input = app.element('transcript');
  input.value = 'Synthetic submission'; input.oninput();
  const sending = app.element('send').click();
  for (let n = 0; n < 10 && !release; n++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(submitted);
  const row = {...submitted, status: 'accepted', createdAt: new Date().toISOString(), delete_ref: 'question:' + submitted.id};
  await app.deliver(deletionSnapshot(app, [row]));
  await app.deliver(deletionSnapshot(app, []));
  release({status:200, ok:true, json:async()=>row}); await sending; await flush();
  assert.equal(vm.runInContext('conversation.count',app.context), 0);
  assert.equal(vm.runInContext('progress.phase',app.context), 'idle');
  assert.equal(input.value, '');
  assert.doesNotMatch(app.element('hud-content').textContent, /Synthetic submission/);
});

test('history withdrawal or remote deletion drops only the identified spoken and pending announcements', async t => {
  const spoken = [];
  let cancelled = 0;
  const app = await launch({nativePairing: deletionPairing(), language:'en', nativeReadAloud:true,
    speak: item => spoken.push(item), cancelSpeech: () => cancelled++});
  t.after(app.close);
  const first = proactive('first'), other = proactive('other');
  await app.deliver(deletionSnapshot(app,[first, other]));
  assert.deepEqual(spoken.map(item => item.text), [first.reply]);
  const before = cancelled;
  await app.deliver(deletionSnapshot(app,[first, {...other, historical_only:true}]));
  assert.equal(cancelled, before);
  await app.deliver(deletionSnapshot(app,[{...other, historical_only:true}]));
  assert.equal(cancelled, before + 1);
  spoken[0].onend();
  await app.advance(3000);
  assert.deepEqual(spoken.map(item => item.text), [first.reply]);
});

function placeSnapshot(app, rows = [], approval) {
  const snapshot = app.snapshot(rows);
  return {...snapshot, status: {...snapshot.status, placeAssociationProtocol: 1, placeConversationProtocol: 1},
    ...(approval ? {placeApproval: approval} : {})};
}

test('a fallback choice stays on the paired phone conversation, without waking G2 or turning a gesture into approval', async t => {
  const posted = [];
  const app = await launch({nativePairing: deletionPairing(), language: 'en', nativeReadAloud: true, request(url, init) {
    if (url.endsWith('/api/place-associations')) {
      assert.equal(init.method, 'POST'); posted.push(JSON.parse(init.body));
      return Promise.resolve({ok: true, status: 204});
    }
  }});
  t.after(app.close);
  const card = {id: 'a', revision: 'v', expiresAt: Date.now() + 60_000, kind: 'point', action: 'save',
    label: 'Garden meeting', description: 'West side', detail: 'Blue door'};
  assert.equal(app.element('place-approval').hidden, true);
  await app.advance(30_000);
  assert.equal(app.hidden(), true);
  await app.deliver(placeSnapshot(app, [], card));
  assert.equal(app.hidden(), true);
  assert(!app.calls.some(([type]) => type === 'speech'));
  assert.equal(app.element('place-approval').hidden, false);
  assert.match(app.element('place-approval-prompt').textContent, /Blue door/);
  await app.emit(singleTap);
  assert.deepEqual(posted, []);
  await app.element('place-approval-accept').click();
  assert.deepEqual(posted, [{action: 'approve', proposal: 'a', revision: 'v'}]);
  assert.equal(app.element('place-approval').hidden, true);
  const legacy = await launch({language: 'en'});
  t.after(legacy.close);
  await legacy.deliver(placeSnapshot(legacy, [], card));
  assert.equal(legacy.element('place-approval').hidden, true);
});

test('typed consent follows only the latest visible reply of this pairing and a lost response never rebinds the retry', async t => {
  let fail = true;
  const sent = [];
  const app = await launch({nativePairing: deletionPairing(), language: 'en', skipInitialUpdate: true, request(url, init) {
    if (url.endsWith('/api/utterances')) {
      const body = JSON.parse(init.body);
      sent.push(body);
      if (fail) { fail = false; return Promise.reject(Error('Lost acknowledgement')); }
      return Promise.resolve({ok: true, status: 200, json: async () => ({...body, status: 'accepted'})});
    }
  }});
  t.after(app.close);
  const initial = {id: crypto.randomUUID(), text: 'Which gate?', reply: 'Use the west gate next time?', status: 'replied',
    createdAt: new Date(app.now()).toISOString()};
  await app.deliver(placeSnapshot(app, [initial]));
  const input = app.element('transcript');
  input.value = 'Yes, there next time.'; input.oninput();
  await app.element('send').click();
  assert.equal(sent[0].reply_to, initial.id);
  const other = {...initial, id: crypto.randomUUID(), createdAt: new Date(app.now() + 1).toISOString()};
  await app.deliver(placeSnapshot(app, [initial, other]));
  await app.element('send').click();
  assert.equal(sent[0].id, sent[1].id);
  assert.equal(sent[1].reply_to, undefined);
});

for (const variant of ['history navigation', 'notification', 'withdrawn reply', 'old relay', 'new reply while typing', 'browsing away and back while typing']) {
  test('typed text omits conversation binding for ' + variant, async t => {
    const sent = [];
    const app = await launch({nativePairing: deletionPairing(), skipInitialUpdate: true, request(url, init) {
      if (!url.endsWith('/api/utterances')) return;
      const body = JSON.parse(init.body); sent.push(body);
      return Promise.resolve({ok: true, status: 200, json: async () => ({...body, status: 'accepted'})});
    }});
    t.after(app.close);
    const rows = [{...proactive(crypto.randomUUID()), createdAt: new Date(app.now()).toISOString()},
      {...proactive(crypto.randomUUID()), createdAt: new Date(app.now() + 1).toISOString(),
        ...(variant === 'notification' ? {kind: 'notification'} : {}), ...(variant === 'withdrawn reply' ? {historical_only: true} : {})}];
    await app.deliver(variant === 'old relay' ? app.snapshot(rows) : placeSnapshot(app, rows));
    if (variant === 'history navigation') app.element('previous').click();
    const input = app.element('transcript'); input.value = 'Synthetic reply'; input.oninput();
    if (variant === 'browsing away and back while typing') {
      app.element('previous').click(); app.element('next').click();
    }
    if (variant === 'new reply while typing') {
      await app.deliver(placeSnapshot(app, [...rows, {...proactive(crypto.randomUUID()), createdAt: new Date(app.now() + 2).toISOString()}]));
    }
    await app.element('send').click(); assert.equal(sent.length, 1);
    assert.equal(sent[0].reply_to, undefined);
  });
}

for (const changed of [true, false]) {
  test('voice consent captures the visible reply before recording; intervening turn = ' + changed, async t => {
    const sent = [];
    let transcribed;
    const app = await launch({nativePairing: deletionPairing(), skipInitialUpdate: true, request(url, init) {
      if (url.endsWith('/api/transcribe')) return new Promise(resolve => {transcribed = resolve;});
      if (!url.endsWith('/api/utterances')) return;
      const body = JSON.parse(init.body); sent.push(body);
      return Promise.resolve({ok: true, status: 200, json: async () => ({...body, status: 'accepted'})});
    }});
    t.after(app.close);
    const question = {...proactive('dot:' + crypto.randomUUID()), createdAt: new Date(app.now()).toISOString()};
    await app.deliver(placeSnapshot(app, [question]));
    app.element('auto-send').checked = true;
    await app.element('record').click();
    await app.emit({audioEvent: {audioPcm: new Uint8Array(3200)}});
    await app.element('record').click(); await flush();
    if (changed) await app.deliver(placeSnapshot(app, [question,
      {...proactive('dot:' + crypto.randomUUID()), createdAt: new Date(app.now() + 1).toISOString()}]));
    transcribed({status: 200, ok: true, json: async () => ({text: 'Yes, there next time'})});
    for (let i = 0; i < 100 && !sent.length; i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(sent.length, 1); assert.equal(sent[0].reply_to, changed ? undefined : question.id);
  });
}

test('a recovered outgoing ID never acquires the reply on screen after relaunch', async t => {
  const owner = deletionPairing(), sent = [];
  const app = await launch({nativePairing: owner, skipInitialUpdate: true, request(url, init) {
    if (!url.endsWith('/api/utterances')) return;
    const body = JSON.parse(init.body); sent.push(body);
    return Promise.resolve({ok: true, status: 200, json: async () => ({...body, status: 'accepted'})});
  }});
  t.after(app.close);
  const text = 'Same reply as before', prior = crypto.randomUUID();
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');
  app.saved.set('dot-pending:' + owner.origin, JSON.stringify({digest, id: prior}));
  await app.deliver(placeSnapshot(app, [{...proactive(crypto.randomUUID()), createdAt: new Date(app.now()).toISOString()}]));
  const input = app.element('transcript'); input.value = text; input.oninput();
  await app.element('send').click();
  assert.deepEqual(sent, [{id: prior, text}]);
});

test('the Home fallback names both device assignments and sends just the selected correction to the paired relay', async t => {
  const posted = [];
  const app = await launch({nativePairing:deletionPairing(),language:'en',request(url,init) {
    if (url.endsWith('/api/home-designations/confirm')) {
      posted.push(JSON.parse(init.body));
      return Promise.resolve({ok:true,status:204});
    }
  }});
  t.after(app.close);
  const expiresAt = Date.now() + 60_000;
  const old = {id:'same',revision:'p',expiresAt:expiresAt-1000,kind:'point',action:'save',
    label:'Meeting place',description:'Garden',detail:'Old gate'};
  const home = {proposal:'same',revision:'h',expiresAt,action:'correct',status:'awaiting_owner_confirmation',
    previous:{room:'Studio',name:'Meter',description:'Blue tag'},proposed:{room:'Bedroom',name:'Meter',description:'Red tag'}};
  const snapshot = placeSnapshot(app,[],old);
  await app.deliver({...snapshot,status:{...snapshot.status,homeConversationProtocol:1},homeApproval:home});
  const prompt = app.element('place-approval-prompt').textContent;
  for (const detail of ['Studio','Blue tag','Bedroom','Red tag']) assert.ok(prompt.includes(detail),detail);
  assert.deepEqual(posted,[]);
  await app.element('place-approval-accept').click();
  assert.deepEqual(posted,[{action:'approve',proposal:'same',revision:'h'}]);
  assert.equal(app.element('place-approval').hidden,true);
});

test('opening sharing settings offers no place list and reads no stored places', async t => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /id="place-(?:panel|entry|proposal|refresh)"/);
  const app = await launch({nativePairing: deletionPairing(), language: 'en', skipInitialUpdate: true});
  t.after(app.close);
  const older = app.snapshot();
  const settings = app.element('location-settings');
  settings.open = true;
  await settings.ontoggle?.();
  for (const snapshot of [older, {...older, status: {...older.status, placeAssociationProtocol: 1}}, placeSnapshot(app)]) {
    await app.deliver(snapshot);
    assert.equal(app.element('place-approval').hidden, true);
  }
  assert(!app.networkCalls.some(url => url.endsWith('/api/place-associations')));
});

test('exit check compares SDK events, native getters and an independent reading without changing the header', async t => {
  let inside = false, reads = 0;
  const app = await launch({exitDiagnostics: true, savedLanguage: 'ja', glassesInfo: () => {
    reads++;
    return {model:'g2', sn:'private-glasses', status:{connectType:'connected', isInCase:inside,
      isWearing:false, isCharging:false, batteryLevel:94}};
  }});
  t.after(app.close);
  const panel = () => app.element('exit-diagnostic').textContent;
  const label = () => app.element('case-status').textContent;
  const compare = async () => {
    app.element('connection-diagnostics').hidden = true;
    app.element('show-diagnostics').click();
    await flush();
  };
  assert.equal(label(), '着用中');
  assert.match(panel(), /startup ok connected case=false charge=false wear=false battery=90_99 .*header=outside/);
  inside = true;
  await compare();
  assert.equal(reads, 2);
  assert.match(panel(), /probe ok connected case=true .*header=outside/);
  assert.equal(label(), '着用中');
  const event = {sn:'private-glasses', connectType:'connected', isInCase:true};
  await app.deviceStatus(event);
  assert.equal(label(), 'ケース内');
  assert.match(panel(), /sdk-g2 ok connected case=true .*header=outside/);
  assert.match(panel(), /event ok connected case=true .*header=inside/);
  await app.deviceStatus({...event, sn:'private-ring'});
  assert.match(panel(), /sdk-other /);
  await app.browserEvent('pagehide');
  inside = false;
  await app.browserEvent('pageshow');
  await compare();
  assert.match(panel(), /probe ok connected case=false .*header=unknown/);
  for (let i = 0; i < 18; i++) await app.deviceStatus(event);
  assert.equal(panel().split(' header=').length - 1, 17);
  assert.match(panel(), /startup ok connected case=false/);
  assert.doesNotMatch(panel(), /private-/);
  for (const store of [app.saved, app.nativeSaved])
    assert.doesNotMatch(store.get('dot-exit-check-v1'), /private-|header=|battery|case=|sdk-g2/);
});

test('ordinary builds never probe or store an exit trace when opening Connection details', async t => {
  let reads = 0;
  const app = await launch({glassesInfo: () => {
    reads++;
    return {model:'g2', status:{connectType:'connected', isInCase:true}};
  }});
  t.after(app.close);
  app.element('connection-diagnostics').hidden = true;
  app.element('show-diagnostics').click();
  await flush();
  assert.equal(reads, 1);
  assert.equal(app.element('exit-diagnostic').textContent, '');
  for (const store of [app.saved, app.nativeSaved]) assert.ok(!store.has('dot-exit-check-v1'));
});
