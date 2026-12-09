# Stride Coach

A training companion for runners. It notices when a workout finishes on a **Garmin**, an **Apple Watch**, or anything that syncs to **Strava**. Then it asks a few questions about how the session went, **adjusts the upcoming training plan** and **recommends what to do next**.

```
 Garmin watch ─sync─▶ Garmin Connect ─push/ping─▶ /webhooks/garmin ┐
 Any device ──sync─▶ Strava ──────────event────▶ /webhooks/strava ├─▶ dedupe ─▶ match to plan (athlete's time zone) ─▶ open check-in
 Apple Watch ─HealthKit─▶ iPhone app ──────────▶ /webhooks/apple  ┘                                                        │
                                                                                     Web Push · iPhone notification · live SSE ◀─┘
                       answers ─▶ load + readiness ─▶ flags ─▶ plan adjustments + recommendations
```

## Run it

Requires Node 22.18+ (it runs the TypeScript directly, with no build step).

```bash
cd athlete-coach
npm install
npm start                      # http://localhost:8787, in-memory store saved to data/db.json
npm test                       # 82 tests (one is skipped without Postgres; 96 with TEST_DATABASE_URL set)
npm run typecheck
```

With Postgres:

```bash
docker compose up -d
DATABASE_URL=postgres://stride:stride@localhost:5432/stride npm start          # migrations run on start
TEST_DATABASE_URL=postgres://stride:stride@localhost:5432/stride npm test      # 96 tests, including Postgres
```

Create an account, set a goal, then use the **Device simulator** card to fake a watch sync and walk through the loop. Without an email provider configured, verification and password-reset emails are printed to the server console. Production configuration is in [`.env.example`](.env.example).

## What's in it

| Area | Where |
|---|---|
| Accounts: email + scrypt password, httpOnly session cookie, rate limits, email verification, password reset, every athlete route scoped to `/api/me` | `src/auth.ts`, `src/mail.ts`, `src/app.ts` |
| Your data: JSON export, account deletion (deregisters Garmin, revokes Strava, emails a confirmation), privacy policy | `src/services/account.ts`, `web/privacy.html` |
| Running several instances: events over Postgres LISTEN/NOTIFY, shared rate limits, durable job queue with retries | `src/events.ts`, `src/jobs.ts` |
| Storage: async `Repo` interface, with Postgres (migrations, transactions, per-athlete advisory locks) and an in-memory version for dev and tests | `src/repo/`, `migrations/` |
| Garmin: OAuth 2.0 PKCE linking, push and ping webhooks, deregistration, permission changes, token refresh | `src/integrations/integrations.ts`, `src/providers/garmin.ts` |
| Strava: OAuth linking, webhook validation, activity create and delete events, revocation, token refresh, 7-day data expiry | same, plus `src/providers/strava.ts` |
| Apple Watch: iPhone app (SwiftUI shell around the web app, HealthKit background delivery, automatic pairing, local notifications) | `ios/` |
| Web Push: VAPID, subscriptions limited to real push services, dead subscriptions pruned | `src/push.ts`, `web/sw.js` |
| Coaching engine: questions, load and readiness, adjustment rules, recommendations, plan generator | `src/engine/` |
| Web app (PWA) | `web/` |

### Detecting a finished workout
- **Garmin** pushes activity summaries, or sends a callback URL (ping mode) that we fetch. We only ever call back to Garmin's own API host.
- **Strava** sends an event. We queue it and answer at once, as Strava requires an answer within 2 seconds; a worker then fetches the activity. Garmin ping callbacks are queued the same way. Jobs that fail are retried with backoff (30 s up to about 2 h), on whichever instance is free.
- **Apple Watch:** the iPhone app wakes on HealthKit background delivery and uploads new workouts with its device token. Only a hash of the token is stored.
- **Duplicates:** the same run often arrives twice, once from the watch maker and once from Strava. A workout from another provider that starts within 3 minutes and has a similar duration is recorded as a duplicate and opens no second check-in. If Strava's copy arrived first, the device's own copy takes over the check-in and the planned session, because Strava's copy will expire.
- Workouts are matched to plan days in the **athlete's time zone**.

### Asking, adapting, recommending
- **Questions.** The check-in adapts to the session: effort, soreness, pain (with location, severity and gait follow-ups), sleep and energy. It also asks "as planned?" when a session was planned, about heat or hills when heart rate was high on an easy day, and about fueling on runs of 75 minutes or more.
- **Load and readiness.** Load is session-RPE × minutes, estimated from heart rate until the athlete answers. The acute:chronic workload ratio (ACWR) is used once there are 3 weeks of history.

| Signal | Change to the plan |
|---|---|
| Significant pain (≥5/10 or changed gait) | Next day rest, day after cross-training, no hard running this week |
| Minor pain | Next hard session within 3 days → easy, 20% shorter |
| ACWR > 1.5 | Coming week −20%, first quality session → easy |
| Low readiness | Tomorrow's quality session moves 2–3 days later |
| Effort above plan for several sessions | Next quality session → easy |
| One session much harder than planned | Next quality session within 2 days is softened. Ignored if heat or terrain explains it |
| Consistently easier than planned, fresh | Next long run +10% (max +15 min) |

Every change records the before and after values and a plain-language reason. Recommendations cover refueling, hydration, sleep, mobility, fueling practice, and injury guidance that sends the athlete to a physio when pain persists.

## Strava and Garmin rules

These are what the code does to follow the [Strava API Agreement](https://www.strava.com/legal/api) (effective 1 June 2026) and Garmin's program terms. They are not legal advice: have someone qualified review them before launch.

| Rule | How it's handled |
|---|---|
| Strava data may be cached for at most **7 days** (§6.2), and "Strava Data" includes anything derived from it (§5) | An hourly job deletes Strava workouts 7 days after we receive them, along with their check-ins (the answers and results were computed with Strava data). The planned session stays marked done. If Garmin or Apple also sent the workout, that copy keeps the history. |
| Training load needs 4 weeks of history | Older Strava activities are fetched at check-in time for that one calculation and never stored. If Strava can't be reached, load is computed from what we have. |
| Deletions on Strava reflected within 48 h (§6.3) | `delete` events remove the workout and check-in at once, and reopen the planned session (or mark it missed if it's past). |
| Delete Strava data on revocation or user request (§7.4) | Disconnecting, revoking access on Strava, and deleting the account all delete it immediately. Revocation uses `POST /oauth/revoke` (Basic auth), which replaces `/oauth/deauthorize` (retired 1 June 2027). |
| No AI/ML use of Strava data; no analytics or sharing (§5) | The coaching engine is fixed rules. Strava data is shown only to its own athlete. **Do not add an LLM or analytics over this data.** |
| Users can export and delete; written confirmation of deletion (§2) | Settings → Your data: JSON export, and account deletion with a confirmation email. |
| Privacy policy with Strava's usage-data statement, and a support contact (§6.5, §7.3, §2.4) | `/privacy` (fill in the bracketed operator details), and `SUPPORT_EMAIL` shown in the app. |
| Attribution | Workouts show "View on Strava" in bold Strava orange, and Garmin-recorded data names Garmin and the device (also when it came through Strava). |
| Garmin: deregister on disconnect and account deletion | `DELETE /wellness-api/rest/user/registration` on both. Deregistration and permission-change webhooks are handled, and the app warns when activity sharing is switched off in Garmin Connect. |

## Security notes
- Passwords use scrypt. Session and device tokens are stored only as SHA-256 hashes.
- **CSRF:** state-changing API calls must send JSON, and sessions use SameSite=Lax cookies.
- **CSP:** `script-src 'self'`, with no inline scripts or styles.
- OAuth `state` is single-use, expires after 10 minutes, and is bound to the signed-in athlete, so a link can't be planted in someone else's account.
- **No SSRF through webhooks:** Garmin ping callbacks only go to Garmin's API host, and push endpoints are restricted to the browsers' push services.
- Garmin webhooks require `?secret=`, because Garmin doesn't sign requests. Strava events are filtered by subscription id, and the activity is always re-fetched from Strava with our own token.
- **Email links** (verification, password reset) are random 256-bit tokens, stored only as hashes, single-use, and expire (48 h and 1 h). A reset signs out every other session. "Forgot password" gives the same answer whether or not the account exists, and sends at most 3 emails per account per hour.
- **Rate limits** (shared across instances): sign-in 10 per 15 minutes per IP and email; sign-up 20 per hour per IP; reset requests 20 per hour per IP. Behind a load balancer, set `TRUST_PROXY=true` so the limits see the client's address.
- **Account deletion** needs the password again.

## Provider setup
- **Garmin:** apply to the [Connect Developer Program](https://developer.garmin.com/gc-developer-program/overview) and create an OAuth 2.0 (PKCE) app. Set the redirect URI to `PUBLIC_URL/oauth/garmin/callback`. In the portal, point the Activity push/ping, Deregistration and User Permissions endpoints to `PUBLIC_URL/webhooks/garmin?secret=GARMIN_WEBHOOK_SECRET`.
  - Endpoints follow Garmin's OAuth2 PKCE specification (checked December 2026): authorize at `https://connect.garmin.com/oauth2Confirm`, tokens at `https://connectapi.garmin.com/di-oauth2-service/oauth/token` (access tokens last 24 h and are refreshed 10 minutes early), and `user/id`, `user/permissions` and `user/registration` under `https://apis.garmin.com/wellness-api/rest/`. Each can be overridden in env if Garmin changes them.
- **Strava:** create an API application, then create the webhook subscription once:
  ```bash
  curl -X POST https://www.strava.com/api/v3/push_subscriptions \
    -F client_id=$STRAVA_CLIENT_ID -F client_secret=$STRAVA_CLIENT_SECRET \
    -F callback_url=$PUBLIC_URL/webhooks/strava -F verify_token=$STRAVA_VERIFY_TOKEN
  ```
  Put the returned id in `STRAVA_SUBSCRIPTION_ID`. Review the [Strava API Agreement](https://www.strava.com/legal/api) before launch. It limits how athlete data may be used and shown (for example, to other users), and new apps start with a low athlete limit until Strava reviews them.
- **Apple Watch:** see [`ios/README.md`](ios/README.md).
- **Email:** create a [Resend](https://resend.com) account, verify your sending domain, and set `RESEND_API_KEY` and `MAIL_FROM`. Another provider only needs a new `Mailer` in `src/mail.ts`.
- **Web Push:** run `npx web-push generate-vapid-keys` and set the `VAPID_*` variables. On iPhone, web push only works after the athlete adds the web app to the Home Screen; the native iPhone app uses local notifications instead.

## Running in production
- Run as many instances as you like behind a load balancer, all on the same `DATABASE_URL`. Each one serves HTTP, streams live updates to its own browsers (events from other instances arrive over Postgres LISTEN/NOTIFY), and works the job queue. Set `RUN_WORKER=false` on instances that should only serve HTTP.
- All instances need the same `VAPID_*` keys (development keys are generated per instance).
- On shutdown an instance finishes its current job and closes live-update streams; browsers reconnect to another instance.
- Migrations run on start; concurrent starts wait on an advisory lock.

## Known limits
- **iPhone app not compiled:** there was no Mac with Xcode available where it was written.
- **Email verification is not enforced:** unverified accounts see a banner but can use everything.
- **Not medical advice:** the guidance is general training advice.
