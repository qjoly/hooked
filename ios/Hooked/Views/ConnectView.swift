import SwiftUI

/// Adds a server, or edits `server`. Saving tests it, then switches to it.
struct ConnectView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    /// nil adds a new server.
    var server: ServerConfig? = nil
    /// True when shown as a sheet (from the servers list), false as the first-run screen.
    var presented = false

    @State private var name = ""
    @State private var host = ""
    @State private var port = "4123"
    @State private var https = false
    @State private var token = ""
    @State private var link = ""
    @State private var testing = false
    @State private var message: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Name (optional)", text: $name)
                        .textInputAutocapitalization(.words)
                    TextField("Host or IP", text: $host)
                        .textContentType(.URL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("Port", text: $port)
                        .keyboardType(.numberPad)
                    Toggle("HTTPS", isOn: $https)
                } header: {
                    Text("Server")
                } footer: {
                    Text("A machine running hooked, reachable from this phone (LAN, WireGuard, NetBird…).")
                }
                Section {
                    SecureField("hkd_…", text: $token)
                        .textContentType(.password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("Device token")
                } footer: {
                    Text("Only for a hooked with access control on: from its Settings → Access. Kept in the Keychain.")
                }
                Section {
                    TextField("hooked://connect?host=…&code=…", text: $link)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button("Use link") { Task { await useLink() } }
                        .disabled(testing || link.trimmingCharacters(in: .whitespaces).isEmpty)
                } header: {
                    Text("Pairing link")
                } footer: {
                    Text("From that hooked's Settings → Access: a one-time code (&code=…, 15 minutes) or a token (&token=…).")
                }
                if let message {
                    Section {
                        Label(message, systemImage: "exclamationmark.triangle")
                            .foregroundStyle(StateStyle.of(.attention).ink)
                    }
                }
                Section {
                    Button {
                        Task { await testAndSave() }
                    } label: {
                        HStack {
                            Text("Test & Save").fontWeight(.semibold)
                            Spacer()
                            if testing { ProgressView() }
                        }
                    }
                    .disabled(testing || ServerConfig.cleanHost(host).isEmpty || Int(port) == nil)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.ground)
            .navigationTitle(server != nil ? "Edit server" : presented ? "Add server" : "Connect to hooked")
            .navigationBarTitleDisplayMode(presented ? .inline : .large)
            .toolbar {
                if presented {
                    ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                }
            }
        }
        .onAppear(perform: prefill)
    }

    private func prefill() {
        guard let c = server else { return }
        name = c.name
        host = c.host
        port = String(c.port)
        https = c.https
        token = app.token(for: c.id) ?? ""
    }

    private func testAndSave() async {
        let config = ServerConfig(
            id: server?.id ?? UUID(),
            name: name.trimmingCharacters(in: .whitespacesAndNewlines),
            host: ServerConfig.cleanHost(host), port: Int(port) ?? 4123, https: https)
        testing = true
        defer { testing = false }
        do {
            _ = try await HookedClient(config: config, token: TokenStore.clean(token)).get("api/sessions", timeout: 10)
            app.save(config, token: token)
            if presented { dismiss() }
        } catch {
            message = error.localizedDescription
        }
    }

    private func useLink() async {
        guard let parsed = PairingLink(link) else {
            message = "Expected a link such as hooked://connect?host=…&port=4123&code=…"
            return
        }
        testing = true
        message = nil
        defer { testing = false }
        do {
            try await app.pair(parsed)
            link = ""
            if presented { dismiss() }
        } catch {
            message = error.localizedDescription
        }
    }
}

/// Every saved hooked: tap to switch, swipe to delete, Edit to rename or reorder.
struct ServersView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var editing: ServerConfig?
    @State private var adding = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(app.servers) { s in
                        Button {
                            app.select(s.id)
                            dismiss()
                        } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(s.label).foregroundStyle(Theme.ink)
                                    Text("\(s.https ? "https" : "http")://\(s.host):\(s.port)")
                                        .font(.footnote).foregroundStyle(Theme.muted)
                                }
                                Spacer()
                                if s.id == app.activeId { Image(systemName: "checkmark").foregroundStyle(Theme.accent) }
                            }
                        }
                        .swipeActions(edge: .trailing) {
                            Button(role: .destructive) { app.remove(s.id) } label: { Label("Delete", systemImage: "trash") }
                            Button { editing = s } label: { Label("Edit", systemImage: "pencil") }
                        }
                    }
                    .onMove { app.move(from: $0, to: $1) }
                } footer: {
                    Text("Tap a server to switch to it. Swipe for Edit or Delete. The title of the sessions list switches too.")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.ground)
            .navigationTitle("Servers")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button { adding = true } label: { Image(systemName: "plus") }
                        .accessibilityLabel("Add server")
                }
                ToolbarItem(placement: .topBarLeading) { EditButton() }
            }
            .sheet(item: $editing) { s in ConnectView(server: s, presented: true) }
            .sheet(isPresented: $adding) { ConnectView(presented: true) }
        }
    }
}
