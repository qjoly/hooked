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

// MARK: - Choosing a build

extension UpdateStatus {
    /// One kept iOS build, listed so an older or newer one can be opened by hand (docs/updates.md,
    /// "Choosing a build"). The automatic offer above only ever moves forward; this does not.
    struct Build: Identifiable, Equatable, Sendable {
        enum Relation: Equatable, Sendable { case newer, current, older }

        var release: UpdateInfo.Release
        /// nil in a development build: its number says nothing about its age, so nothing is "this build".
        var relation: Relation?
        /// The release page of this build, if it is a plain github.com page.
        var pageURL: URL?
        /// The update warning, when the service runs a build from before this one.
        var warning: String?

        var id: String { release.tag }
    }

    /// How many builds the list shows.
    static let listedBuilds = 20

    /// The newest kept builds that have an iOS IPA, newest first, each placed against `ownBuild`.
    static func builds(_ info: UpdateInfo?, ownBuild: Int?) -> [Build] {
        guard let info else { return [] }
        let own: Int? = ownBuild.flatMap { $0 > developmentBuild ? $0 : nil }
        var seen = Set<String>()
        var kept: [UpdateInfo.Release] = []
        for release in info.releases where hasIPA(release) {
            if seen.insert(release.tag).inserted { kept.append(release) }
        }
        kept.sort { $0.build > $1.build }
        return kept.prefix(listedBuilds).map { (release: UpdateInfo.Release) -> Build in
            var warning: String?
            if isAheadOfService(release, server: info.server) {
                warning = behindWarning(serverCommit: info.server?.commit, latestCommit: release.commit)
            }
            var placed: Build.Relation?
            if let own { placed = relation(of: release.build, to: own) }
            return Build(release: release, relation: placed, pageURL: githubPage(release.releaseUrl), warning: warning)
        }
    }

    private static func relation(of build: Int, to own: Int) -> Build.Relation {
        if build > own { return .newer }
        if build == own { return .current }
        return .older
    }

    /// An IPA counts only with a GitHub release download behind it, as for the automatic offer.
    private static func hasIPA(_ release: UpdateInfo.Release) -> Bool {
        guard let asset = release.assets[assetKey] else { return false }
        return isGitHubDownload(asset.url)
    }

    /// The service has not caught up with this build: made after it, from another commit. When the
    /// service's own time or commit is unknown there is nothing to say.
    static func isAheadOfService(_ release: UpdateInfo.Release, server: UpdateInfo.Server?) -> Bool {
        guard let server, let at = server.builtAt, let commit = server.commit else { return false }
        return release.builtAt > at && release.commit != commit
    }
}
