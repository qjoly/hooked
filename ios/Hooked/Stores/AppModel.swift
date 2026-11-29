import Foundation
import Observation

@MainActor @Observable
final class AppModel {
    private(set) var config: ServerConfig?
    private(set) var client: HookedClient?
    private(set) var sessions: SessionsStore?
    var capabilities = Capabilities()
    var path: [String] = []
    /// A pairing link that failed, shown over whatever screen is up.
    var notice: String?

    init() {
        if let c = ServerConfig.load() { connect(c, token: TokenStore.load()) }
    }

    var savedConfig: ServerConfig? { config ?? ServerConfig.load() }

    /// The device token in use (Keychain), nil without one.
    var token: String? { client?.token ?? TokenStore.load() }

    /// Stores the server and its device token (nil or blank: none), then connects.
    func save(_ c: ServerConfig, token: String?) {
        c.save()
        TokenStore.save(token)
        connect(c, token: TokenStore.clean(token))
    }

    private func connect(_ c: ServerConfig, token: String?) {
        sessions?.stop()
        config = c
        path = []
        let client = HookedClient(config: c, token: token)
        self.client = client
        let store = SessionsStore(client: client)
        sessions = store
        store.start()
        Task { [weak self] in
            if let caps = try? await client.capabilities() { self?.capabilities = caps }
        }
    }

    /// A pairing link: its token, or the token its one-time code is exchanged for
    /// (`POST /api/auth/pair`), else the token already stored. Saved at once, as before codes; a
    /// code that fails leaves the connection as it was.
    func pair(_ link: PairingLink) async throws {
        var token = link.token ?? self.token
        if link.token == nil, let code = link.code {
            token = try await Pairing.exchange(link.config, code: code, name: Pairing.deviceName)
        }
        save(link.config, token: token)
    }

    func handle(url: URL) {
        guard let link = PairingLink(url) else { return }
        Task {
            do { try await pair(link) } catch { notice = "Pairing failed: \(error.localizedDescription)" }
        }
    }
}
