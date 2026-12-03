import Foundation

/// The service's answer to `GET /api/updates` (docs/updates.md). Every field is optional: an older
/// service, a partial answer or a service that never reached GitHub must not break the screen.
struct UpdateInfo: Equatable, Sendable {
    struct Asset: Equatable, Sendable {
        var name: String?
        var url: String?
        var sha256: String?
        var size: Int?
    }

    /// The newest pre-release (the `edge` release).
    struct Latest: Equatable, Sendable {
        var commit: String?
        /// The commit count: the CFBundleVersion of an iOS pre-release build.
        var build: Int?
        var builtAt: Date?
        /// "2026-11-30", as the service formats it.
        var date: String?
        var releaseUrl: String?
        /// Per platform key (`ios`, `android`…): only the platforms that were built.
        var assets: [String: Asset] = [:]
    }

    /// A kept build (an entry of `releases`): the same facts as `Latest`, under its own release.
    struct Release: Equatable, Sendable {
        /// The release that keeps this build for good (`build-1234`).
        var tag: String
        var build: Int
        var commit: String
        var builtAt: Date
        var date: String?
        var releaseUrl: String?
        var assets: [String: Asset] = [:]
    }

    /// The build the service itself runs.
    struct Server: Equatable, Sendable {
        var commit: String?
        var builtAt: Date?
        var build: Int?
    }

    var latest: Latest?
    var server: Server?
    /// nil when either side is unknown.
    var serverBehind: Bool?
    /// The kept builds, newest first. Empty when the service has none or does not say.
    var releases: [Release] = []
    var checkedAt: Date?
    /// Why `latest` is missing or stale (GitHub unreachable…).
    var error: String?
}

// The memberwise initialisers stay available: the decoding lives in extensions.
extension UpdateInfo {
    init(_ j: JSON) {
        let behind: Bool?
        if case .bool(let b) = j["serverBehind"] { behind = b } else { behind = nil }
        self.init(latest: j["latest"].object == nil ? nil : Latest(j["latest"]),
                  server: j["server"].object == nil ? nil : Server(j["server"]),
                  serverBehind: behind,
                  // A malformed list or entry is dropped, never a reason to lose `latest`.
                  releases: j["releases"].array.compactMap { Release($0) },
                  checkedAt: j["checkedAt"].date,
                  error: j["error"].text)
    }
}

extension UpdateInfo.Asset {
    init(_ j: JSON) {
        self.init(name: j["name"].text, url: j["url"].text, sha256: j["sha256"].text, size: j["size"].wholeNumber)
    }

    /// The `assets` object of a build. A null or mistyped entry means "not built", not an asset
    /// without a URL.
    static func decodeAll(_ j: JSON) -> [String: UpdateInfo.Asset] {
        (j.object ?? [:]).compactMapValues { (v: JSON) -> UpdateInfo.Asset? in
            v.object == nil ? nil : UpdateInfo.Asset(v)
        }
    }
}

extension UpdateInfo.Latest {
    init(_ j: JSON) {
        self.init(commit: j["commit"].text, build: j["build"].wholeNumber, builtAt: j["builtAt"].date, date: j["date"].text,
                  releaseUrl: j["releaseUrl"].text, assets: UpdateInfo.Asset.decodeAll(j["assets"]))
    }
}

extension UpdateInfo.Release {
    /// nil when the entry misses its tag, build, commit or time: it cannot be told apart or placed.
    init?(_ j: JSON) {
        guard j.object != nil, let tag = j["tag"].text, let build = j["build"].wholeNumber,
              let commit = j["commit"].text, let builtAt = j["builtAt"].date else { return nil }
        self.init(tag: tag, build: build, commit: commit, builtAt: builtAt, date: j["date"].text,
                  releaseUrl: j["releaseUrl"].text, assets: UpdateInfo.Asset.decodeAll(j["assets"]))
    }
}

extension UpdateInfo.Server {
    init(_ j: JSON) {
        self.init(commit: j["commit"].text, builtAt: j["builtAt"].date, build: j["build"].wholeNumber)
    }
}

private extension JSON {
    /// A finite whole number or nil. `JSON.int` would trap on an absurd value (`Int(.infinity)`), and
    /// a decode that crashes is the one failure this call must never cause.
    var wholeNumber: Int? {
        switch self {
        case .number, .string:
            guard let d = double, d.isFinite, abs(d) < 1e12 else { return nil }
            return Int(d)
        default:
            return nil
        }
    }
}
