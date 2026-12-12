import Foundation

/// The account's reminder settings (GetReminderSettings, shared with every device) turned into the Mac's own local
/// notifications, with the same times and words as the Worker's pushes (tasks/worker/src/reminders.ts).
public enum ReminderPlan {
    /// What Tasks answers before the first update: timed reminders at the task's time, a summary at 09:00.
    public struct Values: Equatable, Sendable {
        public var timed = true
        public var leadMinutes = 0
        public var dailySummary = true
        public var summaryHour = 9

        public init(timed: Bool = true, leadMinutes: Int = 0, dailySummary: Bool = true, summaryHour: Int = 9) {
            self.timed = timed
            self.leadMinutes = leadMinutes
            self.dailySummary = dailySummary
            self.summaryHour = summaryHour
        }

        public init(_ settings: TasksApi.ReminderSettings) {
            self.init(timed: settings.timed, leadMinutes: settings.timedLeadMinutes,
                      dailySummary: settings.dailySummary, summaryHour: settings.summaryHour)
        }
    }

    /// One lead choice of the web's Notifications dialog.
    public struct Lead: Hashable, Sendable {
        public let minutes: Int
        public let label: String
    }

    public static let leads: [Lead] = [
        Lead(minutes: 0, label: "At the time"), Lead(minutes: 5, label: "5 minutes before"),
        Lead(minutes: 10, label: "10 minutes before"), Lead(minutes: 15, label: "15 minutes before"),
        Lead(minutes: 30, label: "30 minutes before"), Lead(minutes: 60, label: "1 hour before"),
        Lead(minutes: 120, label: "2 hours before"), Lead(minutes: 1440, label: "1 day before"),
    ]

    /// One local notification: its time, what it says and the task it opens (empty for the summary).
    public struct Alert: Equatable, Sendable {
        public var id: String
        public var title: String
        public var body: String
        public var at: Date
        public var task: String

        public init(id: String, title: String, body: String, at: Date, task: String) {
            self.id = id
            self.title = title
            self.body = body
            self.at = at
            self.task = task
        }
    }

    static let titleChars = 120

    /// A title as a push shows it: whitespace folded, at most `chars` characters.
    static func cut(_ text: String, _ chars: Int = titleChars) -> String {
        let clean = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if clean.isEmpty { return "Untitled task" }
        return clean.count > chars ? String(clean.prefix(chars - 1)) + "…" : clean
    }

    /// "In 1 h 30 min · " before the time, or nothing at the time.
    public static func leadText(_ minutes: Int) -> String {
        if minutes == 0 { return "" }
        let parts = [minutes / 60 > 0 ? "\(minutes / 60) h" : "", minutes % 60 > 0 ? "\(minutes % 60) min" : ""]
        return "In \(parts.filter { !$0.isEmpty }.joined(separator: " ")) · "
    }

    /// A push for each open task with a time, `leadMinutes` before it, while that moment is still ahead.
    public static func timed(_ tasks: [TaskItem], values: Values, zone: String, now: Date) -> [Alert] {
        guard values.timed else { return [] }
        var seen = Set<String>()
        return tasks.compactMap { task -> Alert? in
            guard !task.completed, seen.insert(task.id).inserted,
                  let due = TaskDates.parseInstant(task.dueDatetime) else { return nil }
            let at = due.addingTimeInterval(-Double(values.leadMinutes * 60))
            guard at > now else { return nil }
            let clock = TaskDates.clock(task.dueDatetime, task.dueTimezone.isEmpty ? zone : task.dueTimezone)
            return Alert(id: "due-\(task.id)", title: cut(task.title), body: leadText(values.leadMinutes) + clock,
                         at: at, task: task.id)
        }
        .sorted { $0.at < $1.at }
    }

    /// The summary of Today (open tasks due today or overdue, deduplicated by ID, the first three named), or none when Today is empty.
    public static func summary(_ tasks: [TaskItem], today: String) -> (title: String, body: String)? {
        var seen = Set<String>()
        let open = tasks.filter { task in
            guard !task.completed, task.kind != "step", seen.insert(task.id).inserted else { return false }
            let due = TaskDates.due(task)
            return !due.isEmpty && due <= today
        }
        guard !open.isEmpty else { return nil }
        let overdue = open.filter { TaskDates.due($0) < today }.count
        let titles = open.prefix(3).map { cut($0.title, 40) }.joined(separator: " · ")
        return ("Today · \(open.count) \(open.count == 1 ? "task" : "tasks")",
                (overdue > 0 ? "\(overdue) overdue · " : "") + titles)
    }

    /// The next summary: today at `hour` in the account zone while that is ahead, else tomorrow's.
    public static func nextSummary(hour: Int, zone: String, now: Date) -> Date {
        let calendar = TaskDates.calendar(zone)
        let today = calendar.date(bySettingHour: hour, minute: 0, second: 0, of: now) ?? now
        return today > now ? today : calendar.date(byAdding: .day, value: 1, to: today) ?? today
    }
}
