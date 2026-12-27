# Krikbuzz Live

## Vercel production

[Open the match centre](https://krikbuzz-live-red-ten.vercel.app) · [Health check](https://krikbuzz-live-red-ten.vercel.app/api/health)

Production uses a Vercel Node function and the Neon integration. The server reads DATABASE_URL and JWT_SECRET from production settings. Each instance replays the ordered Postgres log into a disposable in-memory SQLite database. An advisory transaction lock serializes writes across instances. The app sends predictions, chat and new deliveries after commit. Browsers reconnect when a function reaches its duration limit.

When no requests or sockets are active, Vercel can suspend execution. The simulator fills elapsed 2.5-second intervals on demand in batches of up to 500 deliveries. This demo design has growing storage and cold-start costs. Before extended use, implement log compaction, retention and bounded snapshots. Local development uses a separate SQLite file.

Deploy from the linked project root with `npx vercel deploy --prod`. Configure optional provider keys in Vercel project settings and redeploy. Never commit keys.

A mobile-first cricket match centre with an always-live demo game, a persistent sequenced ball feed, WebSocket replay, predictions, a leaderboard, fan chat, grounded match-data answers, and offline scorecard support.

## Run locally

Use Node.js 22.20 or newer for the startup flags. In the project directory run

```sh
npm install
npm start
```

Open [Krikbuzz Live](http://localhost:3000). SQLite creates `data/krikbuzz.sqlite` automatically. The `demo` simulator delivers a ball every 2.5 seconds by default. `GET /api/ready` reports database readiness and simulator configuration. `GET /api/health` returns `{ "status": "ok" }`.

Copy `.env.example` to `.env` for local overrides. Set `PORT` to change the listening port and `SIM_INTERVAL_MS` to a whole number from 1000 through 3000. Use `AUTO_SIMULATE=false` only for a deliberately paused development instance.

## Accounts and roles

Restart the server after upgrading and sign in again. Existing users, password hashes and roles remain in SQLite. The new session checks invalidate tokens issued by older builds. If you used the old `ADMIN_EMAIL` shortcut, review those admin accounts. That setting is ignored now.

Every signup creates a fan. To grant admin access, sign up, open the account menu, and expand **Account ID**. A server operator can run the following commands in the project directory, replacing `ACCOUNT_ID` with that user's UUID. Run only the command for the desired role.

```sh
npm run role -- ACCOUNT_ID admin
npm run role -- ACCOUNT_ID fan
```

The command uses the same `DATABASE_PATH` as the server. Start the upgraded server once to create the sessions table. A role change signs that account out on every device. Sign back in to use the new role. Only admins may post simulated deliveries.

### Sessions

- Signup accepts a display name of 1–50 characters, a normalized email and a password of at least 8 characters and at most 72 UTF-8 bytes. bcrypt runs in worker threads with a concurrency limit of four.
- Signup and login return `{token,user}`. Send `Authorization: Bearer <token>` for chat, predictions, manual simulation and `GET /api/auth/me`. Bearer tokens last up to 15 minutes. API-only clients sign in again after expiry. `POST /api/auth/logout` revokes the current session and returns 204.
- The browser sends `X-Krikbuzz-Client: web` on auth requests. It keeps the bearer in memory and uses a seven-day HttpOnly, SameSite=Strict cookie scoped to `/api/auth` for `POST /api/auth/refresh`. Refresh does not extend the original session lifetime. The cookie is Secure in production. The server stores its SHA-256 digest. Sign-out revokes the session server-side.
- Errors include `error` and `code`. Invalid sessions return 401 and insufficient permissions return 403. JSON request bodies are limited to 16 KB. Per-process sliding windows allow 24 signup/login attempts combined per IP per minute, 60 questions per IP per minute, and 120 simulation requests per admin per minute. Chat uses a separate SQLite window of 5 attempts per user per 10 seconds. A 429 includes `Retry-After` in seconds.

### Deployment settings

Set `NODE_ENV=production`, serve over HTTPS and supply a unique random `JWT_SECRET` with at least 32 characters. A blank development secret generates a temporary key at startup. Changing the signing key invalidates bearer tokens. Browser sessions can still refresh until revoked or expired.

Browser API and WebSocket requests must come from the same origin. Set `PUBLIC_ORIGIN` to the exact external origin, such as `https://cricket.example.com`, when the external and server origins differ. Set `TRUST_PROXY_HOPS` only for a known chain of trusted proxies that controls forwarded client IPs. The default is zero.

## API

`GET /api/health`; `GET /api/ready`; `POST /api/auth/signup` (`email`, `password`, `name`); `POST /api/auth/login`; `GET /api/matches`; `GET /api/matches/:id/balls?since=0`; `WS /ws?matchId=demo&since=0`; `POST /api/matches/:id/predictions` (`innings`, `over`, `bucket`); `GET /api/matches/:id/leaderboard`; `POST /api/matches/:id/chat` (`text`); `GET /api/matches/:id/chat`; `POST /api/matches/:id/ask` (`question`); and `POST /api/matches/:id/simulate` (admin bearer token; accepts legacy `runs`/`extras` or explicit `batRuns`, `extrasRuns`, `extraType`, `wicket`). Supported extra types are `none`, `wide`, `no_ball`, `bye`, `leg_bye`, and `penalty`; `wide` and `no_ball` are illegal deliveries, while byes, leg-byes and penalties do not by themselves consume a legal ball.

## Fan chat and OpenAI

Choose **Join match discussion** from a live scorecard, or use the match selector in Discussion. A room can be shared at `/#discussion/<fixture-id>`. The demo keeps its own room at `/#discussion`. The header shows the latest saved score, and chat updates immediately over WebSocket. Opening a discussion reads the saved fixture directory through `GET /api/discussions` without a cricket provider call.

Each fixture uses its own `/api/matches/:id/chat` history, sequence and WebSocket subscription. Rooms with existing messages remain available by direct link after the fixture leaves the list. Auth, moderation and the five-post rate limit apply across rooms. Scorecards, predictions and simulation endpoints keep their existing match checks.

Set `OPENAI_API_KEY` in the server's ignored `.env` or deployment secret store and restart with `npm start`. The default question classifier is [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna). Set `OPENAI_MODEL` to a model available to your project that supports Responses API structured output. `AI_TIMEOUT_MS` defaults to 5500. The `ai` field of `GET /api/ready` reports configuration only. A blank key enables labeled local mode, with a basic abuse filter and a smaller set of recognized questions.

### Public match room

- Send `{"text":"Great catch!"}` with a bearer token to `POST /api/matches/demo/chat`. The rolling 10-second window counts up to five valid attempts per account, including moderation rejections. HTTP 429 includes `Retry-After`. The window survives process restarts and applies to all processes sharing the same SQLite file.
- A local check rejects obvious abuse before any provider call. When configured, [OpenAI Moderations](https://developers.openai.com/api/docs/guides/moderation) checks message text and the public display name using `omni-moderation-latest`. Rejections return 422. Provider failure or an invalid response returns 503. Rejected content is neither saved in chat nor broadcast. Only the rate-limit slot is kept. Accepted rows record the moderation policy and model.
- A committed message emits `{type:"chat",message}`. Its per-match `message.seq` is independent of ball sequence numbers. Supply an optional `Idempotency-Key` for retries. Reusing a key for the same user, match and text returns the original message. Different text with the same key returns 409.
- `GET /api/matches/demo/chat` returns the latest 50 entries in ascending order. Pass `?before=51` to load earlier messages, or `?since=50` to recover subsequent messages. Continue from the last returned message sequence while `hasMore` is true. The browser merges history and live events by sequence and never caches chat in the service worker.

### Ask the match

Send `{"question":"How many runs in the last over?"}` to `POST /api/matches/demo/ask`. For a follow-up like “And now?”, include the previous response's `intent` as `previous`. Each question uses a fixed delivery cutoff captured before the model call. [OpenAI Structured Outputs](https://developers.openai.com/api/docs/guides/structured-outputs) selects an allowed statistic from the question and optional prior intent. The server queries only this match and formats the numbers. The reply includes `answer`, `grounded`, `asOfSeq` and `sourceSeqs`. When inference is unavailable the server tries the local classifier and labels the fallback. Unsupported questions receive a refusal.

The assistant keeps up to 20 turns in the current tab, separate from public chat. The server sends the question and prior intent to OpenAI when configured, with `store: false`. It does not store an assistant transcript in SQLite. Moderation, questions and editorial calls have independent concurrency limits and pause for 15 seconds after three consecutive failures.

## Over predictions

The API uses zero-based overs. The UI shows overs 1–20 and the batting team. Use the `nextPrediction` object from the match list or latest ball to send the exact innings and over. Before play the target is innings 1, over 0. The first delivery, including a wide or no-ball, locks its over and opens the following one. During the final over or after an innings ends, the next target is the opening over of the following innings.

| Endpoint under `/api/matches/:id` | Behavior |
| --- | --- |
| `POST /predictions` | Bearer required. Send `{"innings":1,"over":0,"bucket":"6-10"}` with the current target. Accepted picks return 201. Duplicate, locked and premature requests return 409. Invalid input returns 400. |
| `GET /predictions` | Bearer required. Returns only the caller's picks, current pick, rank, points, exact and adjacent counts, and current exact streak. For older rows, pass `nextCursor` as `?before=`. Each page contains up to 20 picks. |
| `GET /leaderboard` | Public top 50, sorted by points, exact picks, name and account ID in that order. Only settled entries count. Each fan can see their own rank even outside the top 50. |
| `GET /prediction-context` | Public target, match ID, score, latest delivery time and sequence, and the target innings' last five completed overs in chronological order. Demo responses include full-over bucket probabilities calculated from the simulator weights. |

An immediate SQLite transaction serializes the pick with the first delivery. A unique key enforces one pick per fan, match, innings and over. The sixth legal ball settles the over, including all extras. The three ranges are `0-5`, `6-10` and `11+`. The correct range earns 10 points, a neighboring range earns 3, and the opposite extreme earns 0. If an innings ends on its sixth legal ball in an over, that over scores normally. Unfinished or unplayed overs are void and do not break a streak. An exact streak counts successive exact results among that fan's settled picks.

The simulator keeps a cumulative leaderboard across its looping games. WebSocket `leaderboard` events are sent after commits. The client reloads its private history on reconnect. The first startup after upgrading rebuilds past over results from stored balls, preserves valid active and upcoming picks, and marks unsupported old advance picks void. Historical submissions without a known time or sequence keep those fields null.

## Delivery log and reconnect

The first startup after upgrading backfills each ball's score in a SQLite transaction. Stop any old server using the same database before restarting. Existing sequences and delivery facts stay in place. With older untyped data, an extra is treated as a no-ball to preserve the previous legal count.

Each new ball uses a SQLite immediate transaction. It reads the last sequence for the match, assigns the next integer, and stores the delivery and the score after that delivery. The sixth legal ball also settles over predictions in that transaction. Only committed events reach the WebSocket hub. The admin simulator accepts an optional `Idempotency-Key` header of up to 128 letters, digits, dots, underscores, hyphens or colons. A retry with the same normalized input returns the original ball with HTTP 200. Reusing the key for different input returns 409. Omit `innings` and `over` to follow the current position automatically. Supplying them makes them preconditions.

- `GET /api/matches/demo/balls?since=80` returns every ball from 81 through the last sequence at request time in one JSON object. The server streams the result in batches of 64.
- `/ws?matchId=demo&since=80` replays from 81. Each socket has a cursor and a target. While replay runs, new commits raise the target. Live delivery starts once the cursor reaches it. A missed broadcast is repaired from the log on the next check, every 400 ms. Slow clients can reconnect with their last applied sequence.
- The web app opts into extra control frames with `sync=1`. With no saved cursor, the server sends `start` and the latest 24 deliveries. On reconnect the browser requests every missed ball, ignores duplicates, and reconnects on gaps. It shows Live only after a matching `synced` frame. The newest 24 balls and their scores are cached together for offline viewing.
- A negative, fractional or malformed cursor is rejected. Unknown matches return 404. If a saved browser cursor exceeds the end of a replaced database, the server sends a fresh window. Ordinary WebSocket clients receive 409 for a cursor ahead of the log.

## Demo rules

An innings ends on 120 legal balls, ten wickets or a successful chase. The next ball starts the following innings. India bats in odd innings and Australia chases in even innings. Both the innings ID and match sequence continue across demo games to keep history and picks distinct. The API over index starts at zero. Wides and no-balls add runs without advancing the over. Byes and leg-byes on a legal delivery count toward the six legal balls. The feed reports batter `runs`, typed `extras` with `type` and `runs`, `totalRuns`, and a per-delivery `score`.

## Player figures and stories

Demo squads are fictional. Each delivery stores the batter, bowler and cumulative figures. "Who is the top scorer?" includes ties. Mid-innings upgrades with missing player history suppress incomplete rankings. On supported secure browsers, Dictate uses the browser speech service, which may process audio remotely. Review the text before pressing Ask.

The server commits each ball and broadcasts local commentary first. With a key, a background request lets OpenAI choose among factual one-line descriptions. It can also select up to three recorded highlights at innings end and choose an explanation for the over forecast. The server accepts only known choice IDs. A short innings with fewer than three deliveries shows every available delivery. Estimates model six legal balls including intervening extras and ignore early endings. They have no effect on scoring.

WebSocket events `commentary`, `summary` and `insight` carry the source sequence. GET `/api/matches/demo/stories` restores the latest summary, insight and up to 24 enhanced lines. Editorial work is best effort. If a request fails or the process stops before completion, local commentary remains. Running continuously with a key incurs ongoing inference costs even without viewers.

## Verification

- `npm test` runs rules, API, SQLite and WebSocket tests in isolated processes with temporary databases and assigned ports. It overrides the provider key and uses a local fixture for provider success, latency, malformed output and failure cases. Warnings during intentional failures are expected.
- `npm run test:browser` uses headless Chrome with a disposable profile. Set `CHROME_PATH` outside the default Windows installation. Checks include 360 and 1280 pixel widths, scorecard, predictions, signup, chat, Ask and reloading the score offline.
- The local load check measures the elapsed time from each server delivery timestamp to each of 50 client receipts over five balls. Repeat against a deployed instance for network and proxy latency. Real OpenAI responses and physical microphone recognition require separate verification.

## Optional real scores and alerts

Selected scorecards show the six most recent changed score snapshots. These are observations between checks, never inferred deliveries. For matches with `bbbEnabled`, Load deliveries requests `POST /api/live-scores/:match/balls` on demand. Only listed matches qualify. Each match has a shared 60-second delivery cache and a ten-minute backoff on missing or unrecognized data. The feed displays up to 24 recorded deliveries. The [provider documentation](https://cricketdata.org/how-to-use-fantasy-cricket-api.aspx) describes ball coverage as under development. The parser is fixture-tested and needs validation against a covered match.

The Live scores tab calculates run rate from legal balls and shows a straight-line first-innings projection after 12 legal balls for standard T20 and ODI lengths. Rain adjustments and revised targets are outside the estimate. Google links open a search for the fixture.

Enable YouTube Data API v3 and set YOUTUBE_API_KEY on the server. The Highlights tab queries GET `/api/highlights` for recent public highlight uploads from ICC, ECB and cricket.com.au. It refreshes every 15 minutes while visible. Results are cached per running instance. Clip availability depends on what these channels publish. Without a key, the official channel links still work.

Set `CRICKET_DATA_PROVIDER=cricapi` and `CRICKET_DATA_API_KEY` in the private .env and restart. Live scores opens the last saved snapshot through GET `/api/live-scores` and loads [CricAPI](https://cricketdata.org/) only if no snapshot exists. Select a match for the scorecard. Changing matches and returning to the tab use the same data. Refresh score or reload the live page to request a new snapshot through POST `/api/live-scores`. Vercel shares the result across instances via Postgres for at least one minute, or ten minutes after an empty result or failure. A refresh usually costs one provider call and can check up to four pages to locate active games. Check the displayed timestamp. Predictions, chat, commentary and Ask remain on demo.

Enable wicket alerts on localhost or HTTPS with browser permission. Only live deliveries received with the page connected trigger notifications. Reloading turns them off.

## Current scope

Run one simulator process per database. At high fan counts, socket writes, buffering for slow clients, and outbound bandwidth put pressure on the single process. Distribute connections across hubs, publish committed sequences through Redis and retain the durable log for gap recovery. Redis distribution, real ball-by-ball ingestion and background wicket push remain planned. See [DESIGN.md](DESIGN.md) for the target architecture.
