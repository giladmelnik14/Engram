// Forwards finished Apple Watch workouts to the Stride Coach server.
//
// HealthKit has no server API, so the iPhone is the bridge. An HKObserverQuery
// with background delivery wakes the app when the Watch saves a workout; an
// anchored query reads only what is new; the workouts are POSTed to
// /webhooks/apple with the device token. For each check-in the server opens,
// the app shows a local notification that leads straight to it.

import Foundation
import HealthKit
import UserNotifications

final class WorkoutSync {
    static let shared = WorkoutSync()

    private let store = HKHealthStore()
    private let anchorKey = "WorkoutSync.anchor"
    private let sinceKey = "WorkoutSync.since"
    private var started = false

    func start() {
        guard HKHealthStore.isHealthDataAvailable(), !started else { return }
        started = true
        let read: Set<HKObjectType> = [
            HKObjectType.workoutType(),
            HKQuantityType(.heartRate),
            HKQuantityType(.distanceWalkingRunning),
            HKQuantityType(.distanceCycling),
            HKQuantityType(.activeEnergyBurned),
        ]
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        store.requestAuthorization(toShare: nil, read: read) { [weak self] ok, _ in
            guard ok, let self else { return }
            self.store.enableBackgroundDelivery(for: .workoutType(), frequency: .immediate) { _, _ in }
            let observer = HKObserverQuery(sampleType: .workoutType(), predicate: nil) { _, completion, error in
                guard error == nil else { completion(); return }
                self.syncNewWorkouts(completion: completion)
            }
            self.store.execute(observer)
        }
    }

    private func syncNewWorkouts(completion: @escaping () -> Void) {
        // First sync skips history: only workouts from the last day get a check-in.
        let since = UserDefaults.standard.object(forKey: sinceKey) as? Date ?? {
            let d = Date().addingTimeInterval(-86_400)
            UserDefaults.standard.set(d, forKey: sinceKey)
            return d
        }()
        let query = HKAnchoredObjectQuery(
            type: .workoutType(),
            predicate: HKQuery.predicateForSamples(withStart: since, end: nil),
            anchor: loadAnchor(),
            limit: HKObjectQueryNoLimit
        ) { [weak self] _, samples, _, newAnchor, _ in
            guard let self, let workouts = samples as? [HKWorkout], !workouts.isEmpty else { completion(); return }
            Task {
                let payload = workouts.map(self.encode)
                // Only advance the anchor once the server has them, so nothing is lost.
                if let checkIns = await self.post(payload) {
                    self.saveAnchor(newAnchor)
                    for c in checkIns { await self.notify(checkInId: c.id, title: c.title) }
                }
                completion() // HealthKit backs off background delivery if this isn't called
            }
        }
        store.execute(query)
    }

    private func encode(_ w: HKWorkout) -> [String: Any] {
        let iso = ISO8601DateFormatter()
        var json: [String: Any] = [
            "uuid": w.uuid.uuidString,
            "activityType": Self.name(of: w.workoutActivityType),
            "start": iso.string(from: w.startDate),
            "end": iso.string(from: w.endDate),
            "durationSec": Int(w.duration),
        ]
        let distanceType = w.workoutActivityType == .cycling ? HKQuantityType(.distanceCycling) : HKQuantityType(.distanceWalkingRunning)
        if let d = w.statistics(for: distanceType)?.sumQuantity() { json["distanceM"] = d.doubleValue(for: .meter()) }
        if let e = w.statistics(for: HKQuantityType(.activeEnergyBurned))?.sumQuantity() { json["energyKcal"] = e.doubleValue(for: .kilocalorie()) }
        let bpm = HKUnit.count().unitDivided(by: .minute())
        if let hr = w.statistics(for: HKQuantityType(.heartRate)) {
            if let avg = hr.averageQuantity() { json["avgHr"] = Int(avg.doubleValue(for: bpm)) }
            if let max = hr.maximumQuantity() { json["maxHr"] = Int(max.doubleValue(for: bpm)) }
        }
        return json
    }

    private struct CheckInRef: Decodable { let id: String; let title: String }
    private struct UploadResponse: Decodable { let checkIns: [CheckInRef] }

    /// Returns the check-ins the server opened, or nil if the upload failed.
    private func post(_ workouts: [[String: Any]]) async -> [CheckInRef]? {
        guard let token = Keychain.deviceToken else { return nil }
        var req = URLRequest(url: Config.serverURL.appendingPathComponent("webhooks/apple"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["workouts": workouts])
        guard let (data, resp) = try? await URLSession.shared.data(for: req), let http = resp as? HTTPURLResponse else { return nil }
        if http.statusCode == 401 { Keychain.deviceToken = nil } // unpaired elsewhere; re-pair on next sign-in
        guard http.statusCode == 200 else { return nil }
        return (try? JSONDecoder().decode(UploadResponse.self, from: data))?.checkIns ?? []
    }

    private func notify(checkInId: String, title: String) async {
        let content = UNMutableNotificationContent()
        content.title = "Workout finished"
        content.body = "\(title) — how did it go? Tap for a 1-minute check-in."
        content.sound = .default
        content.userInfo = ["checkInId": checkInId]
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: checkInId, content: content, trigger: nil))
    }

    private static func name(of type: HKWorkoutActivityType) -> String {
        switch type {
        case .running: return "running"
        case .cycling: return "cycling"
        case .swimming: return "swimming"
        case .traditionalStrengthTraining, .functionalStrengthTraining: return "strengthTraining"
        case .walking: return "walking"
        case .hiking: return "hiking"
        default: return "other"
        }
    }

    private func loadAnchor() -> HKQueryAnchor? {
        guard let data = UserDefaults.standard.data(forKey: anchorKey) else { return nil }
        return try? NSKeyedUnarchiver.unarchivedObject(ofClass: HKQueryAnchor.self, from: data)
    }

    private func saveAnchor(_ anchor: HKQueryAnchor?) {
        guard let anchor, let data = try? NSKeyedArchiver.archivedData(withRootObject: anchor, requiringSecureCoding: true) else { return }
        UserDefaults.standard.set(data, forKey: anchorKey)
    }
}
