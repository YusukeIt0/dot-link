# Even runtime ownership

The entry point coordinates the existing user experience. A module boundary should identify who owns a resource or state, not merely shorten a file. Keep application decisions together and avoid duplicating state between controllers.

| Owner | Responsibility | Does not decide |
| --- | --- | --- |
| `src/g2-availability.ts` | Reads the connected G2’s case position for the phone header and each Mac delivery check | Whether Dot initiates a message or which conversation receives it |
| `src/photo-attachments.ts` | SDK camera/library selection and bounded pixel re-encoding into one photo format | Draft UI, send policy or relay retention |
| `src/main.ts` | UI bindings, application startup/exit, execution of conversation decisions alongside input and standby | Transport queue internals or playback completion bookkeeping |
| `src/conversation-state.ts` | History, selection, unread replies, announcement bookkeeping, and pending display decisions | DOM, speech synthesis, timers, recording eligibility, or connection policy |
| `src/runtime-effects.ts` | Deferred speech, voice eligibility, standby protection and its waiting deadline | DOM/G2 presentation, transport or conversation selection |
| `src/disconnect-journal.ts` | Durable revocation-only intent, native journal read barrier and bounded retry | Active data sessions or recovery |
| `src/connection-transitions.ts` | Reset/retention policy for pairing, restoration and forgetting | Transport implementation, rendering or user preference changes |
| `src/relay-session.ts` | Active relay credentials, origin recovery, request cancellation, and connection generations | User-facing status, history selection, or whether to record |
| `src/speech-playback.ts` | Queued read-aloud speech, cancellation, completion recovery, and the quiet interval before voice input resumes | Which replies to announce or whether TTS is enabled |
| `src/g2-display.ts` | One serialized G2 text-write queue, stale frame suppression, sent-content caches, and display timing acknowledgements | Which message to show or when to enter standby |
| Existing `VoiceInput`, `DisplayStandby`, `LocationSharing`, `LiveUpdates`, and history modules | Their existing capture, standby, location, receive-loop, and reconciliation policies | Unrelated UI or transport state |

## Interaction and lifecycle

The paired Mac requests a fresh observation when a message is ready. An active iOS plugin can answer while another app is open. The Even Hub privacy questionnaire records this use under **Run background services**. The package uses the existing network permission. An open glasses system menu, a page unload or a lost connection prevents an outstanding check from asserting availability. Even requires an installed beta build for its five-minute locked-phone check. [Background lifecycle](https://hub.evenrealities.com/docs/build/background-lifecycle) · [Manifest permissions](https://hub.evenrealities.com/docs/ship/packaging#permissions-format) · [Submission and QA](https://hub.evenrealities.com/docs/ship/app-submission)

The companion reads the connected G2’s explicit `isInCase` from the native `getGlassesInfo` response, before SDK defaults are applied. The same observation drives the header and the answer to the Mac. Outside means **Wearing** and selects G2, even on a fresh launch or when the wear sensor reads false. Inside selects the existing Dot chat. Missing case information, disconnection, or a charging indication inconsistent with an outside reading leaves the state unknown. Device events trigger a fresh reading and an accessory cannot confirm delivery.

If a case insertion reported by the same G2 conflicts with an outside reading, the companion keeps the state unknown until the readings agree or the session ends. A fresh launch can use a consistent outside reading immediately.

During private testing on Even 0.4.6 Beta, the first launch after updating showed **Wearing** while the owner reported that the glasses were in the case. The header later showed **In case**. A reply sent then reached the existing Dot chat once. Opening the app again with the glasses still in the case showed **In case** on the first observed screen. The initial discrepancy had cleared before a reply was sent, so its effect on routing is unverified.

On Even 0.4.9 and Mac 0.5.13, the owner reported G2 left in its closed charging case while the header showed **Wearing**. A reply went to G2 on a fresh companion answer rather than a timeout. Neither a Dot Link restart nor an Even app restart changed the header. Opening the lid without removing the glasses changed it to **In case**. Since an outside result requires an explicit `isInCase: false`, the native response must have reported outside. Whether the host substitutes that value when it has no current reading is unknown. SDK 0.0.16 provides no reading timestamp or refresh request. [#486](https://github.com/YusukeIt0/dot-link/issues/486)

From Even 0.4.11 (validated as 0.4.10 Beta) and Mac 0.5.14, each delivery answer carries those native values as fixed codes when the Mac offers `signals: 1` in the challenge. Older Macs reject unknown answer fields, so the companion omits them there. The codes cover the read outcome, model, `connectType`, raw `isInCase`, `isCharging` and `isWearing` (true, false, absent or other), a battery range, the number of status events since the page opened, and times since the last event and since opening. Status event payloads pass through the SDK's false defaults, so only their count and timing are recorded. These values do not change the destination.

The Mac holds a pending reply for up to ten seconds across unknown readings, missed checks, and companion restarts. It asks the same pairing again when it reconnects. Each check expires within 2.5 seconds. A confirmed case position ends the wait. The deadline hands the answer to the original Dot conversation through its single-use receipt. A later connection cannot replay the answer to G2. Bridge storage and physical display are separate outcomes.

1. Input capture produces a clip; the application starts recognition and decides whether to send immediately or allow review.
2. Relay requests carry the active session credentials. A connection transition cancels ordinary requests and advances the session generation; callers also guard their UI updates with that generation.
3. Incoming snapshots are reconciled with history. `ConversationState` returns announcement and display decisions; the application executes speech, progress, rendering and standby effects.
4. Playback reports whether it blocks voice input. The application combines that with recording, connection, and pending-input state.
5. Display transport receives content from the application and serializes writes. Standby blanks and normal frames use the same queue.
6. Exit stops receiving, invalidates ordinary requests, stops playback/display work, and disposes capture. Location stop deliberately uses the captured destination and an independent deadline so it can finish after ordinary session cancellation.

`ConnectionTransitions` is the shared application reset boundary. `RelaySession.restart()` still owns cancellation and generation changes; callers and parsed API responses check that generation before changing application state. A phone page becoming hidden remains distinct from an explicit glasses-app exit.

## Updating the phone and Mac separately

With Even 0.5.1 Beta or later, the phone can update first and continue using Mac 0.5.19 (143). The Mac can also update first while the phone runs Even 0.4.17. In either order, the existing pairing supports sending a message, receiving its reply and reopening the conversation.

The originally shipped Even 0.5.0 Beta has a known exception. With Mac 0.5.19 (143) or 0.6.0 Beta (144), it can show the Mac as disconnected. Updating the phone to 0.5.1 Beta or updating the Mac to 0.6.0 Beta (145) restores the connection using the existing pairing.

The phone asks for optional history fields in its HTTP `Accept` header. An earlier Mac ignores the unfamiliar format and returns its ordinary conversation. A newer Mac serves the earlier phone’s format and keeps historical replies available for browsing.

The current phone uses `*/*;h=1` alongside the established handoff, submission or routing formats. The complete value fits within 128 bytes for every supported version, so it adds no CORS preflight header to an earlier Mac. The Mac also accepts the longer history format sent by the first 0.5.0 Beta. Only the updates GET and utterance POST need permission for its explicit `accept` preflight header. The existing pairing and origin checks still apply.

The HTTP suite runs this exchange with the current and preceding versions in both orders, and exercises the original 0.5.0 Beta headers. Its fixed release supplies both Mac 0.5.19 (143) and the unchanged Even 0.4.17 transport. When either product ships, update its baseline in `tests/even-update-order.integration.ts` to the commit for that release. Pin the Mac and Even revisions separately when their shipped code differs. Keep the incompatible Beta wire example while that installed version is supported.

## Coordinated state boundaries (#62)

The planned boundaries span three dependent children:

1. Conversation state (#63) owns durable history, selection, unread and announcement bookkeeping. `receive` returns announcement candidates and an initial waiting message; `flush` takes display eligibility, standby visibility and current location-announcement eligibility, then returns display/wake decisions. The entry point executes these decisions. Browser speech objects and UI callbacks do not enter this owner.
2. Connection transitions (#64) now implement the matrix below, while `RelaySession` retains transport lifetime ownership. Conversation reset clears all selection, unread, deferred restore/wake and announcement state, including an empty-history new connection.
3. Runtime effects (#65) synchronize deferred speech, input eligibility and standby protection through `updateRuntime` / `syncRuntimeEffects` at state transitions. `refreshStatus`, `display`, language repainting and the presentation timer only render. The effects owner independently schedules the remaining reply-wait protection deadline, including while offline; repainting cannot extend it. Synchronous playback/recorder callbacks are coalesced and state is reread before applying dependent policy.

Each child PR targets `refactor/even-state-coordination`; later children incorporate the integrated parent before implementation. Automated checks and review precede child integration. Integrated physical acceptance remains required before the parent can be proposed for main merge. For each device check, specify the exact build, starting state, numbered actions, expected outcome and requested observation; report device observations separately from simulated tests. Main merge and distribution remain separately authorized.

## Connection reset/retention matrix

| State | Pair attempt | Same-origin restore | Changed/missing restore or successful new pairing | Forget/rejection |
| --- | --- | --- | --- | --- |
| Ordinary requests / update loop / deferred speech | Cancel / restart generation | Cancel / restart generation | Already cancelled for pairing; cancel for restore | Cancel / restart generation |
| Credentials | Keep until success | Replace from saved credentials | Replace or clear | Clear; also clear legacy pairing |
| Busy / clip / transcription / audio trace | Pairing stays busy; idle recorder is a precondition | Clear transient interaction | Clear; successful pairing remains busy until initial snapshot | Clear |
| Conversation / unread / announcement / display selection | Keep until success | Keep until initial reconciliation | Clear all | Clear all |
| In-memory pending send ID/text | Keep until success | Keep | Clear | Clear |
| Persisted duplicate-protection digest | Keep | Reopen store for the same origin | Open store for the new origin; do not delete other stores | Keep persisted store; detach in-memory retry |
| Interaction/timing measurements | Keep | Keep; reset active phase | Clear | Clear |
| Subscription / host / provider status | Connection is marked connecting by caller | Clear until fresh snapshot | Clear until fresh snapshot | Clear |
| Unsent text / language / TTS / operation preferences | Keep | Keep | Keep | Keep |
| Location sharing | Existing owner continues enforcing origin-bound consent | Existing owner continues | Existing owner enforces saved origin; no consent expansion | Disable before credentials are removed |

Explicit disconnect stores a separate native/local revocation journal before reporting durability. The session stops synchronously, and a separate retry path sends only `/api/pair/revoke`, preferring recovery proof. Journal restore precedes active credential restore and blocks matching registrations even if ordinary native pairing was overwritten by an older runtime. Native read failure prevents restoration; native write failure is visible and cannot guarantee disconnect across a new origin. Pending entries survive explicit new pairing and are removed after acknowledgment or expiry. Retries run while the app is active and after reopening; exit/supersession cancels them without discarding proof.

Exit remains a terminal lifetime operation: it stops the session, receive loop, playback, display, capture and location owner without erasing saved pairing/preferences. It is not a reconnect reset. An ordinary offline poll does not discard an active recording.

API response parsing is guarded by the session generation after the body resolves. Pending-ID preparation assigns its result only after that check; send and pairing finalizers cannot release a newer operation's busy state. Transcription already checks both generation and its abort signal. Resetting interaction aborts that signal as well. These are bounded stale-result protections, not a claim that every external lifecycle race has been reproduced on hardware.

## Diagnosing a failure

| Symptom | First checks |
| --- | --- |
| Reply received but not visible | Snapshot reconciliation and selection in `conversation-state.ts`, then standby state, then the write queue/acknowledgements in `g2-display.ts` |
| Voice input remains blocked after read-aloud | `SpeechPlayback.blocksInput`, native synthesis speaking/pending flags, and its completion recovery/cooldown; then the application conditions in `syncVoiceContext()` |
| Old result appears after reconnection | `RelaySession.version`, request cancellation, and the caller's generation check before applying the result |
| Location sharing does not finish stopping | `LocationSharing` retry state and the independent stop request in `RelaySession.location()` |

Do not infer delivery, physical display, or microphone state from a connection indicator alone. Automated fixtures validate bounded behavior; the affected flows still need physical verification from the PR build.

## Verification

`tests/runtime-effects.test.ts` verifies state-policy decisions, synchronous callback reentry, deadline expiry and stop. Composed tests verify that repeated presentation/language refreshes do not flush speech or alter input/standby policy, and that offline wait protection expires even when rendering is disabled. `tests/connection-transitions.test.ts` verifies reset ordering and retention. Composed tests also hold a send response body across forget and check that stale results cannot restore history or release a newer busy operation. `tests/conversation-state.test.ts` covers restore, deferred display, late reply ordering, browsing/unread behavior, location eligibility and send/reply races. `tests/display-lifecycle.test.mjs` exercises the composed application with simulated SDK, network, storage, and time. `tests/runtime-ownership.test.mjs` exercises late callbacks, missing speech completion, queued/stale G2 writes, session replacement during recovery, and location stop during exit. Existing module and HTTP integration tests remain applicable.

Physical acceptance should cover hold/wake input, transcription/review/send, reply/history selection, read-aloud interruption and recovery, standby/tap/head-raise, reconnection, location stop, and explicit exit. Record the source commit and Beta package in the PR. Test completion is not merge or publication authorization.


## Investigating confirmed exit (#59)

The confirmed-exit issue was observed on both public 0.3.4 and refactor Beta 0.3.5. Injected system/abnormal exit events stop location sharing in the composed tests; this does not prove native event delivery. The cause remains under investigation.

For a bounded local trace, build with `npm run build -- --mode exit-check`, then run `node scripts/package-beta.mjs` from a clean commit. The receipt records `exitDiagnostics: true`. Ordinary and release builds disable the trace. Use the uploaded private build through the phone app's Developer Hub; local Prototype Mode may differ from the installed lifecycle.

In that build, **Connection details** shows the last 48 lifecycle and location-request labels, UTC times, and random per-launch tags. The panel also shows the numeric exit reason when the host supplies an integer from 0 to 255. The console receives the event labels without reason values. Only these allowlisted lifecycle fields are retained in localStorage and mirrored to Even app storage, because the local WebView origin changes on relaunch; no coordinates, payloads, pairing/session identifiers, audio, conversation, or automatic diagnostic uploads are included. The panel shows native save status. A failed/pending native save or immediate host teardown can lose the tail of a trace and must not be treated as proof that an event never arrived. Native app storage is shared; concurrent writers are not a guaranteed complete history. The trace can be overwritten after several minutes of updates, so inspect promptly.

### Comparing a case mismatch (#634)

Keep the glasses seated, note the lid state and observe the header before opening **Connection details**. In the exit-check build, opening this panel requests one independent native reading (`probe`). It never supplies the header or a delivery answer. Close and reopen the panel for another comparison. There is no periodic polling. The startup result and newest 16 other observations remain in the current view only. Read them before stopping the plugin.

- Compare the startup getter, any delivery getter, and the independent probe to the header. Each time is the phone observation time. The native reading has no measurement timestamp. A superseded getter cannot replace the header.
- Compare normalized SDK events (`sdk-g2` matches the last identified G2, `sdk-other` differs, `sdk-unmatched` lacks identity) to subsequent native getters (`event`). SDK defaults can turn missing flags into false. Repeated events can be coalesced. An event row shows the header before processing. A completed ordinary getter shows the resulting header.
- Record opening and closing the lid separately without lifting the glasses. Then compare actual removal, reinsertion, a fresh outside launch and a cased launch on the same pairing. An outside native answer while seated establishes a discrepancy at the host interface. A correct independent probe alongside an old header instead calls for checking the event and lifecycle sequence.
- Compare screen-on idle and lock/return. Check the lifecycle lines for hide, show, visible, overlay, exit, stop and replacement of the active view. After an actual exit, verify pairing and history on reopening. An absent tail cannot distinguish a host kill from loss of the last write.

### Checking an explicit stop

Check dialog cancellation first, then sharing OFF/ON followed by confirmed exit. Observe relay status while the app remains closed; reopening may legitimately resume the saved sharing preference. After that observation, reopen and inspect the trace: whether a confirmed-exit event reached the app, whether stop and revoke were attempted, and whether the same launch continued renewals. A successful request is transport evidence, not physical-device proof. Native-event absence or a second running instance must not be inferred solely from stale location timestamps.

Location sharing renews its relay lease only when it uploads a fresh measurement with a newer native timestamp. Empty heartbeats and repeated cached fixes cannot keep an exited native source sharing indefinitely even if its WebView timer survives. The existing relay lease expires 90 seconds after the last renewal. Saved consent and native acquisition remain active while the app runs, so a new measurement can resume sharing after temporary location loss. Explicit OFF/exit still attempts immediate revocation. This fallback does not identify a confirmed native exit while fresh native measurements continue; physical exit and cancellation checks remain required.

`src/main.ts` sequences the journal barrier before saved-credential restoration and owns explicit-pairing isolation and restore retries.

## Photo attachments

The composer owns an in-memory draft (up to four JPEG photos), with a generation guard for asynchronous system selection. Camera and album use the same preparation path. The composer compares prepared JPEG bodies to reject duplicate photos in the current draft; removing a photo allows it to be selected again. Photos do not change G2 controls, recording discard, pairing identity or existing text-only message shape. Photo selection never sends a message. Completed voice transcription follows the existing automatic-send checkbox: enabled sends the text and attached photos together; disabled leaves both in the draft.

Only the utterance POST route accepts the larger bounded JSON body. `server/photo-attachments.ts` validates the image envelope, canonical base64 and bounded JPEG frame headers. This is a header/size check, not a full decoder. `server/photo-store.ts` keeps photo bodies in owner-only local files keyed by content digest; ordinary conversation saves write only references. Files are committed before references and removed only after the conversation commit, preserving shared photos and retry safety. Startup migrates inline bodies and cleans interrupted-write orphans. Missing, damaged or newly unsupported photo bodies become expired messages while ordinary conversations remain available. `Bridge` persists the draft before webhook delivery, keeps image bodies out of ordinary histories, and exposes at most four images per pending MCP result with utterance IDs and ordinals. Replies release the bodies while retaining content digests for identical retries. The device status capability `photoAttachments: 1` prevents sending images to older relays. The existing authenticated transport and subscription remain the only connection path.

`PHOTO_RETENTION` in `server/photo-attachments.ts` is the single policy point for the 24-hour lifetime and 64 MiB pending-photo budget. Expiry runs on a scheduled deadline and before reads/submissions, and also on restart. It keeps the message/digests with an explicit expired marker. The MCP result marks missing photos so Dot cannot mistake them for available images. If a future release reduces the budget, oldest image bodies are expired on load instead of preventing the relay from starting.
