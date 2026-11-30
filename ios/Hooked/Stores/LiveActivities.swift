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
        let attrs = SessionActivityAttributes(sessionId: s.id, title: s.displayTitle, server: server.label, serverId: server.id.uuidString,
                                              baseURL: server.baseURL?.absoluteString)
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
            let cur = a.content.state
            if next.state == cur.state && next.status == cur.status && next.askId == cur.askId { continue }
            Task { await a.update(.init(state: next, staleDate: nil)) }
        }
    }

    static func content(_ s: Session) -> SessionActivityAttributes.ContentState {
        let decision = s.hasPlan || s.hasQuestion || s.question != nil || s.hasPr
        let status: String
        var detail: String?
        let permission = s.question.flatMap { $0.isPermission ? $0 : nil }
        if s.hasPlan { status = "Plan to approve" }
        else if let q = permission {
            status = q.questions.first?.question.replacingOccurrences(of: " — allow?", with: "") ?? "Permission: \(q.toolName ?? "a tool")"
            detail = q.questions.first?.options.first?.description.flatMap { $0 == "Run this call only." ? nil : String($0.prefix(200)) }
        }
        else if let q = s.question { status = q.questions.first?.question ?? "Question" }
        else if let pr = s.pr { status = "Pull request: \(pr.title.isEmpty ? pr.repo : pr.title)" }
        else if s.state == .working { status = s.activity ?? s.currentTool ?? s.todo?.current ?? "Working…" }
        else { status = (s.lastReply ?? s.lastPrompt ?? "").replacingOccurrences(of: "\n", with: " ").prefix(140).description }
        return .init(state: decision ? "decision" : s.state.rawValue, status: status.isEmpty ? StateStyle.of(s.state).label : status,
                     since: s.lastActivity ?? Date(), updated: Date(), detail: detail, askId: permission?.id.nilIfEmpty)
    }
}
