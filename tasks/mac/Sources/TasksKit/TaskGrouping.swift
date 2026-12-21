import Foundation

/// The groups of a task list (web TaskList's groupTasks): by date on Upcoming, by section in a project, and Today's
/// overdue tasks apart from today's.
public enum TaskGrouping {
    public static let noDate = "No date"
    public static let overdue = "Overdue"

    /// Whether a group holds overdue tasks: Today's Overdue, or a day of Upcoming before `today`.
    public static func isOverdue(_ key: String, by groupBy: String, today: String) -> Bool {
        if groupBy == "today" { return key == overdue }
        return groupBy == "date" && key != noDate && key < today
    }

    /// The notice after an overdue group's tasks moved to another date.
    public static func rescheduledNotice(_ count: Int) -> String {
        "\(count) overdue \(count == 1 ? "task" : "tasks") rescheduled"
    }

    /// `today`: Today's overdue tasks apart from today's, only while something is overdue (the key is empty otherwise).
    /// `sections`: a project's sections in order; each has its group, with or without tasks, after the tasks without a
    /// section.
    public static func groups(_ tasks: [TaskItem], by groupBy: String, today: String = "",
                              sections: [TasksApi.Section] = []) -> [(key: String, tasks: [TaskItem])]
    {
        var order: [String] = []
        var buckets: [String: [TaskItem]] = [:]
        let late = { (task: TaskItem) in !TaskDates.due(task).isEmpty && TaskDates.due(task) < today }
        // feature: view.today.overdue
        let split = groupBy == "today" && tasks.contains(where: late)
        if groupBy == "section" {
            if tasks.contains(where: \.sectionId.isEmpty) { order.append("") }
            order += sections.filter { !$0.archived }.map(\.id)
        }
        for task in tasks {
            let key: String
            switch groupBy {
            case "date": key = TaskDates.due(task).isEmpty ? noDate : TaskDates.due(task)
            case "section": key = task.sectionId
            case "today" where split: key = late(task) ? overdue : "Today"
            default: key = ""
            }
            if !order.contains(key) { order.append(key) }
            buckets[key, default: []].append(task)
        }
        if split { order.sort { left, right in left == overdue && right != overdue } }
        if groupBy == "date" {
            order.sort { left, right in
                if left == noDate { return false }
                if right == noDate { return true }
                return left < right
            }
        }
        return order.map { ($0, buckets[$0] ?? []) }
    }
}
