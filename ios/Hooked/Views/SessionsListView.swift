import SwiftUI

struct SessionsListView: View {
    @Environment(AppModel.self) private var app
    let store: SessionsStore

    @State private var showEnded = false
    @State private var showSettings = false
    @State private var showNew = false
    @State private var query = ""
    @State private var replyTo: Session?
    @State private var replyText = ""

    /// 0 needs you, 1 working, 2 idle, 3 ended, nil hidden.
    private func bucket(_ s: Session, cutoff: Date) -> Int? {
        // A non-driven session idle for a day is not waiting on anyone any more.
        let stale = !s.live && (s.lastActivity ?? .distantPast) < cutoff
        if s.needsYou && !stale { return 0 }
        switch s.state {
        case .working, .background: return 1
        case .ended, .past: return (s.lastActivity ?? .distantPast) > cutoff ? 3 : nil
        default: return 2
        }
    }

    struct Groups {
        var pinned: [SessionUnit] = [], needs: [SessionUnit] = [], working: [SessionUnit] = [], idle: [SessionUnit] = [], ended: [SessionUnit] = []
    }

    /// Groups as units under their mother, filed by their most urgent member. A unit with a pinned
    /// member goes on top and never ages out.
    private var groups: Groups {
        let cutoff = Date().addingTimeInterval(-86400)
        let visible = store.sessions.filter { !store.archived.contains($0.id) }
        let byId = Dictionary(visible.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        var order: [String] = []
        var buckets: [String: [Session]] = [:]
        for s in visible {
            if buckets[s.motherId] == nil { order.append(s.motherId) }
            buckets[s.motherId, default: []].append(s)
        }
        var g = Groups()
        for m in order {
            let members = buckets[m] ?? []
            guard let mother = byId[m] ?? members.first else { continue }
            let rank = mother.group?.members ?? []
            let kids = members.filter { $0.id != mother.id }
                .sorted { (rank.firstIndex(of: $0.id) ?? .max) < (rank.firstIndex(of: $1.id) ?? .max) }
            let unit = SessionUnit(mother: mother, children: kids)
            if unit.all.contains(where: { store.pinned.contains($0.id) }) { g.pinned.append(unit); continue }
            // A group with any member still at work is working: a mother waiting on her
            // children's results isn't waiting on you yet.
            let busy = unit.all.contains { $0.state == .working || $0.state == .background }
            switch busy ? 1 : unit.all.compactMap({ bucket($0, cutoff: cutoff) }).min() {
            case 0: g.needs.append(unit)
            case 1: g.working.append(unit)
            case 2: g.idle.append(unit)
            case 3: g.ended.append(unit)
            default: break
            }
        }
        return g
    }

    var body: some View {
        let g = groups
        List {
            if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                SearchResults(store: store, query: query)
            } else {
                lists(g)
            }
        }
        .searchable(text: $query, prompt: "Sessions and conversations")
        .autocorrectionDisabled()
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.ground)
        .overlay {
            if !store.loaded && store.error == nil {
                ProgressView()
            } else if store.loaded && store.sessions.isEmpty && query.isEmpty {
                ContentUnavailableView("No sessions", systemImage: "cup.and.saucer", description: Text("Start one with +."))
            }
        }
        .refreshable { await store.refresh() }
        .navigationTitle(title)
        // Tapping the title switches between the saved hooked instances.
        .toolbarTitleMenu {
            ForEach(app.servers) { s in
                Button { app.select(s.id) } label: {
                    if s.id == app.activeId { Label(s.label, systemImage: "checkmark") } else { Text(s.label) }
                }
            }
            Divider()
            Button { showSettings = true } label: { Label("Manage servers…", systemImage: "server.rack") }
        }
        .toolbar {
            ToolbarItem(placement: .topBarLeading) {
                // The large title shows no menu chevron: switching lives here too, one tap away.
                Menu {
                    ForEach(app.servers) { s in
                        Button { app.select(s.id) } label: {
                            if s.id == app.activeId { Label(s.label, systemImage: "checkmark") } else { Text(s.label) }
                        }
                    }
                    Divider()
                    Button { showSettings = true } label: { Label("Manage servers…", systemImage: "server.rack") }
                    Button { app.path.append(SkillsView.route) } label: { Label("Skills", systemImage: "puzzlepiece.extension") }
                    Button { app.path.append(SettingsView.route) } label: { Label("Settings", systemImage: "gearshape") }
                    updateButton
                } label: {
                    Image(systemName: app.servers.count > 1 ? "server.rack" : "gearshape")
                        // Discreet: a dot on the icon, never a banner. The accessibility label and the menu entry say it in words.
                        .overlay(alignment: .topTrailing) {
                            if app.updates.status.isAvailable {
                                Circle().fill(StateStyle.of(.working).hue).frame(width: 8, height: 8).offset(x: 4, y: -3)
                            }
                        }
                }
                .accessibilityLabel(app.updates.status.isAvailable ? "Servers, update available" : "Servers")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { app.path.append(ScheduledView.route) } label: { Image(systemName: "clock") }
                    .accessibilityLabel("Scheduled tasks")
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button { showNew = true } label: { Image(systemName: "plus") }
                    .accessibilityLabel("New session")
            }
        }
        .alert(replyTo.map { "Reply to \($0.displayTitle)" } ?? "Reply", isPresented: Binding(get: { replyTo != nil }, set: { if !$0 { replyTo = nil } })) {
            TextField("Message", text: $replyText, axis: .vertical)
            Button("Send") { if let s = replyTo { Task { await store.reply(s, text: replyText) } } }
            Button("Cancel", role: .cancel) {}
        }
        .alert("Couldn't do that", isPresented: Binding(get: { store.actionError != nil }, set: { if !$0 { store.actionError = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(store.actionError ?? "")
        }
        .sheet(isPresented: $showSettings) { ServersView() }
        .sheet(isPresented: $showNew) {
            NewSessionView(store: store) { id in
                showNew = false
                app.path.append(id)
            }
        }
    }

    @ViewBuilder private func lists(_ g: Groups) -> some View {
        if let err = store.error {
            Section {
                Label(err, systemImage: "wifi.exclamationmark")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
            }
        }
        section("Pinned", g.pinned)
        section("Needs you", g.needs)
        section("Working", g.working)
        section("Idle", g.idle)
        if !g.ended.isEmpty {
            Section {
                if showEnded { rows(g.ended) }
            } header: {
                Button {
                    withAnimation { showEnded.toggle() }
                } label: {
                    HStack {
                        Text("Ended")
                        Text("\(g.ended.count)").monospacedDigit()
                        Spacer()
                        Image(systemName: showEnded ? "chevron.down" : "chevron.right")
                    }
                }
                .foregroundStyle(Theme.muted)
            }
        }
    }

    /// An update is out: the way to Settings, where the Updates section says what to do.
    @ViewBuilder private var updateButton: some View {
        if app.updates.status.isAvailable {
            Button { app.path.append(SettingsView.route) } label: { Label("Update available", systemImage: "arrow.down.circle") }
        }
    }

    /// The active server's name once there is a choice, else plain "hooked".
    private var title: String {
        guard let c = app.config else { return "hooked" }
        return app.servers.count > 1 || !c.name.isEmpty ? c.label : "hooked"
    }

    @ViewBuilder private func section(_ title: String, _ list: [SessionUnit]) -> some View {
        if !list.isEmpty {
            Section {
                rows(list)
            } header: {
                HStack {
                    Text(title)
                    Text("\(list.count)").monospacedDigit()
                }
            }
        }
    }

    @ViewBuilder private func rows(_ list: [SessionUnit]) -> some View {
        ForEach(list) { u in
            NavigationLink(value: u.mother.id) {
                SessionRow(session: u.mother, tags: store.tags(of: u.mother.id), pinned: store.pinned.contains(u.mother.id))
            }
                .listRowBackground(Theme.card)
                // Archiving a group's mother archives the whole group, as on the web.
                .swipeActions(edge: .trailing, allowsFullSwipe: true) { archiveButton(u.all) }
                .swipeActions(edge: .leading, allowsFullSwipe: true) { allowButton(u.mother) }
                .contextMenu { quickActions(u.mother) }
            ForEach(u.children) { c in
                NavigationLink(value: c.id) { ChildRow(session: c, tags: store.tags(of: c.id), pinned: store.pinned.contains(c.id)) }
                    .listRowBackground(Theme.card)
                    .swipeActions(edge: .trailing, allowsFullSwipe: true) { archiveButton([c]) }
                    .swipeActions(edge: .leading, allowsFullSwipe: true) { allowButton(c) }
                    .contextMenu { quickActions(c) }
            }
        }
    }

    private func permission(_ s: Session) -> PendingQuestion? {
        guard s.live, let q = s.question, q.isPermission else { return nil }
        return q
    }

    /// Swipe right on a permission: allow it once.
    @ViewBuilder private func allowButton(_ s: Session) -> some View {
        if permission(s) != nil {
            Button { Task { await store.answer(s, option: 0) } } label: { Label("Allow once", systemImage: "checkmark") }
                .tint(StateStyle.of(.working).hue)
        }
    }

    /// Long press: answer what the session waits on, send its suggestion, or reply.
    @ViewBuilder private func quickActions(_ s: Session) -> some View {
        if let q = permission(s) {
            // Option order is the server contract: 0 allow once, 1 allow always, 2 deny.
            Section(q.questions.first?.question ?? "Permission") {
                Button { Task { await store.answer(s, option: 0) } } label: { Label("Allow once", systemImage: "checkmark") }
                Button { Task { await store.answer(s, option: 1) } } label: { Label("Allow always", systemImage: "checkmark.seal") }
                Button(role: .destructive) { Task { await store.answer(s, option: 2) } } label: { Label("Deny", systemImage: "xmark") }
            }
        } else if s.live, let q = s.question, q.questions.count == 1, let first = q.questions.first, !first.multiSelect {
            Section(first.question) {
                ForEach(Array(first.options.enumerated()), id: \.offset) { i, o in
                    Button(o.label) { Task { await store.answer(s, option: i) } }
                }
            }
        }
        if s.live, s.question == nil, !s.hasPlan, !s.hasPr, s.state != .working, let f = s.followup {
            Button { Task { await store.reply(s, text: f) } } label: { Label(f, systemImage: "sparkles") }
        }
        Button { replyText = ""; replyTo = s } label: { Label(s.live ? "Reply…" : "Resume with a message…", systemImage: "arrowshape.turn.up.left") }
        Button { withAnimation { store.togglePin(s.id) } } label: {
            store.pinned.contains(s.id) ? Label("Unpin", systemImage: "pin.slash") : Label("Pin to the top", systemImage: "pin")
        }
    }

    private func archiveButton(_ sessions: [Session]) -> some View {
        Button(role: .destructive) {
            Task { await store.archive(sessions) }
        } label: {
            Label("Archive", systemImage: "archivebox")
        }
    }
}

struct SessionUnit: Identifiable {
    let mother: Session
    let children: [Session]
    var id: String { mother.id }
    var all: [Session] { [mother] + children }
}

/// A group member, listed under its mother.
struct ChildRow: View {
    let session: Session
    var tags: [String] = []
    var pinned = false

    var body: some View {
        let style = session.needsYou ? StateStyle.decision : StateStyle.of(session.state)
        HStack(spacing: 8) {
            Image(systemName: "arrow.turn.down.right")
                .font(.caption2)
                .foregroundStyle(Theme.muted)
            StateDot(style: style, size: 7)
            Text(session.displayTitle)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(Theme.ink)
                .lineLimit(1)
            if let m = session.machineLabel { MachineBadge(label: m) }
            if !tags.isEmpty { TagChips(tags: tags, limit: 2) }
            Spacer()
            if pinned { Image(systemName: "pin.fill").font(.caption2).foregroundStyle(Theme.muted).accessibilityLabel("Pinned") }
            if let d = session.lastActivity {
                Text(d.shortAge).font(.system(size: 12)).monospacedDigit().foregroundStyle(Theme.muted)
            }
        }
        .padding(.leading, 12)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(session.displayTitle), \(style.label)")
    }
}

struct SessionRow: View {
    let session: Session
    var tags: [String] = []
    var pinned = false

    private var pill: (StateStyle, String?) {
        if session.hasPlan { return (.decision, "Plan") }
        if let q = session.question { return (.decision, q.isPermission ? "Permission" : "Question") }
        if session.hasQuestion { return (.decision, "Question") }
        if session.hasPr { return (.decision, "Pull request") }
        return (StateStyle.of(session.state), nil)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                StatePill(style: pill.0, label: pill.1)
                if let m = session.machineLabel { MachineBadge(label: m) }
                Spacer()
                if pinned {
                    Image(systemName: "pin.fill")
                        .font(.caption2)
                        .foregroundStyle(Theme.muted)
                        .accessibilityLabel("Pinned")
                }
                if !session.live {
                    Image(systemName: "pause.circle")
                        .font(.caption2)
                        .foregroundStyle(Theme.muted)
                        .accessibilityLabel("Not running")
                }
                if let d = session.lastActivity {
                    Text(d.shortAge)
                        .font(.system(size: 12))
                        .monospacedDigit()
                        .foregroundStyle(Theme.muted)
                }
            }
            Text(session.displayTitle)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(Theme.ink)
                .lineLimit(2)
            if let meta = [session.projectName, session.gitBranch].compactMap({ $0 }).joined(separator: " · ").nilIfEmpty {
                Text(meta)
                    .font(.system(size: 12, design: .monospaced))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }
            if !tags.isEmpty { TagChips(tags: tags) }
            if session.state == .working, let act = session.activity ?? session.currentTool ?? session.todo?.current {
                Text(act)
                    .font(.system(size: 12))
                    .foregroundStyle(StateStyle.of(.working).ink)
                    .lineLimit(1)
            }
        }
        .padding(.vertical, 4)
    }
}

extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
