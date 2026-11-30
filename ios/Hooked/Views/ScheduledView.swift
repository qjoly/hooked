import SwiftUI

struct CronTask: Identifiable, Sendable {
    let id: String
    let name: String
    let schedule: String
    let project: String?
    let enabled: Bool
    let nextRun: Date?
    let lastRun: Date?
    let starting: Bool
    let lastSession: String?
    let lastBusy: Bool

    init(_ j: JSON) {
        id = j["id"].string ?? ""
        name = j["name"].text ?? j["prompt"].string ?? ""
        schedule = j["schedule"].string ?? ""
        project = j["cwd"].text.map { ($0 as NSString).lastPathComponent }
        enabled = j["enabled"].bool
        nextRun = j["nextRun"].date
        lastRun = j["runs"].array.last?["at"].date
        starting = j["starting"].bool
        lastSession = j["lastSession"]["id"].text
        lastBusy = j["lastSession"]["busy"].bool
    }
}

struct SessionSchedule: Identifiable, Sendable {
    let id: String
    let session: String
    let label: String
    let prompt: String
    let paused: Bool
    let pauseReason: String?
    let nextAt: Date?
    let lastRunAt: Date?
    let runs: Int
    let times: Int?
    let inFlight: Bool

    init(_ j: JSON) {
        id = j["id"].string ?? ""
        session = j["session"].string ?? ""
        label = j["label"].string ?? ""
        prompt = j["prompt"].string ?? ""
        paused = j["paused"].bool
        pauseReason = j["pauseReason"].text
        nextAt = j["nextAt"].date
        lastRunAt = j["lastRunAt"].date
        runs = j["runs"].int ?? 0
        times = j["times"].int
        inFlight = j["inFlight"].bool
    }
}

extension HookedClient {
    /// nil when the extension or flag is off on this server (404).
    private func optionalList(_ path: String) async throws -> [JSON]? {
        do { return try await get(path)["tasks"].array } catch HookedError.server(404, _) { return nil }
    }

    func cronTasks() async throws -> [CronTask]? { try await optionalList("api/cron")?.map(CronTask.init) }

    func sessionSchedules() async throws -> [SessionSchedule]? {
        try await optionalList("api/session-schedules")?.map(SessionSchedule.init)
    }

    func cron(_ op: String, id: String, enabled: Bool? = nil) async throws {
        let body: JSON = op == "save" ? ["op": "save", "task": ["id": JSON(id), "enabled": JSON(enabled ?? true)]] : ["op": JSON(op), "id": JSON(id)]
        _ = try await post("api/cron", body, timeout: 60)
    }

    func schedule(_ op: String, id: String) async throws {
        _ = try await post("api/session-schedules", ["op": JSON(op), "id": JSON(id)], timeout: 60)
    }
}

struct ScheduledView: View {
    /// Its value in the session-id navigation path.
    static let route = "#scheduled"

    @Environment(AppModel.self) private var app
    let store: SessionsStore

    @State private var cron: [CronTask]?
    @State private var schedules: [SessionSchedule]?
    @State private var loaded = false
    @State private var error: String?

    private var client: HookedClient? { app.config.map(HookedClient.init) }

    var body: some View {
        List {
            if let error {
                Section { Label(error, systemImage: "exclamationmark.triangle").font(.footnote).foregroundStyle(Theme.muted) }
            }
            if let schedules {
                Section {
                    if schedules.isEmpty { empty("No task scheduled in a session. Use /later in a session.") }
                    ForEach(schedules) { scheduleRow($0) }
                } header: { header("In sessions", schedules.count) }
            }
            if let cron {
                Section {
                    if cron.isEmpty { empty("No cron task.") }
                    ForEach(cron) { cronRow($0) }
                } header: { header("Cron", cron.count) }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Theme.ground)
        .overlay {
            if !loaded { ProgressView() } else if cron == nil && schedules == nil && error == nil {
                ContentUnavailableView("Nothing to show", systemImage: "clock",
                                       description: Text("The Cron extension and scheduled tasks are off on this server."))
            }
        }
        .navigationTitle("Scheduled")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load() }
        .task {
            // Keeps "next run" and run states current while the screen is open.
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(15))
            }
        }
    }

    private func load() async {
        guard let client else { return }
        do {
            async let c = client.cronTasks()
            async let s = client.sessionSchedules()
            (cron, schedules) = try await (c, s)
            error = nil
        } catch is CancellationError {
        } catch { self.error = error.localizedDescription }
        loaded = true
    }

    private func act(_ f: @escaping (HookedClient) async throws -> Void) {
        guard let client else { return }
        Task {
            do { try await f(client) } catch { self.error = error.localizedDescription }
            await load()
        }
    }

    private func title(of session: String) -> String {
        store.sessions.first { $0.id == session }?.displayTitle ?? String(session.prefix(8))
    }

    @ViewBuilder private func scheduleRow(_ t: SessionSchedule) -> some View {
        let row = VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(t.label).font(.system(size: 13, weight: .semibold, design: .monospaced)).foregroundStyle(Theme.ink)
                Spacer()
                status(t.inFlight ? ("Running", StateStyle.of(.working).ink)
                       : t.paused ? ("Paused", Theme.muted)
                       : t.nextAt.map { ("in " + $0.untilShort, Theme.muted) } ?? ("Done", Theme.muted))
            }
            Text(t.prompt).font(.system(size: 14)).foregroundStyle(Theme.ink).lineLimit(2)
            let count = t.times.map { "\(t.runs)/\($0) runs" } ?? (t.runs > 0 ? "\(t.runs) run\(t.runs > 1 ? "s" : "")" : nil)
            Text([title(of: t.session), count, t.pauseReason].compactMap { $0 }.joined(separator: " · "))
                .font(.system(size: 12)).foregroundStyle(Theme.muted).lineLimit(1)
        }
        .padding(.vertical, 2)
        Group {
            if store.sessions.contains(where: { $0.id == t.session }) {
                NavigationLink(value: t.session) { row }
            } else { row }
        }
        .listRowBackground(Theme.card)
        .swipeActions(edge: .trailing) {
            Button(role: .destructive) { act { try await $0.schedule("cancel", id: t.id) } } label: { Label("Cancel", systemImage: "trash") }
            if t.paused {
                Button { act { try await $0.schedule("resume", id: t.id) } } label: { Label("Resume", systemImage: "play") }.tint(.green)
            } else {
                Button { act { try await $0.schedule("pause", id: t.id) } } label: { Label("Pause", systemImage: "pause") }.tint(.orange)
            }
        }
        .swipeActions(edge: .leading) {
            Button { act { try await $0.schedule("run", id: t.id) } } label: { Label("Run now", systemImage: "bolt") }.tint(.blue)
        }
    }

    @ViewBuilder private func cronRow(_ t: CronTask) -> some View {
        let row = VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(t.schedule).font(.system(size: 13, weight: .semibold, design: .monospaced)).foregroundStyle(Theme.ink)
                Spacer()
                status(t.starting || t.lastBusy ? ("Running", StateStyle.of(.working).ink)
                       : !t.enabled ? ("Off", Theme.muted)
                       : t.nextRun.map { ("in " + $0.untilShort, Theme.muted) } ?? ("—", Theme.muted))
            }
            Text(t.name).font(.system(size: 14)).foregroundStyle(Theme.ink).lineLimit(2)
            if let meta = [t.project, t.lastRun.map { "last run \($0.shortAge) ago" }].compactMap({ $0 }).joined(separator: " · ").nilIfEmpty {
                Text(meta).font(.system(size: 12)).foregroundStyle(Theme.muted).lineLimit(1)
            }
        }
        .padding(.vertical, 2)
        .opacity(t.enabled ? 1 : 0.6)
        Group {
            if let s = t.lastSession, store.sessions.contains(where: { $0.id == s }) {
                NavigationLink(value: s) { row }
            } else { row }
        }
        .listRowBackground(Theme.card)
        .swipeActions(edge: .trailing) {
            Button { act { try await $0.cron("save", id: t.id, enabled: !t.enabled) } } label: {
                Label(t.enabled ? "Disable" : "Enable", systemImage: t.enabled ? "pause" : "play")
            }.tint(t.enabled ? .orange : .green)
        }
        .swipeActions(edge: .leading) {
            Button { act { try await $0.cron("run", id: t.id) } } label: { Label("Run now", systemImage: "bolt") }.tint(.blue)
        }
    }

    private func status(_ s: (String, Color)) -> some View {
        Text(s.0).font(.system(size: 12)).monospacedDigit().foregroundStyle(s.1)
    }

    private func header(_ title: String, _ n: Int) -> some View {
        HStack { Text(title); Text("\(n)").monospacedDigit() }
    }

    private func empty(_ text: String) -> some View {
        Text(text).font(.footnote).foregroundStyle(Theme.muted).listRowBackground(Theme.card)
    }
}

extension Date {
    /// Time left until this date: "<1m", "5m", "2h10", "3d".
    var untilShort: String {
        let s = timeIntervalSinceNow
        if s < 60 { return "<1m" }
        if s < 3600 { return "\(Int(s / 60))m" }
        if s < 86400 { return "\(Int(s / 3600))h\(Int(s.truncatingRemainder(dividingBy: 3600) / 60))" }
        return "\(Int(s / 86400))d"
    }
}
