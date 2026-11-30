import Foundation

/// One hooked instance the app can drive.
struct ServerConfig: Codable, Equatable, Identifiable, Sendable {
    var id = UUID()
    var name: String = ""
    var host: String
    var port: Int = 4123
    var https = false

    /// What the switcher shows: the given name, else host:port.
    var label: String { name.isEmpty ? "\(host):\(port)" : name }

    var baseURL: URL? {
        var c = URLComponents()
        c.scheme = https ? "https" : "http"
        c.host = Self.cleanHost(host)
        c.port = port
        return c.url
    }

    /// Same machine and port: a pairing link for it updates it instead of adding a twin.
    func sameAddress(as o: ServerConfig) -> Bool {
        Self.cleanHost(host).lowercased() == Self.cleanHost(o.host).lowercased() && port == o.port
    }

    /// Strips a pasted scheme or trailing slash.
    static func cleanHost(_ raw: String) -> String {
        var h = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        for p in ["http://", "https://"] where h.lowercased().hasPrefix(p) { h = String(h.dropFirst(p.count)) }
        while h.hasSuffix("/") { h.removeLast() }
        return h
    }

    // Entries saved before ids and names existed decode with fresh ones.
    enum CodingKeys: String, CodingKey { case id, name, host, port, https }
    init(id: UUID = UUID(), name: String = "", host: String, port: Int = 4123, https: Bool = false) {
        self.id = id; self.name = name; self.host = host; self.port = port; self.https = https
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(UUID.self, forKey: .id) ?? UUID()
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        host = try c.decode(String.self, forKey: .host)
        port = try c.decodeIfPresent(Int.self, forKey: .port) ?? 4123
        https = try c.decodeIfPresent(Bool.self, forKey: .https) ?? false
    }

    /// Parses `hooked://connect?host=…&port=…[&https=1][&name=…]`.
    static func fromDeepLink(_ url: URL) -> ServerConfig? {
        guard url.scheme == "hooked", url.host == "connect",
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
        let q = Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { _, b in b })
        guard let host = q["host"], !host.isEmpty else { return nil }
        let https = ["1", "true", "yes"].contains(q["https"]?.lowercased() ?? "")
        return ServerConfig(name: q["name"] ?? "", host: cleanHost(host), port: Int(q["port"] ?? "") ?? 4123, https: https)
    }
}

/// The saved servers and which one is active, in UserDefaults.
enum ServerList {
    private static let listKey = "servers"
    private static let activeKey = "activeServerId"
    private static let legacyKey = "serverConfig"

    static func load() -> (servers: [ServerConfig], active: UUID?) {
        let d = UserDefaults.standard
        if let data = d.data(forKey: listKey), let list = try? JSONDecoder().decode([ServerConfig].self, from: data) {
            let active = d.string(forKey: activeKey).flatMap(UUID.init(uuidString:))
            return (list, active ?? list.first?.id)
        }
        // The single connection of earlier versions becomes the first server.
        if let data = d.data(forKey: legacyKey), let one = try? JSONDecoder().decode(ServerConfig.self, from: data) {
            save([one], active: one.id)
            d.removeObject(forKey: legacyKey)
            return ([one], one.id)
        }
        return ([], nil)
    }

    static func save(_ servers: [ServerConfig], active: UUID?) {
        let d = UserDefaults.standard
        if let data = try? JSONEncoder().encode(servers) { d.set(data, forKey: listKey) }
        if let active { d.set(active.uuidString, forKey: activeKey) } else { d.removeObject(forKey: activeKey) }
        if let data = try? JSONEncoder().encode(Shared(servers: servers, active: active)) { SharedKeychain.write(data) }
    }

    /// The share extension's copy, written by the app on each launch and change.
    static func loadShared() -> (servers: [ServerConfig], active: UUID?) {
        guard let data = SharedKeychain.read(), let s = try? JSONDecoder().decode(Shared.self, from: data) else { return ([], nil) }
        return (s.servers, s.active ?? s.servers.first?.id)
    }

    private struct Shared: Codable {
        var servers: [ServerConfig]
        var active: UUID?
    }
}

/// A keychain item shared by the app and its share extension. Keychain sharing needs no
/// registration, unlike an App Group, which a free team can only create from Xcode's UI.
private enum SharedKeychain {
    private static var group: String? { (Bundle.main.object(forInfoDictionaryKey: "HookedKeychainGroup") as? String).flatMap { $0.isEmpty ? nil : $0 } }

    private static func query(_ group: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "dev.qjoly.hooked.servers",
         kSecAttrAccount as String: "servers", kSecAttrAccessGroup as String: group]
    }

    static func write(_ data: Data) {
        guard let group else { return }
        let attrs: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock]
        if SecItemUpdate(query(group) as CFDictionary, attrs as CFDictionary) == errSecItemNotFound {
            SecItemAdd(query(group).merging(attrs) { $1 } as CFDictionary, nil)
        }
    }

    static func read() -> Data? {
        guard let group else { return nil }
        var q = query(group)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
    }
}
