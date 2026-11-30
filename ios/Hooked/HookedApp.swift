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

    var body: some View {
        @Bindable var app = app
        Group {
            if let sessions = app.sessions {
                NavigationStack(path: $app.path) {
                    SessionsListView(store: sessions)
                        .navigationDestination(for: String.self) { id in
                            if id == ScheduledView.route { ScheduledView(store: sessions) } else { SessionView(id: id, sessions: sessions) }
                        }
                }
            } else {
                ConnectView()
            }
        }
        .tint(Theme.accent)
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
