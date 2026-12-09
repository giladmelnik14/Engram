import SwiftUI
import WebKit

/// Hosts the Stride Coach web app. After the athlete signs in, it pairs this
/// iPhone with their account automatically: it uses the web session to ask
/// the server for a device token, which WorkoutSync then sends with workouts.
struct WebAppView: UIViewRepresentable {
    let url: URL

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default() // keep the session between launches
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = context.coordinator
        view.allowsBackForwardNavigationGestures = true
        view.load(URLRequest(url: url))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {
        if context.coordinator.lastRequested != url {
            context.coordinator.lastRequested = url
            view.load(URLRequest(url: url))
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var lastRequested: URL?
        private var pairing = false

        func webView(_ webView: WKWebView, didFinish _: WKNavigation!) {
            guard Keychain.deviceToken == nil, !pairing else { return }
            webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { cookies in
                guard let sid = cookies.first(where: { $0.name == "sid" && Config.serverURL.host == $0.domain }) else { return }
                self.pairing = true
                Task {
                    defer { self.pairing = false }
                    if let token = await Self.requestDeviceToken(sessionCookie: sid.value) {
                        Keychain.deviceToken = token
                        WorkoutSync.shared.start() // asks for Health access the first time
                    }
                }
            }
        }

        // OAuth (Garmin, Strava) opens provider pages; keep those in the web view
        // but send any other external link to Safari.
        func webView(_: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url, action.navigationType == .linkActivated else { return .allow }
            let allowed = [Config.serverURL.host, "connect.garmin.com", "www.strava.com"]
            if allowed.contains(url.host) { return .allow }
            await UIApplication.shared.open(url)
            return .cancel
        }

        private static func requestDeviceToken(sessionCookie: String) async -> String? {
            var req = URLRequest(url: Config.serverURL.appendingPathComponent("api/me/device-token"))
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("sid=\(sessionCookie)", forHTTPHeaderField: "Cookie")
            req.httpBody = Data("{}".utf8)
            guard let (data, resp) = try? await URLSession.shared.data(for: req),
                  (resp as? HTTPURLResponse)?.statusCode == 201,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            else { return nil }
            return json["deviceToken"] as? String
        }
    }
}
