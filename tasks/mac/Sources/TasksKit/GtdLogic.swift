import Foundation

/// The GTD report's grouping and wording, as the web's gtd/model.ts and gtd/GtdTime.tsx write them.
public enum GtdLogic {
    public typealias Progress = TasksApi.GtdTaskProgress

    /// A task with the steps of it that the period planned or completed; a step's parent stays visible even when only
    /// the step happened in the period (then `task` is nil and the title is the parent's).
    public struct Group: Identifiable, Sendable {
        public var id: String
        public var title: String
        public var task: Progress?
        public var steps: [Progress] = []
    }

    /// The period's tasks and steps by parent, the routine ones or the others; completed tasks first, then by title.
    public static func groups(_ tasks: [Progress], routine: Bool = false) -> [Group] {
        var order: [String] = []
        var byId: [String: Group] = [:]
        let selected = tasks.filter { $0.routine == routine && ($0.planned || $0.completionCount > 0) }
        for task in selected where task.kind == "task" {
            if byId[task.taskId] == nil { order.append(task.taskId) }
            byId[task.taskId] = Group(id: task.taskId, title: task.title, task: task)
        }
        let all = tasks.filter { $0.routine == routine }
        for step in selected where step.kind == "step" {
            let id = step.parentId.isEmpty ? step.taskId : step.parentId
            var group = byId[id] ?? Group(
                id: id, title: step.parentTitle.isEmpty ? step.title : step.parentTitle,
                task: all.first { $0.taskId == id && $0.kind == "task" })
            if byId[id] == nil { order.append(id) }
            group.steps.append(step)
            byId[id] = group
        }
        return order.compactMap { byId[$0] }.sorted {
            let done = ($0.task?.completed ?? false, $1.task?.completed ?? false)
            if done.0 != done.1 { return done.0 }
            return $0.title.localizedStandardCompare($1.title) == .orderedAscending
        }
    }

    /// The period's steps that were planned or completed, not routine ones (the Completion tab's Steps view).
    public static func steps(_ tasks: [Progress]) -> [Progress] {
        tasks.filter { $0.kind == "step" && !$0.routine && ($0.planned || $0.completionCount > 0) }
    }

    /// A task's area as the report names it.
    public static func areaLabel(_ area: String) -> String {
        area == "work" ? "Work" : area == "personal" ? "Personal" : "No area"
    }

    /// When a task was last completed in the period: "Mon, Dec 14", with the year when it is not this year's.
    public static func completedDay(_ day: String, today: String) -> String {
        day.isEmpty ? "Not completed" : TaskDates.shortDate(day, today: today)
    }

    /// The period's dates: "Apr 15 – 21, 2030", "Apr 29 – May 5, 2030", "Dec 31, 2029 – Jan 6, 2030" or "April 2030".
    public static func rangeLabel(_ start: String, _ end: String, month: Bool) -> String {
        if month { return TaskDates.display(start, "MMMMy") }
        let first = TaskDates.display(start, start.prefix(4) != end.prefix(4) ? "yMMMd" : "MMMd")
        let last = TaskDates.display(end, start.prefix(7) != end.prefix(7) ? "MMMd" : "d")
        return "\(first) – \(last), \(end.prefix(4))"
    }

    /// One column of the completion chart: a day of a week, or a planning week (from its Sunday) of a month.
    public struct Bucket: Identifiable, Sendable {
        public var id: String
        public var label: String
        public var tasks = 0
        public var steps = 0
    }

    public static func buckets(_ days: [TasksApi.GtdReportDay], month: Bool) -> [Bucket] {
        var order: [String] = []
        var byKey: [String: Bucket] = [:]
        for day in days {
            let key = month ? planningWeekStart(day.day) : day.day
            var bucket = byKey[key] ?? Bucket(id: key, label: TaskDates.display(key, month ? "MMMd" : "EEE"))
            if byKey[key] == nil { order.append(key) }
            bucket.tasks += Int(day.taskCompletionCount)
            bucket.steps += Int(day.stepCompletionCount)
            byKey[key] = bucket
        }
        return order.compactMap { byKey[$0] }
    }

    /// Recorded time by task: a step's time counts toward its parent, with the parent's current estimate.
    public struct TimeGroup: Identifiable, Sendable {
        public var id: String
        public var title: String
        public var seconds: Int
        public var estimateMinutes: Int
    }

    public static func timeGroups(_ tasks: [Progress]) -> [TimeGroup] {
        var order: [String] = []
        var byId: [String: TimeGroup] = [:]
        for task in tasks where task.recordedSeconds > 0 {
            let withParent = task.kind == "step" && !task.parentId.isEmpty
            let id = withParent ? task.parentId : task.taskId
            if var group = byId[id] {
                group.seconds += Int(task.recordedSeconds)
                byId[id] = group
            } else {
                order.append(id)
                let title = withParent ? task.parentTitle : task.title
                byId[id] = TimeGroup(id: id, title: title.isEmpty ? "Missing task" : title, seconds: Int(task.recordedSeconds),
                                     estimateMinutes: Int(withParent ? task.parentDurationMinutes : task.durationMinutes))
            }
        }
        return order.compactMap { byId[$0] }.sorted { $0.seconds != $1.seconds ? $0.seconds > $1.seconds : $0.id < $1.id }
    }

    /// A month day's shade on the time calendar: none, up to an hour, up to three hours, more.
    public static func level(_ seconds: Int) -> Int {
        seconds == 0 ? 0 : seconds <= 3600 ? 1 : seconds <= 10800 ? 2 : 3
    }

    /// The planning week's Sunday.
    public static func planningWeekStart(_ day: String) -> String {
        TaskDates.shift(day, days: -TaskDates.weekday(day))
    }

    /// The first day of the month `months` away from `date`'s.
    public static func monthStart(_ date: String, months: Int) -> String {
        let parts = date.split(separator: "-").compactMap { Int($0) }
        guard parts.count >= 2 else { return date }
        let total = parts[0] * 12 + (parts[1] - 1) + months
        return String(format: "%04d-%02d-01", total / 12, total % 12 + 1)
    }
}

/// What GTD shows: a week or month, one day of it (empty follows today) and the area (empty for all). The app keeps it
/// in memory, as a day opens in Focus and leaves GTD (web gtd/choice.ts).
public struct GtdChoice: Equatable, Sendable {
    public var period = "week"
    public var anchor = ""
    public var area = ""

    public init() {}

    public var month: Bool { period == "month" }

    /// Previous or Next. The period that holds today keeps no day, so it goes on with the days.
    public mutating func move(_ direction: Int, today: String) {
        let from = anchor.isEmpty ? today : anchor
        let day = month ? GtdLogic.monthStart(from, months: direction) : TaskDates.shift(from, days: direction * 7)
        let holdsToday = month ? day.prefix(7) == today.prefix(7)
            : GtdLogic.planningWeekStart(day) == GtdLogic.planningWeekStart(today)
        anchor = holdsToday ? "" : day
    }
}
