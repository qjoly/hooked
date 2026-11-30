import Foundation
import Observation

/// This build's own numbers, from Info.plist.
enum AppBuild {
    /// CFBundleVersion: the commit count on a pre-release build, "1" on a local one.
    static var number: Int? {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String)
            .flatMap { Int($0.trimmingCharacters(in: .whitespaces)) }
    }

    /// CFBundleShortVersionString.
    static var version: String {
        (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "?"
    }
}

/// Asks the connected service whether a newer pre-release exists. The app only informs: the IPA is
/// unsigned, so the tool that installed the app has to sign the new one again. A failed check is
/// kept to itself (shown in Settings only), it never gets in the way of the sessions list.
@MainActor @Observable
final class UpdatesStore {
    /// The first check waits for the connection to settle; then one every 6 hours in the foreground.
    private static let firstDelay: TimeInterval = 5
    private static let interval: TimeInterval = 6 * 3600
    /// After a failed check the next one comes sooner, so a service that was still booting is found.
    private static let retryInterval: TimeInterval = 5 * 60

    /// The last good answer of the connected service.
    private(set) var info: UpdateInfo?
    private(set) var checking = false
    /// Why the last check failed, nil after a good one.
    private(set) var failure: String?

    private var client: HookedClient?
    private var loop: Task<Void, Never>?
    private var lastAttempt: Date?
    /// True after a failure worth retrying soon (not a service that simply lacks the route).
    private var retrySoon = false

    var status: UpdateStatus { UpdateStatus.decide(info, ownBuild: AppBuild.number) }

    /// The kept iOS builds, to open one by hand (an older one included).
    var builds: [UpdateStatus.Build] { UpdateStatus.builds(info, ownBuild: AppBuild.number) }

    /// Follows `client` from now on: forgets the previous service's answer and schedules a check.
    func attach(_ client: HookedClient) {
        stop()
        self.client = client
        info = nil
        failure = nil
        checking = false
        lastAttempt = nil
        retrySoon = false
        start()
    }

    func detach() {
        stop()
        client = nil
        info = nil
        failure = nil
        checking = false
        lastAttempt = nil
        retrySoon = false
    }

    /// Resumes the schedule (the app came back to the foreground). Does nothing without a service.
    func start() {
        guard loop == nil, client != nil else { return }
        loop = Task { [weak self] in
            while let delay = self?.nextDelay() {
                try? await Task.sleep(for: .seconds(delay))
                guard !Task.isCancelled, let self else { return }
                await self.check()
            }
        }
    }

    /// Streams die in the background, so does the schedule; `start()` picks it up again.
    func stop() {
        loop?.cancel()
        loop = nil
    }

    /// `refresh` asks the service to fetch GitHub again instead of answering from its hourly cache.
    func check(refresh: Bool = false) async {
        guard let client, !checking else { return }
        checking = true
        // Only the check of the current service may release the flag: attach() already did for the others.
        defer { if self.client?.config == client.config { checking = false } }
        do {
            let answer = try await client.updates(refresh: refresh)
            guard self.client?.config == client.config else { return }
            info = answer
            failure = nil
            retrySoon = false
            lastAttempt = Date()
        } catch is CancellationError {
            // Backgrounded mid-request: not an attempt, the next foreground retries on schedule.
        } catch {
            guard self.client?.config == client.config else { return }
            failure = Self.isMissingRoute(error) ? "This hooked service does not report updates yet." : error.localizedDescription
            retrySoon = !Self.isMissingRoute(error)
            lastAttempt = Date()
        }
    }

    private func nextDelay() -> TimeInterval {
        guard let last = lastAttempt else { return Self.firstDelay }
        let every = retrySoon ? Self.retryInterval : Self.interval
        return max(Self.firstDelay, every - Date().timeIntervalSince(last))
    }

    /// A service older than this feature answers 404.
    private static func isMissingRoute(_ error: Error) -> Bool {
        if let e = error as? HookedError, case .server(404, _) = e { return true }
        return false
    }
}

// Here and not in HookedClient.swift: the share extension compiles that file with only the few
// models it needs, and the update check is the app's business alone.
extension HookedClient {
    /// The newest pre-release and the build the service runs. `refresh` makes the service fetch
    /// GitHub now instead of answering from its hourly cache, which may take a moment.
    func updates(refresh: Bool = false) async throws -> UpdateInfo {
        UpdateInfo(try await get("api/updates", query: refresh ? ["refresh": "1"] : [:], timeout: 30))
    }
}
