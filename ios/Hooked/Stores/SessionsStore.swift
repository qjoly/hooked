import Foundation
import Observation

@MainActor @Observable
final class SessionsStore {
    let client: HookedClient

    private(set) var sessions: [Session] = []
    /// Archived on the server (session-meta.json): left out of the list, as on the web.
    private(set) var archived: Set<String> = []
    private(set) var loaded = false
    var error: String?

    private var streamTask: Task<Void, Never>?
    private var pendingRefresh: Task<Void, Never>?
    private var lastRefresh = Date.distantPast

    init(client: HookedClient) {
        self.client = client
    }

    func session(_ id: String) -> Session? { sessions.first { $0.id == id } }

    /// Distinct project paths of this service's own sessions, most recently active first.
    var projects: [String] { projects(on: nil) }

    /// The same for the sessions of one hub machine (nil: the service itself).
    func projects(on node: String?) -> [String] {
        var seen = Set<String>()
        return sessions.filter { $0.node == node }.compactMap(\.project).filter { seen.insert($0).inserted }
    }

    func start() {
        guard streamTask == nil else { return }
        Task { await refresh() }
        streamTask = Task { [weak self, client] in
            await SSEClient.run({ try client.request("api/stream", timeout: 60) },
                               handle: { _ in self?.scheduleRefresh(); return self != nil })
        }
    }

    /// Archives sessions (a group's mother takes its members along, the caller passes them all) and
    /// stops the ones still running, as the web does.
    func archive(_ list: [Session]) async {
        archived.formUnion(list.map(\.id))
        for s in list {
            _ = try? await client.post("api/session-meta", ["id": JSON(s.id), "archived": true])
            if s.live { try? await client.kill(s.id) }
            LiveActivities.stop(s.id)
        }
        await refresh()
    }

    func stop() {
        streamTask?.cancel()
        streamTask = nil
        pendingRefresh?.cancel()
        pendingRefresh = nil
    }

    /// Coalesces ticks: 250 ms debounce, at most one fetch per second.
    private func scheduleRefresh() {
        guard pendingRefresh == nil else { return }
        pendingRefresh = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(250))
            guard let self, !Task.isCancelled else { return }
            let since = Date().timeIntervalSince(self.lastRefresh)
            if since < 1 { try? await Task.sleep(for: .seconds(1 - since)) }
            self.pendingRefresh = nil
            if !Task.isCancelled { await self.refresh() }
        }
    }

    func refresh() async {
        lastRefresh = Date()
        do {
            async let meta = try? client.get("api/session-meta")
            let list = try await client.sessions()
            if let m = await meta?["meta"].object {
                let ids = Set(m.compactMap { $0.value["archived"].bool ? $0.key : nil })
                if ids != archived { archived = ids }
            }
            if list != sessions { sessions = list }
            LiveActivities.update(list, serverId: client.config.id)
            loaded = true
            error = nil
        } catch is CancellationError {
        } catch {
            self.error = error.localizedDescription
        }
    }
}
