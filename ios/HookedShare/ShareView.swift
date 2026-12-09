import SwiftUI

/// Sends what was shared to a new session (in a recent project) or to an existing one.
struct ShareView: View {
    let providers: [NSItemProvider]
    let done: () -> Void

    private enum Target: Hashable {
        case new(String?)
        case session(String)
    }

    @State private var servers = ServerList.loadShared()
    @State private var serverId: UUID?
    @State private var content = SharedContent()
    @State private var message = ""
    @State private var sessions: [Session] = []
    @State private var target: Target = .new(nil)
    @State private var sending = false
    @State private var error: String?

    private var server: ServerConfig? { servers.servers.first { $0.id == (serverId ?? servers.active) } }
    // The app's device token for that server: both read the shared Keychain group.
    private var client: HookedClient? { server.map { HookedClient(config: $0, token: TokenStore.load(for: $0.id)) } }

    private var projects: [String] {
        var seen = Set<String>()
        return sessions.compactMap(\.project).filter { seen.insert($0).inserted }.prefix(5).map { $0 }
    }

    /// Live sessions first, then the most recent ones.
    private var recent: [Session] {
        Array(sessions.sorted { a, b in a.live != b.live ? a.live : (a.lastActivity ?? .distantPast) > (b.lastActivity ?? .distantPast) }.prefix(10))
    }

    var body: some View {
        NavigationStack {
            Form {
                if server == nil {
                    Section { Text("Open hooked once and pair a server first.").foregroundStyle(.secondary) }
                } else {
                    sharedSection
                    Section("Message") {
                        TextField("Add instructions (optional)", text: $message, axis: .vertical).lineLimit(2...6)
                    }
                    if servers.servers.count > 1 {
                        Section("Server") {
                            Picker("Server", selection: Binding(get: { server?.id }, set: { serverId = $0 })) {
                                ForEach(servers.servers) { Text($0.label).tag(Optional($0.id)) }
                            }
                        }
                    }
                    Section("New session") {
                        row(.new(nil), title: "Default folder", subtitle: nil)
                        ForEach(projects, id: \.self) { p in row(.new(p), title: (p as NSString).lastPathComponent, subtitle: p) }
                    }
                    if !recent.isEmpty {
                        Section("Existing session") {
                            ForEach(recent) { s in
                                row(.session(s.id), title: s.displayTitle, subtitle: [s.live ? "running" : "resumes", s.projectName].compactMap { $0 }.joined(separator: " · "))
                            }
                        }
                    }
                    if let error { Section { Text(error).foregroundStyle(.red) } }
                }
            }
            .navigationTitle("Send to hooked")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: done) }
                ToolbarItem(placement: .confirmationAction) {
                    if sending { ProgressView() } else {
                        Button("Send") { Task { await send() } }.disabled(server == nil || (content.isEmpty && message.isEmpty))
                    }
                }
            }
            .task { content = await SharedContent.load(providers) }
            .task(id: server?.id) { sessions = (try? await client?.sessions()) ?? [] }
        }
    }

    @ViewBuilder private var sharedSection: some View {
        if !content.isEmpty {
            Section("Shared") {
                if let u = content.url { Text(u).font(.footnote).foregroundStyle(.tint).lineLimit(2) }
                ForEach(Array(content.texts.enumerated()), id: \.offset) { _, t in Text(t).font(.footnote).lineLimit(6) }
                if !content.images.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack {
                            ForEach(Array(content.images.enumerated()), id: \.offset) { _, img in
                                Image(uiImage: img).resizable().scaledToFill().frame(width: 64, height: 64)
                                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                            }
                        }
                    }
                }
            }
        }
    }

    private func row(_ t: Target, title: String, subtitle: String?) -> some View {
        Button { target = t } label: {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).foregroundStyle(.primary).lineLimit(1)
                    if let subtitle { Text(subtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head) }
                }
                Spacer()
                if target == t { Image(systemName: "checkmark").foregroundStyle(.tint) }
            }
        }
    }

    private func send() async {
        guard let client else { return }
        sending = true
        defer { sending = false }
        do {
            var paths: [String] = []
            for img in content.images {
                guard let jpeg = img.jpegForUpload() else { continue }
                paths.append(try await client.uploadImage(jpeg: jpeg))
            }
            let text = ([message] + [content.url].compactMap { $0 } + content.texts)
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: "\n\n")
            // Image paths lead the message, space separated, like the composer sends them.
            let body = (paths + [text]).filter { !$0.isEmpty }.joined(separator: " ")
            switch target {
            case .new(let cwd):
                _ = try await client.launch(cwd: cwd, prompt: body, model: nil, effort: nil, mode: nil)
            case .session(let id):
                let s = sessions.first { $0.id == id }
                if s?.live == true { try await client.reply(id, text: body) } else { try await client.resume(id, prompt: body, effort: s?.effort) }
            }
            done()
        } catch {
            self.error = error.localizedDescription
        }
    }
}
