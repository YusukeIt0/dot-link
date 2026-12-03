import { sttSelection, saveSTTSelection, sttMicrosoftEndpoint, saveSTTMicrosoftEndpoint } from '../server/stt-settings.ts';
import { validSwitchBotCredentialField } from '../server/switchbot/credentials.ts';
import { SwitchBotProvider } from '../server/switchbot/provider.ts';
import { readFile, writeFile, mkdir, open, rename, chmod, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { discoverInstallation, installPayload, exists, nextSetupStep } from './lib/mac-install.mjs';
import { installMenuApp, registerMenuApp } from './lib/menu-install.mjs';
import { ensureAppLocation, armAppHandoff, consumeHandoffFailure, isManagedApp } from './lib/app-location.mjs';
import { prepareUpdate, finishUpdate, initialSetupReady } from './lib/app-update.mjs';
import { lifecycleState, suspendServices, resumeServices, recoverStartupTunnel, waitForRelay, ownedJobs } from './lib/app-lifecycle.mjs';
import { uninstallPlan, uninstallApp } from './lib/app-uninstall.mjs';
import { pairingStatus } from './lib/pairing-status.mjs';
import { removeEvenPairings } from './lib/pairing-removal.mjs';
import { legacyNotificationState, retireLegacyNotifications } from './lib/notification-migration.mjs';
import { tailscale, run, executable, assertOwnedAgents } from './lib/setup.mjs';
import { setupStage, setupFailure, runSetupInstall, activateRelay, saveSetupFailure, clearSetupFailure } from './lib/setup-failure.mjs';
import { savedFile } from './support-status.mjs';

const payload = fileURLToPath(new URL('..', import.meta.url));
const action = process.argv[2] ?? 'inspect';
const appBundle = resolve(payload, '../../..');
const discoveryTimeout = new Error('STARTUP_DISCOVERY_TIMEOUT');
const emit = (value, flushed) => process.stdout.write(JSON.stringify(value) + '\n', flushed);
let activationDirectory;
async function readInput() {
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 20000) throw new Error('INPUT_TOO_LARGE');
    if (text.includes('\n')) { text = text.slice(0, text.indexOf('\n')); break; }
  }
  return JSON.parse(text || '{}');
}
let input = {};
try { input = await readInput(); }
catch (error) {
  if (action !== 'switchbot-check') {
    if (!(error instanceof SyntaxError)) throw error;
    emit({kind: 'error', code: 'INVALID_INPUT'}); process.exit(1);
  }
}

async function checkSwitchBot(pair) {
  if (!validSwitchBotCredentialField(pair?.token) || !validSwitchBotCredentialField(pair?.secret) ||
      Object.keys(pair).length !== 2) return 'unavailable';
  try {
    await new SwitchBotProvider(pair).list();
    return 'connected';
  } catch { return 'unavailable'; }
}

// Only discovery is read-only. An update journal may require real service or
// file changes, so recovery itself must never race this deadline.
async function discoverAtStartup() {
  let timer;
  try {
    return await Promise.race([
      discoverInstallation(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(discoveryTimeout), 60_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function inspect(knownInstallation) {
  const installation = knownInstallation ?? await discoverInstallation();
  if (!installation.installed) {
    // Prepare rediscovers the installation before it can write anything.
    return { ...installation, evenPairingKnown: true, evenPaired: false, step: nextSetupStep(installation) };
  }
  const directory = installation.directory;
  process.chdir(directory);
  let network, networkReason;
  try { network = await tailscale(); } catch (error) { networkReason = error.setupCode; }
  const tsInstalled = !!await executable(['/Applications/Tailscale.app/Contents/MacOS/Tailscale', join(homedir(), 'Applications/Tailscale.app/Contents/MacOS/Tailscale'), '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale']);
  const model = join(directory, '.runtime/models/ggml-small.bin');
  const dependencies = await exists(model) && !!await executable([join(directory, '.runtime/bin/whisper-cli'), '/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli']) && !!await executable([join(directory, '.runtime/bin/tunnel-client'), '/opt/homebrew/bin/tunnel-client', '/usr/local/bin/tunnel-client']);
  const tunnelPath = join(directory, '.runtime/tunnel.yaml');
  const tunnelConfigured = await exists(tunnelPath);
  let health = {};
  try { health = JSON.parse(await run(process.execPath, [join(payload, 'scripts/setup-status.mjs'), directory], { timeout: 15000 })); } catch {}
  const pairing = await pairingStatus(directory);
  const lifecycle = await lifecycleState(directory, {reportUnknown:true});
  const jobs = await ownedJobs(directory, {app:join(homedir(), 'Applications/Dot Link.app')});
  const servicesConfigured = ['bridge','device','tunnel'].every(name => jobs.some(job => job.name === name));
  const state = { ...installation, ...pairing, ...lifecycle, servicesConfigured, dependencies, tailscaleInstalled: tsInstalled, tailscaleConnected: !!network,
    networkConflict: ['conflict', 'public'].includes(network?.state), tunnelConfigured, savedTunnel: await savedFile(tunnelPath),
    networkCheck: network?.state ?? networkReason, bridgeCheck:health.bridgeCheck, deviceCheck:health.deviceCheck,
    tunnelCheck:health.tunnelCheck, subscriptionCheck:health.subscriptionCheck,
    tunnelCatalogFailed: health.tunnelCatalogFailed === true,
    bridge: health.bridge === true, device: health.device === true, tunnel: health.tunnel === true, previouslySubscribed: health.previouslySubscribed === true, subscribed: health.subscribed === true };
  state.legacyNotificationRegistered = (await legacyNotificationState(directory)).registered;
  try { state.sttProvider = await sttSelection(join(directory, '.runtime')); } catch { state.sttProvider = 'unknown'; }
  try { state.sttMicrosoftEndpoint = await sttMicrosoftEndpoint(join(directory, '.runtime')); } catch { state.sttMicrosoftEndpoint = ''; }
  state.step = nextSetupStep(state);
  return state;
}

async function downloadModel(directory) {
  const manifest = JSON.parse(await readFile(join(payload, 'scripts/mac-runtime-manifest.json'), 'utf8'));
  const target = join(directory, '.runtime/models/ggml-small.bin');
  if (await exists(target)) return; // Preserve an existing operator-provided model.
  await mkdir(join(directory, '.runtime/models'), { recursive: true, mode: 0o700 });
  const temp = target + '.downloading';
  const response = await fetch(manifest.model.url, { signal: AbortSignal.timeout(30 * 60 * 1000) });
  if (!response.ok || !response.body) throw new Error('MODEL_DOWNLOAD_FAILED');
  const handle = await open(temp, 'w', 0o600); const hash = createHash('sha256');
  let bytes = 0, lastProgress = 0;
  try {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > manifest.model.bytes) throw new Error('MODEL_SIZE_INVALID');
      hash.update(chunk); await handle.write(chunk);
      if (Date.now() - lastProgress > 1000) { lastProgress = Date.now(); emit({ kind: 'progress', task: 'model', percent: Math.floor(bytes / manifest.model.bytes * 100) }); }
    }
  } finally { await handle.close(); }
  if (bytes !== manifest.model.bytes || hash.digest('hex') !== manifest.model.sha256) throw new Error('MODEL_CHECKSUM_FAILED');
  if (await exists(target)) throw new Error('MODEL_ALREADY_PRESENT');
  await rename(temp, target);
}

async function prepare() {
  let found = await discoverInstallation();
  if (!found.installed) {
    emit({ kind: 'progress', task: 'install', percent: 0 });
    await installPayload(payload, found.directory);
    found = await discoverInstallation();
  }
  if (found.existing) throw new Error('EXISTING_INSTALL_REQUIRES_REVIEW');
  await assertOwnedAgents(found.directory);
  await downloadModel(found.directory);
  await run(process.execPath, [join(found.directory, 'server/init.ts')], { cwd: found.directory });
  return inspect();
}

async function saveTunnel() {
  const found = await discoverInstallation();
  if (!found.installed) throw new Error('INSTALL_FIRST');
  if (await exists(join(found.directory, '.runtime/tunnel.yaml'))) throw new Error('TUNNEL_ALREADY_CONFIGURED');
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  const secret = typeof input.secret === 'string' ? input.secret.trim() : '';
  if (!/^tunnel_[A-Za-z0-9_-]{16,128}$/.test(id) || !/^sk-[A-Za-z0-9_-]{20,1000}$/.test(secret)) throw new Error('TUNNEL_INPUT_INVALID');
  await run(process.execPath, [join(found.directory, 'server/init.ts')], { cwd: found.directory });
  const keyFile = join(found.directory, '.runtime/tunnel-api-key');
  await writeFile(keyFile, secret, { mode: 0o600, flag: 'wx' });
  input.secret = '';
  try { await run(process.execPath, [join(found.directory, 'scripts/prepare-tunnel.mjs'), id], { cwd: found.directory }); }
  catch { throw new Error('TUNNEL_SAVE_FAILED'); }
  return inspect();
}

try {
  let result;
  if (action === 'switchbot-check') result = {switchbotConnection: await checkSwitchBot(input)};
  else if (action === 'app-locate') {
    const previousFailure = await consumeHandoffFailure();
    if (input.handoffFailed === 'true' || (previousFailure && !await isManagedApp(appBundle))) throw new Error(previousFailure ?? 'APP_LOCATION_REPAIR');
    const location = await ensureAppLocation(appBundle);
    if (location.handoff) await armAppHandoff({source:location.source,hostPID:Number(input.hostPID),background:input.background==='true'});
    result = {appLocationReady:!location.handoff,appHandoff:location.handoff};
  }
  else if (['update-prepare','update-prepare-manual'].includes(action)) {
    const found = await discoverInstallation();
    result = await prepareUpdate(found.directory, {interrupt:action==='update-prepare-manual',...(process.argv[3]!==undefined?{hostPID:Number(process.argv[3])}:{})});
  }
  else if (action === 'update-adopt') { const found = await discoverInstallation(); await prepareUpdate(found.directory, {bootstrap:true}); await finishUpdate(found.directory); result = await inspect(); }
  else if (action === 'update-recover') {
    const found = await discoverAtStartup();
    const updateRecovery = await finishUpdate(found.directory,{backgroundCleanup:true,restart:true});
    // Always give existing recovery records their usual handling. Only reuse
    // an empty discovery result when recovery didn't change the installation.
    result = await inspect(found.installed || updateRecovery.recovered ? undefined : found);
    // A previous helper may have finished before its result reached the GUI.
    // Reuse the strict no-services/no-prior-runtime proof for initial setup;
    // missing service files alone must never qualify as successful recovery.
    if (!updateRecovery.recovered && result.installed && !result.servicesConfigured) {
      try { updateRecovery.initialSetupReady = await initialSetupReady(found.directory,{home:homedir(),execute:run,app:appBundle}); }
      catch { updateRecovery.initialSetupReady = false; }
    }
    result.updateRecovery = updateRecovery;
  }
  else if (action === 'update-abort') { const found = await discoverInstallation(); result = await finishUpdate(found.directory, {rollback:true}); }
  else if (action === 'inspect') result = await inspect();
  else if (action === 'recover-startup-tunnel') {
    result = await inspect();
    await recoverStartupTunnel(result).catch(() => {});
    result = await inspect();
  }
  else if (action === 'health') {
    const found = await discoverInstallation();
    if (!found.installed) throw new Error('INSTALL_FIRST');
    const token = (await readFile(join(found.directory, '.runtime/health-admin-key'), 'utf8')).trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error('HEALTH_UNAVAILABLE');
    const response = await fetch('http://127.0.0.1:3460/api/health/setup', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(['unlock','connect','reset','disconnect'].includes(input.action) ? 330000 : 35000),
      headers: {'Content-Type':'application/json', Authorization:`Bearer ${token}`}, body: JSON.stringify(input),
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({}));
      const known = ['HEALTH_RECONNECT_REQUIRED','HEALTH_CALLBACK_UNAVAILABLE','HEALTH_RATE_LIMITED','HEALTH_NETWORK_UNAVAILABLE','HEALTH_KEY_UNAVAILABLE','HEALTH_CREDENTIALS_REQUIRED','HEALTH_STORAGE_UNAVAILABLE','HEALTH_REQUEST_FAILED'];
      throw new Error(known.includes(failure?.code) ? failure.code : 'HEALTH_UNAVAILABLE');
    }
    result = await response.json();
  }
  else if (action === 'stt-select') {
    const found = await discoverInstallation();
    if (!found.installed) throw new Error('INSTALL_FIRST');
    if (input.provider === 'microsoft') await saveSTTMicrosoftEndpoint(join(found.directory, '.runtime'), input.endpoint);
    await saveSTTSelection(join(found.directory, '.runtime'), input.provider);
    result = await inspect();
  }
  else if (action === 'prepare') result = await prepare();
  else if (action === 'save-tunnel') result = await saveTunnel();
  else if (action === 'resume') {
    const found = await discoverInstallation();
    if (!found.installed) throw new Error('INSTALL_FIRST');
    await resumeServices(found.directory);
    result = await waitForRelay(inspect);
  } else if (action === 'activate') {
    const found = await setupStage('discover', async () => {
      const installation = await discoverInstallation();
      if (!installation.installed) throw new Error('INSTALL_FIRST');
      return installation;
    });
    activationDirectory = found.directory;
    let menuApp;
    result = await activateRelay({
      install: () => runSetupInstall(() => run(process.execPath, [join(payload, 'scripts/setup.mjs'), 'install', '--voice-only', '--directory', found.directory], { cwd: found.directory, timeout: 120000 })),
      'app-install': async () => { menuApp = await installMenuApp(resolve(payload, '../../..')); },
      'app-register': () => registerMenuApp(menuApp),
      'runtime-prepare': () => prepareUpdate(found.directory, {bootstrap:true}),
      'runtime-finish': () => finishUpdate(found.directory),
      health: () => waitForRelay(inspect),
    });
    await clearSetupFailure(found.directory);
  } else if (action === 'migrate-notifications') {
    const found = await discoverInstallation();
    if (!found.installed) throw new Error('INSTALL_FIRST');
    await retireLegacyNotifications(found.directory);
    result = await inspect();
  } else if (action === 'pause' || action === 'shutdown') {
    const found = await discoverInstallation();
    if (found.installed) await suspendServices(found.directory, {reason:action === 'shutdown' ? 'quit' : 'pause'});
    result = action === 'shutdown' ? { quitReady: true } : await inspect();
  } else if (action === 'uninstall-plan') {
    const found = await discoverInstallation();
    const plan = await uninstallPlan(found.directory, appBundle);
    result = { uninstallPlan: { token: plan.token, removes: plan.removes, dataDirectory: plan.runtime, retainsSource: plan.retainsSource, managed: plan.managed } };
  } else if (action === 'uninstall') {
    const found = await discoverInstallation();
    if (input.deleteData !== 'true') throw new Error('INVALID_UNINSTALL_OPTION');
    result = await uninstallApp(found.directory, appBundle, {token:input.token,deleteData:input.deleteData === 'true'});
  } else if (action === 'revoke-pairings') {
    const found = await discoverInstallation();
    if (!found.installed) throw new Error('INSTALLATION_REQUIRED');
    const removal = await removeEvenPairings(found.directory);
    const state = await inspect();
    const pairingRemoval = removal.pairingRemoval === 'failed' ? 'failed'
      : !state.evenPairingKnown ? 'unverified'
      : state.evenPairingCount || state.evenInvitationCount ? 'changed' : 'removed';
    result = { ...state, pairingRemoval, pairingCleanupComplete: removal.pairingCleanupComplete };
  } else if (action === 'pair') {
    const state = await inspect();
    if (state.step !== 'pair') throw new Error('RELAY_NOT_READY');
    await run(process.execPath, [join(payload, 'scripts/beta-pair.mjs')], { cwd: state.directory });
    const code = await readFile(join(state.directory, '.runtime/beta-pairing.txt'), 'utf8');
    const invitation = JSON.parse(code);
    result = { ...state, pairingCode: code, expiresAt: invitation.expiresAt };
  } else throw new Error('UNKNOWN_ACTION');
  emit({ kind: 'result', ...result });
} catch (error) {
  if (action === 'activate') {
    const failure = setupFailure(error, 'discover');
    const diagnosticSaved = activationDirectory ? await saveSetupFailure(activationDirectory, failure) : false;
    emit({ kind: 'error', code: failure.code, failure, diagnosticSaved }); process.exitCode = 1;
  } else {
    const safe = typeof error.message === 'string' && /^[A-Z_]{3,60}$/.test(error.message) ? error.message : 'SETUP_FAILED';
    if (error === discoveryTimeout) {
      // Normal Node shutdown waits for blocked filesystem workers. Terminate
      // only this read-only helper after its error reaches the GUI.
      emit({kind:'error', code:safe}, () => process.kill(process.pid, 'SIGTERM'));
    } else {
      emit({ kind: 'error', code: safe }); process.exitCode = 1;
    }
  }
}
