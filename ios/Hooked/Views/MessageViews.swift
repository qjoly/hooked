import SwiftUI

struct MessageRow: View, Equatable {
    let message: Message
    /// The turn in progress, shown at the foot of the last assistant turn.
    var live: LiveSnapshot?

    var body: some View {
        switch message.role {
        case "user" where !message.auto:
            UserBubble(text: message.text, truncated: message.truncated)
        case "assistant":
            AssistantBubble(parts: message.renderParts, truncated: message.truncated, live: live)
        default:
            SystemLine(text: message.auto ? "Automatic wake-up" : message.text, compact: message.kind == "compact")
        }
    }
}

private func bubbleShape(mine: Bool) -> UnevenRoundedRectangle {
    UnevenRoundedRectangle(topLeadingRadius: 16, bottomLeadingRadius: mine ? 16 : 5,
                           bottomTrailingRadius: mine ? 5 : 16, topTrailingRadius: 16, style: .continuous)
}

struct UserBubble: View {
    let text: String
    var truncated = false
    var queued = false

    var body: some View {
        HStack {
            Spacer(minLength: 48)
            VStack(alignment: .trailing, spacing: 4) {
                Text(text)
                    .font(.system(size: 15))
                    .foregroundStyle(queued ? Theme.ink : Theme.userText)
                    .textSelection(.enabled)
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
