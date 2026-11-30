import SwiftUI

/// The "Updates" section of Settings: this build, the newest pre-release and where to get it.
/// The app only informs, it cannot install anything: the IPA is unsigned.
struct UpdatesSection: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        let updates = app.updates
        let status = updates.status
        Section {
            statusRow(status)
            LabeledContent("This build", value: ownBuildText)
            LabeledContent("Latest build", value: latestText(status.latest))
            if let built = builtText(status.latest) { LabeledContent("Built on", value: built) }
            if let warning = status.warning {
                Label(warning, systemImage: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(StateStyle.of(.waiting).ink)
            }
            if let message = problemText(updates) {
                Label(message, systemImage: "wifi.exclamationmark")
                    .font(.footnote)
                    .foregroundStyle(Theme.muted)
            }
            Button {
                Task { await updates.check(refresh: true) }
            } label: {
                HStack {
                    Text("Check now")
                    Spacer()
                    if updates.checking { ProgressView() }
                }
            }
            .disabled(updates.checking)
            if let url = status.releaseURL {
                Link(destination: url) { Label("Open release page", systemImage: "arrow.up.right.square") }
            }
        } header: {
            Text("Updates")
        } footer: {
            Text("hooked cannot install an update itself: the IPA is unsigned, so sign it again with the tool this app was installed with (AltStore, SideStore, Sideloadly or ios-keepalive).")
        }
    }

    @ViewBuilder private func statusRow(_ status: UpdateStatus) -> some View {
        switch status.kind {
        case .available:
            Label("Update available", systemImage: "arrow.down.circle.fill")
                .foregroundStyle(StateStyle.of(.working).ink)
        case .upToDate:
            Label("Up to date", systemImage: "checkmark.circle")
                .foregroundStyle(Theme.muted)
        case .development:
            Label("Development build: no update is offered", systemImage: "hammer")
                .foregroundStyle(Theme.muted)
        case .unknown:
            Label("Update status unknown", systemImage: "questionmark.circle")
                .foregroundStyle(Theme.muted)
        }
    }

    private var ownBuildText: String {
        guard let number = AppBuild.number else { return AppBuild.version }
        return "\(AppBuild.version) (\(number))"
    }

    /// The call failed, or the service answered that it could not reach GitHub.
    private func problemText(_ updates: UpdatesStore) -> String? {
        if let failure = updates.failure { return failure }
        if let error = updates.info?.error { return "Update check: \(error)" }
        return nil
    }

    private func latestText(_ latest: UpdateInfo.Latest?) -> String {
        var parts: [String] = []
        if let build = latest?.build { parts.append("build \(build)") }
        if let commit = latest?.commit { parts.append(commit) }
        return parts.isEmpty ? "Unknown" : parts.joined(separator: " · ")
    }

    private func builtText(_ latest: UpdateInfo.Latest?) -> String? {
        if let date = latest?.date { return date }
        return latest?.builtAt?.formatted(date: .abbreviated, time: .omitted)
    }
}
