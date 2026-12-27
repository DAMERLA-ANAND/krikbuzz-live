# Krikbuzz Live — End-to-End Product and Engineering Design

**Status:** implementation blueprint  
**Product:** mobile-first live cricket match centre, reliable for the demo and designed to scale beyond it  
**Primary match:** persistent, always-live `demo` match  
**Design principle:** every displayed score, prediction result, AI answer, and replay is derived from authoritative persisted match events.

## 1. Goals and acceptance contract

Build an engaging match-day experience that accepts users, streams authoritative ball events, recovers missed events after disconnects, supports scored predictions and moderated chat, and uses AI only where its output can be bounded and checked. Ship a compelling offline and wicket-notification experience as the principal bonus features.

The following HTTP and WebSocket contracts are compatibility requirements, not implementation suggestions:

| Route | Contract and success |
|---|---|
| `GET /api/health` | `200 {"status":"ok"}`; include readiness checks on a separate diagnostics route. |
| `POST /api/auth/signup` | JSON `{email,password,name}`; `201 {token,user}`; validated email and password; new account receives `fan` role. |
| `POST /api/auth/login` | JSON `{email,password}`; `200 {token,user}`; generic failure response for unknown account or wrong password. |
| `GET /api/matches` | Public list with match state, teams, innings, live score, overs, and run rate. |
| `GET /api/matches/:id/balls?since=<seq>` | `200 {"balls":[...]}` containing persisted, strictly ascending sequence numbers greater than `since`. |
| `WS /ws?matchId=<id>&since=<seq>` | Deliver each missed ball in ascending order before any newer live ball; each ball message has `type:"ball"` and integer `seq`. |
| `POST /api/matches/:id/predictions` | Bearer auth; JSON `{innings,over,bucket}`; bucket exactly `0-5`, `6-10`, or `11+`; one prediction per user/match/innings/over. |
| `GET /api/matches/:id/leaderboard` | Ranked points derived from completed-over predictions; deterministic tie-breaking. |
| `POST /api/matches/:id/chat` | Bearer auth; JSON `{text}`; persist and broadcast accepted message; 422 on moderation rejection; 429 on rate limit. |
| `POST /api/matches/:id/ask` | JSON `{question}`; return `200 {"answer":"..."}` and only assert facts available in this match's data. |
| `POST /api/matches/:id/simulate` | Admin bearer token required; validate ball input and publish through the same transactional event path as the simulator. |

Errors use `{ "error": "Short user-readable message", "code": "STABLE_CODE" }`. All routes validate inputs and enforce maximum body and string sizes. Unknown matches return 404; unauthorized and forbidden requests return 401 and 403 respectively.

## 2. Proposed architecture

### 2.1 Logical services

1. **Responsive web client / PWA:** React and TypeScript, accessible match centre, secure session handling, prediction/chat forms, live data store, service worker, offline scorecard, and notification opt-in.
2. **HTTP API:** Node.js, TypeScript and Express or Fastify. Stateless authenticated routes implement the contract and call domain services; route handlers do not independently calculate score.
3. **Realtime gateway:** native WebSocket or `ws`, authenticated where a user-only event requires it. Match room subscription, ordered replay, heartbeats, event acknowledgements, backpressure controls, and safe reconnect.
4. **PostgreSQL:** authoritative persistent store for identity, match configuration, innings, ball events, prediction entries, score settlements, chat, and notification subscriptions.
5. **Redis:** cross-instance Pub/Sub for match events, shared rate-limit counters, optional short-lived presence and session state. PostgreSQL remains source of truth; Redis loss must not lose accepted balls.
6. **Workers:** ball simulator and outbox/event publisher; AI commentary; chat moderation; prediction settlement; push delivery; innings summary. Each job is idempotent and retried with a dead-letter path.
7. **AI provider adapter:** one configurable supported model provider for constrained commentary, moderation, question-answer generation, and optional explainable match insights. A deterministic provider-free mode supports local development; neither mode blocks the authoritative feed.
8. **Sports-data provider adapter:** an optional authorized third-party or rights-holder feed for real matches. Normalize provider events into the internal delivery model, preserve provider event IDs and raw provenance, and publish through the same transactional sequence/outbox/WebSocket path as demo deliveries.
9. **Highlights catalog adapter:** optional YouTube Data API search of authorized broadcaster or league channels. Return links/embeds and provider metadata only; do not download, copy, edit, or rehost protected match video. Treat search results as discoverable content, never as a complete or dependable ball-by-ball feed.

### 2.2 Event path

The simulator generates a validated delivery → the match service obtains the match/innings lock → one database transaction allocates the next per-match sequence, inserts the immutable ball, updates the materialized score and an outbox event → transaction commits → the outbox publisher publishes to Redis and local gateway subscribers → each gateway pushes the event to every connection subscribed to that match. The client verifies the sequence, applies it once, updates scorecard/feed, saves its cursor, and acknowledges its highest contiguous sequence.

The feed must not wait for the LLM, a push provider, or chat. Queue consumers process the committed ball asynchronously. Commentary arriving later is a separate `commentary` event keyed to its ball sequence. The client may display a deterministic delivery summary immediately and replace it with safe generated copy after validation.

## 3. Authoritative cricket model

### 3.1 Delivery semantics

Store one immutable row for **each delivery**, including wides and no-balls. Fields include `match_id`, `seq`, `innings_id`, `over_number` (zero based), `delivery_number` (presentation order), `bat_runs`, `extras_total`, typed extras, `total_runs`, `is_legal`, `is_wicket`, dismissal type, dismissed batter ID when known, striker/non-striker/bowler IDs where known, source, timestamp, and optional structured metadata. Use integers for runs and a unique `(match_id, seq)` constraint.

Overs and run rate use legal balls: `completed overs = floor(legal balls / 6)`, `display overs = floor(legal balls / 6) + remainder / 6`, and `run rate = innings runs / (legal balls / 6)` when legal balls are greater than zero. Wides and no-balls count toward score and delivery sequence but do not advance legal-ball count. Byes and leg-byes generally advance legal-ball count unless their delivery is also a no-ball or wide. Wicket and team totals follow explicit typed delivery rules. Do not infer legality from a generic extras amount.

All scoreboard representations come from one tested score reducer. `innings.runs`, `innings.wickets`, legal-ball count, batting/bowling figures, and over summaries are either transactionally maintained projections or rebuilt from the immutable event log. Compare projection output with a replayed reducer in diagnostic jobs. A correction is a compensating, auditable event, not a silent rewrite.

### 3.2 Sequence and ordering

Use a transactionally allocated per-match integer sequence; gaps are permitted only if documented and never silently reordered. Each committed ball has one immutable sequence. Concurrent simulator/admin writes acquire a match-scoped database lock and allocate `next_seq` atomically. The Redis publisher reads a transactional outbox ordered by sequence. Gateways ignore duplicate event IDs but never suppress an event with a missing earlier sequence.

### 3.3 Recommended tables

| Table | Key fields and constraints |
|---|---|
| `users` | UUID, normalized unique email, display name, password hash, role, created/updated timestamps, disabled timestamp. Never return the password hash. |
| `matches` | Text/UUID id, title, team IDs, status, current innings, scheduled metadata, next sequence, created/updated timestamps. Seed id `demo` idempotently. |
| `teams`, `players` | Stable team/player IDs and display names; link players to teams and roles. Necessary for real top-scorer answers. |
| `innings` | Match, innings number, batting/bowling team, status, target, runs/wickets, legal balls, lifecycle timestamps. Unique `(match_id, innings_number)`. |
| `balls` | Fields in §3.1; immutable and unique `(match_id, seq)`. Index `(match_id, innings_id, seq)`, `(match_id, innings_id, over_number)`. |
| `outbox_events` | UUID, aggregate/match id, sequence, type, JSON payload, created/published timestamps, retry count. Unique event ID. |
| `predictions` | UUID, match/innings/over, user, bucket, submitted time, points and settlement time. Unique `(user_id, innings_id, over_number)`. |
| `chat_messages` | UUID, match, user, sanitized display snapshot, text, moderation outcome/provider/version, created time. |
| `push_subscriptions` | User/device subscription, endpoint and encrypted keys, timestamps, unique endpoint; revocation state. |
| `ai_outputs` | Source ball/question/job, model/provider, prompt version, structured answer, status, created time; retention and privacy limits. |

Use migrations, constraints, parameterized queries, transaction boundaries, and indexes from the initial persisted build. Deploy with PostgreSQL in production. SQLite WAL remains an optional single-process local profile and is not presented as multi-instance production storage.

## 4. Realtime and reliable reconnect

### 4.1 Join protocol

WebSocket URL supports the required `matchId` and `since` parameters. Validate the match, numeric nonnegative cursor and optional bearer-auth mechanism during upgrade. For each connection, use a **per-match serialized subscription operation**: register the socket as a pending subscriber before reading the replay boundary; buffer events received after registration; read durable events `seq > since` in ascending order; send replay; discard buffered duplicates at or below the last replayed sequence; send remaining buffered events ascending; mark the socket live. This prevents the replay/subscription race in which a just-committed ball falls between the database read and subscriber registration. Alternatively expose a single gateway-controlled atomic watermark protocol with equivalent guarantees.

Client persists the highest contiguous applied `seq`, not merely the largest observed. If it receives `seq > expected`, it requests missing rows through the HTTP replay endpoint while buffering newer WebSocket messages, then resumes in order. If it sees duplicates, it ignores them. If history has been compacted, respond with an explicit resync-required message and provide a fresh score snapshot plus cursor.

### 4.2 Fanout and operational limits

Publish every committed ball within one second under target conditions. Add WebSocket heartbeat/pong, idle timeout, connection caps, message-size limit, authenticated origins, proxy upgrade support, bounded per-socket send queues, slow-client eviction, and reconnect jitter. Track publish-to-client latency, queue depth, active sockets, missed-sequence recovery, disconnects, and replay length. Test at least 50 simultaneous clients and report p50/p95/p99 and loss/replay results.

Two or more API/gateway instances subscribe to Redis channels partitioned by match or event type; Redis pub/sub is transport, while PostgreSQL plus the outbox is durable. On Redis outage, durable outbox retries and database replay restore delivery. For 100,000 fans, first expected limits are connection/file descriptors, gateway memory, and per-ball broadcast egress; then broker fanout and database/outbox throughput. Scale horizontally by match-room distribution, isolate read/write workloads, batch projection work without delaying publication, and serve static assets from a CDN. Measure before adding more infrastructure.

## 5. Simulator and demo lifecycle

The always-on `demo` simulator starts exactly once per environment via a scheduler/lease or dedicated worker (never one interval per API replica). It creates one realistic sequence at least every three seconds while the match is active, forever, across overs and innings. Keep one deterministic seed mode for reproducible tests and a realistic weighted random mode for normal demos. Generate legal and illegal deliveries, extras, wickets, changing batters/strike, over transitions, innings transitions, and target completion using cricket rules. Use a database lease with expiry and fencing token to prevent two leaders simulating the same match after failover.

Admin manual simulation uses the same domain validation, transaction, sequence allocator and outbox as automatic simulation. Every public signup creates a fan. A trusted server operator grants admin by account UUID with the local role command. Changing a role revokes all sessions for that account. Each protected request checks the role in the database.

### 5.1 Real match provider and highlights integration

The demo simulator runs independently alongside any licensed provider. Build a provider-neutral `MatchFeedAdapter` interface (`discoverMatches`, `getMatchSnapshot`, `subscribeOrPollEvents`, `normalizeEvent`, `health`) with implementations selected by environment. A production provider needs explicit coverage for the target competitions, live ball-by-ball access, latency, correction/rollback semantics, attribution, caching, redistribution, user-display rights, pricing, uptime, rate limits, and nonproduction test data. Do not scrape consumer sites or infer legal availability from a public webpage.

Ingestion is idempotent by `(provider, provider_match_id, provider_event_id)`, validates and normalizes provider facts, records provenance and observation time, and detects event revisions. A deduplication/correction policy must avoid double counting and preserve an audit trail. Build a match mapping and provider health state; surface stale-data age and last successful update in the UI. If the provider fails, show a clearly stale last known score and health state. Do not silently mix simulated and real deliveries in the same real innings. The authorized feed—not a search snippet—drives the real score, commentary grounding, predictions, and match answers.

Google's YouTube Data API `search.list` supports searching videos and filtering broadcast events by `eventType=live|upcoming|completed`; it costs 100 quota units per search call. Use it as a low-frequency discovery mechanism limited to configured official channels and relevant match keywords, then de-duplicate and confirm candidate channel, title, match, and publication/live status. Show YouTube's permitted player/embed and metadata according to current API and content-owner terms. Search can return an official live broadcast or a later highlight that the rights holder has published, but it does not provide a guaranteed, complete, low-latency cricket ball-by-ball feed or guarantee that match clips exist. Obtain rights-holder content permission and the proper video distribution rights before presenting match video. If the user means numeric live match highlights/events, use the authorized sports-data feed's boundary/wicket/milestone events. If they mean playable video clips, use rights-cleared official videos discovered through YouTube or an authorized video partner.

The highlight rail is a separate optional event-driven surface: (a) curated official highlights/videos matched by competition, teams and match ID; (b) factual text cards generated from verified boundaries, wickets, partnerships and milestones; and (c) optional licensed clips from a rights-enabled provider. An AI-generated text recap is not a substitute for licensed video. Each highlight card indicates source and event time; never fabricate a clip or pretend a general search result is official.

## 6. Authentication and security

Use Argon2id (or appropriately costed bcrypt where compatibility requires it) for password hashing, generic login errors, input validation, unique normalized email, and a token policy with expiration and key rotation. Keep bearer tokens out of URL/query strings and logs; prefer short-lived access token in memory plus secure, HTTP-only, same-site refresh cookie, CSRF protections where cookies are used, and revocation on logout. The simple contract may accept an Authorization bearer token. Use separate development and deployment secrets; startup should fail on known default production secrets.

Enforce `fan` versus `admin` authorization in API and simulation services on every request. Apply rate limits to auth, Ask, simulation, and chat. Limit JSON sizes; escape rendered text; validate origin and CORS; add security headers; prevent SQL injection with parameters; redact credentials and tokens from structured logs. Minimize personal data, delete/export accounts where supported, and state retention policies for chat and AI inputs.

## 7. Predictions and scoring

Accept integer `innings >= 1`, `over >= 0`, and exactly one allowed bucket. A prediction is open only before **any delivery** has been committed for the target innings/over and before the innings is closed. Enforce with a transaction and the unique database constraint; return 409 on duplicate or locked prediction. The UI displays the actual next open over and closes voting immediately on first delivery, including wides and no-balls.

After the sixth **legal** delivery completes an over, settle every unsettled prediction in one idempotent database transaction: exact bucket = 10 points; adjacent bucket = 3; otherwise = 0. The bucket order is `0-5`, `6-10`, `11+`; `11+` is adjacent to `6-10`, but not to `0-5`. Persist the result and settlement event exactly once. On innings end, settle any explicitly eligible completed/abandoned-over policy consistently; document the policy. Return per-user aggregate points, prediction count, and stable tie-breakers. Leaderboard updates publish after settlement. Prevent one participant's retries or simultaneous requests from creating two predictions.

## 8. Chat and AI moderation

Require authenticated fans for writes. Enforce five accepted attempts per user per rolling ten-second window across gateway instances using an atomic Redis counter/script, with a local fallback marked non-distributed. Use one shared policy for normalization and moderation; retain the original safe display text, do not render HTML, and cap text length. Run moderation before persistence and fanout; rejected abusive content returns HTTP 422 and is not displayed. Record the moderation decision and policy/model version without retaining unnecessary private model traces. On model timeout or outage, apply a conservative configurable fallback and clearly meter degraded moderation; do not silently treat moderation failure as successful approval. Avoid overblocking ordinary cricket discussion; validate with abuse and false-positive fixtures. Broadcast accepted persisted message to all room members and provide recent messages on reconnect.

## 9. Grounded AI features

### 9.1 Commentary for every ball

An asynchronous consumer receives committed ball facts and a structured data payload containing only relevant delivery data plus explicitly calculated score context. Request one short line in a constrained schema. Never block sequence allocation, score projection, event publication or WebSocket send on inference. Add a unique job key per match/sequence and idempotent output storage. Set provider timeout and retry limits; on failure, display deterministic fact-only commentary, not an invented model response. Validate numbers and player names against supplied match data; reject invalid claims. Stream the ball first and commentary update later, or include an immediate deterministic sentence and safely replace it.

### 9.2 Ask the match

Use a **data-first tool pipeline**, not free-form LLM recall. Parse supported intents into read-only, parameterized database queries: current score, wickets, overs, run rate, batter/bowler figures, top scorer, recent delivery, and prediction standings where appropriate. Provide the model only the resulting data and explicit question, and require cited fields/ball sequences in a constrained output. Validate every numeric/name claim against returned rows; if the intent cannot be resolved or the data lacks a player attribution, return a clear refusal such as “Player-level scores aren’t available in the recorded match data.” Never fabricate an answer, match event, or stat. Limit prompt size and strip irrelevant personal information. Deterministic templates can answer known intents without an LLM and are the safe fallback.

### 9.3 Provider and privacy

Configure provider/model by environment. No API keys in client code. Document spend limits, data-processing policy, timeouts and fallback. The local fixture mode works without network credentials and labels deterministic output accurately. AI answers use the selected match only; enforce match scoping in every query to prevent cross-match leakage.

### 9.4 Additional AI features

- **AI over recap:** after a completed over, turn verified delivery events into a short, attributed recap; show source over and sequence range and fall back to deterministic text.
- **Explainable win outlook:** calculate probability from an explicitly versioned model and actual match state; disclose that it is an estimate, include key features and uncertainty, and avoid betting advice or presenting it as fact.
- **Personalized match briefing:** opt-in generated summary of significant verified events since the user's last visit, with each claim traceable to delivery IDs; no unnecessary chat/person data in prompts.
- **Voice match assistant:** speech-to-text on user request, visible editable transcript and typed fallback; invoke the same grounded Ask tools and read only validated answers using user-triggered speech synthesis.

Never let generative AI originate the authoritative ball, score, prediction settlement, official highlight source, or player identity.

## 10. Mobile product and accessibility

One-screen live hierarchy: connection/live state, teams and score, legal overs/run rate, last ball, ordered feed, next-over prediction, compact leaderboard, moderated chat, and Ask the Match. Include skeleton/loading, no balls, disconnected/reconnecting, stale-offline, empty leaderboard, locked prediction, already-predicted, sign-in required, AI unavailable, chat blocked/rate-limited, and recoverable API error states. Keep score readable at 320px, support landscape and zoom, and do not depend on color alone for wickets or connection state.

Use semantic landmarks/headings, form labels, keyboard-operable controls, focus states, dialog focus trap and return, accessible status live regions with restrained announcements, meaningful accessible button names, sufficient contrast, reduced motion, and non-blocking screen reader updates. Sanitize all user and model content. Test with keyboard-only use, screen reader, narrow viewport and slow/offline network.

### Offline PWA and bonus

Cache versioned static app assets and the last verified scorecard snapshot; never cache authenticated API responses or private chat in the public service-worker cache. While offline, show the timestamp and sequence of the saved score, keep safe read-only scorecard/feed context available, queue only harmless UI state, and explain which actions require reconnection. On reconnect, fetch since the highest contiguous saved sequence and reconcile before declaring live.

### Wicket push notifications and bonus

Offer explicit permission and persist push subscription securely. A committed wicket writes a deduplicated notification job through the outbox. The worker delivers Web Push with a unique `(match_id, seq, subscription_id)` idempotency key; failures retry within limits and expired subscriptions are removed. Never delay score delivery for a push provider. Let users disable notifications; test with provider stubs and a real HTTPS-capable local/deployed environment.

### Voice Ask the Match and bonus

Provide an explicit, keyboard-accessible microphone action using supported browser speech recognition, visible transcript, edit-before-submit and typed fallback. Read the validated text answer using supported speech synthesis only after user action. Handle denied permission, unsupported browser, noisy input and empty transcript; provide a mute/stop control. Voice does not bypass the same grounded answer pipeline.

## 11. Additional features to strengthen the submission

These features build demonstrable product value and make the walkthrough stronger without weakening score correctness:

1. **Scorecard with batter/bowler figures:** once player attribution exists, calculate runs, balls, boundaries, strike rate, bowling overs/maidens/runs/wickets/economy, partnerships, extras and fall of wickets from deliveries.
2. **Live win-probability and over projection:** clearly labeled illustrative model based on match state, with inputs and uncertainty; never call a prediction a fact. Disable or label if data is insufficient.
3. **Shareable ball cards:** create an accessible, privacy-safe link/card for a ball by sequence; receiver loads from persisted event data.
4. **Personal prediction history and streaks:** show settled picks, per-over explanation, correct/adjacent counts, and streak; derive from settled database records.
5. **Match timeline and key-moment filters:** filter boundaries, wickets, milestones and over summaries without losing sequence ordering.
6. **Installable PWA and voice Q&A:** offline score snapshot, push notifications for wickets, and hands-free Ask the Match with accessible typed alternatives.
7. **Live operations health panel for admins:** simulator heartbeat, last committed sequence, queue lag, fan count, provider health and replay lag, with sensitive operational endpoints admin-only.
8. **Authorized live cricket feed:** ingest separately identified real matches alongside the permanent demo simulator.
9. **Verified highlights rail:** show verified boundary/wicket text moments and rights-holder YouTube video links/embeds; video availability and rights are explicit, so a missing or unlicensed clip is never synthesized.
10. **AI over stories:** generate a concise, data-checked narrative of turning points and let users ask follow-ups against the same source events.

These are product enhancements, not replacements for the required core or a guarantee of evaluator points.

## 12. API and event detail

### Authentication and account

Signup body requires `email`, `password`, `name`; allow 8+ characters and documented stronger production policy; return safe user `{id,email,name,role}`. Signup cannot request admin. Login returns same user shape and token. All mutation routes that need identity require `Authorization: Bearer <token>`.

### Ball event example

```json
{
  "type": "ball",
  "seq": 184,
  "matchId": "demo",
  "innings": 1,
  "over": 12,
  "ball": 3,
  "runs": 4,
  "extras": {"total": 0, "byes": 0, "legByes": 0, "wides": 0, "noBalls": 0, "penalty": 0},
  "legal": true,
  "wicket": false,
  "score": {"runs": 91, "wickets": 2, "legalBalls": 75, "overs": "12.3", "runRate": 7.28},
  "createdAt": "2026-01-01T12:00:00.000Z"
}
```

The example distinguishes ball `runs` from extras. Contract tests should establish precisely whether any legacy consumer expects `runs` as batter runs or total delivery runs. Add a stable schema version if fields evolve. Chat messages and leaderboard changes use `{type:"chat",message}` and `{type:"leaderboard",leaderboard}` events. Commentary updates use `{type:"commentary",seq,text}`.

### Ask response

Preserve required `{ "answer": "..." }`; optional additive fields include `grounded: true`, `sourceSeqs: [184]`, and `reason: "unsupported_intent"`. Never include unvalidated generated assertions.

## 13. Failure and edge-case behavior

- Duplicate simulator input with the same idempotency key returns the existing committed result and does not double-score.
- Database commit failure produces no broadcast; outbox publication resumes after commit and retry.
- Duplicate or out-of-order Redis messages are deduplicated by event ID/sequence and repaired from durable history.
- A ball committed during replay is delivered from either replay or the join buffer, once, in sequence.
- WebSocket overload closes the slow connection with a retryable code; reconnect repairs through `since`.
- Prediction requests at the same moment as the first ball serialize on the innings/over transaction; exactly one consistent winner (open accepted before-start, or 409 locked after-start).
- Settlement and leaderboard updates are idempotent under retries.
- Model timeout, invalid JSON, unsupported intent, contradictory answer, provider outage and safety rejection all have useful deterministic fallback/error behavior.
- Missing player identity is disclosed; no top-scorer claim is generated from team/over proxy data.
- Chat rejects abusive text before broadcast and does not expose internal moderation prompt/provider errors.
- Offline UI labels stale data, preserves sequence, and reconciles before showing a fresh live indicator.
- A stopped or partitioned simulator has a visible heartbeat/health state and resumes with no sequence reset.

## 14. Verification plan and release gates

Do not call the build complete until the following pass in clean, repeatable environments. Keep API contract tests runnable without a real LLM, push subscription or external network; use provider and Redis test doubles where needed. Also maintain a staging integration run with real WebSockets.

### Required automated test groups

1. **Contract:** every listed endpoint, status, payload, validation error, missing match, role rejection, and bearer-token behavior.
2. **Authentication and roles:** signup/login/hash, duplicate email, invalid password, fan denied simulation, admin permitted simulation, token expiry, privilege changes and secret configuration.
3. **Scoring:** exhaustive delivery table for legal balls, wides, no-balls, byes/leg-byes, penalties, wickets, over rollover, innings totals, all-out/target completion, run rate at zero balls, and replay/projection equivalence.
4. **Realtime:** ordered replay after `since`, sequence integer and strictly increasing, replay/live join race, duplicate broker event, parallel connections, reconnect after offline gap, heartbeat and slow client. Run 50 concurrent clients and assert every committed event reaches all healthy clients within one second under the agreed test load.
5. **Predictions:** each bucket boundary (5/6, 10/11), exact/adjacent/nonadjacent scores, one-per-over constraint, concurrent duplicates, lock on first legal or illegal delivery, settlement idempotency, leaderboard ordering.
6. **Chat:** moderation accepted/rejected fixtures (422), rate-limit boundaries and distributed counters (429), persistence, escaping, broadcast, replay/history, length and empty validation.
7. **AI:** grounded supported answers, missing batter refusal, prompt injection, cross-match isolation, number/name validator, provider timeout and malformed output fallback, one commentary job per ball with no feed blocking.
8. **PWA and accessibility:** offline cold and warm load, stale-score timestamp, reconnect gap repair, keyboard/dialog behavior, screen reader labels/live-region volume, 320px viewport, reduced motion and contrast.
9. **Push/voice:** notification permission off/on, delivery idempotency and expiry cleanup; voice unsupported, permission denied, transcript editing and typed fallback.
10. **Resilience/security:** simulator single leader/failover, database/outbox recovery, Redis reconnect, secret validation, rate-limit and request-size protections, XSS injection in chat/model output, dependency audit.

### Release gates

- Reproducible install, migrations, seed, start and shutdown in README.
- No default production secret; production startup warns/fails on unsafe configuration.
- Required contract suite green; no skipped core acceptance tests.
- 50-client latency test passes the one-second requirement with measured evidence.
- One multi-instance Redis fanout/reconnect scenario passes.
- All core UX states are exercised on mobile and accessible keyboard flow.
- AI failure cannot delay balls; answer grounding fixtures all pass.
- Wicket notification is demonstrated through an explicit opted-in test subscription; offline and voice paths are demonstrated or recorded as clear environment constraints.
- Explain what breaks at 100,000 connected fans using observed load-test metrics, not guesses alone.

## 15. Implementation sequence

1. **Foundation:** TypeScript app structure, validated configuration, migrations, health/readiness, match seed, CI-ready commands.
2. **Scoring domain:** typed delivery model, score reducer, legal-ball semantics, innings lifecycle, deterministic fixtures and reducer tests.
3. **Auth/API:** signup/login, user roles, all required API contracts, input validation, error format, idempotency.
4. **Durable live stream:** transactional sequence plus outbox, replay endpoint, race-safe WebSocket join, 50-client measurement.
5. **Simulator and scorecard:** one leased infinite demo simulator, realistic strike/over/innings flow, responsive live UI and reconnection states.
6. **Predictions:** transactional lock, settlement job, leaderboard and live refresh.
7. **Chat:** distributed rolling rate limit, moderation adapter, 422 safety policy, chat replay and realtime fanout.
8. **Grounded AI:** asynchronous ball commentary, constrained answer query tools, source validation, deterministic fallback and provider metrics.
9. **Bonus features:** offline PWA with score snapshot; opt-in wicket push; voice Ask; shareable ball cards and match timeline.
10. **Real-feed/highlights:** verify a provider's competition rights and test environment; implement the ingestion adapter and provenance; configure official video channels; test stale-feed, corrected-event and missing-video states.
11. **Hardening/release:** security review, migrations and backup/restore, multi-instance Redis test, accessibility check, load test, walkthrough and operational documentation.

## 16. Walkthrough answers

**How does a reconnecting fan catch up?** The app persists its highest contiguous per-match sequence. On reconnect, the WebSocket registers as pending and buffers new events, loads durable deliveries after the cursor in order, drains any newer buffered events, then enters live mode. The client detects gaps, requests replay, deduplicates and applies only contiguous sequences. The durable PostgreSQL log and transactional outbox repair transient Redis or gateway failures.

**How do you stop AI inventing stats?** Statistics are queried from the selected match's persisted deliveries and tested score reducer. The model gets only those results, returns a constrained response, and every name/number is validated against the query result. Missing player attribution or unsupported questions produce a clear refusal. AI is asynchronous for commentary, so provider failure cannot slow the live ball.

**What breaks first at 100,000 fans?** Validate with measured load tests. Likely early pressure points are socket count and egress per gateway, followed by broker fanout, outbox consumption and hot-match event reads. Scale room delivery horizontally, shard gateway subscriptions by match, batch or coalesce nonessential updates while preserving every delivery, tune file descriptors and backpressure, and isolate read/write database capacity. Keep immutable history in PostgreSQL and size Redis to event fanout, never use volatile Pub/Sub as the only record.

## 17. Scope and points integrity

The evaluation table totals the stated 100 core points, with up to 30 bonus points. This design targets every core category and adds multiple bonus candidates: offline PWA scorecard, wicket pushes and voice Ask. It does not claim a score: evaluators award points after verifying a running implementation. External LLM and push providers require valid configuration, and multi-instance/load-test results require an actual deployment or reproducible local test environment.

## 18. Required hybrid mode: simulator plus real cricket

The simulator is a permanent product capability and a mandatory deliverable, not a placeholder to remove after real data arrives. Run it for the persistent match with id `demo`, at least one delivery every three seconds while active, looping forever across overs and innings. Keep it running when a real-data provider is configured. It provides a no-credentials demo, predictable feature testing, an offline provider fallback, and the evaluator's required always-live match.

Real data appears as distinct provider-backed matches with stable match IDs and visible `LIVE DATA` source badges. The demo has a visible `SIMULATED DEMO` badge. Never mix simulated balls into a provider-backed match or claim simulated statistics as real. Keep their database rows, sequence cursors, scorecards, predictions, AI context, provider freshness and health separate. A provider outage marks the affected real match stale with its last update time; it does not pause the simulator or silently substitute synthetic balls.

Both event sources call one validated delivery-ingestion interface, but use independent source ownership, idempotency keys and match identity. The provider adapter validates licensing and competition coverage, records provider event IDs/provenance and observation time, normalizes deliveries, deduplicates updates, and audits corrections. The simulator uses a single fenced worker lease so two instances cannot generate duplicate balls. Both sources feed the same transactionally sequenced persistent log, score reducer, outbox, WebSocket fanout, and replay contract. The demo simulator remains the source for automatic demo balls; `POST /api/matches/demo/simulate` remains admin-only.

## 19. AI prediction insights and conversational fan support

### AI-assisted over prediction

Fans always choose and submit one of the required `0-5`, `6-10`, or `11+` buckets. Optionally show an AI insight card beside that independent fan decision: estimated probability for all three buckets, a short explanation tied to recorded evidence, model/version, the match and innings it used, and data freshness. The estimate uses a versioned calibrated model and only the selected match's eligible context. If the model or data is not adequate, state that plainly and show no fabricated certainty. Never auto-submit or change the user's pick. Existing server-side deterministic locks, one-pick uniqueness, exact/adjacent scoring and leaderboard remain authoritative and work when AI is unavailable.

### AI and fan chat

Keep fan-to-fan chat distinct from an explicitly labeled AI match assistant. Fan messages are rate-limited across instances and moderated before persistence and broadcast; abusive submissions return HTTP 422. The assistant answers using read-only tools scoped to the selected match and verified stored data, shares its source sequence or data timestamp where possible, and refuses unsupported or missing player statistics. It cannot pose as a fan, invent scores, enter predictions, or contaminate fan chat with generated messages. Apply separate assistant rate limits and show safe fallback behavior on provider timeout. Real-match questions never fall back to demo data; demo questions never silently incorporate real-match facts.

### AI commentary and insights

Generate one concise, fact-checked commentary line asynchronously for each persisted delivery. AI over recaps and personalized briefings can summarize only verified highlights. Every generated claim must be checked against that match's stored ball events; template-based factual wording remains the provider-independent fallback. A model failure cannot delay, suppress, reorder, or mutate the live score stream.

## 20. Provider credentials and activation checklist

Keep AI provider keys, sports-data keys, YouTube API keys, and push secrets on the server in environment variables or a managed secret store; never place them in frontend code, screenshots, Git, or chat. Include variable names, but no real credentials, in `.env.example`; ignore `.env` in version control. Before connecting a real score provider, obtain its name, official documentation, competition coverage, sample fixture/ball payload, update latency, correction semantics, pricing, rate limits, and explicit redistribution rights. A YouTube API key enables eligible video discovery, not real-time cricket ball-by-ball scoring or permission to show protected match clips. Configure a provider-free local AI mode and keep `demo` operational regardless of credential availability.

## 21. External provider decisions and keys

Keep `OPENAI_MODEL`, `OPENAI_API_KEY`, sports-feed credentials, YouTube API credentials, and push secrets server-side in environment variables or a managed secret store. Add `.env.example` with names and safe placeholders; exclude `.env` from Git; redact credentials in errors/logs. Set per-provider timeouts, quotas, retry ceilings, observability and a selectable local stub. No secret is needed in browser code or chat.

OpenAI is the selected provider. The server uses the Moderations endpoint for fan chat and the Responses endpoint for a structured match query. Local mode is explicit when no key is present. A configured but unavailable moderator returns 503 without publishing the message. See [the implementation guide](README.md#fan-chat-and-openai) for details. Before selecting real cricket ingestion, confirm competition coverage, latency, licensing/redistribution rights, rate limit, pricing and sample payload. A standard Google API key for YouTube video search supports discovery; it is not a substitute credential or entitlement for live cricket scoring or copyrighted highlights. The YouTube API search filter includes live broadcast discovery but consumes quota (currently documented as 100 units per `search.list` request); cache discovery results, restrict to authorized official channels and avoid searching every viewer's refresh. See [YouTube Data API: Search: list](https://developers.google.com/youtube/v3/docs/search/list) and [Sportradar Cricket API overview](https://developer.sportradar.com/cricket/reference/cricket-overview) for examples of the distinct video-discovery and live-data-feed categories.
