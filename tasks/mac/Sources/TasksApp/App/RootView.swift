import SwiftUI
import TasksKit

/// The main window: the sidebar and the current page, with the notice bar, task details, the catalog editor and the
/// row menu's choosers as sheets (App.tsx).
struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        NavigationSplitView {
            Sidebar().navigationSplitViewColumnWidth(min: 220, ideal: 260, max: 360)
        } detail: {
            ZStack(alignment: .bottom) {
                page
                NoticeBar()
            }
            .animation(.easeOut(duration: 0.18), value: model.notice)
        }
        .background(Palette.bg)
        .sheet(item: $model.editor) { request in
            TaskEditorSheet(request: request, timeZone: model.timeZone)
                .environment(model)
        }
        .sheet(item: $model.catalogEditor) { request in
            CatalogEditorSheet(request: request).environment(model)
        }
        .sheet(item: $model.chooser) { chooser in
            TaskChooserSheet(chooser: chooser).environment(model)
        }
        .sheet(isPresented: $model.needsSignIn) {
            AccountSetup().environment(model)
        }
        .task {
            await model.loadCatalog()
            await model.read()
        }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
            // useReturnRefresh: coming back to the app reads the page again.
            Task { await model.refreshAll() }
        }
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
