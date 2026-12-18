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
                    .measuresTopBarRoom()
                    .safeAreaInset(edge: .bottom) {
                        SidebarTabs()
                            .padding(.horizontal, compactSidebar ? XumMetrics.space12 : 0)
                            .padding(.bottom, compactSidebar ? XumMetrics.space8 : 0)
                    }
                    .environment(\.compactSidebar, compactSidebar)
            }
            // The tabs stay at the bottom, under the keyboard, as a tab bar does: riding the chat
            // composer's keyboard, they were left mid-screen when it hid with no frame update
            // reaching this column (after a screenshot, #8280). Search keeps the room for its field.
            .ignoresSafeArea(.keyboard, edges: model.tab == .search ? [] : .bottom)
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
            Color.clear.ignoresSafeArea()
                .onGeometryChange(for: Bool.self) { min($0.size.width, $0.size.height) < XumMetrics.shortWindow }
                action: { compactSidebar = $0 }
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

struct SidebarTabs: View {
    @Environment(\.compactSidebar) private var compact
    @Environment(AppModel.self) private var model

    private let tabs: [(AppTab, String, String)] = [
        (.workspaces, "Workspaces", "folder"), (.inbox, "Inbox", "tray"), (.settings, "Settings", "gearshape"),
        (.search, "Search", "magnifyingglass"),
    ]

    var body: some View {
        HStack(spacing: XumMetrics.space4) {
            ForEach(tabs.filter { compact || $0.0 != .search }, id: \.0) { tab, label, icon in
                let selected = model.tab == tab
                Button {
                    model.tab = tab
                } label: {
                    Group {
                        if compact {
                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: 6) {
                                    Image(systemName: icon)
                                    if selected { Text(label).font(.geist(14, weight: .semibold)) }
                                }
                                .fixedSize()
                                Image(systemName: icon)
                            }
                            .frame(maxWidth: selected ? .infinity : 52, minHeight: 40)
                            .background(selected ? XumColor.surfaceTertiary : .clear, in: Capsule())
                        } else {
                            VStack(spacing: XumMetrics.space4) {
                                Image(systemName: icon)
                                Text(label).font(.geist(11, weight: .medium)).lineLimit(1).minimumScaleFactor(0.8)
                            }
                            .frame(maxWidth: .infinity, minHeight: XumMetrics.sidebarTabMinHeight)
                            .background(selected ? XumColor.surfaceTertiary : .clear, in: RoundedRectangle(cornerRadius: XumMetrics.tileRadius))
                        }
                    }
                    .foregroundStyle(selected ? XumColor.contentPrimary : XumColor.contentSecondary)
                    .overlay(alignment: .topTrailing) {
                        if tab == .inbox, let n = model.list?.summary.badge, n > 0 {
                            Text("\(n)").font(.geist(11, weight: .semibold)).foregroundStyle(XumColor.contentInvert)
                                .frame(minWidth: 17, minHeight: 17).background(XumColor.surfaceInvertPrimary, in: Capsule())
                                .offset(x: -6, y: 2)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .accessibilityLabel(label)
                .accessibilityValue(tab == .inbox && (model.list?.summary.badge ?? 0) > 0 ? "\(model.list?.summary.badge ?? 0) need you" : "")
                .accessibilityAddTraits(selected ? .isSelected : [])
            }
        }
        .padding(XumMetrics.space4)
        .dynamicTypeSize(...(compact ? DynamicTypeSize.accessibility5 : .xxLarge))
        .frame(height: compact ? XumMetrics.sidebarTabMinHeight : XumMetrics.sidebarTabBarHeight)
        .background {
            if compact {
                Capsule().fill(XumColor.surfaceSecondary).glassEffect(.regular, in: .capsule)
            } else {
                XumColor.surfaceSecondary.ignoresSafeArea(edges: .bottom)
            }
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
