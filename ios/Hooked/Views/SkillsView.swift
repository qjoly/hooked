import SwiftUI

/// Every SKILL.md the agents of this server can load, grouped by where it comes from.
struct SkillsView: View {
    static let route = "#skills"

    @Environment(AppModel.self) private var app
    @State private var skills: [Skill]?
    @State private var error: String?
    @State private var off = false
    @State private var query = ""

    /// Project skills come from the projects of recent sessions, as on the web.
    static func projects(_ app: AppModel) -> [String] { Array((app.sessions?.projects ?? []).prefix(12)) }

    private var groups: [(label: String, items: [Skill])] {
        let q = query.trimmingCharacters(in: .whitespaces)
        let shown = (skills ?? []).filter { q.isEmpty || $0.name.localizedStandardContains(q) || $0.description.localizedStandardContains(q) }
        let order = ["user", "project", "plugin"]
        let bySource = Dictionary(grouping: shown, by: \.source)
        return bySource.keys.sorted { (order.firstIndex(of: $0) ?? 9, $0) < (order.firstIndex(of: $1) ?? 9, $1) }
            .map { (Self.label($0), bySource[$0]!.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }) }
    }

    static func label(_ source: String) -> String {
        switch source {
        case "user": return "Personal"
        case "project": return "Project"
        case "plugin": return "Plugins"
        default: return source.capitalized
        }
    }

    var body: some View {
        List {
            if off {
                ContentUnavailableView("Skills are off", systemImage: "puzzlepiece.extension",
                                       description: Text("Turn the Skills extension on in hooked's settings."))
                    .listRowBackground(Color.clear)
            } else if let error {
                Text(error).font(.footnote).foregroundStyle(Theme.muted).listRowBackground(Theme.card)
            }
            ForEach(groups, id: \.label) { g in
                Section {
                    ForEach(g.items) { s in
                        NavigationLink(value: SkillDetailView.route(s.id)) { SkillRow(skill: s) }
                            .listRowBackground(Theme.card)
                    }
                } header: {
                    HStack {
                        Text(g.label)
                        Text("\(g.items.count)").monospacedDigit()
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.ground)
        .overlay { if skills == nil && error == nil && !off { ProgressView() } }
        .searchable(text: $query, prompt: "Skills")
        .navigationTitle("Skills")
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        guard let client = app.client else { return }
        do {
            skills = try await client.skills(projects: Self.projects(app))
            error = nil
        } catch HookedError.server(404, _) {
            off = true
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct SkillRow: View {
    let skill: Skill

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(skill.name)
                    .font(.system(size: 14, weight: .semibold, design: .monospaced))
                    .foregroundStyle(Theme.ink)
                    .lineLimit(1)
                if let p = skill.provider, p != "claude" {
                    Text(p).font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.muted)
                        .padding(.horizontal, 5).padding(.vertical, 1)
                        .background(Theme.panel, in: Capsule())
                }
            }
            if !skill.description.isEmpty {
                Text(skill.description).font(.system(size: 12)).foregroundStyle(Theme.muted).lineLimit(2)
            }
        }
        .padding(.vertical, 2)
    }
}

/// One skill: what it is for, its SKILL.md body and the files bundled with it.
struct SkillDetailView: View {
    static let prefix = "#skill:"
    static func route(_ id: String) -> String { prefix + id }

    let id: String
    @Environment(AppModel.self) private var app
    @State private var detail: SkillDetail?
    @State private var error: String?

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let d = detail {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(d.skill.name).font(.system(size: 20, weight: .bold, design: .monospaced)).foregroundStyle(Theme.ink)
                        Text([SkillsView.label(d.skill.source), d.skill.provider, d.version.map { "v\($0)" }].compactMap { $0 }.joined(separator: " · "))
                            .font(.system(size: 12, weight: .semibold)).foregroundStyle(Theme.muted)
                        if !d.skill.description.isEmpty {
                            Text(d.skill.description).font(.system(size: 14)).foregroundStyle(Theme.ink)
                        }
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card()
                    MarkdownText(text: d.body.isEmpty ? "_Empty SKILL.md_" : d.body)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                        .card()
                    if !d.files.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("FILES").font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.muted)
                            ForEach(d.files, id: \.self) { f in
                                Label(f, systemImage: "doc").font(.system(size: 12, design: .monospaced)).foregroundStyle(Theme.ink)
                            }
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .card()
                    }
                } else if let error {
                    Text(error).font(.footnote).foregroundStyle(Theme.muted)
                } else {
                    ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
                }
            }
            .padding(12)
        }
        .background(Theme.ground)
        .navigationTitle(detail?.skill.name ?? "Skill")
        .navigationBarTitleDisplayMode(.inline)
        .task { await load() }
    }

    private func load() async {
        guard let client = app.client else { return }
        do {
            detail = try await client.skill(id, projects: SkillsView.projects(app))
            if detail == nil { error = "Skill not found." }
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }
}
