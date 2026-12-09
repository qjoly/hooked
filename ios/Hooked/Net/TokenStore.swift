import Foundation
import Security

/// The device tokens (`hkd_…`) of the hooked servers with access control on, one per saved server,
/// kept in the Keychain: this device only, readable after the first unlock so a stream reopened in
/// the background still has it.
enum TokenStore {
    private static let service = "dev.qjoly.hooked"
    /// The single token of the builds that knew one server only.
    private static let legacyAccount = "deviceToken"

    private static func query(_ account: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }
    private static func account(for id: UUID) -> String { "deviceToken.\(id.uuidString)" }

    private static func read(_ account: String) -> String? {
        var q = query(account)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return clean(String(data: d, encoding: .utf8))
    }

    private static func write(_ token: String?, _ account: String) {
        _ = SecItemDelete(query(account) as CFDictionary)
        guard let t = clean(token) else { return }
        var q = query(account)
        q[kSecValueData as String] = Data(t.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        _ = SecItemAdd(q as CFDictionary, nil)
    }

    static func load(for id: UUID) -> String? { read(account(for: id)) }

    /// Stores the token of server `id`; nil or blank removes it.
    static func save(_ token: String?, for id: UUID) { write(token, account(for: id)) }

    /// The single token of an older build goes to the server it was used with (the active one).
    static func migrateLegacy(to id: UUID) {
        guard let t = read(legacyAccount) else { return }
        if load(for: id) == nil { save(t, for: id) }
        write(nil, legacyAccount)
    }

    static func clean(_ t: String?) -> String? {
        guard let t = t?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        return t
    }
}
