import SwiftUI

/// Search results: sessions matching by title or project, then full-text hits in transcripts.
struct SearchResults: View {
    let store: SessionsStore
    let query: String
    @State private var hits: [SearchHit] = []
    @State private var searching = false
    @State private var failed: String?

    private var q: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var sessions: [Session] {
        store.sessions.filter { s in
            !store.archived.contains(s.id)
                && ([s.displayTitle, s.projectName, s.gitBranch].contains { $0?.localizedStandardContains(q) == true }
                    || store.tags(of: s.id).contains { $0.localizedStandardContains(q) })
        }
        .prefix(20).map { $0 }
    }

    var body: some View {
        let matches = sessions
        if !matches.isEmpty {
            Section("Sessions") {
                ForEach(matches) { s in
                    NavigationLink(value: s.id) { SessionRow(session: s, tags: store.tags(of: s.id), pinned: store.pinned.contains(s.id)) }.listRowBackground(Theme.card)
                }
            }
        }
        Section {
            if let failed {
                Text(failed).font(.footnote).foregroundStyle(Theme.muted).listRowBackground(Theme.card)
            } else if hits.isEmpty && !searching {
                Text(q.count < 2 ? "Type at least 2 characters." : "No match in conversations.")
                    .font(.footnote).foregroundStyle(Theme.muted).listRowBackground(Theme.card)
            }
            ForEach(hits) { h in
                NavigationLink(value: h.sessionId) { HitRow(hit: h, session: store.session(h.sessionId)) }
                    .listRowBackground(Theme.card)
            }
        } header: {
            HStack {
                Text("In conversations")
                if searching { ProgressView().controlSize(.mini) }
            }
        }
        .task(id: q) { await search() }
    }

    private func search() async {
        guard q.count >= 2 else { hits = []; failed = nil; return }
        try? await Task.sleep(for: .milliseconds(300))
        guard !Task.isCancelled else { return }
        searching = true
        defer { searching = false }
        do {
            hits = try await store.client.search(q)
            failed = nil
        } catch is CancellationError {
        } catch {
            failed = error.localizedDescription
        }
    }
}

private struct HitRow: View {
    let hit: SearchHit
    let session: Session?

    /// The server wraps matches in <mark>…</mark>.
    private var snippet: AttributedString {
        var out = AttributedString()
        for (i, part) in hit.snippet.components(separatedBy: "<mark>").enumerated() {
            let pieces = part.components(separatedBy: "</mark>")
            for (j, piece) in pieces.enumerated() {
                var a = AttributedString(piece)
                if i > 0 && j == 0 && pieces.count > 1 {
                    a.font = .system(size: 13, weight: .bold)
                    a.foregroundColor = Theme.ink
                }
                out += a
            }
        }
        return out
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: hit.role == "user" ? "person.fill" : "sparkles")
                    .font(.system(size: 10))
                    .foregroundStyle(Theme.muted)
                Text(session?.displayTitle ?? "Session \(hit.sessionId.prefix(8))")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                Spacer(minLength: 4)
                if let ts = hit.ts {
                    Text(ts.shortAge).font(.system(size: 12)).monospacedDigit().foregroundStyle(Theme.muted)
                }
            }
            Text(snippet)
                .font(.system(size: 13))
                .foregroundStyle(Theme.muted)
                .lineLimit(3)
        }
        .padding(.vertical, 2)
    }
}
