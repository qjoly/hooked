import SwiftUI

/// The loop guard interrupted the turn; replying clears it.
struct StuckBanner: View {
    let stuck: Stuck

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(StateStyle.decision.hue)
            (Text("Stopped: the agent was going in circles. ").bold()
                + Text("\(stuck.tool) failed \(stuck.count) times in a row. Reply to steer it, or switch to a stronger model."))
                .font(.system(size: 12))
                .foregroundStyle(Theme.ink)
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(StateStyle.decision.soft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.horizontal, 10)
        .accessibilityElement(children: .combine)
    }
}

/// The session's todo list: progress and current step, expandable to every item.
struct TodoStrip: View {
    let todos: [TodoItem]
    @State private var open = false

    private var done: Int { todos.filter(\.done).count }
    private var current: String? {
        todos.first(where: \.active).map { $0.activeForm ?? $0.content } ?? todos.first { !$0.done }?.content
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { open.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "checklist")
                        .foregroundStyle(Theme.muted)
                    Text("\(done)/\(todos.count)")
                        .font(.system(size: 12, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(Theme.ink)
                    Text(current ?? "All done")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.up")
                        .font(.system(size: 10, weight: .bold))
                        .rotationEffect(.degrees(open ? 180 : 0))
                        .foregroundStyle(Theme.muted)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Todos: \(done) of \(todos.count) done. \(current ?? "")")
            ProgressView(value: Double(done), total: Double(max(todos.count, 1)))
                .tint(StateStyle.of(.working).hue)
            if open {
                ScrollView {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(todos.enumerated()), id: \.offset) { _, t in
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: t.done ? "checkmark.circle.fill" : t.active ? "circle.dotted.circle" : "circle")
                                    .foregroundStyle(t.done ? StateStyle.of(.working).hue : t.active ? Theme.ink : Theme.muted)
                                Text(t.content)
                                    .strikethrough(t.done)
                                    .foregroundStyle(t.done ? Theme.muted : Theme.ink)
                                    .fontWeight(t.active ? .semibold : .regular)
                            }
                            .font(.system(size: 13))
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 220)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .card(radius: 12)
        .padding(.horizontal, 10)
    }
}

/// The agent's suggested next prompt: send it, edit it first, or dismiss it.
struct FollowupCard: View {
    let text: String
    let send: () -> Void
    let edit: () -> Void
    let dismiss: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 8) {
            Button(action: send) {
                HStack(alignment: .top, spacing: 6) {
                    Image(systemName: "sparkles").foregroundStyle(Theme.muted)
                    Text(text)
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Send suggestion: \(text)")
            Button(action: edit) { Image(systemName: "pencil") }
                .accessibilityLabel("Edit before sending")
            Button(action: dismiss) { Image(systemName: "xmark") }
                .accessibilityLabel("Dismiss suggestion")
        }
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(Theme.muted)
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .background(Theme.crema, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .padding(.horizontal, 10)
    }
}

/// A linked GitHub PR or issue: number and state, opens in the browser.
struct LinkChip: View {
    let url: String
    let repo: String?
    let info: GhLink?
    @Environment(\.openURL) private var openURL

    /// "#753", or "GitOps#753" when it lives in another repo than the session's (GitHub or GitLab).
    private var label: String {
        let parts = (URL(string: url)?.pathComponents ?? []).filter { $0 != "/" && $0 != "-" }
        guard let k = parts.firstIndex(where: { ["pull", "issues", "merge_requests"].contains($0) }), k >= 1, k + 1 < parts.count else {
            return URL(string: url)?.lastPathComponent ?? url
        }
        let number = "#" + parts[k + 1]
        return repo?.lowercased() == parts[..<k].joined(separator: "/").lowercased() ? number : parts[k - 1] + number
    }

    private var isIssue: Bool { url.contains("/issues/") }

    private var tint: Color {
        switch info?.state {
        case "MERGED": return Color(light: 0x8250df, dark: 0xb392f0)
        case "CLOSED": return StateStyle.of(.attention).hue
        case "OPEN": return StateStyle.of(.working).hue
        default: return Theme.muted
        }
    }

    var body: some View {
        Button {
            if let u = URL(string: url) { openURL(u) }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: isIssue ? "smallcircle.filled.circle" : "arrow.triangle.pull")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(tint)
                Text(label).font(.system(size: 12, weight: .semibold)).monospacedDigit().lineLimit(1)
            }
            .padding(.vertical, 5)
            .padding(.horizontal, 9)
            .background(Theme.card, in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(isIssue ? "Issue" : "Pull request") \(label), \(info?.state.lowercased() ?? ""). \(info?.title ?? "")")
    }
}

/// Running background jobs, expandable; a job opens its command and live output.
struct JobsStrip: View {
    let store: SessionStore
    let jobs: [BgJob]
    @State private var open = false
    @State private var shown: BgJob?

    private var running: [BgJob] { jobs.filter(\.running) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(.snappy(duration: 0.2)) { open.toggle() }
            } label: {
                HStack(spacing: 8) {
                    StateDot(style: .of(.background))
                    Text("\(running.count) running")
                        .font(.system(size: 12, weight: .bold))
                        .foregroundStyle(Theme.ink)
                    Text(running.first?.label ?? "")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.up")
                        .font(.system(size: 10, weight: .bold))
                        .rotationEffect(.degrees(open ? 180 : 0))
                        .foregroundStyle(Theme.muted)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Background jobs: \(running.count) running")
            if open {
                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(jobs) { j in
                            Button { shown = j } label: { JobRow(job: j) }.buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxHeight: 220)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .card(radius: 12)
        .padding(.horizontal, 10)
        .sheet(item: $shown) { JobSheet(store: store, job: $0) }
    }
}

private struct JobRow: View {
    let job: BgJob

    private var style: StateStyle {
        switch job.status {
        case "running": return .of(.background)
        case "failed", "orphaned", "expired": return .of(.attention)
        default: return .of(.idle)
        }
    }

    var body: some View {
        HStack(spacing: 8) {
            StateDot(style: style, size: 7)
            Text(job.label).font(.system(size: 13)).foregroundStyle(Theme.ink).lineLimit(1)
            Spacer(minLength: 4)
            Text(job.running ? (job.startTs?.shortAge ?? "") : job.status)
                .font(.system(size: 11))
                .monospacedDigit()
                .foregroundStyle(Theme.muted)
        }
        .padding(.vertical, 4)
        .contentShape(Rectangle())
    }
}

/// A job's command and output, streamed while it runs (/api/background/stream).
private struct JobSheet: View {
    let store: SessionStore
    let job: BgJob
    @Environment(\.dismiss) private var dismiss
    @State private var output = ""

    private static let cap = 60_000

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        JobRow(job: job)
                        if let c = job.command { CodeBlock(text: c, maxLines: 12) }
                        Text("OUTPUT").font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.muted)
                        if output.isEmpty {
                            Text(job.taskId == nil ? "No output for this job." : "No output yet.")
                                .font(.footnote).foregroundStyle(Theme.muted)
                        } else {
                            CodeBlock(text: output)
                        }
                        Color.clear.frame(height: 1).id("end")
                    }
                    .padding(14)
                }
                .onChange(of: output.count) { proxy.scrollTo("end", anchor: .bottom) }
            }
            .background(Theme.ground)
            .navigationTitle(job.kind.capitalized)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
            .task { await stream() }
        }
    }

    /// Payloads are base64 chunks of the log: the tail first, then what gets appended. Only jobs
    /// with a task id have a log the server can resolve.
    private func stream() async {
        guard let taskId = job.taskId else { return }
        let client = store.client
        await SSEClient.run({ try client.request("api/background/stream", query: ["id": store.id, "taskId": taskId], timeout: 60) },
                           handle: { payload in
            if let d = Data(base64Encoded: payload), !d.isEmpty {
                output += String(decoding: d, as: UTF8.self)
                if output.count > Self.cap { output = String(output.suffix(Self.cap)) }
            }
            return true
        })
    }
}
