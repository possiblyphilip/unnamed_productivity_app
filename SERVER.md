# Server MVP (Lambda and DynamoDB)

Goal: two or three people use the app daily with real data. Their calendars stay connected. What they do is stored somewhere that survives a phone change. That data is recombined with their intake bank, calendar and lenses, and the server returns the next few levels of the tree.

Constraint from the owner: nothing to patch or keep alive (no EC2, no VM). Pay a few dollars a month for managed services.

## What is wrong today

| Today | Consequence | Fix |
|---|---|---|
| Calendar uses Google's implicit flow (`response_type=token`). One-hour token, no refresh token | Signed out every hour | Authorization-code flow on the server, refresh token stored encrypted |
| Planner, learner and impression log all live in the browser | Lost with the phone; nothing computed overnight; no shared view of real data | Log synced to DynamoDB, planning on the server |
| `Planner.useBank()` mutates module globals (`OPTIONS`, `BY_ID`, `OPENERS`...) | Fine in a browser, unsafe if one process serves several banks | Lambda handles one request per instance, so load the bank per request. Refactor to `Planner.create(bank)` later |
| Bank is a file loaded on one device | A second device has no bank | Bank stored per user, uploaded from the existing UI |
| Planner copies `dur` onto cards but never checks it against the time left | Offers run right up to the next event (see "Not silly suggestions") | Buffer-aware planner plus a better interview |

## Where it runs

Everything is in **us-east-2**. The new AWS experience locks a project to one region, set by its contact address, and resources cannot be created elsewhere. The CLI profile is `unconscious`.

```
phone (PWA)  --HTTPS-->  Lambda function URL  -->  DynamoDB (one table)
                              ^                         ^
        EventBridge Scheduler (calendar poll, nightly)  |
                              |                         |
                       KMS (encrypts Google refresh token)
                              |
                       Google Calendar, Open-Meteo (not stored server side)
```

| Piece | Service | Why |
|---|---|---|
| Code | **Lambda**, Node 22, one function, one zip | Dispatches on the event: HTTP request, calendar poll, nightly. The runtime ships the AWS SDK and `fetch`, so there are no npm dependencies to install or patch |
| Public URL | **Lambda function URL** (https, built in) | No API Gateway and no domain. It is also the https redirect Google OAuth needs. Auth type NONE at the URL; the function checks its own bearer token. CORS allows the app's origin |
| Data | **DynamoDB**, on-demand, one table | Pay per request, so a few people cost cents. Encrypted at rest by default |
| Secret | **KMS** key encrypts each refresh token before it is stored | One customer key is roughly $1 a month |
| Schedules | **EventBridge Scheduler** | `rate(15 minutes)` for calendar polling, once a day for the nightly job |
| Deploy | CloudFormation template (SAM format), deployed with `aws cloudformation package` and `deploy` | Needs only the AWS CLI already installed. No SAM CLI, no CDK |
| Logs | CloudWatch Logs, 14-day retention, no request bodies | |

Free-plan check: Lambda, DynamoDB, KMS, EventBridge, CloudFormation, Secrets Manager, S3 and API Gateway are on the free-plan supported list. The docs do not name function URLs, Scheduler or SAM separately, so confirm each when first deployed. Credits ($100) expire 2027-05-20; what happens then is not confirmed here. A spend limit, if set in AWS Settings > Billing, pauses the project when exceeded and shows up as sudden Access Denied.

Local tooling: this machine has Node 12 (from the Ubuntu package). The server code needs Node 22 to run its tests, so install Node 22 locally (nvm or similar) before building.

## Accounts

No passwords and no admin endpoint.

- **You create users from your own machine** with a script using your AWS credentials (`node server/admin.js add-user kyra`). It writes the user to DynamoDB and prints a setup link.
- Opening the link on the phone stores a random 32-byte **device token** in `localStorage`. The app sends it as `Authorization: Bearer`.
- Only the SHA-256 hash of the token is stored. Revoking a device deletes that item.
- Google sign-in is only for the calendar, not for identity.

## Calendar that stays signed in

1. The app's Connect button opens `GET /auth/google/start`.
2. The server redirects to Google with `response_type=code`, `access_type=offline`, `prompt=consent`, scope `calendar.readonly`. The redirect URI is the function URL.
3. `/auth/google/callback` exchanges the code, encrypts the refresh token with KMS, stores it against the user, and sends the browser back to the app.
4. Every 15 minutes the poller refreshes tokens and caches each user's events for today and tomorrow. It skips users where it is the small hours locally.
5. If Google reports the token revoked, the connection is marked `needs_reconnect` and the app shows Connect again. That is the only time anyone signs in again.

Work for you in Google Cloud (not something I can do for you):

- Create a **new OAuth client of type "Web application"**. The `CLIENT_ID` in `js/context.js` is a browser-token client with no secret.
- Add the function URL as an authorized redirect URI.
- Move the consent screen from **Testing to In production**. In Testing, refresh tokens expire after 7 days, which brings back the sign-out problem. With under 100 users no Google verification is required; each person sees an "unverified app" warning once and clicks through. This assumes personal Gmail accounts. A Workspace account can make the app internal instead.

## Data

One table, `uc-data`, partition key `pk`, sort key `sk`. All of a user's data shares `pk = USER#<id>`.

| sk | Holds |
|---|---|
| `PROFILE` | name, timezone, location band, `profile_version`, active bank version |
| `BANK#<version>` | the bank JSON exactly as `convert-intake.js` writes it (options, keep, recurring, report) |
| `CYCLE` | Opt-in. KMS-encrypted cycle shape (length and bleed ranges), last start dates, and a `share` flag. Never logged. Deleted on request. With `share: false` the item does not exist and the phone sends derived phase bands only |
| `CAL#google` | KMS-encrypted refresh token, status, last sync |
| `CALDAY#<date>` | cached events for that day |
| `IMP#<t0>#<id>` | one impression record from `js/log.js`. The id makes re-uploads idempotent |
| `SCREEN#<t>#<root id>` | every card of a screen the model wrote (id, label, minutes, kind, goal, bank option, which screen it is on), saved when `POST /v1/next` succeeds. No card text, steps or reasons. Kept indefinitely |
| `HISTSUM` | rolling counts of everything older than the detail window (most picked, shown and never picked, turned down, kinds, hours), the time of the last impression folded in, and the history start it was made for. Kept under `HISTSUM#<start>` when a new history starts |
| `LEARNED` | learner output (lens relevance by slice), the log position it used, `computed_at` |
| `NOTE#<t>` | typed notes and day modes |

Lookup items: `pk = DEVICE#<token hash>`, `sk = DEVICE` points to the user.

Sizes: an item is capped at 400 KB. A bank, a `LEARNED` record or a day of events fits comfortably. Bundles are not stored (see below). If a bank ever approaches the cap, move it to S3 and store a pointer.

Reading a user's whole log for the learner is a single paged query. At the log's current cap (1,500 sets) that is a few megabytes. Cap the learner at the last N sets or last N weeks when it grows.

## API

All calls carry the bearer token. Everything is under `/v1`.

| Call | Purpose |
|---|---|
| `GET /me` | user, active bank version, calendar status, `profile_version` |
| `PUT /tz` | the person's time zone (an IANA name), sent by the phone when it changes. Sets `tz` on `PROFILE`, which decides "today" for the calendar and the time the model is told. Invalid names are refused |
| `PUT /bank` | the UI's "Load my option bank" also posts here. Stored as a new version and made active. The previous version is kept so it can be switched back |
| `GET /bank` | the active bank (replaces `private/bank.json` and `cc.mybank`) |
| `POST /log` | batch of impressions, idempotent. May trigger a learner recompute |
| `POST /plan` | returns a bundle (see below) |
| `GET /plan/node/:key` | a node the phone does not have yet |
| `POST /plan/reject` | the on-demand answer to "not feeling it" |
| `POST /note` | typed note or day mode |
| `GET /auth/google/start`, `/auth/google/callback` | calendar connection |

### What the plan call sends and returns

The phone already computes its lens states. It sends the **derived** values in `POST /plan`: day, sleep band, energy, weather segments, sunrise and sunset, moon, day mode, and the lens on/off flags. Birth data and exact location stay on the phone. Cycle dates are on the server only for people who opted in (the `CYCLE` item), so the server can place any future day in its phase and plan ahead. Without opt-in the phone sends today's derived phase only.

The server adds what only it has: today's events from the cache, the bank's recurring commitments, the active bank, and `LEARNED`. It runs `Planner.session` and returns the bundle expanded two levels, as `precompute()` does today.

Bundles are **not stored**. The planner is deterministic, and `restore(key)` rebuilds a node from its key, so `GET /plan/node/:key` just rebuilds the session from the same inputs. A test must check that the same inputs and key give the same node, since that is the property this relies on.

## Re-planning from what is logged

| Trigger | What runs |
|---|---|
| `POST /log` | If enough new sets arrived since the last compute, or an hour has passed, run `Learner` over the log, write `LEARNED`, and bump `profile_version` only if the evidence changed (a chip appeared or vanished, a lift crossed its threshold) |
| Calendar poll finds a different event list for today | The next plan call sees it. Bump `profile_version` so the phone asks again |
| Nightly (about 03:00 local, per user) | Recompute `LEARNED` with newer data weighted more |

The phone polls `GET /me` on open and on foreground, compares `profile_version`, and fetches a new bundle if it moved. This is the client half of the rule MODEL.md already states.

What "re-computes the branches" means concretely: the learned lift feeds the planner's option score (MODEL.md, "Using relevance"). Today `app.js` only reorders cards within a node using `Learner.tilt`. The step to build is passing `learned` into `Planner.session(ctx, { learned })` so ranking is decided at plan time, then removing the client-side reorder.

The learner's runtime on one user's real log is not measured yet. It must finish well inside the Lambda timeout; check this on the first real log, and if it is slow, compute it only in the nightly job.

## Offline

The planner file is the same in the browser and on the server. The phone keeps the last bundle, bank, calendar and `LEARNED`, and if the server is unreachable it plans locally with them, as it does today. That is a fallback, not the main path.

## Not silly suggestions

The complaint: it suggests things right up to the moment the next thing starts. Two causes, both fixable.

**The planner** (from a search of `js/planner.js`) copies `dur` onto each card and never compares it to the time left in a block. Calendar `travel_min` is hard-coded to 0 in `js/context.js`. The change: in `pool`, drop an option when its duration plus a buffer will not fit before the block ends. For a "before" block the buffer comes from the event's lead-in. A bank can override the default buffer per option and per event. `tools/check-sample-day.js` and `check-bank.js` should assert that no offered option overruns its block.

**The interview** needs to dig into schedules and how long things really take. Add to `prompts/intake-interview.txt`:
- For every fixed commitment: start, end, which days, how long to get there, how long to get ready, and how long they need afterwards to settle.
- For each recurring activity: how long it takes in practice (people say shorter than it is), the range, and what usually makes it run over.
- Transition time: getting out the door, travel, winding down before bed. Ask for the buffer they want before anything with a hard start.
- Ask for a typical weekday hour by hour once, then ask what is missing from it.

Add matching fields to `prompts/extract-intake.txt` and `tools/convert-intake.js`: `lead_min`, `travel_min` and `after_min` on fixed events, a realistic `duration_min` on options, and an optional `buffer_min`. The converter's report should list anything left at a default.

Kyra can re-run her interview with the new prompt while the server is being built; the bank only needs converting when it is done.

## Intake into the machine

Unchanged from how you do it now, with one new destination.

1. The interview is done by voice with your favourite LLM, using the script.
2. You convert the transcript to the intake record and run `node tools/convert-intake.js` by hand.
3. `node tools/check-bank.js` prints the conversion report and the first screen of each block. Read it before uploading: facts not enforced, defaults, dropped options, recurring events used and left out.
4. Upload through the UI. It stores the bank on the phone as before and also sends it to `PUT /bank`, so a second device and the server both have it.

A later re-interview produces a new bank version, not an overwrite.

## Model-written screens (`POST /v1/next`)

Why: the deterministic planner's output feels stale and does not react to what was just picked. This path replaces the planner's card choice with a model. It supersedes "Bundles are not stored / the planner is deterministic" for screens made this way: model output is not reproducible, so the server does not try to rebuild it.

### History (what the model knows of earlier screens)

The phone's `today` and `recent` lists are kept, but the server now also reads its own record, so a cleared phone, a second device or a new browser does not start the model blind.

- **Saved:** each screen that goes out is stored as a `SCREEN#` item. The phone's impression log (`IMP#`, from `POST /log`) says what happened to each set of cards. The two join on card id.
- **Read on every `POST /next`:** the last 36 hours go in as one line per screen (time, what was picked with its minutes and kind, what was turned down or swapped out, what was passed over), at most 4,000 characters, oldest lines dropped first. Older records are folded once into `HISTSUM` (at most 2,000 per request, oldest first) and go in as a short paragraph of at most 1,800 characters. Both sit in the day part of the prompt, after the intake, so the cached part is unchanged.
- **Repeated passes:** a card that was on screen on 2 or more screens today and was never picked, opened, turned down or swapped out goes into the day part of the prompt as `repeatedly_passed_today` (card, how many screens, when last; at most 8, counted per label once per screen, starting clean each day). The rules tell the model to leave those cards out, write something different in their place, and bring one back only when something plainly changed (and say what in its why). One pass is not listed. Older passes are in the `HISTSUM` paragraph ("shown several times and never picked").
- **Today without the phone:** picks and turn-downs from today that the phone did not send are added to `today`, so they are not offered again.
- **Outcomes** are read from the clock, not reported: a pick is "moved on after about N of M min" when the next pick or "what I am doing now" came in under 80% of the card's minutes, and "gave it its time" when it came within the card's minutes plus half an hour. Otherwise nothing is said. The app has no done or abandoned button.
- **Missing pieces degrade:** a card whose screen was not saved is named from the bank if it is a bank option, otherwise it is "a card no longer on record". Test-mode impressions and screens glanced at for under 3 seconds with nothing done are left out. If reading history fails, the model gets what the phone sent.
- **Retention:** kept indefinitely, on purpose. Card names are more personal than ids, so nothing here is returned by any `GET`. Admin only: `get-history`, `new-life-epoch` and `delete-history` in `server/admin.js`.
- **A new start in life:** `new-life-epoch <user>` sets `history_since` on `PROFILE`. Records before it are not read in detail or counted, the old summary is kept as `HISTSUM#<old start>`, and nothing is deleted. The planned "rewrite my About me" feature should call the same step.
- **Tracking for review (2026-12-06, admin only, never returned by a `GET`):**
  - `SCREEN#` items now also keep `nodes[id].ch` (card id -> the node it opens or leads to), `path` (the choices that led to the screen, from the request) and `meta`: `src` (`model`, `model_pruned` = the first try with flagged cards removed after a failed retry, `bank_fallback`), `attempts`, `flagged` (cards the self-check refused), `rules` (8-character hash of `SYSTEM_RULES`), `model`, `history_lines`, `passed_count`, `summary_chars`, `tokens_in`, `tokens_out`. No prompt or reply text is stored. Older items have none of these and still read; `get-tree` marks their links "inferred" from pick order. Quiet screens have no cards and are not saved, only counted.
  - `STATS#<day>` (per user, day from the request): `model_ok`, `model_pruned`, `bank_fallbacks`, `quiet`, `model_errors` (502s), `checker_flagged`.
  - The phone's impression has `visit` (new after 30 minutes with no impression opened and nothing done, kept across reloads) and per card `seenAt` (null if never inside the window) and `ms` (time in view while the set was showing). A card in view for under 1 second, or never, is not "passed over" (it counts under `below`); impressions without `ms` (older) keep the old rule.
  - `node server/admin.js get-tree <user id> [YYYY-MM-DD] [file]`: each screen as a tree, grouped by visit, newest day first, with the day's counts. Refuses to overwrite a file.
- **Known limits:** a phone offline for more than 36 hours uploads impressions that are already in the summary's past and are not counted; two `POST /next` requests at the same moment can count the same impressions twice in the summary.

**Broad first (2026-12-04).** No fixed tree: the model chooses the categories. A card with `category: true` is a broad direction ("Something active"). It has no minutes, is not fitted to the free time, may be offered again after being turned down, and sets `opens` so picking it opens a screen and is not an activity. The first screen of a stretch is 3 or 4 categories of one or two plain words (Relax, Move, Housekeeping), chosen to suit the person's context but never worded to fit it: no times of day, qualifiers, lists or "or" (Kyra, 2026-12-04: "Unwinding or low key tasks" was too specific). The server checks this (at most three words, no "or" or list marks) and asks once more if fewer than two categories pass, then sends what it got. Each of the first four cards still comes with its next screen written in the same call, so the second level is already on the phone when a category is picked. For a category that screen narrows it (sub-categories while it is wide, actions once the direction is clear). For an action it is the screen after it, which goes back to broad. From the third level down the phone has no screen ready, so it asks again and sends `path`, the categories chosen so far (up to 6, cleared by an action or 30 minutes), and the model writes the screen that narrows the last one. History records a category pick as "opened the direction" in the detail lines, and counts them on their own in the summary ("Broad directions opened most"). They are not picks for outcomes or today's list. The broad cards can be swapped like any other (press and hold, or swipe left): the model writes 3 or 4 more categories after the ones on screen, held in reserve. A reserve category has no screen ready, so picking one asks the model for its narrower screen using `path`. A category turned down or swapped out in the last 90 minutes is not offered again (`recentlyDeclined` in `server/screen.js`). Going back up a level is not supported yet.

**Tiny gaps.** When the usable minutes (free minutes minus the buffer, or the minutes left inside an event) are under 5, `POST /next` does not ask the model. It returns a screen with no cards and one line of text, which the app shows as a still card: "Get ready for <event>" before an event, "Nearly time to wrap up here" inside one, "Nothing needed right now" at the end of the day. Such a screen is not saved as a `SCREEN#` item.

### Decisions (from the design interview, 2026-11-29)

| Question | Decision |
|---|---|
| What is stale | Same cards repeat; the next set ignores what was just done |
| Latency | One call per pick writes the next screen plus a child screen for each card on it, so taps are instant. Children of cards that are not picked are thrown away |
| What the model may write | Choose from the bank, reword, or invent. Every card says which (`source`) |
| Structure | The model decides each screen. No fixed funnel, but the start of a stretch is always broad (updated 2026-12-04, from Kyra: too specific too soon is restrictive) |
| Lenses | Creative constraints. The card's "why this" (`lens_note`) names the lens plainly |
| Never | Health or medical claims |
| Adaptation | Today's picks and declines, plus recent days, plus a deliberate share of unfamiliar cards |
| Budget | Under $2 per person per month |
| Provider | Gemini, paid tier (key in SSM, never on the phone) |
| Failure | A retry state. No fallback planner |
| Judging it | Use it for two weeks. The impression log keeps running so rates can be compared later |

### The rule that matters most: the model never talks to the app

The model's JSON is untrusted input. Everything the app receives is built by deterministic code in `server/screen.js`, field by field from a whitelist. Model output is never passed through.

| Check | What happens on failure |
|---|---|
| Output is JSON matching the schema | Retry once with the reasons, then return `502 no_valid_screen` (the app shows its retry state) |
| Time arithmetic. Free minutes = until the next calendar event, or until the event ends if now is inside one, or end of day. A card needs `duration_min + buffer <= free`. The buffer defaults to 10 (request `buffer_min`, 0 to 60). Child screens are checked at `now + the picked card's duration` | `short_version` replaces the card if it fits, otherwise the card is dropped |
| A card picked or declined today, by bank id or by normalised label, is not offered again. No repeats inside a screen | Card dropped |
| `source` of `bank:<id>` must name a real, active option in the person's bank | Card dropped |
| No praise wording (MODEL.md rule 5) | Card dropped |
| No health or medical claims: a fixed word list over card text, steps, `why` and `lens_note`. Words that appear in the person's own bank text for that option are allowed | Card dropped |
| Text is plain: control characters and angle brackets removed, whitespace collapsed, lengths capped, `kind` forced into the known set, 1 to 4 cards per screen, steps at most 8 | Cleaned or dropped |
| Card ids and node ids are assigned by the server, never taken from the model | n/a |
| Self-check: once a screen passes the checks above, a second, small model call is shown every card with its start time, the free minutes and the next event, and says which would not make sense to start then (open-ended, too big, an idea rather than an action). Fails open: if that call errors or returns rubbish, the screen goes out as it is | Flagged cards make the writer retry once, told why. If the retry also fails or is still flagged, the flagged cards are dropped and the rest sent (never an error, unless nothing else is left, in which case the screen goes out as is) |

A screen that ends with no cards is retried. A child screen that ends with no cards is simply left out; the app asks again when it gets there. The checks do not limit what the model may invent. They only stop a card that breaks a rule from reaching the phone.

### Request and response

Request (the phone sends derived values only; the server adds the active bank and profile):

```
{ day, now: "HH:MM", buffer_min?, energy?,
  context: { place?, sunrise, sunset, moon?, weather[], calendar[{start,end,title}] },
  lenses: [{ name, state, note? }],
  today:  [{ t, picked?: {label, option?}, declined?: [{label, option?, reason?}] }],
  recent: { shown[], picked[], declined[] } }          // labels, last few days
```

Response: a bundle in the shape the app already walks (`root`, `cards`, `nodes`, `children["picked:<id>"]`), with `source: "model"`. Cards add `tags.novel` (true for invented), `why` and `lens_note`. A node's `expired` child is `null`: the screen's window is at most 90 minutes, and when the clock passes it the app asks `/v1/next` again. This slice does not change `js/app.js`.

### Prompt and cost

One call, no tool loop (a loop would add round trips inside the 3 second window). Stable text first (rules, the bank trimmed to id, text, duration, kind and goal, profile goals and habits), then the volatile day. A tool loop is for off-path work only: intake, free-text cards, nightly curation.

**Cost, measured on 2026-11-30** (Gemini 3.5 Flash-Lite, paid tier: $0.30 per million input tokens, $2.50 per million output tokens, thinking tokens counted as output; check ai.google.dev/gemini-api/docs/pricing). An earlier version of this section said a fraction of a cent per call. That was wrong.

| Run | In | Out | Per call | Per month at 40 picks a day (a guess, not measured) |
|---|---|---|---|---|
| Real bank, no interview | 1,682 | 770 | about $0.0024 | about $2.90 |
| Real bank, full interview transcript (27,406 characters) and one note | 8,625 | 674 | about $0.0043 | about $5.10 |

Output is most of the cost, and three of every four generated child screens are thrown away. The first levers, in order: fewer or smaller children, a lower output cap, a model-written brief in place of the raw transcript (about $2 a month less), and Google's implicit caching of the stable prefix (no cached-input rate was found for this model, so it is not counted). The $2 target is not met at 40 picks a day with any of these as built; the real picks per day should be read from the impression log first. Each call logs token counts, attempts, intake characters, note count and how many cards were dropped, never content, so cost per screen can be read from CloudWatch.

### The interview transcript and notes reach the model on every call

- **Transcript.** The raw text of the intake interview is stored as one `INTAKE` item (`PUT /v1/intake`, or `node server/admin.js set-intake <user id> <file>`) and placed in the stable part of every prompt, between the rules and the bank, capped at 150,000 characters. The bank is no longer the only source: goals, routines and constraints come from the person's own words. `GET /v1/intake` returns only size and date. Decision (2026-11-30): sent in full, nothing withheld; revisit once the cost is known. Everything said in the interview, including any health or cycle content, goes to Gemini.
- **Notes.** "Tell it something" and the reason typed when a card is turned down go to `POST /v1/notes` (queued on the phone, idempotent, 1,000 characters each, bumps `profile_version`). `/v1/next` reads the last 14 days (newest 40), adds any notes sent in the request body that have not uploaded yet, merges them once, and puts them first in the volatile part of the prompt with the person's local time. The model is told how to treat them: newest first, a note beats the interview, feelings fade within a day, plans and standing preferences last, "avoid" means do not offer, a declined card's reason means not again today. Not enforced by code: whether the model obeys is judged by reading results.
- **Uploading it:** the app menu has "About me" (signed-in devices only): paste text or choose a `.txt` file, check the character count, Save. One document per person, limit 150,000 characters in total. Save **adds** to what is stored under a dated `--- Added YYYY-MM-DD ---` divider; "Replace everything" starts over (`PUT /v1/intake` with `replace: true`). An addition that would pass the limit is refused (413), because the model reads from the start and the newest text would be cut off. `admin.js set-intake` replaces and `add-intake` adds, and `get-intake <user id> <file>` saves the stored text to a new file (never overwrites one) so it can be edited and put back with `set-intake`, all from a machine with AWS access.
- **Phone side:** `js/app.js` calls `/v1/next` for every screen when signed in (menu switch to go back to the built-in planner), sends notes and the day's picks and declines, and shows a retry button when the server or model fails. Written 2026-11-30 and not yet exercised in a browser. Day mode ("Off-plan today") ends the screens locally, so `day_mode` is never sent. Notes cannot yet change the bank (pause an option, add a standing preference).

### Config

- `GEMINI_MODEL` (default `gemini-3.5-flash-lite`; check ai.google.dev/gemini-api/docs/models, names change).
- Key: SSM SecureString `/uc/gemini-api-key`. Locally, `GEMINI_API_KEY`. Create it yourself; it should never pass through a chat.
- Privacy: Google now receives calendar titles, notes and picks. Confirm the paid-tier terms say inputs are not used to improve their products, and that billing is enabled on the key's project. Google's own docs say free-tier inputs can be used; forum posts disagree on free quota inside a billed project, so read the Additional Terms.

### Not built yet

Wiring in `js/app.js`; a nightly profile summary; the off-path tools (free-text cards, intake); a cap on calls per user per day; deploying the template change.

## Replay (the reason the server is worth having)

`tools/replay.js` takes a user's exported log and bank and runs the current planner at each impression's time, comparing what would be offered now against what was offered then. With real data you will change the planner every few days, and the useful question is what it would have offered yesterday under the new rules. The first use is the buffer change above: how many offers it would have removed from the last week.

## Privacy

MODEL.md's split (names, free text, calendar titles and exact location stay on the device) no longer holds once the server has calendar events and logs.

- The server sees calendar titles and times, free-text notes, and the impression log with lens values (including cycle day and moon sign if those lenses are on). Birth data stays on the phone. Cycle dates and shape are stored only if the person opts in during the interview or in Settings: encrypted with the KMS key, excluded from logs, deletable, and switchable back to phone-only. Why: raw dates add little exposure beyond the phase rules the bank already holds, and without them the server cannot plan ahead by phase, survive a phone change, or learn which options are picked in which phase. A person's own phase rules are a starting prior, and the learner corrects them from what they pick.
- This is acceptable only because everyone using it is someone you know and has agreed. If that changes, rebuild the split: derived bands only, titles stripped before upload.
- Cheap mitigations: refresh tokens encrypted with KMS, calendar events kept only for today and tomorrow, https only, no request bodies in logs, one admin (you).
- Cap the function's concurrency so a hammered public URL cannot run up cost.

## Build order

Each step is usable on its own.

1. **Skeleton and deploy.** Template, one Lambda, one table, device tokens, `admin.js`, `GET /me`, `POST /log`. Phones upload their log from the first day, which starts collecting real data immediately.
2. **Calendar on the server.** Google Cloud client set up, code flow, KMS, poller, `Ctx.calendar` reads from the server. This fixes the sign-out.
3. **Bank on the server.** `PUT /bank` and `GET /bank`. Kyra's interview goes in here.
4. **Plan on the server.** `POST /plan`, node and reject calls, `LEARNED`, the learner trigger, `profile_version` polling in the app, offline fallback.
5. **Buffer-aware planner and the new interview prompt**, then `tools/replay.js` to measure the effect on real logs.

Steps 1 to 3 give two or three people with their calendars staying connected and their data kept. Step 4 is the recompute from what is logged. Steps 1 and the prompt work in step 5 do not depend on each other and can start together.

## Not in the MVP

Google push notifications (polling is fine at this size), wearables, a web admin UI, population priors (the data does not exist yet), multi-device conflict handling beyond "log upload is idempotent and last write wins on settings", any of the planned integrations, a custom domain.

## Open decisions

1. Are the people on personal Gmail accounts? That decides whether the consent screen is "In production, unverified" or Workspace-internal.
2. Is it acceptable that the server sees calendar titles and logs, per "Privacy" above?
3. What does AWS do when the $100 credits end on 2027-05-20 (confirm in AWS Settings > Billing before relying on this past then)?
4. After a restart, the AWS rules ask how much guidance you want while building: low, medium or high.

## Status (2026-11-20)

- Node 22.23.5 is at `~/.local/node22` (add `~/.local/node22/bin` to PATH). System Node is still 12.
- **Step 1 server is deployed**: stack `uc-server`, table `uc-data`, function `uc-server`, URL `https://bnbtnzgadch5llrdnl2cv2ba4e0lhvkl.lambda-url.us-east-2.on.aws/`. Function URLs, DynamoDB, CloudFormation and the SAM transform all worked on the free plan. Packaging bucket: `uc-deploy-334116997710-us-east-2`.
- Code is in `server/` (`template.yaml`, `app.js`, `index.js`, `store.js`, `admin.js`, `test/`). Run tests with `node --test server/test/app.test.js`. Smoke-tested `GET /v1/me` and `POST /v1/log` against the live URL.
- Redeploy: `aws cloudformation package ... && aws cloudformation deploy --stack-name uc-server --capabilities CAPABILITY_IAM CAPABILITY_AUTO_EXPAND` (see commands in history of this section's commit).
- Not done in step 1: the app side (read `#setup=` link, store token, upload `cc.log` to `POST /v1/log`), CORS is `*` until the app's origin is known, reserved concurrency is off (`MaxConcurrency=0`; try a cap if the account allows).
- Table name is `uc-data` (DynamoDB needs 3+ characters).

### Step 2 status (2026-11-20)

Deployed: KMS key `alias/uc-tokens`, Google client id/secret read from SSM `/uc/google-client-*`, EventBridge Scheduler `uc-calendar-poll` (every 15 min, runs `{"task":"poll"}`), DynamoDB TTL on `ttl`. CORS origin and callback return URL are the GitHub Pages site.

Change from the plan above: the browser cannot send a bearer header on a redirect, so the app calls `POST /v1/auth/google/start` (bearer) to get the Google URL, then navigates to it. `/auth/google/callback` is public and trusts only a single-use `STATE#` item (10 min). Added `GET /v1/calendar` (today and tomorrow, plus status). User time zone is `tz` on `PROFILE` (default America/Los_Angeles); polling is skipped 01:00-05:00 local.

Consent screen stays in **Testing** for now, so refresh tokens expire after 7 days and each person must be added as a test user. The connection then shows `needs_reconnect`.

Verified live: start returns a Google URL with the right redirect, `/v1/calendar` works, the poll runs. Not verified: a real code exchange, KMS encrypt/decrypt and a real Google fetch. These only run once someone connects from the app, which needs the app-side work (setup link, token, Connect button, log upload, `Ctx.calendar` from the server).

### App wiring (2026-11-20)

`js/sync.js` (new). A setup link `<app url>#setup=<token>&api=<function url>` stores the device token in `cc.sync` and clears the hash. With a token: the impression log uploads to `POST /v1/log` (5 s after a save, and when the page is hidden; each record is resent only when its outcome, end time, event count or view count changes), and `Ctx.calendar` reads `GET /v1/calendar` and uses the server's connect and disconnect. Without a token the old browser-only Google flow is unchanged.

The poll reads every calendar the person can read (`calendarList`, then each calendar's events; one failing is named in `failed`). Events carry `cal` (the calendar id), `uid` and `free`; the calendar list is kept on `CAL#google` and returned by `GET /v1/calendar`, and the phone applies the plan/show/off modes. `travel_min` is still 0. Not yet done: `profile_version` polling, and loading the bank from the server.
Tested with a stubbed browser (`sync.js`) and server unit tests. Not tested in a real browser or with a real Google sign-in.

### Step 3 status (2026-11-23)

Coded, tested and **deployed 2026-11-23** (smoke-tested live with a temporary user, since removed: bank upload and read, KMS-encrypted `CYCLE` item, delete). `server/app.js` adds `PUT /v1/bank` (new version, previous kept, newest 10 retained, 350 KB cap), `GET /v1/bank` (active, or `?version=`), `GET /v1/bank/versions`, `POST /v1/bank/activate`, `GET` and `PUT /v1/cycle`, and `POST /v1/cycle/delete` (a POST, so the Function URL CORS list of GET, POST and PUT needs no change). On `PUT /bank` the cycle length, bleed length and last start are taken out of `profile.cycle`, encrypted with the KMS key under the context `{user, item: "cycle"}` and stored as the `CYCLE` item. The person's own phase rules stay in the bank. A person with `profile.cycle.shared: false` has nothing cycle-related kept. Deleting removes the item and strips `profile.cycle` from every stored bank version. `store.update` sets single fields so the poller's `profile_version` is not overwritten. Tests: `node --test server/test/app.test.js server/test/calendar.test.js server/test/bank.test.js` (25 pass, run with Node 22).

Still to do for step 3: redeploy, the app's "Load my option bank" posting to `PUT /v1/bank` and reading `GET /v1/bank`, and the setup link for her user.
