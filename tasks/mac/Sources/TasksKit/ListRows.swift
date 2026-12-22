import Foundation

/// What a list's rows and its editor say (the web's task-rows.ts); the shared cases are
/// tasks/parity/fixtures/list-rows.json.
public enum ListRows {
    /// Whether a row names its project: not on that project's own page, nor an Inbox task on Inbox.
    public static func namesProject(_ projectId: String, page: String, id: String) -> Bool {
        page != "inbox" && !(page == "project" && id == projectId)
    }

    /// Whether a row names its day: not for a task due today on Today.
    public static func namesDate(_ due: String, today: String, page: String) -> Bool {
        page != "today" || due != today
    }

    /// When a completed task was done, as "Today 09:05".
    public static func completed(_ time: Date?, timeZone: String, today: String) -> String {
        guard let time else { return "" }
        return "\(TaskDates.label(TaskDates.format(time, timeZone), today: today)) \(TaskDates.clock(time, timeZone))"
    }

    /// The button of a search that found completed tasks only.
    public static func completedMatches(_ count: Int) -> String {
        count == 1 ? "1 completed match" : "\(count) completed matches"
    }

    /// Saved filter queries to start from.
    public static let filterExamples = "For example: today & p1, #Work & no date, 7 days & !@waiting."

    /// How many open tasks a filter's query has; `more` says that its first page was not all of them.
    public static func filterMatches(_ count: Int, more: Bool) -> String {
        if more { return "\(count)+ open tasks match" }
        return count == 1 ? "1 open task matches" : "\(count) open tasks match"
    }
}

/// The custom order of siblings: tasks, projects or sections (the web's task-order.ts).
public enum SiblingOrder {
    public typealias Sibling = (id: String, order: Double)

    /// The order that puts `moving` before or after `target` among siblings already in order; nil when it cannot go there.
    public static func drop(_ siblings: [Sibling], moving: String, target: String, after: Bool) -> Double? {
        let remaining = siblings.filter { $0.id != moving }
        guard moving != target, let index = remaining.firstIndex(where: { $0.id == target }) else { return nil }
        let position = index + (after ? 1 : 0)
        let previous = position > 0 ? remaining[position - 1] : nil
        let next = position < remaining.count ? remaining[position] : nil
        if let previous, let next { return (previous.order + next.order) / 2 }
        if let next { return next.order - 1 }
        return (previous?.order ?? 0) + 1
    }

    /// Whether the drop leaves the item where it already is: before its next sibling or after its previous one.
    public static func staysInPlace(_ siblings: [Sibling], moving: String, target: String, after: Bool) -> Bool {
        let from = siblings.firstIndex { $0.id == moving } ?? -1
        let to = siblings.firstIndex { $0.id == target } ?? -1
        return from == to || to == (after ? from - 1 : from + 1)
    }
}

/// What a dragged project or section carries. A dragged task carries its bare ID, which has no colon, so a place for
/// tasks can tell the two apart.
public enum CatalogDrag {
    public static func payload(_ kind: String, _ id: String) -> String { "\(kind):\(id)" }

    /// The ID of a dragged item of `kind`; nil for a task or another kind.
    public static func id(_ payload: String, kind: String) -> String? {
        payload.hasPrefix("\(kind):") ? String(payload.dropFirst(kind.count + 1)) : nil
    }

    public static func isTask(_ payload: String) -> Bool { !payload.contains(":") }
}
