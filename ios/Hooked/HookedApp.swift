import SwiftUI

@main
struct HookedApp: App {
    @State private var app = AppModel()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(app)
                .onOpenURL { app.handle(url: $0) }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var app
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage(Theme.schemeKey) private var scheme = "default"
    @AppStorage(Theme.appearanceKey) private var appearance = Appearance.system.rawValue

    var body: some View {
        @Bindable var app = app
        // Theme colours are read at render time: a new scheme rebuilds the whole tree (the path survives).
        let _ = (Theme.palette = Palette.named(scheme))
        Group {
            if let sessions = app.sessions {
                NavigationStack(path: $app.path) {
                    SessionsListView(store: sessions)
                        .navigationDestination(for: String.self) { id in
                            switch id {
                            case ScheduledView.route: ScheduledView(store: sessions)
                            case SettingsView.route: SettingsView()
                            case SkillsView.route: SkillsView()
                            case _ where id.hasPrefix(SkillDetailView.prefix): SkillDetailView(id: String(id.dropFirst(SkillDetailView.prefix.count)))
                            default: SessionView(id: id, sessions: sessions)
                            }
                        }
                }
            } else {
                ConnectView()
            }
        }
        .id(scheme)
        .tint(Theme.accent)
        .preferredColorScheme(Appearance(rawValue: appearance)?.scheme)
        .alert("hooked", isPresented: Binding(get: { app.notice != nil }, set: { if !$0 { app.notice = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(app.notice ?? "")
        }
        .onChange(of: scenePhase) { _, phase in
            // Streams die in the background anyway; reopen and refetch on return. The update check
            // only runs while the app is in the foreground, so it stops and resumes the same way.
            if phase == .background {
                app.sessions?.stop()
                app.updates.stop()
            } else if phase == .active {
                app.sessions?.start()
                app.updates.start()
            }
        }
    }
}
