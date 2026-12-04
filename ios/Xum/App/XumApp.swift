import SwiftUI

@main
struct XumApp: App {
    init() {
        XumFonts.register()
        XumFonts.styleNavigationTitles()
        LocalNotifications.shared.activate()
    }

    var body: some Scene {
        // iOS 27's SwiftUI can call the WindowGroup content builder on its async render thread
        // (com.apple.SwiftUI.AsyncRenderer, from LazyView.body). A closure written here inherits the
        // App's main-actor isolation, and Swift 6's runtime isolation check trapped there. So the builder
        // is a nonisolated function that reads no state, and the state and modifiers live in
        // `AppWindowContent`, whose body SwiftUI evaluates on the main thread.
        WindowGroup(makeContent: AppWindow.make)
    }
}

/// The window's entry view: built off the main thread, so it has no stored properties.
struct AppWindow: View {
    nonisolated static func make() -> AppWindow { AppWindow() }

    nonisolated init() {}

    var body: some View { AppWindowContent() }
}

private struct AppWindowContent: View {
    @AppStorage("xum.appearance") private var appearance = Appearance.system.rawValue
    private var model: AppModel { AppModel.shared }

    var body: some View {
        RootView()
            .environment(model)
            .tint(XumColor.contentPrimary)
            .xumAppearance(Appearance(rawValue: appearance) ?? .system)
            .onOpenURL { model.handle(url: $0) }
            .horizontalStatusBar()
    }
}

extension AppModel {
    /// One model for every window, as the App's `@State` was before the window content moved out of the App.
    static let shared = AppModel()
}
