import AppKit
import SwiftUI
import TasksKit

/// How the window shares its width (the round-3 design's three widths): from 1200 pt the details panel sits beside
/// the page; narrower, it floats over the page; under 900 pt the sidebar becomes an icon rail. The page never gets
/// narrower than 520 pt.
struct WindowLayout: Equatable {
    var rail: Bool
    var sidebarWidth: CGFloat
    var sideBySide: Bool
    var detailsWidth: CGFloat
    var compactPage: Bool
    var pageWidth: CGFloat

    init(width: CGFloat, collapsed: Bool, detailsOpen: Bool) {
        rail = collapsed || width < 900
        sidebarWidth = rail ? 64 : (width >= 1200 ? 240 : 224)
        let panel: CGFloat = 404
        sideBySide = width - sidebarWidth - panel - 10 >= 520
        detailsWidth = sideBySide ? panel : min(panel, max(320, width - sidebarWidth - 32))
        let page = width - sidebarWidth - (detailsOpen && sideBySide ? panel + 10 : 0)
        pageWidth = page
        compactPage = page < 760
    }
}

/// The main window: the sidebar (or its icon rail) and the current page, the glass notice toast, the task details
/// panel beside the page or floating over it, and the layer the app's own popups draw on (App.tsx). The title bar is
/// hidden; the window drags by its top strip.
struct RootView: View {
    @Environment(AppModel.self) private var model
    @AppStorage("tasks.sidebar.collapsed") private var collapsed = false
    @State private var floatingSidebar = false

    var body: some View {
        @Bindable var model = model
        GeometryReader { proxy in
            let layout = WindowLayout(width: proxy.size.width, collapsed: collapsed, detailsOpen: model.editor != nil)
            ZStack(alignment: .topLeading) {
                HStack(spacing: 0) {
                    Sidebar(rail: layout.rail) { toggleSidebar(layout) }
                        .frame(width: layout.sidebarWidth)
                    content(layout)
                    if layout.sideBySide, let request = model.editor {
                        details(request)
                            .frame(width: layout.detailsWidth)
                            .padding(.vertical, 10)
                            .padding(.trailing, 10)
                            .transition(.move(edge: .trailing).combined(with: .opacity))
                    }
                }
                if !layout.sideBySide, let request = model.editor {
                    Color.black.opacity(0.07)
                        .contentShape(Rectangle())
                        .onTapGesture { model.editor = nil }
                        .padding(.leading, layout.sidebarWidth)
                        .transition(.opacity)
                    HStack {
                        Spacer(minLength: 0)
                        details(request)
                            .frame(width: layout.detailsWidth)
                            .padding(10)
                    }
                    .transition(.move(edge: .trailing).combined(with: .opacity))
                }
                if layout.rail, floatingSidebar {
                    Color.black.opacity(0.07)
                        .contentShape(Rectangle())
                        .onTapGesture { floatingSidebar = false }
                        .transition(.opacity)
                    Sidebar(rail: false, floating: true) { floatingSidebar = false }
                        .frame(width: 248)
                        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.track))
                        .shadow(color: .black.opacity(0.16), radius: 22, y: 12)
                        .padding(8)
                        .transition(.move(edge: .leading).combined(with: .opacity))
                }
                if let request = model.catalogEditor {
                    KitModal(close: { model.catalogEditor = nil }) {
                        CatalogEditorPanel(request: request).id(request.id)
                    }
                } else if model.needsSignIn {
                    KitModal(close: { model.needsSignIn = false }) {
                        AccountSetup(compact: true).frame(width: 480)
                    }
                }
                OverlayLayer(primary: true)
            }
            .animation(.spring(response: 0.32, dampingFraction: 0.9), value: model.editor?.id)
            .animation(.spring(response: 0.3, dampingFraction: 0.9), value: layout.rail)
            .animation(.spring(response: 0.3, dampingFraction: 0.9), value: floatingSidebar)
            .animation(.easeOut(duration: 0.14), value: model.catalogEditor?.id)
            .animation(.easeOut(duration: 0.14), value: model.needsSignIn)
            .onChange(of: model.route) { _, _ in floatingSidebar = false }
            .onChange(of: layout.rail) { _, rail in if !rail { floatingSidebar = false } }
        }
        .background(Palette.surface)
        .ignoresSafeArea()
        .task {
            await model.loadCatalog()
            await model.read()
            await PreviewSnapshots.run(model)
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            // useReturnRefresh: coming back to the app reads the page again.
            Task { await model.refreshAll() }
        }
    }

    /// The rail's button: in a wide window it folds or unfolds the sidebar; in a narrow one it floats the full
    /// sidebar over the page.
    private func toggleSidebar(_ layout: WindowLayout) {
        if layout.rail, !collapsed {
            floatingSidebar.toggle()
        } else {
            collapsed.toggle()
        }
    }

    private func content(_ layout: WindowLayout) -> some View {
        ZStack(alignment: .bottom) {
            page
                // Pages scroll clear of the floating focus bar.
                .safeAreaPadding(.bottom, FocusBar.shown(app: model) ? 64 : 0)
            VStack(spacing: 0) {
                NoticeBar()
                FocusBar()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Palette.surface)
        .environment(\.compactPage, layout.compactPage)
        .environment(\.pageWidth, layout.pageWidth)
        .overlay(alignment: .top) { WindowDragArea().frame(height: 28) }
        .animation(.easeOut(duration: 0.18), value: model.notice)
        .animation(.easeOut(duration: 0.2), value: NativeSurfaces.shared.timer?.state)
    }

    // feature: task.details
    private func details(_ request: EditorRequest) -> some View {
        TaskEditorSheet(request: request, timeZone: model.timeZone)
            .id(request.id)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.track))
            .shadow(color: .black.opacity(0.10), radius: 18, y: 12)
            .shadow(color: .black.opacity(0.04), radius: 3, y: 2)
    }

    @ViewBuilder
    private var page: some View {
        switch model.route.page {
        case .inbox, .today, .upcoming, .project, .search, .label, .filter, .completed:
            TaskListPage()
        case .catalog:
            CatalogPage()
        case .plan:
            PlanPage()
        case .focus:
            FocusPage()
        case .mail:
            MailPage()
        case .goals:
            GoalsPage()
        case .gtd:
            GtdPage()
        }
    }
}

/// The window's top strip without a title bar: dragging moves the window, a double-click zooms or minimises it as
/// the system setting says.
struct WindowDragArea: NSViewRepresentable {
    func makeNSView(context: Context) -> NSView { DragView() }

    func updateNSView(_ view: NSView, context: Context) {}

    final class DragView: NSView {
        override var mouseDownCanMoveWindow: Bool { true }

        override func mouseDown(with event: NSEvent) {
            guard let window else { return }
            if event.clickCount == 2 {
                switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
                case "Minimize": window.miniaturize(nil)
                case "None": break
                default: window.zoom(nil)
                }
                return
            }
            window.performDrag(with: event)
        }
    }
}
