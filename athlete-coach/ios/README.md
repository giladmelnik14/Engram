# Stride Coach for iPhone

A native shell around the web app, plus the HealthKit bridge for Apple Watch.

- **Sign in once.** The app hosts the web app in a `WKWebView`. After sign-in it uses that session to pair itself (`POST /api/me/device-token`) and stores the device token in the Keychain. Nothing to copy or paste.
- **Workouts sync themselves.** `WorkoutSync` registers an `HKObserverQuery` with background delivery. When the Watch saves a workout, iOS wakes the app, which uploads new workouts to `/webhooks/apple`.
- **Check-in prompt.** For each check-in the server opens, the app shows a local notification. Tapping it opens that check-in.

## Build

```bash
brew install xcodegen
cd ios && xcodegen          # creates StrideCoach.xcodeproj
open StrideCoach.xcodeproj
```

1. Set your team and a bundle id (`project.yml` uses `com.example.stridecoach`).
2. Set `StrideServerURL` in `project.yml` to your server. It must be HTTPS.
3. The HealthKit capability and background delivery are already in `StrideCoach.entitlements`. Enable HealthKit for the App ID in the Apple Developer portal.
4. Run on a real iPhone paired with an Apple Watch. The simulator has no Watch workouts, but you can save a test `HKWorkout` from code or the Health app.

> This code was written against the iOS 17 SDK but **has not been compiled yet**: there was no Xcode in the environment where it was written. Expect to fix small compile errors on the first build.
