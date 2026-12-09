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
    /// A pairing link that failed, shown over whatever screen is up.
    var notice: String?

    init() {
        let saved = ServerList.load()
        servers = saved.servers
        if let c = saved.servers.first(where: { $0.id == saved.active }) ?? saved.servers.first {
            TokenStore.migrateLegacy(to: c.id)
            connect(c)
        }
    }

    var config: ServerConfig? { servers.first { $0.id == activeId } }

    /// The device token of server `id` (Keychain), nil without one.
    func token(for id: UUID) -> String? { TokenStore.load(for: id) }

    /// Adds a server, or updates the one with the same id, stores its device token (nil or blank:
    /// none), and switches to it.
    func save(_ c: ServerConfig, token: String?) {
        TokenStore.save(token, for: c.id)
        save(c)
    }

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
        TokenStore.save(nil, for: id)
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
        let client = HookedClient(config: c, token: TokenStore.load(for: c.id))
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

    /// A pairing link: the server at that address is updated (or added), with the link's token, or
    /// the token its one-time code is exchanged for (`POST /api/auth/pair`), else the token already
    /// stored for it. A code that fails leaves everything as it was.
    ///
    /// The stored token goes only to the server it was stored for, scheme included: a link (any web
    /// page can open one) naming a saved address without its TLS, or with TLS it did not have, is a
    /// server of its own unless it brings its own credentials (token or code). Otherwise a link
    /// without `https=1` would switch a saved HTTPS server to plain HTTP and send it the token in
    /// clear.
    func pair(_ link: PairingLink) async throws {
        var c = link.config
        let bringsCredentials = link.token != nil || link.code != nil
        if let known = servers.first(where: { $0.sameAddress(as: c) && ($0.https == c.https || bringsCredentials) }) {
            c.id = known.id
            if c.name.isEmpty { c.name = known.name }
        }
        var token = link.token ?? TokenStore.load(for: c.id)
        if link.token == nil, let code = link.code {
            token = try await Pairing.exchange(c, code: code, name: Pairing.deviceName)
        }
        save(c, token: token)
    }

    /// `hooked://session/<id>?server=<uuid>` (a Lock Screen banner) opens that session; a pairing
    /// link pairs (`pair`).
    func handle(url: URL) {
        if url.scheme == "hooked", url.host == "session", let id = url.pathComponents.dropFirst().first {
            let server = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?
                .first { $0.name == "server" }?.value.flatMap(UUID.init(uuidString:))
            if let server, server != activeId { select(server) }
            path = [id]
            return
        }
        guard let link = PairingLink(url) else { return }
        Task {
            do { try await pair(link) } catch { notice = "Pairing failed: \(error.localizedDescription)" }
        }
    }
}
