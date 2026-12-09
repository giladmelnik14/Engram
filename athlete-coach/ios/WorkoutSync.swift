// Stride Coach — iOS companion: forwards finished Apple Watch workouts.
//
// HealthKit has no server API, so the iPhone app is the bridge. It registers
// an HKObserverQuery with background delivery; when the Watch saves a
// finished HKWorkout, iOS wakes the app, which reads new workouts with an
// anchored query and POSTs them to the backend's /webhooks/apple endpoint.
//
// Setup in Xcode:
//   1. Add the HealthKit capability and enable "Background Delivery".
//   2. Info.plist: NSHealthShareUsageDescription.
//   3. Call WorkoutSync.shared.start() from application(_:didFinishLaunchingWithOptions:)
//      — observers must be re-registered on every launch, including background launches.
//
// NOTE: written against the HealthKit API but not compiled in this repo (no Xcode here).

import Foundation
import HealthKit

final class WorkoutSync {
    static let shared = WorkoutSync()

    private let store = HKHealthStore()
    private let anchorKey = "WorkoutSync.anchor"
    /// Backend base URL and the device token shown on the app's Devices tab.
    var baseURL = URL(string: "https://your-server.example.com")!
    var deviceToken: String? { UserDefaults.standard.string(forKey: "deviceToken") }

    func start() {
        guard HKHealthStore.isHealthDataAvailable() else { return }
        let read: Set<HKObjectType> = [
            HKObjectType.workoutType(),
            HKQuantityType(.heartRate),
            HKQuantityType(.distanceWalkingRunning),
            HKQuantityType(.activeEnergyBurned),
        ]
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
        // On first sync, skip history: only workouts from the last day get a check-in.
        let since = UserDefaults.standard.object(forKey: "WorkoutSync.since") as? Date ?? {
            let d = Date().addingTimeInterval(-86_400)
            UserDefaults.standard.set(d, forKey: "WorkoutSync.since")
            return d
        }()
        let recent = HKQuery.predicateForSamples(withStart: since, end: nil)
        let query = HKAnchoredObjectQuery(
            type: .workoutType(), predicate: recent, anchor: loadAnchor(), limit: HKObjectQueryNoLimit
        ) { [weak self] _, samples, _, newAnchor, _ in
            guard let self, let workouts = samples as? [HKWorkout], !workouts.isEmpty else { completion(); return }
            Task {
                var payload: [[String: Any]] = []
                for w in workouts { payload.append(await self.encode(w)) }
                // Only advance the anchor once the server has the workouts, so nothing is lost.
                if await self.post(payload) { self.saveAnchor(newAnchor) }
                completion() // tell HealthKit we're done, or background delivery backs off
            }
        }
        store.execute(query)
    }

    private func encode(_ w: HKWorkout) async -> [String: Any] {
        var json: [String: Any] = [
            "uuid": w.uuid.uuidString,
            "activityType": Self.name(of: w.workoutActivityType),
            "start": ISO8601DateFormatter().string(from: w.startDate),
            "end": ISO8601DateFormatter().string(from: w.endDate),
            "durationSec": Int(w.duration),
        ]
        if let d = w.statistics(for: HKQuantityType(.distanceWalkingRunning))?.sumQuantity() {
            json["distanceM"] = d.doubleValue(for: .meter())
        }
        if let e = w.statistics(for: HKQuantityType(.activeEnergyBurned))?.sumQuantity() {
            json["energyKcal"] = e.doubleValue(for: .kilocalorie())
        }
        let bpm = HKUnit.count().unitDivided(by: .minute())
        if let hr = w.statistics(for: HKQuantityType(.heartRate)) {
            if let avg = hr.averageQuantity() { json["avgHr"] = Int(avg.doubleValue(for: bpm)) }
            if let max = hr.maximumQuantity() { json["maxHr"] = Int(max.doubleValue(for: bpm)) }
        }
        return json
    }

    private func post(_ workouts: [[String: Any]]) async -> Bool {
        guard let token = deviceToken else { return false }
        var req = URLRequest(url: baseURL.appendingPathComponent("webhooks/apple"))
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["workouts": workouts])
        guard let (_, resp) = try? await URLSession.shared.data(for: req) else { return false }
        return (resp as? HTTPURLResponse)?.statusCode == 200
    }

    private static func name(of type: HKWorkoutActivityType) -> String {
        switch type {
        case .running: return "running"
        case .cycling: return "cycling"
        case .swimming: return "swimming"
        case .traditionalStrengthTraining, .functionalStrengthTraining: return "strengthTraining"
        case .walking: return "walking"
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
