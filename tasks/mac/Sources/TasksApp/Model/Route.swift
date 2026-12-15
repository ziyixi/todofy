import Foundation

/// The pages of the app, as the web app's routes (tasks/web/src/routes.ts): `page` and an optional id.
enum Page: String, CaseIterable, Hashable, Sendable {
    case inbox, today, upcoming, project, search, label, filter, completed
    case goals, plan, focus, mail, gtd, catalog

    /// The pages that show a ListTasks view; the others read their own APIs.
    var isList: Bool { [.inbox, .today, .upcoming, .project, .search, .label, .filter, .completed].contains(self) }
    var isPlanning: Bool { [.plan, .focus, .mail].contains(self) }
}

struct Route: Hashable, Sendable {
    var page: Page
    var id: String = ""

    static let today = Route(page: .today)

    /// A deep link `ziyixi-tasks://today`, `ziyixi-tasks://project/<id>` or `ziyixi-tasks://task/<id>` (the task
    /// opens over the current page).
    init?(url: URL) {
        guard url.scheme == "ziyixi-tasks", let host = url.host, let page = Page(rawValue: host) else { return nil }
        self.page = page
        self.id = url.pathComponents.dropFirst().first ?? ""
    }

    init(page: Page, id: String = "") {
        self.page = page
        self.id = id
    }

    /// The sidebar entry `item` is this route's: the same route, or the same planning or catalog page whatever it
    /// opened inside (GTD's Time view, a key result, a Focus day), as the web marks its sidebar by the page.
    func shows(_ item: Route) -> Bool {
        self == item || (item.id.isEmpty && !item.page.isList && page == item.page)
    }
}
