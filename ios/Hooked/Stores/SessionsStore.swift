import Foundation
import Observation

@MainActor @Observable
final class SessionsStore {
    let client: HookedClient

    private(set) var sessions: [Session] = []
    /// Archived on the server (session-meta.json): left out of the list, as on the web.
    private(set) var archived: Set<String> = []
    /// Server-side session tags (tags.json).
    private(set) var tags: [String: [String]] = [:]
    /// Pinned sessions: kept on the phone, like the web and Android keep theirs.
    private(set) var pinned = Set(UserDefaults.standard.stringArray(forKey: SessionsStore.pinnedKey) ?? [])
    private static let pinnedKey = "pinnedSessions"
    private(set) var loaded = false
    var error: String?
    /// A quick action from the list failed.
    var actionError: String?

    private var streamTask: Task<Void, Never>?
    private var pendingRefresh: Task<Void, Never>?
    private var lastRefresh = Date.distantPast

    init(client: HookedClient) {
        self.client = client
    }

    func session(_ id: String) -> Session? { sessions.first { $0.id == id } }

    func tags(of id: String) -> [String] { tags[id] ?? [] }

    func togglePin(_ id: String) {
        if pinned.contains(id) { pinned.remove(id) } else { pinned.insert(id) }
        UserDefaults.standard.set(Array(pinned), forKey: Self.pinnedKey)
    }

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

    /// Picks an option of a session's pending question or permission without opening it. The list
    /// can lag behind, so it first checks the ask is still the pending one.
    func answer(_ s: Session, option: Int) async {
        guard let ask = s.question, !ask.id.isEmpty else { return }
        await refresh()
        guard session(s.id)?.question?.id == ask.id else {
            actionError = "Already answered."
            return
        }
        let multi = ask.questions.first?.multiSelect ?? false
        await act { [client] in try await client.answer(s.id, selections: [.init(multi: multi, indices: [option])], note: nil) }
    }

    /// Sends a message; a session that is not running is resumed with it.
    func reply(_ s: Session, text: String) async {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty else { return }
        await act { [client] in
            if s.live { try await client.reply(s.id, text: t) } else { try await client.resume(s.id, prompt: t, effort: s.effort) }
        }
    }

    private func act(_ body: () async throws -> Void) async {
        do {
            try await body()
            await refresh()
        } catch is CancellationError {
        } catch {
            actionError = error.localizedDescription
        }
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
            async let tagMap = try? client.get("api/tags")
            let list = try await client.sessions()
            if let m = await meta?["meta"].object {
                let ids = Set(m.compactMap { $0.value["archived"].bool ? $0.key : nil })
                if ids != archived { archived = ids }
            }
            if let t = await tagMap?["tags"].object {
                let map = t.mapValues { $0.array.compactMap(\.text) }.filter { !$0.value.isEmpty }
                if map != tags { tags = map }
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
