import ActivityKit
import Foundation

/// Sessions followed on the Lock Screen. Without push (free Apple team), the app is the only one
/// updating them: on every sessions refresh while it runs. Once suspended they show their age.
@MainActor
enum LiveActivities {
    static var available: Bool { ActivityAuthorizationInfo().areActivitiesEnabled }

    private static func activity(_ id: String) -> Activity<SessionActivityAttributes>? {
        Activity<SessionActivityAttributes>.activities.first { $0.attributes.sessionId == id }
    }

    static func isFollowing(_ id: String) -> Bool { activity(id) != nil }

    static func follow(_ s: Session, server: ServerConfig) throws {
        guard activity(s.id) == nil else { return }
        let attrs = SessionActivityAttributes(sessionId: s.id, title: s.displayTitle, server: server.label, serverId: server.id.uuidString)
        _ = try Activity.request(attributes: attrs, content: .init(state: content(s), staleDate: nil))
    }

    static func stop(_ id: String) {
        guard let a = activity(id) else { return }
        Task { await a.end(nil, dismissalPolicy: .immediate) }
    }

    /// Called with each fresh sessions list of `serverId`. An ended or vanished session ends its banner.
    static func update(_ sessions: [Session], serverId: UUID) {
        let byId = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        for a in Activity<SessionActivityAttributes>.activities where a.attributes.serverId == serverId.uuidString {
            guard let s = byId[a.attributes.sessionId], s.state != .ended, s.state != .past else {
                Task { await a.end(nil, dismissalPolicy: .default) }
                continue
            }
            let next = content(s)
            if next.state == a.content.state.state && next.status == a.content.state.status { continue }
            Task { await a.update(.init(state: next, staleDate: nil)) }
        }
    }

    static func content(_ s: Session) -> SessionActivityAttributes.ContentState {
        let decision = s.hasPlan || s.hasQuestion || s.question != nil
        let status: String
        if s.hasPlan { status = "Plan to approve" }
        else if let q = s.question { status = q.isPermission ? "Permission: \(q.toolName ?? "a tool")" : (q.questions.first?.question ?? "Question") }
        else if s.state == .working { status = s.activity ?? s.currentTool ?? s.todo?.current ?? "Working…" }
        else { status = (s.lastReply ?? s.lastPrompt ?? "").replacingOccurrences(of: "\n", with: " ").prefix(140).description }
        return .init(state: decision ? "decision" : s.state.rawValue, status: status.isEmpty ? StateStyle.of(s.state).label : status,
                     since: s.lastActivity ?? Date(), updated: Date())
    }
}
