import SwiftUI

/// The app's appearance, then the connected hooked's own settings (/api/settings). A route, not a
/// sheet: changing the theme rebuilds the view tree, which would close a sheet.
struct SettingsView: View {
    static let route = "#settings"

    @Environment(AppModel.self) private var app
    @AppStorage(Theme.schemeKey) private var scheme = "default"
    @AppStorage(Theme.appearanceKey) private var appearance = Appearance.system.rawValue
    @State private var settings: JSON?
    @State private var error: String?
    @State private var showServers = false
    /// Providers that can launch here: Claude is left out while no account can run it.
    @State private var providers: [Provider] = []
    @State private var defaultOptions: ProviderOptions?

    var body: some View {
        Form {
            Section("Appearance") {
                Picker("Appearance", selection: $appearance) {
                    ForEach(Appearance.allCases) { Text($0.label).tag($0.rawValue) }
                }
                .pickerStyle(.segmented)
                ForEach(Palette.all) { p in
                    Button { scheme = p.id } label: { PaletteRow(palette: p, selected: p.id == scheme) }
                }
            }
            .listRowBackground(Theme.card)
            Section("Server") {
                LabeledContent("Connected to", value: app.config?.label ?? "None")
                Button("Manage servers…") { showServers = true }
            }
            .listRowBackground(Theme.card)
            UpdatesSection()
                .listRowBackground(Theme.card)
            if let error {
                Section { Text(error).font(.footnote).foregroundStyle(StateStyle.of(.attention).ink) }.listRowBackground(Theme.card)
            }
            if settings != nil { serverSettings } else if error == nil {
                Section { ProgressView().frame(maxWidth: .infinity) }.listRowBackground(Theme.card)
            }
            Section {
                LabeledContent("Version", value: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "")
            }
            .listRowBackground(Theme.card)
        }
        .scrollContentBackground(.hidden)
        .background(Theme.ground)
        .navigationTitle("Settings")
        .task { await load() }
        .refreshable { await load() }
        .sheet(isPresented: $showServers) { ServersView() }
    }

    // MARK: Server settings

    /// The provider a launch that names none uses: defaultProvider when usable, else the first one.
    private var defaultProvider: Provider? {
        let wanted = value(["defaultProvider"]).string
        return providers.first { $0.id == wanted } ?? providers.first
    }

    @ViewBuilder private var serverSettings: some View {
        Section {
            if providers.count > 1 {
                Picker("Agent", selection: Binding(get: { defaultProvider?.id ?? "" }, set: { update(["defaultProvider"], JSON($0)) })) {
                    ForEach(providers) { Text($0.label).tag($0.id) }
                }
            } else if let p = providers.first {
                LabeledContent("Agent", value: p.label)
            }
            if let p = defaultProvider, !p.isClaude {
                let model = defaultOptions?.activeModel
                LabeledContent("Model", value: model.map { m in defaultOptions?.models.first { $0.id == m }?.label ?? m } ?? "\(p.label)'s default")
            }
        } header: {
            Text("New sessions on \(app.config?.label ?? "hooked")")
        } footer: {
            if let p = defaultProvider, !p.isClaude {
                Text("\(p.label) picks its model from its own configuration. Change it per session in New session.")
            }
        }
        .listRowBackground(Theme.card)
        .task(id: defaultProvider?.id) { await loadDefaultOptions() }

        if providers.contains(where: \.isClaude) {
            Section {
                Picker("Model", selection: string(["defaultModel"])) {
                    Text("Claude Code default").tag("")
                    ForEach(modelOptions, id: \.self) { Text(app.capabilities.modelLabel($0)).tag($0) }
                }
                if !app.capabilities.efforts.isEmpty {
                    Picker("Effort", selection: string(["defaultEffort"])) {
                        Text("Claude Code default").tag("")
                        ForEach(app.capabilities.efforts, id: \.self) { Text($0.capitalized).tag($0) }
                    }
                }
                Picker("Mode", selection: string(["defaultMode"])) {
                    Text("Claude Code default").tag("")
                    ForEach(PermissionMode.launch, id: \.self) { Text(PermissionMode.label($0)).tag($0) }
                }
            } header: {
                Text("Claude sessions")
            }
            .listRowBackground(Theme.card)
        }

        Section {
            toggle("Auto-compact before the cache expires", ["autoCompact", "enabled"])
            if value(["autoCompact", "enabled"]).bool {
                Stepper("Above \(value(["autoCompact", "minContextK"]).int ?? 100)k tokens",
                        value: int(["autoCompact", "minContextK"], fallback: 100), in: 25...500, step: 25)
            }
            if has(["prGate"]) { toggle("Ask before opening a pull request", ["prGate"]) }
            if has(["autoTags"]) { toggle("Tag sessions automatically", ["autoTags"]) }
            if has(["autoPrWatch"]) { toggle("Watch the PRs sessions open", ["autoPrWatch"]) }
            if has(["autoPullProjects"]) { toggle("Fast-forward project checkouts", ["autoPullProjects"]) }
            if has(["worktrees", "cleanup", "onArchive"]) { toggle("Remove worktrees once archived", ["worktrees", "cleanup", "onArchive"]) }
        } header: {
            Text("Sessions")
        } footer: {
            Text("Auto-compact sends /compact to idle sessions about 5 minutes before their prompt cache expires.")
        }
        .listRowBackground(Theme.card)

        if has(["digest", "auto"]) {
            Section("Daily digest") {
                toggle("Write it automatically", ["digest", "auto"])
                if value(["digest", "auto"]).bool {
                    Stepper("At \(value(["digest", "hour"]).int ?? 7):00", value: int(["digest", "hour"], fallback: 7), in: 0...23)
                }
            }
            .listRowBackground(Theme.card)
        }

        let ext = extensionsKey
        if let names = value([ext]).object?.keys.sorted(), !names.isEmpty {
            Section {
                ForEach(names, id: \.self) { n in toggle(n.replacingOccurrences(of: "-", with: " ").capitalized, [ext, n]) }
            } header: {
                Text("Modules")
            } footer: {
                Text("A module that is off disappears everywhere. Running sessions keep its tools until they restart.")
            }
            .listRowBackground(Theme.card)
        }
    }

    /// Newer servers call modules extensions.
    private var extensionsKey: String { value(["extensions"]).object != nil ? "extensions" : "modules" }

    private var modelOptions: [String] {
        let ids = app.capabilities.models.flatMap { $0.options.map(\.id) }
        let current = value(["defaultModel"]).string ?? ""
        return current.isEmpty || ids.contains(current) ? ids : [current] + ids
    }

    private func value(_ path: [String]) -> JSON { path.reduce(settings ?? .null) { $0[$1] } }
    private func has(_ path: [String]) -> Bool { !value(path).isNull }

    private func toggle(_ title: String, _ path: [String]) -> some View {
        Toggle(title, isOn: Binding(get: { value(path).bool }, set: { update(path, JSON($0)) }))
    }

    private func string(_ path: [String]) -> Binding<String> {
        Binding(get: { value(path).string ?? "" }, set: { update(path, JSON($0)) })
    }

    private func int(_ path: [String], fallback: Int) -> Binding<Int> {
        Binding(get: { value(path).int ?? fallback }, set: { update(path, JSON($0)) })
    }

    // MARK: Server I/O

    private func load() async {
        guard let client = app.client else { return }
        do {
            async let all = try? client.providers()
            async let claudeOK = client.claudeUsable()
            settings = try await client.get("api/settings")
            let list = await all ?? []
            providers = await claudeOK ? list : list.filter { !$0.isClaude }
            error = nil
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func loadDefaultOptions() async {
        guard let p = defaultProvider, !p.isClaude, let client = app.client else { defaultOptions = nil; return }
        defaultOptions = try? await client.providerOptions(p.id)
    }

    /// Shows the change at once, then sends its whole top-level key: the server merges top-level keys only.
    private func update(_ path: [String], _ v: JSON) {
        guard let s = settings, let key = path.first, let client = app.client else { return }
        let next = s.setting(path[...], v)
        settings = next
        Task {
            do {
                let r = try await client.post("api/settings", [key: next[key]])
                if r["settings"].object != nil { settings = r["settings"] }
                error = nil
            } catch {
                self.error = "Couldn't save: \(error.localizedDescription)"
                await load()
            }
        }
    }
}

private struct PaletteRow: View {
    let palette: Palette
    let selected: Bool

    var body: some View {
        HStack(spacing: 12) {
            HStack(spacing: -6) {
                ForEach([palette.ground, palette.card, palette.accent].indices, id: \.self) { i in
                    Circle()
                        .fill([palette.ground, palette.card, palette.accent][i])
                        .frame(width: 22, height: 22)
                        .overlay(Circle().strokeBorder(palette.line, lineWidth: 1))
                }
            }
            Text(palette.label).foregroundStyle(Theme.ink)
            Spacer()
            if selected { Image(systemName: "checkmark").foregroundStyle(Theme.accent) }
        }
        .contentShape(Rectangle())
    }
}
