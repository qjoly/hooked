import ActivityKit
import AppIntents
import Foundation

/// Allow once or deny a permission from the Lock Screen. A LiveActivityIntent runs in the app's
/// process, which can update the banner. The banner may be stale (no push), so the intent first
/// checks that its permission is still the pending one.
struct AnswerPermissionIntent: LiveActivityIntent {
    static var title: LocalizedStringResource = "Answer a permission"
    static var isDiscoverable = false

    @Parameter(title: "Session") var sessionId: String
    @Parameter(title: "Permission") var askId: String
    @Parameter(title: "Server") var baseURL: String
    @Parameter(title: "Allow") var allow: Bool

    init() {}

    init(sessionId: String, askId: String, baseURL: String, allow: Bool) {
        self.sessionId = sessionId
        self.askId = askId
        self.baseURL = baseURL
        self.allow = allow
    }

    func perform() async throws -> some IntentResult {
        do {
            let answered = try await answer()
            await show(answered ? (allow ? "Allowed" : "Denied") : "Already answered", answered: true)
        } catch {
            await show("Couldn't reach hooked, try again", answered: false)
        }
        return .result()
    }

    /// False when the permission is no longer pending.
    private func answer() async throws -> Bool {
        guard let base = URL(string: baseURL) else { throw URLError(.badURL) }
        let (data, _) = try await URLSession.shared.data(for: URLRequest(url: base.appendingPathComponent("api/sessions"), timeoutInterval: 15))
        let sessions = (try JSONSerialization.jsonObject(with: data) as? [String: Any])?["sessions"] as? [[String: Any]] ?? []
        let question = sessions.first { $0["id"] as? String == sessionId }?["question"] as? [String: Any]
        guard question?["id"] as? String == askId else { return false }
        // Option order is the server contract: 0 allow once, 1 allow always, 2 deny.
        var post = URLRequest(url: base.appendingPathComponent("api/reply"), timeoutInterval: 15)
        post.httpMethod = "POST"
        post.setValue("application/json", forHTTPHeaderField: "Content-Type")
        post.httpBody = try JSONSerialization.data(withJSONObject: [
            "id": sessionId, "selections": [["multi": false, "indices": [allow ? 0 : 2]]],
        ])
        let (_, resp) = try await URLSession.shared.data(for: post)
        guard (resp as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return true
    }

    private func show(_ status: String, answered: Bool) async {
        for a in Activity<SessionActivityAttributes>.activities where a.attributes.sessionId == sessionId {
            var s = a.content.state
            s.status = status
            s.updated = Date()
            if answered {
                s.askId = nil
                s.detail = nil
                s.state = allow ? "working" : "waiting"
                s.since = Date()
            }
            await a.update(.init(state: s, staleDate: nil))
        }
    }
}
