# Stride Coach

A training companion for runners. It notices when a workout finishes on a **Garmin** or **Apple Watch**, asks a few questions about how it went, **adjusts the upcoming training plan** and **recommends what to do next**.

```
 Garmin watch ──sync──▶ Garmin Connect ──push──▶ POST /webhooks/garmin ┐
                                                                       ├─▶ ingest ─▶ match to plan ─▶ open check-in ─▶ live prompt (SSE + notification)
 Apple Watch ──HealthKit──▶ iPhone companion ──▶ POST /webhooks/apple  ┘
                                                                                          │
                     answers ─▶ load + readiness ─▶ flags ─▶ plan adjustments + recommendations
```

## Run it

Requires Node 22.18+ (it runs the TypeScript directly, with no build step).

```bash
cd athlete-coach
npm install        # dev tools only (TypeScript); the server has no runtime dependencies
npm start          # http://localhost:8787
npm test           # 25 tests: engine, providers, coaching loop, HTTP
npm run typecheck
```

Open the app, create a plan, then use the **Device simulator** card. It builds the same payload a Garmin watch pushes and sends it through the real Garmin parser, so you can walk through the whole loop without hardware.

## How it works

### 1. Detecting a finished workout
| Source | Mechanism | Code |
|---|---|---|
| Garmin | Garmin Connect Developer Program, Activity API in **push** mode. Garmin POSTs activity summaries when the watch syncs. Ingest is idempotent (dedupes on `summaryId`) because Garmin retries. | `src/providers/garmin.ts` |
| Apple Watch | HealthKit has no server API. The iPhone companion uses `HKObserverQuery` with background delivery and an anchored query, then POSTs new workouts with the athlete's device token. | `ios/WorkoutSync.swift`, `src/providers/apple.ts` |

Each new workout is matched to the planned session for that day (same day, compatible sport, closest duration). Earlier sessions that never got a workout are marked missed. A check-in opens, and the app is told live over Server-Sent Events.

### 2. Asking questions
The check-in adapts to what the device recorded (`src/engine/questions.ts`):
- Always: effort (RPE 1–10), leg soreness, pain, sleep, energy
- If the session was planned: *did you do it as planned / cut short / more / different?*
- If pain is reported: location, severity and *did it change how you moved?*
- If heart rate was high for an easy session: *hot, hilly, unwell or stressed?*
- If the session was 75 minutes or longer: *did you fuel during it?*

### 3. Adjusting the plan
- **Load** (`src/engine/load.ts`): session-RPE × minutes, estimated from heart rate until the athlete answers. It tracks 7-day acute load, 28-day chronic load and their ratio (ACWR, only once there are 3 weeks of history). **Readiness** (0–100) combines sleep, energy, soreness, pain and load.
- **Rules** (`src/engine/adjust.ts`) run from most to least protective, and each session changes at most once per check-in:

| Signal | Change |
|---|---|
| Significant pain (≥5/10 or changed gait) | Next day rest, day after cross-training, no hard running this week |
| Minor pain | Next hard session within 3 days → easy, 20% shorter |
| ACWR > 1.5 | Coming week −20%, first quality session → easy |
| Low readiness | Tomorrow's quality session moves 2–3 days later (swapped with an easy day) |
| Effort above plan for several sessions (overreaching) | Next quality session → easy |
| One session much harder than planned | Next quality session within 2 days is softened. Ignored if heat or terrain explains it |
| Consistently easier than planned, fresh, load steady | Next long run +10% (max +15 min) |

Every change records the before and after values and a plain-language reason, which the app shows next to the session.

### 4. Recommendations
`src/engine/recommend.ts` covers refueling (scaled to duration and intensity), hydration (electrolytes when hot), sleep, mobility, fueling practice on long runs, injury guidance that sends the athlete to a physio when pain persists, and "don't make up missed minutes."

### Plans
`src/engine/plan.ts` generates a periodized plan (base → build → peak → taper) for 5K / 10K / half / marathon. Volume grows about 7% a week, every fourth week is a recovery week, the long run is on Sunday and quality sessions are on Tuesday and Thursday.

## API

| | |
|---|---|
| `POST /webhooks/garmin?secret=…` | Garmin activity push |
| `POST /webhooks/apple` | Apple Watch workouts (`Authorization: Bearer <deviceToken>`) |
| `GET /api/bootstrap` | Current athlete (creates a demo athlete on first visit) |
| `GET/POST /api/athletes/:id/plan` | Read / generate plan `{race, raceDate, daysPerWeek, currentWeeklyMin}` |
| `GET /api/athletes/:id/checkins?status=pending` | Open check-ins |
| `POST /api/checkins/:id/answers` | Submit answers → flags, load, adjustments, recommendations |
| `GET /api/athletes/:id/events` | SSE stream: `workout.finished`, `checkin.completed`, `plan.updated` |
| `POST /api/athletes/:id/simulate` | Dev only: fake a Garmin push `{scenario: as_planned\|hot_day\|long_run}` |

Config: `PORT`, `DATA_FILE`, `GARMIN_WEBHOOK_SECRET`, `ENABLE_SIMULATOR` (on by default unless `NODE_ENV=production`).

## Before production

This is an MVP. These gaps are deliberate and still need work:
- **User accounts.** The app is single-athlete with no login. The API trusts athlete ids in the URL. Add auth before exposing it.
- **Garmin access.** This needs approval in the Garmin Connect Developer Program, OAuth to link each user (the code currently assumes the Garmin `userId` is already mapped), and handling for Garmin's deregistration and ping-mode callbacks.
- **iOS app.** `ios/WorkoutSync.swift` is the HealthKit bridge only. It needs an Xcode project and UI, and it has **not been compiled** here.
- **Push notifications.** Live prompts use SSE plus the browser Notification API, which works only while the app is open. Background alerts need Web Push (VAPID) or APNs from the iOS app.
- **Timezones.** Workouts are matched to plan days by UTC date. Store the athlete's timezone and use it.
- **Storage.** The JSON file store is single-process. Swap it for Postgres; the `Store` class is the only place that would change.
- The guidance is general training advice, not medical advice.
