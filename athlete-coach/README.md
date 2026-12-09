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
npm test                       # 51 tests (59 with TEST_DATABASE_URL set, adding the Postgres suite)
npm run typecheck
```

With Postgres:

```bash
docker compose up -d
DATABASE_URL=postgres://stride:stride@localhost:5432/stride npm start          # migrations run on start
TEST_DATABASE_URL=postgres://stride:stride@localhost:5432/stride npm test      # 59 tests, including Postgres
```

Create an account, set a goal, then use the **Device simulator** card to fake a watch sync and walk through the loop. Production configuration is in [`.env.example`](.env.example).

## What's in it

| Area | Where |
|---|---|
| Accounts: email + scrypt password, httpOnly session cookie, login rate limit, every athlete route scoped to `/api/me` | `src/auth.ts`, `src/app.ts` |
| Storage: async `Repo` interface, with Postgres (migrations, transactions, per-athlete advisory locks) and an in-memory version for dev and tests | `src/repo/`, `migrations/` |
| Garmin: OAuth 2.0 PKCE linking, push and ping webhooks, deregistration, permission changes, token refresh | `src/integrations/integrations.ts`, `src/providers/garmin.ts` |
| Strava: OAuth linking, webhook validation, activity events, deauthorization, token refresh | same, plus `src/providers/strava.ts` |
| Apple Watch: iPhone app (SwiftUI shell around the web app, HealthKit background delivery, automatic pairing, local notifications) | `ios/` |
| Web Push: VAPID, subscriptions limited to real push services, dead subscriptions pruned | `src/push.ts`, `web/sw.js` |
| Coaching engine: questions, load and readiness, adjustment rules, recommendations, plan generator | `src/engine/` |
| Web app (PWA) | `web/` |

### Detecting a finished workout
- **Garmin** pushes activity summaries, or sends a callback URL (ping mode) that we fetch. We only ever call back to Garmin's own API host.
- **Strava** sends an event. We acknowledge it immediately, as Strava requires an answer within 2 seconds, then fetch the activity in the background.
- **Apple Watch:** the iPhone app wakes on HealthKit background delivery and uploads new workouts with its device token. Only a hash of the token is stored.
- **Duplicates:** the same run often arrives twice, once from the watch maker and once from Strava. A workout from another provider that starts within 3 minutes and has a similar duration is recorded as a duplicate and opens no second check-in.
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

## Security notes
- Passwords use scrypt. Session and device tokens are stored only as SHA-256 hashes.
- **CSRF:** state-changing API calls must send JSON, and sessions use SameSite=Lax cookies.
- **CSP:** `script-src 'self'`, with no inline scripts or styles.
- OAuth `state` is single-use, expires after 10 minutes, and is bound to the signed-in athlete, so a link can't be planted in someone else's account.
- **No SSRF through webhooks:** Garmin ping callbacks only go to Garmin's API host, and push endpoints are restricted to the browsers' push services.
- Garmin webhooks require `?secret=`, because Garmin doesn't sign requests. Strava events are filtered by subscription id, and the activity is always re-fetched from Strava with our own token.

## Provider setup
- **Garmin:** apply to the [Connect Developer Program](https://developer.garmin.com/gc-developer-program/overview) and create an OAuth 2.0 (PKCE) app. Set the redirect URI to `PUBLIC_URL/oauth/garmin/callback`. In the portal, point the Activity push/ping, Deregistration and User Permissions endpoints to `PUBLIC_URL/webhooks/garmin?secret=GARMIN_WEBHOOK_SECRET`.
  - ⚠ Garmin's docs were not reachable while this was written. The default authorize URL (`connect.garmin.com/oauth2Confirm`), token URL (`diauth.garmin.com/...`) and the deregistration and user-id paths come from Garmin's OAuth2 PKCE spec as I remember it, and public sources disagree on the token host. Check them against the spec in your developer portal; each one can be overridden in env.
- **Strava:** create an API application, then create the webhook subscription once:
  ```bash
  curl -X POST https://www.strava.com/api/v3/push_subscriptions \
    -F client_id=$STRAVA_CLIENT_ID -F client_secret=$STRAVA_CLIENT_SECRET \
    -F callback_url=$PUBLIC_URL/webhooks/strava -F verify_token=$STRAVA_VERIFY_TOKEN
  ```
  Put the returned id in `STRAVA_SUBSCRIPTION_ID`. Review the [Strava API Agreement](https://www.strava.com/legal/api) before launch. It limits how athlete data may be used and shown (for example, to other users), and new apps start with a low athlete limit until Strava reviews them.
- **Apple Watch:** see [`ios/README.md`](ios/README.md).
- **Web Push:** run `npx web-push generate-vapid-keys` and set the `VAPID_*` variables. On iPhone, web push only works after the athlete adds the web app to the Home Screen; the native iPhone app uses local notifications instead.

## Known limits
- **iPhone app not compiled:** there was no Xcode in the environment where it was written.
- **Single-process limits:** the login rate limiter, the SSE fan-out and background webhook work run in-process. To run more than one instance, move them to Redis or a queue.
- **No account recovery:** there is no password reset or email verification yet.
- **Not medical advice:** the guidance is general training advice.
