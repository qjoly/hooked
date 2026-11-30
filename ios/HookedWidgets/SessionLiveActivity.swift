import ActivityKit
import SwiftUI
import WidgetKit

@main
struct HookedWidgetsBundle: WidgetBundle {
    var body: some Widget { SessionLiveActivity() }
}

/// The Lock Screen banner and Dynamic Island of a followed session.
struct SessionLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: SessionActivityAttributes.self) { ctx in
            LockScreenView(attrs: ctx.attributes, state: ctx.state)
                .activityBackgroundTint(.black)
                .activitySystemActionForegroundColor(.white)
                .widgetURL(URL(string: "hooked://session/\(ctx.attributes.sessionId)?server=\(ctx.attributes.serverId)"))
        } dynamicIsland: { ctx in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { Dot(state: ctx.state.state).padding(.top, 6) }
                DynamicIslandExpandedRegion(.center) {
                    Text(ctx.attributes.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                }
                DynamicIslandExpandedRegion(.trailing) { Timer(since: ctx.state.since) }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(ctx.state.status).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        PermissionButtons(attrs: ctx.attributes, state: ctx.state)
                    }
                }
            } compactLeading: {
                Dot(state: ctx.state.state)
            } compactTrailing: {
                Timer(since: ctx.state.since).frame(maxWidth: 52)
            } minimal: {
                Dot(state: ctx.state.state)
            }
            .widgetURL(URL(string: "hooked://session/\(ctx.attributes.sessionId)?server=\(ctx.attributes.serverId)"))
        }
    }
}

private struct LockScreenView: View {
    let attrs: SessionActivityAttributes
    let state: SessionActivityAttributes.ContentState

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .center, spacing: 10) {
                Image(systemName: "cup.and.saucer.fill")
                    .font(.system(size: 15))
                    .frame(width: 34, height: 34)
                    .background(Circle().stroke(.white.opacity(0.25)))
                VStack(alignment: .leading, spacing: 1) {
                    Text("HOOKED · \(attrs.server.uppercased())").font(.caption2.weight(.semibold)).foregroundStyle(.white.opacity(0.6))
                    Text(attrs.title).font(.subheadline.weight(.semibold)).lineLimit(1)
                }
                Spacer(minLength: 6)
                HStack(spacing: 5) {
                    Dot(state: state.state)
                    Timer(since: state.since)
                }
                .padding(.horizontal, 9).padding(.vertical, 5)
                .background(Capsule().stroke(.white.opacity(0.2)))
            }
            Text(state.status).font(.headline).lineLimit(2)
            if let d = state.detail {
                Text(d).font(.caption.monospaced()).foregroundStyle(.white.opacity(0.75)).lineLimit(2)
            }
            PermissionButtons(attrs: attrs, state: state)
            Text("Updated \(state.updated, style: .relative) ago").font(.caption).foregroundStyle(.white.opacity(0.55))
        }
        .foregroundStyle(.white)
        .padding(16)
    }
}

/// Allow once / Deny for a pending permission, answered without opening the app.
private struct PermissionButtons: View {
    let attrs: SessionActivityAttributes
    let state: SessionActivityAttributes.ContentState

    var body: some View {
        if let ask = state.askId, let base = attrs.baseURL {
            HStack(spacing: 8) {
                Button(intent: AnswerPermissionIntent(sessionId: attrs.sessionId, askId: ask, baseURL: base, allow: true)) {
                    Text("Allow once").frame(maxWidth: .infinity)
                }
                .tint(Color(red: 0.44, green: 0.77, blue: 0.49))
                Button(intent: AnswerPermissionIntent(sessionId: attrs.sessionId, askId: ask, baseURL: base, allow: false)) {
                    Text("Deny").frame(maxWidth: .infinity)
                }
                .tint(.white.opacity(0.35))
            }
            .buttonStyle(.borderedProminent)
            .font(.subheadline.weight(.semibold))
        }
    }
}

private struct Dot: View {
    let state: String
    var body: some View {
        Circle().fill(color).frame(width: 8, height: 8)
    }
    private var color: Color {
        switch state {
        case "decision", "attention": return Color(red: 0.93, green: 0.45, blue: 0.48)
        case "waiting": return Color(red: 0.96, green: 0.68, blue: 0.35)
        case "working", "background": return Color(red: 0.44, green: 0.77, blue: 0.49)
        default: return .gray
        }
    }
}

private struct Timer: View {
    let since: Date
    var body: some View {
        Text(since, style: .timer).font(.footnote.monospacedDigit()).multilineTextAlignment(.trailing)
    }
}
