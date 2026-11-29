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
                            SessionView(id: id, sessions: sessions)
                        }
                }
            } else {
                ConnectView()
            }
        }
        .tint(Theme.accent)
        .alert("hooked", isPresented: Binding(get: { app.notice != nil }, set: { if !$0 { app.notice = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(app.notice ?? "")
        }
        .onChange(of: scenePhase) { _, phase in
            // Streams die in the background anyway; reopen and refetch on return.
            if phase == .background { app.sessions?.stop() } else if phase == .active { app.sessions?.start() }
        }
    }
}
