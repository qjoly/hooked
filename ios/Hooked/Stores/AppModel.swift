import Foundation
import Observation

@MainActor @Observable
final class AppModel {
    /// Every hooked the app knows, and the one it is connected to.
    private(set) var servers: [ServerConfig] = []
    private(set) var activeId: UUID?
    private(set) var client: HookedClient?
    private(set) var sessions: SessionsStore?
    var capabilities = Capabilities()
    var path: [String] = []
    /// Whether a newer pre-release exists, asked of the connected service.
    let updates = UpdatesStore()

    init() {
        let saved = ServerList.load()
        servers = saved.servers
        if let c = saved.servers.first(where: { $0.id == saved.active }) ?? saved.servers.first { connect(c) }
    }

    var config: ServerConfig? { servers.first { $0.id == activeId } }

    /// Adds a server, or updates the one with the same id, and switches to it.
    func save(_ c: ServerConfig) {
        if let i = servers.firstIndex(where: { $0.id == c.id }) { servers[i] = c } else { servers.append(c) }
        connect(c)
    }

    func select(_ id: UUID) {
        guard id != activeId, let c = servers.first(where: { $0.id == id }) else { return }
        connect(c)
    }

    /// Removing the active server moves to the next one, or back to the connect screen.
    func remove(_ id: UUID) {
        servers.removeAll { $0.id == id }
        if id == activeId {
            if let next = servers.first { connect(next) } else { disconnect() }
        } else {
            persist()
        }
    }

    func move(from: IndexSet, to: Int) {
        servers.move(fromOffsets: from, toOffset: to)
        persist()
    }

    private func connect(_ c: ServerConfig) {
        sessions?.stop()
        activeId = c.id
        persist()
        path = []
        capabilities = Capabilities()
        let client = HookedClient(config: c)
        self.client = client
        let store = SessionsStore(client: client)
        sessions = store
        store.start()
        updates.attach(client)
        Task { [weak self] in
            if let caps = try? await client.capabilities(), self?.activeId == c.id { self?.capabilities = caps }
        }
    }

    private func disconnect() {
        sessions?.stop()
        updates.detach()
        sessions = nil
        client = nil
        activeId = nil
        path = []
        persist()
    }

    private func persist() { ServerList.save(servers, active: activeId) }

    /// `hooked://session/<id>?server=<uuid>` (a Lock Screen banner) opens that session; a pairing
    /// link adds the server, or updates the one at the same address, then switches to it.
    func handle(url: URL) {
        if url.scheme == "hooked", url.host == "session", let id = url.pathComponents.dropFirst().first {
            let server = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
                .first { $0.name == "server" }?.value.flatMap(UUID.init(uuidString:))
            if let server, server != activeId { select(server) }
            path = [id]
            return
        }
        guard var c = ServerConfig.fromDeepLink(url) else { return }
        if let known = servers.first(where: { $0.sameAddress(as: c) }) {
            c.id = known.id
            if c.name.isEmpty { c.name = known.name }
        }
        save(c)
    }
}
