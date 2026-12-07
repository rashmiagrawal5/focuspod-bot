# CLAUDE.md — FocusPod WhatsApp Bot

Guidance for working in this repo (`focuspod-bot`, the deployed WhatsApp bot).
The grandparent `FocusPod/CLAUDE.md` covers the wider project (web app,
marketing site); this file covers the bot only. All paths below are relative to
this folder unless prefixed with `../`.

---

## 1. Purpose

This is the production WhatsApp bot that takes a user from "Hi" to a working
door PIN. It is an Express server that handles WhatsApp Business API
webhooks, walks the user through a booking flow, takes payment via Razorpay, then
generates a time-boxed passcode on the pod's TTLock smart lock and sends it back
over WhatsApp.

There is **no database**. Google Sheets is the entire persistence layer, and
per-conversation state is held in memory in the running process.

**Live deployment:** Railway, service `focuspod-bot`, auto-deploying from
`main` on GitHub `rashmiagrawal5/focuspod-bot`. Entry point `index.js`
(`npm start`). Push to `main` = deploy to production.

> Use the personal GitHub account (`rashmiagrawal5`) for this repo, not the
> ShipBob work account. Check with `gh auth status`; switch with
> `gh auth switch --user rashmiagrawal5`.

---

## 2. Data sources

### Google Sheets — the only datastore

Workbook **`FocusPod_Bot_Db`**, ID `1TOQ9QT2zYj7uH0Y32OIHDY-iUC0gvYMRnLNJLaYhfwY`.

Auth: service account. Locally via `credentials.json`; on Railway via the
`GOOGLE_CREDENTIALS` env var holding the same JSON. Both paths are implemented in
`sheets.js` and again, separately, in `ttlock-integration.js:getDefaultPIN`.

Verified tabs and headers (as of 2026-09-01):

| Tab | Rows | Columns |
|---|---|---|
| `Society_Pod` | 1 | SocietyId, SocietyName, PodId, PodName, PodAddress, LockDeviceid, DefaultLockPin, AdminPasscode, Lock Name |
| `Users` | 106 | UserId, PhoneNumber, Name, **SocietyName**, FirstBookingDone, FirstBookingDate, FirstBookingSlotDuration, TowerNumber |
| `Bookings` | 77 | BookingId, SocietyId, Date, PodId, StartTime, EndTime, Duration, UserId, Status, BookingType, Amount, CreatedAt, AssignedLockPin, KeyboardPwdId, PINStatus, PaymentId |
| `Pod_Daily_Status` | 2 | SocietyId, SocietyName, PodId, IsActive, OperatingHours |
| `Pod_Maintenance` | 6 | SocietyId, PodId, Date, BlockedStartTime, BlockedEndTime, Reason |
| `Pricing` | 3 | SlotDuration, Price |
| `Settings` | 1 | Key, Value |
| `TTLock_Config` | 1 | Key, AccessToken, RefreshToken, LastRefresh |
| `Support_Requests` | 49 | RequestId, PhoneNumber, RequestType, Message, Timestamp, UserName, SocietyId, Status |
| `Error_Logs` | 29 | LogId, ErrorType, PhoneNumber, ErrorMessage, Timestamp, Resolved |

### TTLock

Cloud API, EU region primary (`https://euapi.ttlock.com`), falling back to
`api.ttlock.com` then `api.sciener.com`. Four locks on the account; only one is
wired to a pod:

| lockId | Alias | In `Society_Pod`? |
|---|---|---|
| `25707092` | Pod 1 Primanti | ✅ the only live pod |
| `24682186` | Pod 2 Primanti | ❌ not configured (different orgId/groupId) |
| `25680632` | T3_baaf82 | ❌ spare/test |
| `24686126` | D01_4fff4e | ❌ spare/test |

All four report `keyboardPwdVersion: 4`, which is what the code sends.

### Razorpay

Payment links with `booking_id` / `user_phone` in `notes`. Confirmation arrives at
`POST /razorpay-webhook`, HMAC-SHA256 verified against `RAZORPAY_WEBHOOK_SECRET`.
The booking is created **from the webhook**, not from the chat flow.

### Environment variables

`.env` locally (gitignored), Railway service variables in production. **They are
not in sync** — see Gotchas.

Audited 2026-09-01 by comparing every `process.env.*` read in the code against
the Railway service variables. The only dynamic lookup is a startup check over a
hardcoded list (`index.js:612`), so this audit is complete.

**Required:**

| Variable | Notes |
|---|---|
| `WHATSAPP_TOKEN`, `PHONE_NUMBER_ID` | WhatsApp Business API |
| `WEBHOOK_BASE_URL` | Public base for payment redirects |
| `RAZORPAY_KEY_ID`, `RAZORPAY_SECRET` | Payment links |
| `RAZORPAY_WEBHOOK_SECRET` | HMAC verification of the payment webhook |
| `GOOGLE_CREDENTIALS` | Railway only; the service-account JSON. Locally this is the `credentials.json` file instead |
| `TTLOCK_CLIENT_ID`, `TTLOCK_CLIENT_SECRET` | Read on every TTLock call; the refresh cannot run without them |

**Optional:**

| Variable | Notes |
|---|---|
| `TTLOCK_ACCESS_TOKEN` | Emergency snapshot, used only if the sheet is unreachable on a cold start. Goes stale — see Gotchas |
| `TTLOCK_REFRESH_TOKEN` | ⚠️ **Do not set in Railway** — see Gotchas |
| `TTLOCK_TOKEN_CACHE_TTL_MS` | Default `3600000` (1 hour) |
| `PORT`, `NODE_ENV` | Platform-supplied |

**Needed only for break-glass recovery** — see Gotchas, currently unset:
`TTLOCK_USERNAME`, `TTLOCK_PASSWORD`.

**Dead — set in Railway, read by nothing.** Safe to delete:

| Variable | Why it is dead |
|---|---|
| `ENABLE_UPI_INTENT` | Its only reader was `upi-payments.js`, in the deleted branch folder |
| `MERCHANT_NAME`, `MERCHANT_VPA` | Same abandoned WhatsApp-payments spike |
| `WHATSAPP_PAYMENT_CONFIG` | Same |
| `MONGODB_URI` | No MongoDB driver in `package.json` at all; nothing could read it |
| `TTLOCK_API_REGION` | **Looks live but is inert.** The API base and its two fallbacks are hardcoded constants in `ttlock-integration.js:13` and `:101-104`. Setting this changes nothing |

---

## 3. Key findings

### The 2026-09-01 "PIN falls back to default" investigation

**Symptom:** bookings intermittently handed out the default pod PIN (`4925`)
instead of a generated one. `Error_Logs` showed `All TTLock API regions failed`
on 2026-08-17 and 2026-08-28.

**It was not token expiry.** The token in `TTLock_Config` (refreshed 2026-08-03)
was valid the whole time and still worked when tested directly.

**Actual cause:** `loadTTLockTokens()` treated the sheet as primary with env vars
as fallback, but Railway had **no `TTLOCK_ACCESS_TOKEN` set at all**. Google Sheets
allows ~60 reads/min/user; a single throttled read resolved the token to
`undefined`, all three regions rejected the call, and `handleBookingLockAccess`
fell through to the default PIN. Verified by reproducing: an `undefined` token
returns HTTP 400 from every region, a stale token returns `errcode 10003` — and
**both collapsed into the same generic error string**, which is why the logs
could not distinguish them.

**Fixed in `0e5c878`:** 1-hour token cache TTL, one retry on the sheet read,
last-known-good fallback ahead of the env snapshot, fast-fail with a specific
message when no token exists, per-region `errcode`/`errmsg` preserved, and
self-heal on `10003`.

**Confirmed in production (checked 2026-12-08).** Every booking since the fix got a
real passcode (`PINStatus = active`, `KeyboardPwdId` set): Sep 1, 13, 20, 27 and
Nov 13 — the last one on the newly refreshed token. The only `fallback_default`
rows are the two pre-fix ones (Aug 17, Aug 28). No TTLock errors in `Error_Logs`
after the 2026-09-01 `VERIFY-TEST` runs (those `-2018 Permission Denied` rows are
deliberate tests, not incidents).

*Superseded:* this section previously said "Not yet confirmed in production" and
predicted the rotation log around 2026-10-21. The rotation actually happened on
**2026-10-31** — see the timing gotcha below.

**Open oddity:** the Sep 20 booking's PIN is 8 digits (`55696160`); others are
6 (or 5 where Sheets dropped a leading zero). Not investigated.

### Token lifecycle

- TTLock access tokens last **90 days**. Current one: refreshed **2026-10-31**
  (`TTLock_Config.LastRefresh`), expires **~2027-01-29**. Previous one: 2026-08-03.
- Auto-refresh fires at **79 days** (11-day buffer) — `sheets.js:557`.
- Triggered on startup and by a 10-day `setInterval` in `index.js:573-584`.
- The refresh writes to `TTLock_Config` **only**. Nothing writes back to Railway.
- **The 11-day buffer is not 11 days in practice.** The check runs on startup and
  then every 10 days, and the interval restarts on every deploy. So the refresh
  can land anywhere from day 79 to ~day 89. In the Aug→Oct cycle it landed on
  day 89, **about one day before expiry**. Next window: due ~2027-01-18, could
  slip to ~2027-01-28. If `LastRefresh` hasn't moved by ~2027-01-25, refresh
  manually (`node auto-refresh-ttlock-token.js` with the sheet reachable).
  Proposed fix (not applied): make the interval daily.

---

## 4. Gotchas

Every one of these has already cost time. Add to this list as you hit new ones.

**`Booking` (singular) does not exist — only `Bookings` (plural).** The workbook
has one bookings tab and it is plural. `sheets.js` used to carry an
`addBookingRecord()` that appended to a `Booking` tab; it would have thrown if
ever called, nothing called it, and it was deleted in `3400377`. The live write
path is `simple-availability.js:createBooking()` → `Bookings!A2`. If you find
yourself writing to `Booking`, you have the wrong tab name.

**Nothing writes back to Railway env vars.** `updateEnvFile()` writes a local
`.env`, which does not exist on Railway's ephemeral filesystem. A refreshed token
reaches production only because the bot reads `TTLock_Config` at runtime. Any log
saying "Railway will auto-sync" means "the bot reads from the sheet", not "the
Railway variable was updated".

**Never set `TTLOCK_REFRESH_TOKEN` in Railway.** TTLock returns a *new* refresh
token on every refresh and it is saved to the sheet. A frozen env copy would keep
replaying an already-rotated token and eventually break the refresh chain.
`refreshToken()` now reads the sheet first for this reason. (Removed from Railway
on 2026-09-01.)

**`TTLOCK_ACCESS_TOKEN` in Railway is a snapshot that goes stale.** It is read
only when the sheet is unreachable on a cold start. It is never auto-updated, so
it dies ~90 days after you paste it. Backstop, not a source of truth.

**The local `.env` token is usually dead.** Refreshes update the sheet, not your
laptop. Any script reading `process.env.TTLOCK_ACCESS_TOKEN` directly —
`test-ttlock.js` does — will report `invalid token` while production is perfectly
healthy. Test against the sheet token, not `.env`.

**The break-glass token recovery is currently broken.** `get-ttlock-token-simple.js`
is the documented way to regenerate tokens from scratch if `TTLock_Config` is ever
lost. It reads `TTLOCK_USERNAME` and `TTLOCK_PASSWORD` (`:12-13`), and **neither is
set in Railway or in the local `.env`** — so it exits immediately. You would only
discover this at the moment you needed it. Setting them requires the TTLock account
password, which is knowingly unrotated (see the accepted-risk note below). Everything
else recovers on its own; this is the one path that does not.

**`TTLOCK_API_REGION` does nothing.** It is set in Railway and reads like the
region switch, but the API base and both fallbacks are hardcoded constants
(`ttlock-integration.js:13`, `:101-104`). To change region, edit the code.

**`.ttlock-token-info.json` is stale and misleading.** It reads `2026-02-23`
(~190 days old). It is only a fallback for when the sheet read fails, and it will
claim the token is long expired. Trust `TTLock_Config.LastRefresh`.

**User state is in-memory and dies on restart.** `userFlow.js:47` —
`const userStates = {}`. Every Railway redeploy drops every in-progress
conversation mid-flow. The comment says "in production, use Redis"; that was
never done. `MONGODB_URI` is set in Railway but **no code references MongoDB**.

**Error rows come in pairs.** A failed PIN generation logs twice — once from
`generateBookingPIN` and once from `makeTTLockRequest`. Two `Error_Logs` rows is
one incident, not two.

**A booking failing to get a PIN still succeeds.** `handleBookingLockAccess`
returns `success: true` with `pinStatus: 'fallback_default'`. The user gets the
shared default PIN and nothing alerts. Watch `PINStatus` in `Bookings` — anything
other than `active` means TTLock failed silently.

**Two credential-loading implementations.** `sheets.js` and
`ttlock-integration.js:getDefaultPIN` each build their own Google auth client with
the spreadsheet ID hardcoded. `simple-availability.js` hardcodes it a third time.
Changing the workbook means changing three places.

**`SETUP-COMPLETE.md` is wrong.** It attributes an earlier outage with the *same*
symptom to an expired token (`errcode 10004`) and documents 7-day/83-day
thresholds that no longer match the code. That stale diagnosis is what anchored
the wrong first guess in the 2026-09 investigation. See §5.

**Timezone.** Everything user-facing is IST (`Asia/Kolkata`) via Luxon in
`date-utils.js`. Sheet dates are the string format `MMM dd, yyyy` (e.g.
`Sep 01, 2026`). TTLock wants epoch milliseconds. `convertToTimestamp()` bridges
them — this logic is correct, don't rewrite it chasing a bug.

**Accepted risk — TTLock account password in git history.** The password appears
in commits `cab2aab` and `5bbefd3`. It was scrubbed from the working tree on
2026-09-01 but remains in history. The owner has decided **not** to rotate it.
Recorded so it is not rediscovered as a surprise; do not re-raise unless asked.

---

## 5. File inventory

### Live code

| File | Lines | Role |
|---|---|---|
| `index.js` | 632 | Express server, all routes, startup token check + 10-day timer |
| `userFlow.js` | 1316 | Conversation state machine. The biggest and most intricate file |
| `sheets.js` | 689 | All Google Sheets reads/writes, TTLock token storage |
| `ttlock-integration.js` | 508 | TTLock API client, token cache, PIN generation, default-PIN fallback |
| `simple-availability.js` | 498 | Slot generation, conflict detection, **the live booking write** |
| `messages.js` | 320 | Message copy, button definitions, `USER_STATES` enum |
| `razorpay-payments.js` | 312 | Payment links, webhook handling, booking creation on payment |
| `ttlock-token-checker.js` | 205 | Startup/scheduled token refresh via `refresh_token` grant |
| `whatsapp.js` | 173 | WhatsApp Business API senders (text, buttons, list, quick reply) |
| `date-utils.js` | 104 | Luxon IST helpers, sheet↔TTLock date conversion |

### Routes (`index.js`)

`GET /health`, `GET /test`, `GET /test-connection`, `GET /debug-payments`,
`GET /test-razorpay`, `POST /test-webhook`, `GET|POST /webhook` (WhatsApp verify +
receive), `POST /razorpay-webhook`, `GET /payment-success`, `GET /payment-failure`.

### Utility scripts (keep)

| File | Use |
|---|---|
| `get-ttlock-token-simple.js` | Regenerate tokens from scratch and reseed the sheet |
| `auto-refresh-ttlock-token.js` | Manual/cron refresh |
| `test-ttlock.js` | API diagnostic. ⚠️ tests the `.env` token, which is usually stale |
| `test-token-sheets.js` | Verify sheet-based token storage |

### Cleanup performed 2026-09-01

Removed:

| Path | Why |
|---|---|
| `../focuspod-bot claude payment changes/` | Sept 2025 working copy with its own `.git`. Held **23 unpushed commits** (2025-09-12→13) implementing WhatsApp's native `order_details`/UPI Intent payment API — `upi-payments.js` (240 lines) plus changes to `index.js`, `userFlow.js`, `messages.js`. Diverged from `main` at `cf8de02`; never pushed to GitHub, never merged, apparently never working (the commit log is one long fight with the WhatsApp payload spec). Deleted deliberately, accepting permanent loss. Also removed a second on-disk copy of `.env` and `credentials.json`. |
| `SETUP-COMPLETE.md` | Superseded and actively misleading (see Gotchas). |
| `../FocusPod_Bot_Db.xlsx` | Sheet export from 2025-09-06; long overtaken by the live sheet. |
| `setup-token-refresh-cron.sh` | Installed a **laptop-local** cron, useless for Railway, never installed. Superseded by the 10-day `setInterval` in `index.js`. |
| `sheets.js:addBookingRecord()` | Dead code targeting the non-existent `Booking` tab. |
| `sheets.js:getLockIdForPod()` | Defined and exported, never called. |
| `.DS_Store` files | Noise. |

> **If WhatsApp-native UPI is ever revisited, start from scratch.** The prior
> attempt no longer exists anywhere. `ENABLE_UPI_INTENT` in Railway is its last
> remaining trace.

### Still present, deliberately

| Path | Note |
|---|---|
| `.ttlock-token-info.json` | Stale by ~190 days but still the fallback when the sheet read fails. Gitignored, local-only. Left in place. |
| `test-pin-generation.js` | ⚠️ creates real passcodes on a real lock. Kept — be aware before running. |
| Six dead Railway variables | `ENABLE_UPI_INTENT`, `MERCHANT_NAME`, `MERCHANT_VPA`, `WHATSAPP_PAYMENT_CONFIG`, `MONGODB_URI`, `TTLOCK_API_REGION`. Referenced by no code — full audit in §2. Safe to delete from the Railway dashboard; can only be done there, not from this repo. |

---

## 6. Conventions

- **Money** in rupees in sheets and copy; Razorpay works in paise (`amount / 100`).
- **Dates** in sheets as `MMM dd, yyyy`; times as `HH:mm` 24-hour; all IST.
- **IDs**: `TXN<epoch><random>` from `generateTransactionId()`.
- **Logging** is emoji-prefixed and deliberately verbose — it is the only
  observability. Railway logs are the primary debugging surface. Keep the prefixes.
- **Errors** worth investigating go to `Error_Logs` via `logError(type, phone, msg)`.
  Always include enough detail to distinguish causes — the whole point of the
  2026-09 fix was that `All regions failed` said nothing.
- **Testing**: `npm test` is a stub and always fails. There is no test suite.
  Verify by running scripts against the live API, preferring read-only calls.
- **Before pushing**: `main` auto-deploys to production and this touches the door
  lock path. Sanity-check with `node -c <file>` at minimum.
