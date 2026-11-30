import Foundation
import UIKit

/// What a pairing link holds: the server, and a device token or a one-time code to exchange for one.
struct PairingLink: Equatable, Sendable {
    var config: ServerConfig
    var token: String?
    var code: String?

    /// `hooked://connect?host=…&port=…[&https=1][&token=hkd_…|&code=ABCD-EFGH]`.
    init?(_ url: URL) {
        guard let config = ServerConfig.fromDeepLink(url),
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems else { return nil }
        let q = Dictionary(items.map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { _, b in b })
        self.config = config
        token = TokenStore.clean(q["token"])
        code = TokenStore.clean(q["code"])
    }

    init?(_ text: String) {
        guard let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)) else { return nil }
        self.init(url)
    }
}

/// The one-time code exchange (`POST /api/auth/pair`) and what a refusal for want of a token reads as.
enum Pairing {
    /// Where the user enters the token, named in every refusal.
    static let whereToFix = "Connection (the gear) → Device token, or open a pairing link"
    static let required = "This hooked requires a device token: enter it in \(whereToFix)"

    /// A pairing code as the service compares it: `XXXX-XXXX`, case and separators ignored.
    static func normalize(code: String) -> String? {
        let c = code.uppercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) }
        guard c.count == 8 else { return nil }
        return "\(c.prefix(4))-\(c.suffix(4))"
    }

    /// What a refused exchange reads as, from its status, its `error` and its `Retry-After`.
    static func refusal(status: Int, error: String?, retryAfter: String?) -> String {
        let said = error.flatMap(TokenStore.clean)
        switch status {
        case 401: return "\(said ?? "This pairing code is unknown, expired or already used"): create a new one in that hooked's Settings → Access"
        case 429:
            if let s = retryAfter.flatMap({ Int($0.trimmingCharacters(in: .whitespaces)) }) { return "Too many pairing attempts: try again in \(s) s" }
            return "Too many pairing attempts: try again later"
        case 404: return "This hooked does not know pairing codes: update it, or enter a token instead"
        case 400: return "The service refused the code: \(said ?? "bad request")"
        default: return said.map { "Pairing failed: \($0)" } ?? "Pairing failed (HTTP \(status))"
        }
    }

    /// What this device is called on the service once it paired.
    @MainActor static var deviceName: String { "hooked iOS (\(UIDevice.current.name))" }

    /// Trades a one-time code for a device token. Public: no token is sent.
    static func exchange(_ config: ServerConfig, code: String, name: String) async throws -> String {
        guard let norm = normalize(code: code) else { throw HookedError.server(400, "A pairing code reads XXXX-XXXX") }
        var r = try HookedClient(config: config).request("api/auth/pair", timeout: 15)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try JSON.object(["code": JSON(norm), "name": JSON(name)]).data()
        let data: Data, resp: URLResponse
        do { (data, resp) = try await HookedClient.session.data(for: r) } catch {
            throw HookedError.transport(error.localizedDescription)
        }
        let http = resp as? HTTPURLResponse
        let status = http?.statusCode ?? 0
        let json = JSON.parse(data)
        if status != 200 || json["ok"] == .bool(false) {
            throw HookedError.server(status, refusal(status: status == 200 ? 401 : status, error: json["error"].string,
                                                     retryAfter: http?.value(forHTTPHeaderField: "Retry-After")))
        }
        guard let token = TokenStore.clean(json["token"].string) else { throw HookedError.server(status, "The service answered without a token") }
        return token
    }
}
