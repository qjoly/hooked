import SwiftUI

struct NewSessionView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let store: SessionsStore
    let onLaunched: (String) -> Void

    /// "" runs in the server's default folder.
    @State private var cwd = ""
    @State private var prompt = ""
    @State private var model = ""
    @State private var effort = ""
    @State private var mode = "default"
    @State private var launching = false
    @State private var error: String?
    @State private var showAllProjects = false
    /// A hub with machines online: Local (nil), then each of them; empty otherwise (no picker).
    @State private var machines: [HubNode] = []
    /// The hub machine to launch on, nil for the service itself.
    @State private var machine: String?

    @State private var providers: [Provider] = []
    @State private var provider = ""
    @State private var options = ProviderOptions()
    @State private var defaults: Defaults?

    private var current: Provider? { providers.first { $0.id == provider } }
    private var isClaude: Bool { current?.isClaude ?? true }

    var body: some View {
        NavigationStack {
            Form {
                let choices = HubNode.launchMachines(machines)
                if !choices.isEmpty {
                    Section("Machine") {
                        Picker("Runs on", selection: $machine) {
                            ForEach(choices) { c in Text(c.label).tag(c.node) }
                        }
                        .onChange(of: machine) { _, _ in
                            // Another machine's folders are not this one's.
                            cwd = ""
                            showAllProjects = false
                        }
                    }
                }
                if providers.count > 1 {
                    Section("Agent") {
                        Picker("Provider", selection: $provider) {
                            ForEach(providers) { Text($0.label).tag($0.id) }
                        }
                        .pickerStyle(.segmented)
                    }
                }
                Section("Project") {
                    Button { cwd = "" } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Default folder").foregroundStyle(Theme.ink)
                                Text(machine == nil ? (defaults?.workspace ?? "set on the server") : "set on that machine").font(.system(size: 11, design: .monospaced))
                                    .foregroundStyle(Theme.muted).lineLimit(1).truncationMode(.head)
                            }
                            Spacer()
                            if cwd.isEmpty { Image(systemName: "checkmark").foregroundStyle(Theme.accent) }
                        }
                    }
                    let projects = store.projects(on: machine)
                    ForEach(showAllProjects ? projects : Array(projects.prefix(6)), id: \.self) { p in
                        Button { cwd = p } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text((p as NSString).lastPathComponent).foregroundStyle(Theme.ink)
                                    Text(p).font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted).lineLimit(1).truncationMode(.head)
                                }
                                Spacer()
                                if cwd == p { Image(systemName: "checkmark").foregroundStyle(Theme.accent) }
                            }
                        }
                    }
                    if projects.count > 6 && !showAllProjects {
                        Button("Show all \(projects.count) projects") { showAllProjects = true }
                    }
                    TextField("Other absolute path", text: $cwd)
                        .font(.system(size: 14, design: .monospaced))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                Section("Prompt") {
                    TextField("What should \(current?.label ?? "the agent") do?", text: $prompt, axis: .vertical)
                        .lineLimit(4...12)
                }
                Section("Options") {
                    if isClaude { claudeOptions } else { providerOptionsView }
                }
                if let error {
                    Section { Text(error).foregroundStyle(StateStyle.of(.attention).ink) }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Theme.ground)
            .navigationTitle("New session")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if launching { ProgressView() } else {
                        Button("Launch") { Task { await launch() } }
                            .disabled(prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .interactiveDismissDisabled(launching)
        }
        .task { await loadDefaults() }
        .onChange(of: provider) { _, p in Task { await loadOptions(p) } }
    }

    @ViewBuilder private var claudeOptions: some View {
        Picker("Model", selection: $model) {
            Text("Default").tag("")
            if !model.isEmpty && !app.capabilities.models.contains(where: { $0.options.contains { $0.id == model } }) {
                Text(model).tag(model)
            }
            ForEach(app.capabilities.models) { g in
                ForEach(g.options, id: \.id) { o in Text(app.capabilities.modelLabel(o.id)).tag(o.id) }
            }
        }
        Picker("Effort", selection: $effort) {
            Text("Default").tag("")
            if !effort.isEmpty && !app.capabilities.efforts.contains(effort) { Text(effort).tag(effort) }
            ForEach(app.capabilities.efforts, id: \.self) { Text($0.capitalized).tag($0) }
        }
        Picker("Mode", selection: $mode) {
            ForEach(PermissionMode.launch, id: \.self) { Text(PermissionMode.label($0)).tag($0) }
        }
    }

    /// pi and other engines: their own catalog, thinking levels and modes.
    @ViewBuilder private var providerOptionsView: some View {
        Picker("Model", selection: $model) {
            Text("Default").tag("")
            ForEach(options.models) { Text($0.label).tag($0.id) }
        }
        if !options.thinkingLevels.isEmpty {
            Picker("Thinking", selection: $effort) {
                Text("Default").tag("")
                ForEach(options.thinkingLevels, id: \.self) { Text($0.capitalized).tag($0) }
            }
        }
        if !options.modes.isEmpty {
            Picker("Mode", selection: $mode) {
                ForEach(options.modes) { Text($0.label.components(separatedBy: " — ").first ?? $0.label).tag($0.id) }
            }
        }
    }

    private func loadDefaults() async {
        if cwd.isEmpty, let p = store.projects.first { cwd = p }
        // 404 on a service that is no hub: no picker, everything stays local.
        machines = await store.client.hubNodes()
        if let m = machine, !HubNode.launchMachines(machines).contains(where: { $0.node == m }) { machine = nil }
        if app.capabilities.models.isEmpty, let caps = try? await store.client.capabilities() { app.capabilities = caps }
        async let list = try? store.client.providers()
        async let usable = store.client.claudeUsable()
        async let d = try? store.client.defaults()
        async let settings = try? store.client.get("api/settings")
        let (all, claudeOK, defs) = (await list ?? [], await usable, await d)
        defaults = defs
        // Claude is not offered while no Claude account can run it (a pod with only pi signed in).
        providers = claudeOK ? all : all.filter { !$0.isClaude }
        if provider.isEmpty || !providers.contains(where: { $0.id == provider }) {
            // The server's default agent first, as a launch that names none would use.
            let wanted = await settings?["defaultProvider"].text
            provider = providers.first { $0.id == wanted }?.id ?? providers.first?.id ?? ""
        }
        if isClaude { applyClaudeDefaults() }
    }

    private func applyClaudeDefaults() {
        guard let d = defaults else { return }
        model = d.model ?? ""
        effort = d.effort ?? ""
        mode = d.mode.flatMap { PermissionMode.launch.contains($0) ? $0 : nil } ?? "default"
    }

    private func loadOptions(_ p: String) async {
        if providers.first(where: { $0.id == p })?.isClaude ?? true {
            options = ProviderOptions()
            applyClaudeDefaults()
            return
        }
        let o = (try? await store.client.providerOptions(p)) ?? ProviderOptions()
        guard p == provider else { return }
        options = o
        model = o.activeModel.flatMap { m in o.models.contains { $0.id == m } ? m : nil } ?? ""
        effort = o.defaultEffort.flatMap { o.thinkingLevels.contains($0) ? $0 : nil } ?? ""
        mode = o.modes.first?.id ?? "default"
    }

    private func launch() async {
        launching = true
        error = nil
        defer { launching = false }
        do {
            let id = try await store.client.launch(
                cwd: cwd.trimmingCharacters(in: .whitespaces).nilIfEmpty,
                prompt: prompt.trimmingCharacters(in: .whitespacesAndNewlines),
                model: model.nilIfEmpty, effort: effort.nilIfEmpty, mode: mode,
                provider: provider.nilIfEmpty, node: machine)
            await store.refresh()
            onLaunched(id)
        } catch {
            self.error = error.localizedDescription
        }
    }
}
