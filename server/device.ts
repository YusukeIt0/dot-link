import { createServer, type IncomingMessage } from 'node:http';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { resolve, sep, extname } from 'node:path';
import { STTError } from './stt.ts';
import { PHOTO_REQUEST_BYTES } from '../src/photo-attachments.ts';
import { readSTTProvider, STT_PROVIDERS, type STTProvider } from '../src/stt-providers.ts';
import { authorized } from './http.ts';
import { LatencyLog, traceId } from './latency.ts';
import { PairingAuthority } from './pairing-authority.ts';
import type { UpdateActivity } from './update-activity.ts';
import { appOrigin } from '../src/relay-origin.ts';
import { acceptsTerminalSendFailure, CHAT_HANDOFF_MEDIA_TYPE, CONVERSATION_HISTORY_ACCEPT, CONVERSATION_HISTORY_MEDIA_TYPE, requestedRoutingVersion, TERMINAL_SEND_FAILURE_MEDIA_TYPE } from '../src/relay-connection.ts';
import { chooseLanguage, message, type Language } from '../src/i18n.ts';
import { RUNTIME_RECOVERY_PROTOCOL, RUNTIME_SUPERSEDED, runtimeRecoveryRequest } from '../src/runtime-recovery.ts';

async function boundedBody(request: IncomingMessage, maximum: number): Promise<Buffer> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum) throw new Error('Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function companionMessage(entry: unknown, locale: Language, chatHandoff: boolean, supportsHistory: boolean): unknown {
  if (entry && typeof entry === 'object' && !supportsHistory && ('delete_ref' in entry || 'historical_only' in entry)) {
    const {delete_ref: _ref, historical_only: historicalOnly, ...message} = entry as Record<string, unknown>;
    // Earlier companions gate alerts on an active location UUID. Preserve a
    // browsable reply while muting automatic delivery on those companions.
    entry = historicalOnly === true ? {...message, location_sharing_id: 'dotlink:historical'} : message;
  }
  if (chatHandoff) return entry;
  if (!entry || typeof entry !== 'object' || !('status' in entry) || entry.status !== 'chat_handoff' ||
      'kind' in entry || 'reply' in entry || !('text' in entry) || typeof entry.text !== 'string') return entry;
  // Even 0.4.2 ends its wait only for a reply or expired photos. Its sole
  // per-row mute checks for an active location session. A non-UUID can never
  // match one. This view of the question is never stored or sent to Dot.
  return {...entry, reply: message('even.continue_in_dot_chat', locale), location_sharing_id: 'dotlink:owner-chat'};
}

export function deviceServer(options: { token: string; origin: string; directory: string;
  transcribe: (wav: Buffer, signal?: AbortSignal) => Promise<string>; bridgeURL?: string; latency?: LatencyLog; deviceName?: string;
  clientVersion?: string; pairing?: PairingAuthority; appOrigins?: string[]; updateActivity?: UpdateActivity;
  sttProvider?: () => Promise<STTProvider> }) {
  const origin = new URL(options.origin);
  if (origin.origin !== options.origin || options.token.length < 32) throw new Error('Invalid device configuration');
  const root = resolve(options.directory);
  const bridgeURL = options.bridgeURL ?? 'http://127.0.0.1:3460';
  const appOrigins = new Set((options.appOrigins ?? []).map(appOrigin));
  // Failed pair/resume attempts share one process budget, but a presented
  // 256-bit capability is validated before that budget can reject it, so
  // unrelated peers cannot lock out a legitimate pairing or recovery. Valid
  // capabilities are bounded separately, per capability, to keep the previous
  // rate limit for a misbehaving client that holds real credentials.
  let pairingWindow = Date.now(); let pairingFailures = 0;
  const pairingSuccesses = new Map<string, number>();
  let revokeWindow = Date.now(); let revokeAttempts = 0;
  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
    const json = (status: number, data: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(data));
    };
    const requestOrigin = request.headers.origin;
    const crossOrigin = requestOrigin !== undefined && requestOrigin !== origin.origin;
    const path = request.url ?? '/';
    // Pair and recovery bootstrap only their own POST routes; no data access.
    // All data routes retain exact-origin checks and session authentication.
    const pairingBootstrap = requestOrigin !== undefined && path === '/api/pair' &&
      ['OPTIONS', 'POST'].includes(request.method ?? '') && !!options.pairing?.allowsPairingOrigin(requestOrigin);
    const resumeBootstrap = requestOrigin !== undefined && path === '/api/pair/resume' &&
      ['OPTIONS', 'POST'].includes(request.method ?? '') && !!options.pairing?.allowsResumeOrigin(requestOrigin);
    const revokeBootstrap = requestOrigin !== undefined && path === '/api/pair/revoke' &&
      ['OPTIONS', 'POST'].includes(request.method ?? '') && !!options.pairing?.allowsRevocationOrigin(requestOrigin);
    // A removed phone must be able to read the 401 on its next status poll.
    // CORS is not authorization: the exact origin/token check below still
    // guards all data, and other origins/routes retain the existing policy.
    const statusProbe = requestOrigin !== undefined && ['/api/status', '/api/updates'].includes(path) &&
      ['OPTIONS', 'GET'].includes(request.method ?? '') && !!options.pairing?.allowsResumeOrigin(requestOrigin);
    if (request.headers.host !== origin.host || (crossOrigin && !appOrigins.has(requestOrigin) && !options.pairing?.allowsOrigin(requestOrigin) && !pairingBootstrap && !resumeBootstrap && !revokeBootstrap && !statusProbe)) {
      json(403, { error: 'Origin rejected' }); return;
    }
    if (crossOrigin) {
      response.setHeader('Access-Control-Allow-Origin', requestOrigin);
      response.setHeader('Vary', 'Origin');
    }
    try {
      if (path.startsWith('/api/')) {
        const routes = ['/api/status', '/api/messages', '/api/updates', '/api/g2-availability', '/api/utterances', '/api/timings', '/api/transcribe', '/api/pair', '/api/pair/resume', '/api/pair/revoke', '/api/location/control', '/api/location/update', '/api/location/history', '/api/weather', '/api/health', '/api/switchbot', '/api/factor-history', '/api/place-associations', '/api/conversations/delete', '/api/home-designations/confirm'];
        if (request.method === 'OPTIONS' && crossOrigin) {
          const method = request.headers['access-control-request-method'];
          const headers = String(request.headers['access-control-request-headers'] ?? '').toLowerCase().split(',').map(item => item.trim()).filter(Boolean);
          if ((pairingBootstrap || resumeBootstrap) && (method !== 'POST' || headers.some(item => item !== 'content-type'))) {
            json(403, { error: 'Pairing preflight rejected' }); return;
          }
          if (revokeBootstrap && (method !== 'POST' || headers.some(item => !['authorization', 'content-type'].includes(item)))) {
            json(403, { error: 'Revocation preflight rejected' }); return;
          }
          const allowedHeaders = ['authorization', 'content-type', 'x-g2-trace-id', 'x-g2-revision', 'x-g2-notification-receipt'];
          // The first history-capable companion sends a longer Accept on these two requests.
          if ((path === '/api/updates' && method === 'GET') || (path === '/api/utterances' && method === 'POST')) {
            allowedHeaders.push('accept');
          }
          if (!routes.includes(path) || !['GET', 'POST'].includes(String(method)) || headers.some(item => !allowedHeaders.includes(item))) {
            json(403, { error: 'Preflight rejected' }); return;
          }
          response.setHeader('Access-Control-Allow-Methods', 'GET, POST');
          response.setHeader('Access-Control-Allow-Headers', allowedHeaders.join(', '));
          response.setHeader('Access-Control-Max-Age', '300');
          response.writeHead(204); response.end(); return;
        }
        if (['/api/pair', '/api/pair/resume'].includes(path) && request.method === 'POST' && options.pairing) {
          if (request.headers['content-type'] !== 'application/json' || requestOrigin === undefined) { json(415, { error: 'JSON and Origin required' }); return; }
          if (Date.now() - pairingWindow >= 60000) { pairingWindow = Date.now(); pairingFailures = 0; pairingSuccesses.clear(); }
          const limited = () => { response.setHeader('Retry-After', '60'); json(429, { error: 'Try again later' }); };
          // Over budget, only an envelope that can carry a capability is examined.
          const exhausted = pairingFailures >= 30;
          let value: any;
          try { value = JSON.parse((await boundedBody(request, 1024)).toString('utf8')); } catch (error) {
            pairingFailures++;
            if (exhausted) { limited(); return; }
            throw error;
          }
          const key = path === '/api/pair/resume' ? 'resumeToken' : 'code';
          const hasRuntime = key === 'resumeToken' && value && Object.hasOwn(value, 'runtime');
          const runtime = hasRuntime ? runtimeRecoveryRequest(value.runtime) : undefined;
          const validEnvelope = value && typeof value[key] === 'string' && Object.keys(value).length === (hasRuntime ? 2 : 1) && (!hasRuntime || runtime);
          // Retained old code must not exhaust the acquisition budget for the
          // new owner by repeatedly attempting unsupported legacy recovery.
          if (validEnvelope && key === 'resumeToken' && !runtime && options.pairing.managedRuntime(value[key])) {
            json(409, { code: RUNTIME_SUPERSEDED }); return;
          }
          // Responses for invalid input are unchanged: 400/401 within budget, 429 beyond it.
          const failed = (status: number, body: unknown) => {
            pairingFailures++;
            if (pairingFailures > 30) { limited(); return; }
            json(status, body);
          };
          if (!validEnvelope) { failed(400, { error: 'Invalid pairing request' }); return; }
          // Only capabilities that already validated are tracked, so the map
          // stays bounded by real invitations/recoveries and cannot be filled by guesses.
          const capability = createHash('sha256').update(`${key}:${value[key]}`).digest('hex');
          if ((pairingSuccesses.get(capability) ?? 0) >= 30) { limited(); return; }
          const accepted = () => pairingSuccesses.set(capability, (pairingSuccesses.get(capability) ?? 0) + 1);
          // A handler error (device limit, storage failure) still counts against this
          // capability, so retrying it is bounded like any other use.
          const attempt = <T>(run: () => T): T => { try { return run(); } catch (error) { accepted(); throw error; } };
          if (runtime) {
            const result = attempt(() => options.pairing!.recoverRuntime(value[key], requestOrigin, runtime));
            if (result.kind === 'invalid') { failed(401, { error: 'Pairing invitation invalid or expired' }); return; }
            accepted();
            if (result.kind === 'superseded') { json(409, { code: RUNTIME_SUPERSEDED }); return; }
            json(200, { protocol: RUNTIME_RECOVERY_PROTOCOL, generation: result.generation,
              ...(result.kind === 'resumed' ? result.credentials : {}) }); return;
          }
          const result = attempt(() => key === 'resumeToken' ? options.pairing!.resume(value.resumeToken, requestOrigin) : options.pairing!.exchange(value.code, requestOrigin));
          if (!result) { failed(401, { error: 'Pairing invitation invalid or expired' }); return; }
          accepted();
          json(200, result); return;
        }
        const credential = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1] ?? '';
        if (path === '/api/pair/revoke' && request.method === 'POST' && options.pairing && requestOrigin !== undefined) {
          if (options.updateActivity?.maintenance()) { json(503, { error: 'Update in progress' }); return; }
          const raw = (await boundedBody(request, 1024)).toString('utf8');
          if (raw && request.headers['content-type'] !== 'application/json') { json(415, { error: 'JSON required' }); return; }
          const value = raw ? JSON.parse(raw) : {};
          if (!value || typeof value !== 'object' || Array.isArray(value) ||
            Object.keys(value).some(key => key !== 'resumeToken') ||
            (Object.hasOwn(value, 'resumeToken') && (typeof value.resumeToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.resumeToken)))) {
            json(400, { error: 'Invalid revocation request' }); return;
          }
          if (value.resumeToken && !options.pairing.allowsResumeOrigin(requestOrigin)) { json(403, { error: 'Origin rejected' }); return; }
          if (!value.resumeToken && !credential) { json(401, { error: 'Revocation proof required' }); return; }
          // Reading a request body yields; maintenance may have started meanwhile.
          if (options.updateActivity?.maintenance()) { json(503, { error: 'Update in progress' }); return; }
          const finished = options.updateActivity?.begin();
          if (finished) response.once('close', finished);
          const subject = value.resumeToken ? options.pairing.revocationSubject(value.resumeToken, requestOrigin) : options.pairing.subject(credential, requestOrigin);
          // Unknown/no-proof requests and inactive receipts cannot consume the
          // shared mutation budget of a legitimate phone trying to disconnect.
          if (subject) {
            if (Date.now() - revokeWindow >= 60000) { revokeWindow = Date.now(); revokeAttempts = 0; }
            if (++revokeAttempts > 30) { response.setHeader('Retry-After', '60'); json(429, { error: 'Try again later' }); return; }
          }
          const removed = value.resumeToken ? options.pairing.revokeRecovery(value.resumeToken, requestOrigin) : options.pairing.revoke(credential, requestOrigin);
          if (!removed) {
            if (!value.resumeToken && options.pairing.revocationCredentialMissing(credential)) { json(401, { code: 'PAIRING_INACTIVE' }); return; }
            json(500, { error: 'Pairing removal could not be confirmed' }); return;
          }
          // Authority is already revoked; bridge cleanup cannot delay that boundary.
          if (subject) {
            try { await fetch(`${bridgeURL}/api/location/revoke`, { method: 'POST', redirect: 'error',
              headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json', 'X-G2-Location-Owner': subject },
              body: '{}', signal: AbortSignal.timeout(3000) }); } catch { /* The short location lease also fails closed. */ }
          }
          response.writeHead(204); response.end(); return;
        }
        const paired = () => requestOrigin !== undefined && !!options.pairing?.authorized(credential, requestOrigin);
        // The legacy local-device key is accepted only on its existing origin.
        // A beta session never receives the internal bridge/device master key.
        const legacy = !crossOrigin && authorized(request.headers.authorization, options.token);
        if (!legacy && !paired()) { json(401, { error: 'Pairing required' }); return; }
        if (path !== '/api/status') {
          if (options.updateActivity?.maintenance()) { json(503, { error: 'Update in progress' }); return; }
          const finished = options.updateActivity?.begin();
          if (finished) response.once('close', finished);
        }
        if (path === '/api/transcribe' && request.method === 'POST') {
          if (request.headers['content-type'] !== 'audio/wav') { json(415, { error: 'WAV required' }); return; }
          const rawTrace = request.headers['x-g2-trace-id'];
          const id = rawTrace === undefined ? undefined : traceId.parse(rawTrace);
          const wav = await boundedBody(request, 960044);
          if (!legacy && !paired()) { json(401, { error: 'Pairing required' }); return; }
          if (id) options.latency?.mark(id, 'asr_received');
          const cancelled = new AbortController();
          const cancel = () => cancelled.abort();
          response.once('close', cancel);
          try {
            const text = await options.transcribe(wav, cancelled.signal);
            if (!legacy && !paired()) { json(401, { error: 'Pairing required' }); return; }
            if (id) options.latency?.mark(id, 'asr_complete');
            json(200, { text }); return;
          } catch (error) {
            if (id) options.latency?.mark(id, 'asr_failed');
            if (error instanceof STTError && !response.destroyed) { json(422, {code: error.code}); return; }
            throw error;
          } finally { response.removeListener('close', cancel); }
        }
        const allowed = (request.method === 'GET' && ['/api/status', '/api/messages', '/api/updates', '/api/factor-history', '/api/place-associations'].includes(path)) ||
          (request.method === 'POST' && ['/api/g2-availability', '/api/utterances', '/api/timings', '/api/location/control', '/api/location/update', '/api/location/history', '/api/weather', '/api/health', '/api/switchbot', '/api/factor-history', '/api/place-associations', '/api/conversations/delete', '/api/home-designations/confirm'].includes(path));
        if (!allowed) { json(404, { error: 'Not found' }); return; }
        if (request.method === 'POST' && request.headers['content-type'] !== 'application/json') { json(415, { error: 'JSON required' }); return; }
        const body = request.method === 'POST' ? await boundedBody(request, path === '/api/utterances' ? PHOTO_REQUEST_BYTES : 32768) : undefined;
        if (!legacy && !paired()) { json(401, { error: 'Pairing required' }); return; }
        const controller = new AbortController();
        const disconnected = () => controller.abort();
        response.once('close', disconnected);
        try {
          const ownerRequired = path.startsWith('/api/location/') || ['/api/weather', '/api/health', '/api/switchbot', '/api/factor-history', '/api/place-associations', '/api/conversations/delete', '/api/home-designations/confirm'].includes(path);
          const runtimeRoute = ['/api/updates', '/api/messages', '/api/utterances', '/api/g2-availability', '/api/place-associations', '/api/conversations/delete', '/api/home-designations/confirm'].includes(path);
          const locationOwner = (ownerRequired || runtimeRoute || ['/api/status','/api/utterances','/api/messages'].includes(path)) ? (legacy ? createHash('sha256').update(options.token).digest('hex') : options.pairing?.subject(credential, requestOrigin!)) : undefined;
          const runtime = !legacy && runtimeRoute && locationOwner ? createHash('sha256').update(credential).digest('hex') : undefined;
          const companionVersion = runtime && path === '/api/updates' ? requestedRoutingVersion(request.headers.accept) : undefined;
          if (['/api/switchbot', '/api/place-associations', '/api/conversations/delete', '/api/home-designations/confirm'].includes(path) && legacy) { json(403, {error: 'Current pairing required'}); return; }
          if (path === '/api/g2-availability' && !runtime) { json(403, {error: 'Current pairing required'}); return; }
          if (ownerRequired && !locationOwner) { json(401, {error: 'Pairing required'}); return; }
          const result = await fetch(`${bridgeURL}${path}`, { method: request.method,
            headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json',
              ...(path === '/api/utterances' && acceptsTerminalSendFailure(request.headers.accept) ? {Accept: TERMINAL_SEND_FAILURE_MEDIA_TYPE} : {}),
              ...(locationOwner ? {'X-G2-Location-Owner': locationOwner} : {}),
              ...(runtime ? {'X-G2-Paired-Runtime': runtime} : {}),
              ...(companionVersion ? {'X-G2-Companion-Version': companionVersion} : {}),
              ...(runtime && path === '/api/updates' && typeof request.headers['x-g2-notification-receipt'] === 'string'
                ? {'X-G2-Notification-Receipt':request.headers['x-g2-notification-receipt']} : {}),
              ...(typeof request.headers['x-g2-revision'] === 'string' ? { 'X-G2-Revision': request.headers['x-g2-revision'] } : {}) },
            body: body?.toString('utf8'), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]), redirect: 'error' });
          if (response.destroyed) return;
          if (!legacy && !paired()) { json(401, { error: 'Pairing required' }); return; }
          if (result.status === 204) { response.writeHead(204); response.end(); return; }
          let data = await result.json();
          const formats = request.headers.accept?.split(',').map(value => value.trim());
          const supportsHistory = !legacy && formats?.some(value => value === CONVERSATION_HISTORY_ACCEPT || value === CONVERSATION_HISTORY_MEDIA_TYPE) === true;
          if (result.ok && ['/api/updates', '/api/messages', '/api/utterances'].includes(path)) {
            const locale = chooseLanguage(request.headers['accept-language']?.split(',')[0].split(';')[0].trim() ?? 'en');
            const represent = (entry: unknown) => companionMessage(entry, locale, formats?.includes(CHAT_HANDOFF_MEDIA_TYPE) === true, supportsHistory);
            if (path === '/api/updates' && Array.isArray(data?.messages))
              data.messages = data.messages.map(represent);
            else if (path === '/api/messages' && Array.isArray(data))
              data = data.map(represent);
            else if (path === '/api/utterances') data = represent(data);
          }
          if (result.ok && (path === '/api/status' || path === '/api/updates')) {
            const target = path === '/api/status' ? data : data.status;
            if (legacy) { delete target.placeAssociationProtocol; delete target.homeConversationProtocol; delete target.conversationDeleteProtocol; }
            if (options.deviceName) target.deviceName = options.deviceName;
            if (options.clientVersion) target.clientVersion = options.clientVersion;
            if (options.sttProvider) {
              // Read the choice only. Status/typed messages must never read keys or contact an STT service.
              let provider: STTProvider | null = null;
              try { const selected = await options.sttProvider(); if (readSTTProvider(selected)) provider = selected; } catch { /* Show unknown, never guess. */ }
              target.sttProvider = provider;
              target.sttModel = provider ? STT_PROVIDERS[provider].model : null;
            }
          }
          if (!legacy && !paired()) { json(401, { error: 'Pairing required' }); return; }
          json(result.status, data); return;
        } finally { response.off('close', disconnected); }
      }
      if (request.method !== 'GET') { json(405, { error: 'GET required' }); return; }
      const decoded = decodeURIComponent(path.split('?')[0]);
      const file = await realpath(resolve(root, '.' + (decoded === '/' ? '/index.html' : decoded)));
      if (!file.startsWith(await realpath(root) + sep)) { json(404, { error: 'Not found' }); return; }
      const type = ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' } as Record<string, string>)[extname(file)];
      if (!type) { json(404, { error: 'Not found' }); return; }
      const contents = await readFile(file);
      response.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` }); response.end(contents);
    } catch { if (!response.destroyed) json(400, { error: '処理できませんでした。接続または録音を確認してください。' }); }
  });
}
