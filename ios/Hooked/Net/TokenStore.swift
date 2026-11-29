import Foundation
import Security

/// The device token (`hkd_…`) of a hooked with access control on, kept in the Keychain: this
/// device only, readable after the first unlock so a stream reopened in the background still has it.
enum TokenStore {
    private static let service = "dev.qjoly.hooked"
    private static let account = "deviceToken"

    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: service,
         kSecAttrAccount as String: account]
    }

    static func load() -> String? {
        var q = query
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
        return clean(String(data: d, encoding: .utf8))
    }

    /// Stores `token`; nil or blank removes it.
    static func save(_ token: String?) {
        _ = SecItemDelete(query as CFDictionary)
        guard let t = clean(token) else { return }
        var q = query
        q[kSecValueData as String] = Data(t.utf8)
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        _ = SecItemAdd(q as CFDictionary, nil)
    }

    static func clean(_ t: String?) -> String? {
        guard let t = t?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        return t
    }
}
