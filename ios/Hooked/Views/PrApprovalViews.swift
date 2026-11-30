import SwiftUI

private extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
}

/// A pull request the agent wants to open (request_pr_approval). The desktop app and the web show
/// the same request: the first answer wins.
struct PrCard: View {
    let store: SessionStore
    let pr: PendingPr
    @State private var title = ""
    @State private var prBody = ""
    @State private var note = ""
    @State private var shownId: String?
    @State private var reviewing = false
    @State private var denying = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            CardHeader(label: "Pull request", detail: pr.repo.nilIfEmpty)
            Text(title.trimmed.nilIfEmpty ?? "Untitled pull request")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(Theme.ink)
            PrBranchLine(pr: pr)
            if let c = pr.context {
                Text(c).font(.system(size: 12)).foregroundStyle(Theme.muted).lineLimit(3)
            }
            Button { reviewing = true } label: {
                Label("Review changes & edit", systemImage: "doc.text.magnifyingglass")
            }
            .buttonStyle(PillButtonStyle())
            HStack(spacing: 8) {
                Group {
                    Button("Open PR") { act("open") }.buttonStyle(PillButtonStyle(primary: true))
                    Button("Draft") { act("draft") }.buttonStyle(PillButtonStyle())
                }
                .disabled(title.trimmed.isEmpty)
                Button("Deny") { denying = true }.buttonStyle(PillButtonStyle())
            }
        }
        .onAppear(perform: reset)
        .onChange(of: pr.id) { reset() }
        .sheet(isPresented: $reviewing) {
            PrReviewSheet(store: store, pr: pr, title: $title, prBody: $prBody, note: $note, decide: act)
        }
        .alert("Deny this pull request?", isPresented: $denying) {
            TextField("Note for the agent (optional)", text: $note)
            Button("Deny", role: .destructive) { act("denied") }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The agent won't open it and waits for your next message.")
        }
    }

    /// Keeps edits across list refreshes; only a new request resets the fields.
    private func reset() {
        guard shownId != pr.id else { return }
        shownId = pr.id
        title = pr.title
        prBody = pr.body
        note = ""
    }

    private func act(_ decision: String) {
        let t = title.trimmed
        guard decision == "denied" || !t.isEmpty else { return }
        Task { await store.answerPr(pr, decision: decision, title: t, body: prBody, note: note.trimmed) }
    }
}

private struct PrBranchLine: View {
    let pr: PendingPr

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "arrow.triangle.branch")
            Text(verbatim: "\(pr.head.nilIfEmpty ?? "?") → \(pr.base.nilIfEmpty ?? "default branch")")
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .font(.system(size: 12, design: .monospaced))
        .foregroundStyle(Theme.muted)
    }
}

/// Full review: description preview or edit, the branch's files with their diffs, and a note.
struct PrReviewSheet: View {
    let store: SessionStore
    let pr: PendingPr
    @Binding var title: String
    @Binding var prBody: String
    @Binding var note: String
    let decide: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var editing = false
    @State private var changes: PrChanges?
    @State private var changesError: String?
    @State private var confirmDeny = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    LabeledContent("Repository", value: pr.repo.nilIfEmpty ?? "?")
                    PrBranchLine(pr: pr)
                    if let c = pr.context { Text(c).font(.footnote).foregroundStyle(Theme.muted) }
                }
                .listRowBackground(Theme.card)
                Section("Title") {
                    TextField("Title", text: $title, axis: .vertical)
                        .lineLimit(1...4)
                }
                .listRowBackground(Theme.card)
                Section {
                    if editing {
                        TextEditor(text: $prBody)
                            .font(.system(size: 13, design: .monospaced))
                            .frame(minHeight: 220)
                    } else if prBody.trimmed.isEmpty {
                        Text("No description").italic().foregroundStyle(Theme.muted)
                    } else {
                        MarkdownText(text: prBody)
                    }
                } header: {
                    HStack {
                        Text("Description")
                        Spacer()
                        Button(editing ? "Preview" : "Edit") { editing.toggle() }
                            .font(.footnote.weight(.semibold))
                            .textCase(nil)
                    }
                }
                .listRowBackground(Theme.card)
                Section {
                    changesRows
                } header: {
                    Text(changesHeader)
                }
                .listRowBackground(Theme.card)
                Section("Note for the agent") {
                    TextField("Optional", text: $note, axis: .vertical)
                        .lineLimit(1...4)
                }
                .listRowBackground(Theme.card)
            }
            .scrollContentBackground(.hidden)
            .background(Theme.ground)
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle("Pull request")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { actions }
            .task { await loadChanges() }
            .confirmationDialog("Deny this pull request?", isPresented: $confirmDeny, titleVisibility: .visible) {
                Button("Deny", role: .destructive) { finish("denied") }
            } message: {
                Text("The agent won't open it and reads your note.")
            }
        }
    }

    private var changesHeader: String {
        guard let c = changes else { return "Changes" }
        let files = "\(c.files.count) file\(c.files.count == 1 ? "" : "s")"
        return c.commits > 0 ? "Changes · \(files), \(c.commits) commit\(c.commits == 1 ? "" : "s")" : "Changes · \(files)"
    }

    @ViewBuilder private var changesRows: some View {
        if let e = changesError {
            Text(e).font(.footnote).foregroundStyle(Theme.muted)
        } else if let c = changes {
            if c.files.isEmpty {
                Text("No change found between \(pr.base.nilIfEmpty ?? "the base") and \(pr.head). Is the branch in this checkout?")
                    .font(.footnote).foregroundStyle(Theme.muted)
            } else {
                ForEach(c.files) { f in
                    DisclosureGroup {
                        DiffView(file: f)
                    } label: {
                        HStack(spacing: 6) {
                            if let b = f.badge {
                                Text(b).font(.system(size: 10, weight: .bold, design: .monospaced))
                                    .padding(.horizontal, 4)
                                    .background(Theme.panel, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                                    .foregroundStyle(Theme.muted)
                            }
                            Text(verbatim: f.path)
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(Theme.ink)
                                .lineLimit(2)
                                .truncationMode(.head)
                        }
                    }
                }
            }
        } else {
            HStack(spacing: 8) {
                ProgressView()
                Text("Loading the changes…").font(.footnote).foregroundStyle(Theme.muted)
            }
        }
    }

    private var actions: some View {
        HStack(spacing: 8) {
            Button("Deny") { confirmDeny = true }.buttonStyle(PillButtonStyle())
            Group {
                Button("Draft") { finish("draft") }.buttonStyle(PillButtonStyle())
                Button("Open PR") { finish("open") }.buttonStyle(PillButtonStyle(primary: true))
            }
            .disabled(title.trimmed.isEmpty)
        }
        .disabled(store.sending)
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.bar)
    }

    private func finish(_ decision: String) {
        dismiss()
        decide(decision)
    }

    private func loadChanges() async {
        guard changes == nil else { return }
        do { changes = try await store.client.prChanges(pr.id) } catch is CancellationError {
        } catch {
            changesError = "Could not read the changes: \(error.localizedDescription)"
        }
    }
}

/// Unified diff of one file, with full-width tinted lines.
private struct DiffView: View {
    let file: PrFile
    private static let maxLines = 800

    var body: some View {
        if file.binary {
            Text("Binary file").font(.footnote).foregroundStyle(Theme.muted)
        } else if let lines = UnifiedDiff.lines(old: file.old, new: file.new) {
            if lines.isEmpty {
                Text("No textual change").font(.footnote).foregroundStyle(Theme.muted)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(lines.prefix(Self.maxLines).enumerated()), id: \.offset) { _, l in row(l) }
                        if lines.count > Self.maxLines {
                            Text("\(lines.count - Self.maxLines) more lines, open the web dashboard for the rest")
                                .font(.system(size: 11)).foregroundStyle(Theme.muted).padding(6)
                        }
                    }
                }
                .background(Theme.panel, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
        } else {
            Text("Too large to diff here, open the web dashboard.").font(.footnote).foregroundStyle(Theme.muted)
        }
    }

    @ViewBuilder private func row(_ l: DiffLine) -> some View {
        switch l {
        case .same(let s): line(" " + s, tint: .clear, ink: Theme.ink)
        case .add(let s): line("+" + s, tint: StateStyle.of(.working).hue.opacity(0.16), ink: StateStyle.of(.working).ink)
        case .del(let s): line("-" + s, tint: StateStyle.of(.attention).hue.opacity(0.14), ink: StateStyle.of(.attention).ink)
        case .gap(let n): line("⋯ \(n) unchanged line\(n == 1 ? "" : "s")", tint: .clear, ink: Theme.muted)
        }
    }

    private func line(_ text: String, tint: Color, ink: Color) -> some View {
        Text(verbatim: text.isEmpty ? " " : text)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(ink)
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tint)
    }
}
