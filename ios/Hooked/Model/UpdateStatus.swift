import Foundation

/// What the app tells the user about updates. Pure: the service's answer and this build's number
/// in, a verdict out, so the iOS rules of docs/updates.md stay readable in one place.
struct UpdateStatus: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        /// Nothing to compare: no answer yet, GitHub never reached, or no iOS build published.
        case unknown
        /// A local build: its number says nothing about its age, so nothing is offered.
        case development
        case upToDate
        case available
    }

    var kind: Kind
    var latest: UpdateInfo.Latest?
    /// The release page, set only when an update is offered.
    var releaseURL: URL?
    /// Set only when an update is offered and the service runs an older build than it.
    var warning: String?

    var isAvailable: Bool { kind == .available }

    /// The platform key of the unsigned IPA in the pre-release's assets.
    static let assetKey = "ios"
    /// XcodeGen's default `CURRENT_PROJECT_VERSION`; CI sets the commit count on pre-release builds.
    static let developmentBuild = 1

    /// An update is offered iff the pre-release has an iOS asset and a higher build than `ownBuild`.
    static func decide(_ info: UpdateInfo?, ownBuild: Int?) -> UpdateStatus {
        let known = info?.latest
        guard let own = ownBuild, own > developmentBuild else {
            return UpdateStatus(kind: .development, latest: known)
        }
        guard let latest = known, let build = latest.build,
              let asset = latest.assets[assetKey], isGitHubDownload(asset.url) else {
            return UpdateStatus(kind: .unknown, latest: known)
        }
        guard build > own else { return UpdateStatus(kind: .upToDate, latest: latest) }
        let warning = info?.serverBehind == true
            ? behindWarning(serverCommit: info?.server?.commit, latestCommit: latest.commit) : nil
        return UpdateStatus(kind: .available, latest: latest, releaseURL: githubPage(latest.releaseUrl), warning: warning)
    }

    /// The message of docs/updates.md, word for word.
    static func behindWarning(serverCommit: String?, latestCommit: String?) -> String {
        "Your hooked service is behind this build (it runs \(serverCommit ?? "unknown"), this build is \(latestCommit ?? "unknown")). "
            + "The app may rely on features the service does not have yet: update the service first."
    }

    /// The answer comes from the service, not from GitHub: only a GitHub release download is believed.
    /// The trailing slash of the prefix matters (`https://github.com.evil.example/` must not pass).
    static func isGitHubDownload(_ url: String?) -> Bool {
        guard let url else { return false }
        return url.hasPrefix("https://github.com/") && url.contains("/releases/download/")
    }

    /// The release page, if it is a plain https page on github.com: the only thing the app opens.
    static func githubPage(_ url: String?) -> URL? {
        guard let url, url.hasPrefix("https://github.com/"), let page = URL(string: url),
              page.scheme == "https", page.host?.lowercased() == "github.com" else { return nil }
        return page
    }
}
