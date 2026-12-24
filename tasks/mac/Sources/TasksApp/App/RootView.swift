import AppKit
import SwiftUI
import TasksKit

/// How the window shares its width (the round-3 design's widths): under 900 pt the sidebar becomes an icon rail.
/// Task details open as a centred dialog over everything (TaskDialog), so they never take width from the page.
struct WindowLayout: Equatable {
    var rail: Bool
    var sidebarWidth: CGFloat
    var compactPage: Bool
    var pageWidth: CGFloat

    init(width: CGFloat, collapsed: Bool) {
        rail = collapsed || width < 900
        sidebarWidth = rail ? 64 : (width >= 1200 ? 240 : 224)
        pageWidth = width - sidebarWidth
        compactPage = pageWidth < 760
    }
}

/// The task details dialog's size in a window (the web's .task-dialog and .task-detail-dialog): up to 920 × 840 pt,
/// 18 pt clear of the window's sides and 28 pt of its top and bottom. From 700 pt wide it has two columns. A step's
/// details (.step-detail-dialog) are one column, 640 pt wide and only as tall as what they show, up to 520 pt.
enum DetailsDialog {
    static func size(in window: CGSize, step: Bool = false) -> CGSize {
        let most = step ? UiSpec.stepDialog : UiSpec.taskDialog
        return CGSize(width: max(320, min(most.width, window.width - UiSpec.dialogMargin.width)),
                      height: max(320, min(most.height, window.height - UiSpec.dialogMargin.height)))
    }

    static func twoColumns(_ size: CGSize) -> Bool { size.width >= UiSpec.twoColumnsFrom }
}

/// The main window: the sidebar (or its icon rail) and the current page, the glass notice toast, the task details
/// dialog centred over the window (as Todoist and the web open a task), and the layer the app's own popups draw on
/// (App.tsx). The title bar is
/// hidden; the window drags by its top strip.
struct RootView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openWindow) private var openWindow
    @AppStorage("tasks.sidebar.collapsed") private var collapsed = false
    @State private var floatingSidebar = false
    @State private var lastActiveRefresh = Date.distantPast

    var body: some View {
        @Bindable var model = model
        GeometryReader { proxy in
            let layout = WindowLayout(width: proxy.size.width, collapsed: collapsed)
            ZStack(alignment: .topLeading) {
                HStack(spacing: 0) {
                    Sidebar(rail: layout.rail) { toggleSidebar(layout) }
                        .frame(width: layout.sidebarWidth)
                    content(layout)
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
                if let request = model.editor {
                    let step = request.task?.kind == "step"
                    let size = DetailsDialog.size(in: proxy.size, step: step)
                    // A click outside closes the dialog, as ✕ does: what it holds is saved first.
                    Color.black.opacity(0.16)
                        .contentShape(Rectangle())
                        .onTapGesture { model.closeEditor() }
                        .transition(.opacity)
                    details(request, twoColumns: DetailsDialog.twoColumns(size))
                        // A step's details are only as tall as what they show, up to their size.
                        .frame(width: size.width, height: step ? nil : size.height)
                        .auditSurface(request.task == nil ? "new.task" : (step ? "step.details" : "task.details"))
                        .frame(maxHeight: size.height)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .transition(.scale(scale: 0.97).combined(with: .opacity))
                    // What a button of the details did shows over them: the page's own notice is behind them.
                    NoticeBar()
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
                        .animation(.easeOut(duration: 0.18), value: model.notice)
                }
                if let request = model.catalogEditor {
                    // surface: catalog.editor
                    KitModal(close: { model.catalogEditor = nil }) {
                        CatalogEditorPanel(request: request).id(request.id).auditSurface("catalog.editor")
                    }
                } else if model.needsSignIn {
                    // surface: sign-in
                    KitModal(close: { model.needsSignIn = false }) {
                        AccountSetup(compact: true).frame(width: 480)
                    }
                }
                OverlayLayer(primary: true)
            }
            .animation(.spring(response: 0.28, dampingFraction: 0.92), value: model.editor?.id)
            .animation(.spring(response: 0.3, dampingFraction: 0.9), value: layout.rail)
            .animation(.spring(response: 0.3, dampingFraction: 0.9), value: floatingSidebar)
            .animation(.easeOut(duration: 0.14), value: model.catalogEditor?.id)
            .animation(.easeOut(duration: 0.14), value: model.needsSignIn)
            .onChange(of: model.route) { _, _ in floatingSidebar = false }
            .onChange(of: layout.rail) { _, rail in if !rail { floatingSidebar = false } }
        }
        .background(Palette.surface)
        .ignoresSafeArea()
        // A button that names no style gets the kit's bare one, never the system's bezel.
        .buttonStyle(.kitBare)
        .task {
            // An update waits while something unsaved is open (Updater in TasksApp.swift).
            Updater.shared.holds = { model.hasUnsavedWork }
            NativeSurfaces.shared.onOpenTask = { id in
                openWindow(id: "main")
                NSApp.activate(ignoringOtherApps: true)
                Task { @MainActor in await model.openTask(id) }
            }
            NativeSurfaces.shared.onOpenToday = {
                openWindow(id: "main")
                model.route = .today
                NSApp.activate(ignoringOtherApps: true)
            }
            await model.loadCatalog()
            await model.read()
            lastActiveRefresh = Date()
            await PreviewSnapshots.run(model)
        }
        .task(id: model.offlineStart) {
            while model.offlineStart {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                if NSApp.isActive, model.offlineStart { Task { await model.refreshAll() } }
            }
        }
        // A window left open over midnight takes the new day within a minute (web useReturnRefresh).
        .task {
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(60)) } catch { return }
                guard dayChanged else { continue }
                lastActiveRefresh = Date()
                Task { await model.refreshAll() }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            let now = Date()
            guard now.timeIntervalSince(lastActiveRefresh) >= 60 || !model.catalogError.isEmpty || !model.listError.isEmpty
                || dayChanged else { return }
            lastActiveRefresh = now
            Task { await model.refreshAll() }
        }
    }

    /// Another day in the account's zone than at the last read.
    private var dayChanged: Bool { TaskDates.today(model.timeZone, now: lastActiveRefresh) != model.today }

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
            VStack(spacing: 0) {
                if !model.catalogError.isEmpty, !model.needsSignIn, !model.route.page.isList || model.listError.isEmpty {
                    HStack(spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(Palette.danger)
                        Text(model.catalogError)
                            .font(.system(size: 12.5))
                            .foregroundStyle(Palette.danger)
                            .lineLimit(2)
                        Spacer(minLength: 8)
                        Button("Retry") { Task { await model.loadCatalog() } }
                            .buttonStyle(.kitLink)
                    }
                    .padding(.horizontal, 20)
                    .padding(.top, 30)
                    .padding(.bottom, 8)
                    .background(Palette.surface2)
                    .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
                }
                page
                    // Pages scroll clear of the floating focus bar.
                    .safeAreaPadding(.bottom, FocusBar.shown(app: model) ? 64 : 0)
            }
            VStack(spacing: 0) {
                if model.editor == nil { NoticeBar() }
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
    private func details(_ request: EditorRequest, twoColumns: Bool) -> some View {
        // surface: task.details, step.details, new.task
        TaskEditorSheet(request: request, twoColumns: twoColumns)
            .id(request.id)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.track))
            .shadow(color: .black.opacity(0.18), radius: 40, y: 22)
            .shadow(color: .black.opacity(0.06), radius: 4, y: 2)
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
