// Stride Coach for iPhone: the web app in a native shell, plus the HealthKit
// bridge that turns finished Apple Watch workouts into check-ins.

import SwiftUI
import UserNotifications

@main
struct StrideCoachApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var router = Router.shared

    var body: some Scene {
        WindowGroup {
            WebAppView(url: router.url)
                .ignoresSafeArea(edges: .bottom)
        }
    }
}

/// Where the web view should be. A notification tap points it at a check-in.
@MainActor
final class Router: ObservableObject {
    static let shared = Router()
    @Published var url: URL = Config.serverURL

    func openCheckIn(_ id: String) {
        var c = URLComponents(url: Config.serverURL, resolvingAgainstBaseURL: false)!
        c.queryItems = [URLQueryItem(name: "checkin", value: id)]
        url = c.url!
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions _: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        // HealthKit observers must be registered on every launch, including
        // background launches triggered by background delivery.
        if Keychain.deviceToken != nil { WorkoutSync.shared.start() }
        return true
    }

    // Show the banner even when the app is open.
    func userNotificationCenter(_: UNUserNotificationCenter, willPresent _: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    func userNotificationCenter(_: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        if let id = response.notification.request.content.userInfo["checkInId"] as? String {
            await Router.shared.openCheckIn(id)
        }
    }
}

enum Config {
    static var serverURL: URL {
        let s = Bundle.main.object(forInfoDictionaryKey: "StrideServerURL") as? String ?? ""
        return URL(string: s) ?? URL(string: "https://your-server.example.com")!
    }
}
