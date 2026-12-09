import Foundation

enum HookedError: LocalizedError, Equatable {
    case notDriven(String)
    /// The service wants a device token, or refused the one sent: the message says where to enter it.
    case unauthorized(String)
    case server(Int, String)
    case badURL
    case transport(String)

    var errorDescription: String? {
        switch self {
        case .notDriven(let m): return m.isEmpty ? "This session is not driven by hooked." : m
        case .unauthorized(let m): return m
        case .server(let code, let m): return m.isEmpty ? "Server error (\(code))" : m
        case .badURL: return "Invalid server address"
        case .transport(let m): return m
        }
    }
}

/// The hooked HTTP API. Every request (event streams included, they are built by `request`) carries
/// `token` as `Authorization: Bearer …` when there is one; without it nothing changes.
struct HookedClient: Sendable {
    let config: ServerConfig
    var token: String? = nil

    static let session: URLSession = {
        let c = URLSessionConfiguration.default
        c.waitsForConnectivity = false
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: c)
    }()

    func request(_ path: String, query: [String: String] = [:], timeout: TimeInterval = 20) throws -> URLRequest {
        guard let base = config.baseURL, var c = URLComponents(url: base.appendingPathComponent(path), resolvingAgainstBaseURL: false) else {
            throw HookedError.badURL
        }
        if !query.isEmpty { c.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) } }
        guard let url = c.url else { throw HookedError.badURL }
        var r = URLRequest(url: url, timeoutInterval: timeout)
        r.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token = TokenStore.clean(token) { r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return r
    }

    func get(_ path: String, query: [String: String] = [:], timeout: TimeInterval = 20) async throws -> JSON {
        try await send(request(path, query: query, timeout: timeout))
    }

    func post(_ path: String, _ body: JSON, timeout: TimeInterval = 30) async throws -> JSON {
        var r = try request(path, timeout: timeout)
        r.httpMethod = "POST"
        r.setValue("application/json", forHTTPHeaderField: "Content-Type")
        r.httpBody = try body.data()
        return try await send(r)
    }

    private func send(_ r: URLRequest) async throws -> JSON {
        let data: Data, resp: URLResponse
        do { (data, resp) = try await Self.session.data(for: r) } catch {
            if (error as? URLError)?.code == .cancelled || error is CancellationError { throw CancellationError() }
            throw HookedError.transport(error.localizedDescription)
        }
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        let json = JSON.parse(data)
        try Self.check(status: status, body: json)
        if case .bool(false) = json["ok"] { throw HookedError.server(status, json["error"].string ?? "") }
        return json
    }

    static func check(status: Int, body: JSON = .null) throws {
        let msg = body["error"].string ?? ""
        switch status {
        case 200..<300: return
        case 401: throw HookedError.unauthorized(Pairing.required)
        // A 403 about the token (read-only scope); the hub's own refusals keep their words.
        case 403 where msg.isEmpty || msg.localizedCaseInsensitiveContains("token"):
            let why: String = msg.isEmpty ? "Refused: this device token may not do that" : msg.prefix(1).uppercased() + String(msg.dropFirst())
            throw HookedError.unauthorized("\(why): enter a token with the drive scope in \(Pairing.whereToFix)")
        case 409: throw HookedError.notDriven(msg)
        default: throw HookedError.server(status, msg)
        }
    }
}

// MARK: - Endpoints

extension HookedClient {
    func sessions() async throws -> [Session] {
        try await get("api/sessions")["sessions"].array.map(Session.init).filter { !$0.id.isEmpty }
    }

    func detail(_ id: String) async throws -> SessionDetail {
        let j = try await get("api/session", query: ["id": id], timeout: 30)
        // An unreadable answer must not look like an empty session.
        guard j["id"].string != nil else { throw HookedError.server(200, "The server's answer for this session could not be read.") }
        return SessionDetail(j)
    }

    func capabilities() async throws -> Capabilities { Capabilities(try await get("api/capabilities")) }

    func defaults() async throws -> Defaults {
        let j = try await get("api/defaults")
        return Defaults(model: j["model"].text, effort: j["effort"].text, mode: j["mode"].text, workspace: j["workspace"].text)
    }

    /// The enabled providers, in the server's order.
    func providers() async throws -> [Provider] {
        let j = try await get("api/sessions")
        let on = j["providers"].object ?? [:]
        return j["providerList"].array.compactMap { p in
            guard let id = p["id"].text, on[id]?.bool == true else { return nil }
            return Provider(id: id, label: p["label"].text ?? id, engine: p["engine"].text ?? id)
        }
    }

    func providerOptions(_ id: String) async throws -> ProviderOptions {
        ProviderOptions(try await get("api/provider-options", query: ["provider": id], timeout: 30))
    }

    /// Whether Claude can run on this server: its main account is signed in, or a profile has an
    /// account of its own or is a server (LM Studio…). Unknown counts as yes.
    func claudeUsable() async -> Bool {
        guard let a = try? await get("api/account"), case .bool(false) = a["loggedIn"] else { return true }
        let profiles = (try? await get("api/profiles"))?["profiles"].array ?? []
        return profiles.contains { $0["hasAccount"].bool || $0["kind"].text == "compatible" }
    }

    func reply(_ id: String, text: String) async throws {
        _ = try await post("api/reply", ["id": JSON(id), "text": JSON(text)])
    }

    struct Selection: Sendable {
        var multi: Bool
        var indices: [Int]
        var other: String?
    }

    func answer(_ id: String, selections: [Selection], note: String?) async throws {
        let sel: [JSON] = selections.map { s in
            ["multi": JSON(s.multi), "indices": .array(s.indices.map { JSON($0) }), "other": JSON(s.other)]
        }
        _ = try await post("api/reply", ["id": JSON(id), "selections": .array(sel), "note": JSON(note)])
    }

    func plan(_ id: String, action: String, feedback: String? = nil) async throws {
        _ = try await post("api/plan", ["id": JSON(id), "action": JSON(action), "feedback": JSON(feedback)])
    }

    /// `decision` is open, draft or denied; title and body replace the requested ones.
    func answerPr(_ id: String, decision: String, title: String, body: String, note: String) async throws {
        _ = try await post("api/pr-approval", ["op": "answer", "id": JSON(id), "decision": JSON(decision),
                                               "title": JSON(title), "body": JSON(body), "note": JSON(note)])
    }

    func prChanges(_ id: String) async throws -> PrChanges {
        PrChanges(try await get("api/pr-approval/changes", query: ["id": id], timeout: 60))
    }

    func search(_ q: String) async throws -> [SearchHit] {
        try await get("api/search", query: ["q": q, "limit": "40"])["results"].array.enumerated().compactMap { i, r in
            guard let sid = r["sessionId"].text else { return nil }
            return SearchHit(id: i, sessionId: sid, role: r["role"].string ?? "", ts: r["ts"].date, snippet: r["snippet"].string ?? "")
        }
    }

    /// Skills of every agent, plus those of the given projects. The detail call must pass the same
    /// projects: the server only resolves ids it listed.
    func skills(projects: [String]) async throws -> [Skill] {
        try await send(skillsRequest(projects: projects, id: nil)).array.compactMap(Skill.init)
    }

    func skill(_ id: String, projects: [String]) async throws -> SkillDetail? {
        SkillDetail(try await send(skillsRequest(projects: projects, id: id)))
    }

    private func skillsRequest(projects: [String], id: String?) throws -> URLRequest {
        var r = try request("api/skills")
        guard let url = r.url, var c = URLComponents(url: url, resolvingAgainstBaseURL: false) else { throw HookedError.badURL }
        c.queryItems = [URLQueryItem(name: "provider", value: "all")] + projects.map { URLQueryItem(name: "cwd", value: $0) }
            + (id.map { [URLQueryItem(name: "id", value: $0)] } ?? [])
        r.url = c.url
        return r
    }

    func ghLink(_ url: String) async throws -> GhLink? { GhLink(try await get("api/gh", query: ["url": url])["data"]) }

    /// Where a message's attached image is served.
    func imageURL(_ path: String) -> URL? { try? request("api/image", query: ["path": path]).url }

    func interrupt(_ id: String) async throws { _ = try await post("api/interrupt", ["id": JSON(id)]) }

    func kill(_ id: String) async throws { _ = try await post("api/kill", ["id": JSON(id)]) }

    func setMode(_ id: String, _ mode: String) async throws { _ = try await post("api/mode", ["id": JSON(id), "mode": JSON(mode)]) }

    /// Returns the cache impact when the server holds the switch because the prompt cache is warm.
    func setModel(_ id: String, model: String?, effort: String?, force: Bool) async throws -> JSON? {
        let r = try await post("api/model", ["id": JSON(id), "model": JSON(model), "effort": JSON(effort), "force": force ? true : nil])
        return r["held"].bool ? r["cacheImpact"] : nil
    }

    func setAutoApprove(_ id: String, _ on: Bool) async throws {
        _ = try await post("api/auto-approve", ["id": JSON(id), "on": JSON(on)])
    }

    /// `cwd` nil runs in the server's default folder; `provider` nil uses its default provider.
    /// `node`: a hub machine to launch on, through the hub's `n/<node>/api/launch`; nil for the service itself.
    func launch(cwd: String?, prompt: String, model: String?, effort: String?, mode: String?, provider: String? = nil, node: String? = nil) async throws -> String {
        let r = try await post(Self.onMachine(node, "api/launch"), ["cwd": JSON(cwd), "prompt": JSON(prompt), "model": JSON(model), "effort": JSON(effort),
                                                                    "permissionMode": JSON(mode), "provider": JSON(provider)], timeout: 60)
        guard let id = r["sessionId"].text else { throw HookedError.server(200, "The server did not return a session id") }
        return id
    }

    /// Re-runs `claude --resume` under hooked, like the web Resume button: no model (keeps the cache), same effort.
    func resume(_ id: String, prompt: String, effort: String?) async throws {
        let mode = (try? await get("api/settings"))?["defaultMode"].text
        _ = try await post("api/launch", ["resumeId": JSON(id), "prompt": JSON(prompt), "effort": JSON(effort),
                                          "permissionMode": JSON(mode?.isEmpty == false ? mode : "default")], timeout: 60)
    }

    /// The machines of a hub (`GET /api/hub/nodes`); empty when the service is no hub (404) or unreachable.
    func hubNodes() async -> [HubNode] {
        guard let j = try? await get("api/hub/nodes", timeout: 8) else { return [] }
        return HubNode.list(j)
    }

    /// `path` on a hub machine: the hub's `n/<node>/<path>`; unchanged for the service itself.
    static func onMachine(_ node: String?, _ path: String) -> String {
        guard let node, !node.isEmpty else { return path }
        return "n/\(node)/\(path)"
    }

    func uploadImage(jpeg: Data) async throws -> String {
        let r = try await post("api/upload-image", ["dataUrl": JSON("data:image/jpeg;base64," + jpeg.base64EncodedString())], timeout: 60)
        guard let path = r["path"].text else { throw HookedError.server(200, "Upload returned no path") }
        return path
    }
}
