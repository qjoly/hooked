import ActivityKit
import Foundation

/// A session followed on the Lock Screen (Live Activity). Shared by the app, which starts and
/// updates it, and the widget extension, which draws it.
struct SessionActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        /// SessionState raw value, or "decision" for a pending question, permission or plan.
        var state: String
        /// One line: the current tool, what is asked, or the start of the last reply.
        var status: String
        /// Start of the current state: the timer counts from here.
        var since: Date
        /// Last time the app refreshed it (the app is the only updater: no push).
        var updated: Date
    }

    var sessionId: String
    var title: String
    /// The server's name, and its id: a sessions list only updates its own server's banners.
    var server: String
    var serverId: String
}
