# Worldwide weather context

This document describes weather context in Mac 0.4.34 and Even 0.3.57 source.
See [#300](https://github.com/YusukeIt0/dot-link/issues/300) for acceptance and
delivery records. Source integration, Mac release and Even Hub availability are
separate states; check the release feed and Even Hub for the versions available
to you. Actual service, existing-Dot and device evidence is recorded separately
from offline tests.

The development version adds nearby precipitation estimates derived from NOAA
Enterprise Rain Rate. MET Norway remains the primary forecast. Existing grants
continue to cover MET. New users can accept both sources in Weather settings.
Someone already sharing MET can add NOAA once in the same settings. Reopening
the companion or restarting the relay keeps the owner's decision.

An explicit current- or specified-place weather read can start a bounded download
of one public global frame. NOAA's S3 bucket receives the Mac's IP address, an
app identifier and the frame request. The Mac rounds the selected point and
summarizes the grid locally. Automatic forecast attachment, location updates
and historical queries make no NOAA requests. A cold or busy read returns the
primary forecast promptly. A later ordinary weather read can use the verified
local result. The existing tool arguments work with a single satellite frame.
The optional `nearby_precipitation` argument can request a comparison or omit
satellite evidence. The original `weather_read_id` and `response_context` guard the
forecast and any returned satellite estimate again when Dot sends a reply. A Dot
using the original mapping must reconsider if that estimate changes or expires.
When the response used only the MET forecast, Dot can use the same read's
`forecast_only_response_context` with the existing response tool. Both mappings
retain owner and location checks and share one decision. There is no satellite-specific activity.

Weather history can retain a separately selected `satellite_precipitation`
field for already-authorized lookups. Source observation time, first Mac
retrieval and first eligible local summary for that place have different
meanings. A historical cutoff excludes later local knowledge. See the
[source measurements and reproducible frame check](evidence/noaa-err.md)
and the [integration and delivery record](https://github.com/YusukeIt0/dot-link/issues/357).

## Outcome and boundaries

Dot can use weather for a valid shared location or an explicitly requested place
in ordinary conversation. It decides whether a change merits speaking. Dot Link
acquires and describes evidence; it does not implement personal recommendations,
an AI, or a weather prediction engine. Geography downloads must not delay weather.
Weather, maps, movement, terrain and history are optional decision evidence, not
prerequisites for conversation. Missing consent/data or a failed source disables
only that evidence; Dot should continue with what is known and express uncertainty.
The existing feature paths must be checked for this boundary during integration.

## Provider comparison — November 10, 2026

The comparison includes keyless services, free registered tiers, regional public
services and membership-based offerings. Free data licensing is not the same as
free hosted API access. A free allowance inside a paid/metered subscription does
not satisfy the no-paid-API requirement. No accounts or subscriptions were created.

| Candidate | Relevant coverage/data | Cost, distribution and operational fit | Decision |
| --- | --- | --- | --- |
| [MET Norway](https://api.met.no/doc/FAQ) | Worldwide model forecasts, including the present time | No key or fee; commercial use permitted; CC BY attribution; identifiable client and cache discipline required | Preferred first adapter, subject to the nondelegable human agreement below |
| [Open-Meteo](https://open-meteo.com/en/terms) | Worldwide regional/global models; current and hourly fields | Keyless hosted free tier is noncommercial only: below 10,000/day, 5,000/hour, 600/minute. Code and data licenses do not remove that restriction. Self-hosting adds infrastructure and operations | Strong alternative for a deliberately noncommercial distribution; not a universal default for downstream OSS reuse |
| [Visual Crossing](https://www.visualcrossing.com/resources/documentation/weather-api/free-weather-api-no-key/) | Worldwide current conditions and forecasts; keyless access now documented | Free commercial use, variable IP-based fair use; attribution must accompany weather, not only a credits page. [Raw programmatic redistribution restrictions](https://www.visualcrossing.com/resources/documentation/can-i-cache-and-store-visual-crossing-weather-data/) need resolution for a contextual MCP endpoint | Do not assume permission for this data-delivery design; additional G2 attribution and license burden |
| [WeatherAPI.com](https://www.weatherapi.com/pricing) | Current conditions and three-day forecast in free tier | Free commercial tier, 100,000 calls/month, registration/key required. A shared secret cannot ship in public source or desktop binaries | Credible registered alternative; adds per-user setup or centrally operated infrastructure |
| [OpenWeather](https://openweathermap.org/price) | Free current weather and five-day/three-hour forecast, global | Registered key; 60 calls/minute and 1,000,000/month. One Call is a separate metered subscription and is excluded | Registered free endpoints remain an alternative; do not confuse their features with One Call |
| [Pirate Weather](https://pirateweather.net/) | Worldwide model-based current/hourly/daily weather with documented sources | 10,000 free calls/month, key required; [hosted terms](https://pirate-weather.apiable.io/terms) did not expose readable text in this review | Useful transparent alternative; unresolved hosted terms and key setup prevent choosing it now |
| [Tomorrow.io](https://support.tomorrow.io/hc/en-us/articles/20273728362644-Free-API-Plan-Rate-Limits) | Core temperature, humidity, wind, precipitation | Registered free limits: 500/day, 25/hour, 3/second. [Keyless access](https://support.tomorrow.io/hc/en-us/articles/31227543026708-How-to-Use-the-Tomorrow-io-API) is evaluation-only | Weak fit for distributed ongoing use without setup; no paid upgrade |
| [7Timer](https://www.7timer.info/doc.php?lang=en) | Global GFS-derived forecasts, categorical fields in several products | No key; documentation permits redistribution for noncommercial purposes; older documentation and coarse categories | No advantage over the shortlisted alternatives for this outcome |
| [NWS](https://www.weather.gov/documentation/services-web-api), [Bright Sky](https://brightsky.dev/) | Regional public-service/station-oriented data | Useful regional sources but not a single worldwide arbitrary-coordinate solution | Do not build a country-specific provider mosaic for this feature |
| [Apple WeatherKit](https://developer.apple.com/weatherkit/) | Current and forecast weather; native/REST interfaces | 500,000 calls/month included with paid developer membership; entitlement/account coupling | Excluded from the strictly free default; membership allowance is not unrestricted free API access |

No provider's current-condition label establishes a sensor reading at the person's
precise position. Actual latency and regional usefulness remain measurement questions.
The first adapter is chosen for an open redistribution license, no embedded secret,
documented versioned service and bounded operations, not a claim of superior accuracy.

## MET Norway constraints

The [November 5 terms](https://api.met.no/doc/TermsOfService) require a human with
authority to read, understand and accept them before service use. Implementation
and injected-response tests may proceed; live API measurements await that action.
The app's separate weather opt-in must identify `api.met.no`, coordinate/IP exposure
and this agreement. Existing location/mobility consent never enables weather.

Use an identifying app/version/repository User-Agent. Respect `Expires` and
`Last-Modified`/`If-Modified-Since`, bounded backoff, and product-specific repeat
intervals. Requests use at most four coordinate decimals. Service availability is
not guaranteed. Total application traffic above 20 requests/second requires a
provider agreement; a per-installation limit does not prove aggregate compliance.
Scaling beyond modest distributed use requires reassessment before broader rollout.

[Locationforecast](https://api.met.no/weatherapi/locationforecast/2.0/documentation)
is global, with hourly Nordic updates and six-hour updates elsewhere. Identical
queries must wait at least 30 minutes in the Nordic region or three hours elsewhere.
The initial adapter conservatively uses three hours everywhere and response expiry,
with jitter rather than synchronized clock-boundary polling.

The [data model](https://api.met.no/doc/locationforecast/datamodel) describes roughly
9 km global model resolution and 2.5 km Nordic/Arctic short-range models. Forecasts
are automated. Terrain and coastal effects can remain unresolved. Without supplied
altitude, the provider uses its own topography for temperature correction. Weather
does not wait for local terrain acquisition. The actual response's elevation and
time spacing remain evidence; inferred regional resolution is not measured accuracy.

Instantaneous temperature, humidity and wind and interval precipitation are distinct.
Preserve each precipitation interval rather than implying an instantaneous rainfall
measurement. The provider does not return a universal feels-like field; leave it
unavailable instead of introducing a local health/recommendation calculation.
See the [product FAQ](https://api.met.no/doc/locationforecast/FAQ).

Credit [MET Norway](https://api.met.no/doc/License), link CC BY 4.0, and identify
normalization/subsetting. The tool evidence retains source links. An accessible
sources/privacy page follows the existing application attribution pattern.

## Ownership and dependency order

1. **Acquisition child:** a narrow provider adapter and normalized evidence contract,
   bounded cache/transport, offline fixtures, permitted public-coordinate probe.
   No phone access, consent mutation, messages or autonomous decisions.
2. **Integration child:** independent weather opt-in/session lifecycle, current versus
   specified-place MCP requests, coalesced updates through the existing context
   path, localization and privacy/source documentation. It consumes acquisition
   without embedding provider-specific response paths in the location owner.

The acquisition and integration changes were reviewed and integrated through
child PRs before main integration. Runtime fixtures are not device acceptance.

## Evidence contract and failure behavior

Return source, attribution/license, requested versus provider query coordinates,
data kind, model update time, retrieval/check time, valid time and precipitation
intervals in UTC. Keep missing values null. Report stale/unavailable/partial
explicitly. A currently valid forecast is still a forecast, including when cached.
Do not fabricate exact observation quality, precipitation probability or feels-like
temperature from fields the provider did not supply.

Current-location access reuses the location owner's fresh context and revocation
checks. Explicit-place access requires weather consent but cannot impersonate a
current location or change the shared fix. Explicit places require coordinate
provenance from the conversation or a geographic reference.

For a question such as “What is the forecast today for the spot where we stopped
yesterday?”, Dot can select a phone observation from location history and use
its short-lived `point_ref` with `mode: observed_point`. The result reports the
original phone measurement time, accuracy and coordinates separately from the
MET model point and forecast valid times. Reading history alone does not contact
a provider. This explicit forecast requires both history and weather sharing for
the same owner. It sends the rounded point to MET and makes no NOAA request. It
leaves the stored phone observation under the original location history controls.

Weather adds value over Dot's existing search by joining authorized fresh position,
bounded reusable evidence and meaningful context changes in the same session.
It does not promise access to or replace Dot's provider-native weather tools.

Cancellation, timeout, malformed/oversized data, missing fields, model refresh,
rate limits, shutdown and consent revocation must fail without blocking conversation.
Cache storage is bounded and documented, with coarse query positions rather than
raw phone fixes. Retention and request-suppression metadata survive restarts so
relaunching does not repeatedly fetch the same forecast. No persistent movement
history is created by this component. Public records use fictional/public fixtures.

## Acceptance

Automated cases cover clock/interval semantics, global coordinates and dateline,
missing data, no current-time coverage, stale/future update times, cache expiry and
conditional responses, provider errors, bounded resources, late completion and
revocation. Integration tests cover both location modes, off/disconnected/stale
location, independent consent, restart and coalesced changes after a silent decision.

Live public-fixture measurements span Asia, Europe, Africa, North/South America,
Oceania and mountain/polar locations. They establish reachability and response
semantics, not global accuracy. Then refresh the registered app and verify the
existing Dot actually sees and uses the new definitions. Prepare one ordinary-use
device session for current weather, another place, stopped sharing and optional G2
readability. Preserve source/build identity and separate observed and unknown results.

### Acquisition recovery policy

The conservative three-hour identical-query minimum also applies after failure
or cancellation: the current product FAQ does not grant an exception for failed
requests. This can delay first-use recovery after a transient network failure;
Dot should continue without weather and may use its other authorized sources.
Do not silently shorten that interval on an assumption about provider terms.

Transient local-cache read failures can retry on the next query. Invalid regular
cache files are atomically replaced with an empty cache and a persisted 24-hour
global recovery interval, rather than permanently disabling weather or immediately
repeating unknown requests. No corrupt coordinate copy is retained. Permission,
symlink and other I/O errors remain unavailable until the underlying condition is
fixed; they do not trigger network traffic.

## Integration behavior

`WeatherContext` owns consent, owner/epoch validation and acquisition lifecycle;
`LocationContext` remains the owner of fresh positions, events and responses.
The weather reader accepts a current fix, a specified place with provenance or
a selected past phone observation through its respective mode. The device
HTTP gateway forwards the authenticated subject to `/api/weather`; MCP cannot
change consent. Consent storage failure disables only weather at startup.

The sharing controls include autonomous context reception. Users do not separately
configure event subscriptions or ask Dot to enable proactive weather. The normal
Mac setup message prepares both input and location reception. For an existing
input-only connection, `SharingActivation` sends an explicitly identified owner
sharing-control request through that verified input subscription. The pending
input tool includes it in the legacy `utterances` envelope with explicit
`source: owner_sharing_control` provenance and text identifying the app action.
Existing handlers that process only that list can therefore see the action without
account-specific instruction changes. Control acknowledgements never create a
G2 message or history entry, and succeed only after actual registration. ChatGPT must create its
own `location.updated` subscription; the relay never fabricates one or copies a
callback to a different event. No control request enters G2 conversation history.
Requests are invalidated by stop, expired consent, owner revocation or shutdown;
delivery has at most three attempts with a persistent identity and retry budget.
An explicit `events/unsubscribe` stops activation for that sharing session, including
across relay restart. It is not treated as subscription expiry or transport failure;
a new sharing session or an explicit subscription can resume reception.
Actual `locationSubscribed` state remains the readiness signal. An accepted
webhook alone is not successful activation. Existing weather consent remains
independent, so preparing context reception does not authorize provider queries.

Automatic checks run every 30 seconds only while consent, fresh location and the
existing location subscription allow them. Same-cell checks are at most once per
minute; the acquisition cache enforces much longer external-request limits.
Time advances select the appropriate forecast sample and future intervals. Current
sample values (including temperature/humidity), model updates and status changes
produce new decision contexts. Retrieval/check timestamps alone do not. Identical
weather survives same-cell phone updates. A one-hour shift updates the readable
valid times silently only if the same edition has identical values and interval
coverage at every lead time across the entire 36-hour outlook. Even a dry
forecast with hourly variation in temperature or wind still triggers reevaluation.
Moving to another cell removes old
weather immediately. Late requests recheck the original lease, owner, consent and
cell, with the existing 100-metre movement guard too.

Weather revisions share the location event's 30-second minimum, pending coalescing
and retry behavior. A silent outcome does not suppress a later weather revision.
Weather revocation invalidates weather-bearing response contexts; ordinary fresh
location responses remain available. Concurrent readers of the same cell share
acquisition and each rechecks access. Different-cell concurrent work receives the
service's bounded busy/unavailable evidence rather than creating a queue; tools
instruct Dot to continue, not poll. Revoking the source of a shared request can
cancel both readers; neither may return an unchecked result.

Integration fixtures are not evidence of live MET reachability, existing-Dot tool
adoption or G2 display. Those remain the bounded acceptance sequence above, after
human terms acceptance and applicable deployment/consent authorization.
