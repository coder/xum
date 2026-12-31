import SwiftUI

struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        @Bindable var model = model
        Group {
            if !model.hasServers {
                WelcomeView()
            } else if sizeClass == .regular {
                RegularRootView()
            } else {
                CompactRootView()
            }
        }
        .sheet(item: sheetBinding) { sheet in
            Group {
                switch sheet {
                case .servers: ServersSheet()
                case .newChat(let path): NewChatView(projectPath: path)
                case .signIn(let id): SignInSheet(serverID: id)
                case .archived: ArchivedWorkspacesView()
                case .projects: ProjectsView()
                case .analytics: AnalyticsView()
                case .scanner: EmptyView()
                }
            }
            .xumPresentationTheme()
        }
        .measuresTopBarRoom()
        .modifier(WorkspaceDialogs())
        .modifier(CoderSignOutOffer(inServersSheet: false))
        .fullScreenCover(isPresented: scannerBinding) {
            ScannerView { model.openAddServer(prefill: $0) }
                .xumPresentationTheme()
        }
        // Launch and every return to the foreground probe all servers (docs/01 §5).
        .onChange(of: scenePhase, initial: true) { _, phase in
            if phase == .active { model.appBecameActive() }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in model.memoryRunsLow() }
    }

    /// Closing a server sheet drops the screens pushed in it (`AppModel.sheet`), so it opens on
    /// its root next time.
    private var sheetBinding: Binding<AppSheet?> {
        Binding(get: { model.sheet == .scanner ? nil : model.sheet }, set: { model.sheet = $0 })
    }

    private var scannerBinding: Binding<Bool> {
        // The scanner's own handler may already have opened another sheet in its place.
        Binding(get: { model.sheet == .scanner }, set: { if !$0, model.sheet == .scanner { model.sheet = nil } })
    }
}

/// iPhone (and the Duo's outer display): floating tab bar, Workspaces / Inbox / Settings + Search.
struct CompactRootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        TabView(selection: $model.tab) {
            Tab("Workspaces", systemImage: "folder", value: AppTab.workspaces) {
                // A server that needs a sign-in shows it here, with the server pill and the tab
                // bar still in place (docs/01 §6.1).
                if let id = model.signInNeededID {
                    ServerSignInScreen(serverID: id)
                } else {
                    NavigationStack(path: $model.path) {
                        WorkspacesView()
                            .clearsFloatingTabBar()
                            .navigationDestination(for: String.self) { ChatView(workspaceId: $0).id($0) }
                    }
                }
            }
            Tab("Inbox", systemImage: "tray", value: AppTab.inbox) {
                NavigationStack { InboxView() }.clearsFloatingTabBar()
            }
            .badge(model.list?.summary.badge ?? 0)
            Tab("Settings", systemImage: "gearshape", value: AppTab.settings) {
                NavigationStack(path: $model.settingsPath) {
                    SettingsView()
                        .clearsFloatingTabBar()
                        .navigationDestination(for: SettingsPage.self) { $0.view }
                }
            }
            Tab(value: AppTab.search, role: .search) {
                NavigationStack { SearchView() }.clearsFloatingTabBar()
            }
        }
        .tabBarMinimizeBehavior(.onScrollDown)
        // Folding keeps the open workspace (docs/04 §1): the split view tracks it in
        // selectedWorkspaceId, and tearing down the old stack may have emptied the path.
        .onAppear {
            if model.path.isEmpty, let id = model.selectedWorkspaceId { model.path = [id] }
        }
    }
}

struct RegularRootView: View {
    @State private var compactSidebar = false
    @Environment(AppModel.self) private var model
    var body: some View {
        @Bindable var model = model
        NavigationSplitView(columnVisibility: $model.splitColumns) {
            NavigationStack {
                sidebarContent
                    .toolbar(removing: .sidebarToggle)
                    .environment(\.inSidebar, true)
                    .environment(\.compactSidebar, compactSidebar)
            }
            .navigationSplitViewColumnWidth(min: XumMetrics.sidebarMinWidth,
                                            ideal: compactSidebar ? XumMetrics.narrowSidebarWidth : XumMetrics.sidebarIdealWidth,
                                            max: compactSidebar ? XumMetrics.sidebarIdealWidth : XumMetrics.sidebarMaxWidth)
        } detail: {
            detail
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) {
                        Button {
                            withAnimation { model.splitColumns = model.splitColumns == .detailOnly ? .all : .detailOnly }
                        } label: {
                            Image(systemName: "sidebar.left")
                        }
                        .keyboardShortcut("s", modifiers: [.control, .command])
                        .accessibilityLabel(model.splitColumns == .detailOnly ? "Show sidebar" : "Hide sidebar")
                    }
                }
        }
        .navigationSplitViewStyle(.balanced)
        .background {
            Color.clear
                .onGeometryChange(for: Bool.self) { min($0.size.width, $0.size.height) < XumMetrics.shortWindow }
                action: { compactSidebar = $0 }
                .ignoresSafeArea()
        }
    }

    @ViewBuilder private var sidebarContent: some View {
        switch model.tab {
        case .inbox: InboxView()
        case .settings: SettingsView()
        case .search: SearchView().toolbar { ListToolbar() }
        case .workspaces: WorkspacesView()
        }
    }

    @ViewBuilder private var detail: some View {
        if model.tab == .settings, let page = model.settingsPage {
            NavigationStack { page.view }.id("\(page)|\(model.servers.currentID ?? "")")
        } else if model.tab == .workspaces, let id = model.signInNeededID {
            ServerSignInScreen(serverID: id)
        } else if let id = model.shownWorkspaceId {
            ChatView(workspaceId: id).id(id)
        } else {
            EmptyStateView("Pick a workspace", systemImage: "folder", description: "Its chat opens here.")
                .background(XumColor.surfacePrimary)
        }
    }
}

extension EnvironmentValues {
    /// The split view's sidebar column reports a compact size class, so screens shown there
    /// (Workspaces) read this to switch to the sidebar row style.
    @Entry var inSidebar = false
    @Entry var compactSidebar = false
}

private extension View {
    /// The tab bar grows back from its minimized pills when a list reaches its end, so the last
    /// row needs room below it to stay clear of the bar at rest.
    func clearsFloatingTabBar() -> some View {
        contentMargins(.bottom, 24, for: .scrollContent)
    }
}
