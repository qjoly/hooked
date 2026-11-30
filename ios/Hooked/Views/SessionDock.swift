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
