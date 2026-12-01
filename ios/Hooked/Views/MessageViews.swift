import SwiftUI

struct MessageRow: View, Equatable {
    let message: Message
    /// The turn in progress, shown at the foot of the last assistant turn.
    var live: LiveSnapshot?

    var body: some View {
        switch message.role {
        case "user" where !message.auto:
            let split = MessageImages.split(message.text)
            VStack(alignment: .trailing, spacing: 3) {
                UserBubble(text: split.text, images: split.images, truncated: message.truncated)
                MessageTime(date: message.ts).padding(.trailing, 6)
            }
        case "assistant":
            VStack(alignment: .leading, spacing: 3) {
                AssistantBubble(parts: message.renderParts, truncated: message.truncated, live: live)
                if live == nil { MessageTime(date: message.ts).padding(.leading, 6) }
            }
        default:
            SystemLine(text: message.auto ? "Automatic wake-up" : message.text, compact: message.kind == "compact")
        }
    }
}

/// When a message was sent, under its bubble ("14:32").
struct MessageTime: View {
    let date: Date?

    var body: some View {
        if let date {
            Text(date.formatted(date: .omitted, time: .shortened))
                .font(.system(size: 10.5))
                .monospacedDigit()
                .foregroundStyle(Theme.muted)
                .accessibilityLabel("Sent \(date.formatted(date: .abbreviated, time: .shortened))")
        }
    }
}

/// A centred day label where the conversation moves on to another day.
struct DaySeparator: View {
    let date: Date

    private var label: String {
        let cal = Calendar.current
        if cal.isDateInToday(date) { return "Today" }
        if cal.isDateInYesterday(date) { return "Yesterday" }
        let sameYear = cal.isDate(date, equalTo: Date(), toGranularity: .year)
        return sameYear ? date.formatted(.dateTime.weekday(.wide).day().month(.wide))
                        : date.formatted(.dateTime.day().month(.wide).year())
    }

    var body: some View {
        Text(label)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(Theme.muted)
            .padding(.horizontal, 10)
            .padding(.vertical, 3)
            .background(Theme.panel, in: Capsule())
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)
    }
}

private func bubbleShape(mine: Bool) -> UnevenRoundedRectangle {
    UnevenRoundedRectangle(topLeadingRadius: 16, bottomLeadingRadius: mine ? 16 : 5,
                           bottomTrailingRadius: mine ? 5 : 16, topTrailingRadius: 16, style: .continuous)
}

struct UserBubble: View {
    let text: String
    var images: [String] = []
    var truncated = false
    var queued = false

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            if !images.isEmpty { MessageThumbnails(paths: images) }
            if !text.isEmpty || truncated || queued { bubble }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private var bubble: some View {
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 4) {
                if !text.isEmpty {
                    Text(text)
                        .font(.system(size: 15))
                        .foregroundStyle(queued ? Theme.ink : Theme.userText)
                        .textSelection(.enabled)
                }
                if truncated { TruncatedNote().foregroundStyle(Theme.userText.opacity(0.7)) }
                if queued {
                    Text("Sending…").font(.system(size: 11, weight: .semibold)).foregroundStyle(StateStyle.of(.waiting).ink)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(queued ? StateStyle.of(.waiting).soft : Theme.userBubble, in: bubbleShape(mine: true))
            .overlay {
                if queued { bubbleShape(mine: true).stroke(StateStyle.of(.waiting).hue, style: StrokeStyle(lineWidth: 1, dash: [4, 3])) }
            }
        }
    }
}

/// Tools that hand the turn back to the user: never folded, and the text before them stays bright.
private let handoffTools: Set<String> = ["AskUserQuestion", "ExitPlanMode", "mcp__hooked__request_pr_approval"]

private enum TurnBlock {
    case text(String, final: Bool)
    case tool(Tool)
    case run([Tool])
    case session(String, Tool)
}

/// Runs of 2+ consecutive tool calls fold into one line; text before the last one reads as reasoning.
private func turnBlocks(_ parts: [MessagePart]) -> [TurnBlock] {
    let lastText = parts.lastIndex { if case .text = $0 { return true } else { return false } }
    var out: [TurnBlock] = []
    var run: [Tool] = []
    func flush() {
        if run.count == 1 { out.append(.tool(run[0])) } else if !run.isEmpty { out.append(.run(run)) }
        run = []
    }
    for (i, p) in parts.enumerated() {
        switch p {
        case .tool(let t) where t.launchedSession != nil:
            flush()
            out.append(.session(t.launchedSession!, t))
        case .tool(let t) where !handoffTools.contains(t.name):
            run.append(t)
        case .tool(let t):
            flush()
            out.append(.tool(t))
        case .text(let s):
            flush()
            var final = i == lastText
            if i + 1 < parts.count, case .tool(let next) = parts[i + 1], handoffTools.contains(next.name) { final = true }
            out.append(.text(s, final: final))
        }
    }
    flush()
    return out
}

/// Photos attached to a message, served by /api/image; a tap opens them full screen.
struct MessageThumbnails: View {
    let paths: [String]
    @Environment(AppModel.self) private var app
    @State private var zoomed: String?

    var body: some View {
        HStack(spacing: 6) {
            ForEach(paths, id: \.self) { p in
                Button { zoomed = p } label: {
                    RemoteImage(url: app.client?.imageURL(p), contentMode: .fill)
                        .frame(width: 96, height: 96)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Attached photo")
            }
        }
        .fullScreenCover(item: Binding(get: { zoomed.map(ZoomTarget.init) }, set: { zoomed = $0?.id })) { t in
            ImageViewer(url: app.client?.imageURL(t.id))
        }
    }

    private struct ZoomTarget: Identifiable { let id: String }
}

struct RemoteImage: View {
    let url: URL?
    var contentMode: ContentMode = .fit

    var body: some View {
        AsyncImage(url: url) { phase in
            switch phase {
            case .success(let img): img.resizable().aspectRatio(contentMode: contentMode)
            case .failure: Image(systemName: "photo").foregroundStyle(Theme.muted).frame(maxWidth: .infinity, maxHeight: .infinity).background(Theme.panel)
            default: ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity).background(Theme.panel)
            }
        }
    }
}

/// Full-screen photo with pinch to zoom and double tap to reset.
private struct ImageViewer: View {
    let url: URL?
    @Environment(\.dismiss) private var dismiss
    @State private var scale: CGFloat = 1
    @GestureState private var pinch: CGFloat = 1

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Color.black.ignoresSafeArea()
            RemoteImage(url: url)
                .scaleEffect(scale * pinch)
                .gesture(MagnifyGesture().updating($pinch) { v, st, _ in st = v.magnification }
                    .onEnded { v in scale = min(max(scale * v.magnification, 1), 6) })
                .onTapGesture(count: 2) { withAnimation { scale = scale > 1 ? 1 : 2.5 } }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            Button { dismiss() } label: {
                Image(systemName: "xmark.circle.fill").font(.system(size: 30)).symbolRenderingMode(.palette).foregroundStyle(.white, .white.opacity(0.25))
            }
            .padding()
            .accessibilityLabel("Close")
        }
    }
}

struct AssistantBubble: View {
    let parts: [MessagePart]
    var truncated = false
    var live: LiveSnapshot?

    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(turnBlocks(parts).enumerated()), id: \.offset) { _, block in
                    switch block {
                    case .text(let t, let final):
                        if final { MarkdownText(text: t) } else { MarkdownText(text: t, color: Theme.muted) }
                    case .tool(let tool): ToolChip(tool: tool)
                    case .run(let tools): ToolRun(tools: tools)
                    case .session(let id, let tool): SubSessionCard(id: id, tool: tool)
                    }
                }
                if truncated { TruncatedNote().foregroundStyle(Theme.muted) }
                if let live { LiveFooter(snapshot: live) }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 11)
            .background(Theme.card, in: bubbleShape(mine: false))
            .overlay {
                if live != nil {
                    bubbleShape(mine: false).stroke(StateStyle.of(.working).hue.opacity(0.5), style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                } else {
                    bubbleShape(mine: false).stroke(Theme.line, lineWidth: 0.5)
                }
            }
            Spacer(minLength: 16)
        }
    }
}

/// A session this turn launched: its live title and state, opens it.
struct SubSessionCard: View {
    let id: String
    let tool: Tool
    @Environment(AppModel.self) private var app

    var body: some View {
        let s = app.sessions?.session(id)
        let style = s.map { $0.needsYou ? StateStyle.decision : StateStyle.of($0.state) } ?? StateStyle.of(.unknown)
        Button { app.path.append(id) } label: {
            HStack(spacing: 10) {
                Image(systemName: "arrow.turn.down.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.muted)
                VStack(alignment: .leading, spacing: 2) {
                    Text(s?.displayTitle ?? tool.detail ?? "Sub-session")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    HStack(spacing: 5) {
                        StateDot(style: style, size: 6)
                        Text(s == nil ? "Sub-session" : style.label).font(.system(size: 11)).foregroundStyle(style.ink)
                    }
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right").font(.system(size: 11, weight: .bold)).foregroundStyle(Theme.muted)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(Theme.panel, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open sub-session \(s?.displayTitle ?? tool.detail ?? "")")
    }
}

/// A folded run of tool calls: "5 tool calls · bash ×3, read ×2".
struct ToolRun: View {
    let tools: [Tool]
    @State private var open = false

    private var summary: String {
        var counts: [(String, Int)] = []
        for t in tools {
            let n = t.name.hasPrefix("mcp__") ? String(t.name.split(separator: "__").last ?? "mcp") : t.name.lowercased()
            if let i = counts.firstIndex(where: { $0.0 == n }) { counts[i].1 += 1 } else { counts.append((n, 1)) }
        }
        return counts.sorted { $0.1 > $1.1 }.map { $0.1 > 1 ? "\($0.0) ×\($0.1)" : $0.0 }.joined(separator: ", ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { open.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .bold))
                        .rotationEffect(.degrees(open ? 90 : 0))
                    Text("\(tools.count) tool calls").fontWeight(.semibold)
                    Text(summary).foregroundStyle(Theme.muted).lineLimit(1)
                }
                .font(.system(size: 12))
                .foregroundStyle(Theme.ink)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(tools.count) tool calls: \(summary)")
            .accessibilityHint(open ? "Collapse" : "Show these tool calls")
            if open {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(tools.enumerated()), id: \.offset) { _, t in ToolChip(tool: t) }
                }
                .padding(.leading, 10)
                .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 1) }
            }
        }
    }
}

private struct TruncatedNote: View {
    var body: some View {
        Text("Message truncated, open it in the web dashboard for the full text.").font(.system(size: 11))
    }
}

struct SystemLine: View {
    let text: String
    var compact = false

    var body: some View {
        HStack(spacing: 6) {
            if compact { Image(systemName: "rectangle.compress.vertical") }
            Text(text).lineLimit(3)
        }
        .font(.system(size: 12))
        .foregroundStyle(Theme.muted)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 2)
    }
}

struct ToolChip: View {
    let tool: Tool
    @State private var open = false

    private static let cap = 3000

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { open.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 9, weight: .bold))
                        .rotationEffect(.degrees(open ? 90 : 0))
                    Text(tool.name).fontWeight(.semibold)
                    if let d = tool.detail { Text(d).foregroundStyle(Theme.muted).lineLimit(1).truncationMode(.middle) }
                }
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(Theme.ink)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(Theme.panel, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
            .buttonStyle(.plain)
            if open {
                if let input = tool.inputText { section("Input", input) }
                if let result = tool.result { section("Result", result) }
                if tool.inputText == nil && tool.result == nil {
                    Text("No details").font(.system(size: 11)).foregroundStyle(Theme.muted)
                }
            }
        }
    }

    private func section(_ title: String, _ body: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title.uppercased()).font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.muted)
            CodeBlock(text: body.count > Self.cap ? String(body.prefix(Self.cap)) + "\n…" : body, maxLines: 40)
        }
    }
}

/// The turn in progress, fed by /api/session/stream: streamed text and the current activity.
struct LiveFooter: View {
    let snapshot: LiveSnapshot

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !snapshot.text.isEmpty {
                MarkdownText(text: snapshot.text)
            } else if !snapshot.thinking.isEmpty {
                Text(snapshot.thinking.suffix(400))
                    .font(.system(size: 13).italic())
                    .foregroundStyle(Theme.muted)
                    .lineLimit(4)
            }
            HStack(spacing: 6) {
                StateDot(style: .of(.working))
                Text(snapshot.activity ?? snapshot.tool ?? (snapshot.text.isEmpty && !snapshot.thinking.isEmpty ? "Thinking…" : "Working…"))
                    .font(.system(size: 12))
                    .foregroundStyle(StateStyle.of(.working).ink)
                    .lineLimit(1)
            }
        }
    }
}

/// The turn in progress before any of it reached the transcript.
struct LiveBubble: View {
    let snapshot: LiveSnapshot

    var body: some View {
        HStack {
            LiveFooter(snapshot: snapshot)
                .padding(.horizontal, 14)
                .padding(.vertical, 11)
                .background(Theme.card, in: bubbleShape(mine: false))
                .overlay(bubbleShape(mine: false).stroke(StateStyle.of(.working).hue.opacity(0.5), style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
            Spacer(minLength: 16)
        }
    }
}
