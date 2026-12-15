import Foundation

/// Facts of Tasks' screens that the web and the Mac app share (rule TASKS-UI-PARITY): tasks/parity/fixtures/ui.json
/// holds them; UiSpecTests here and the web's ui-spec.test.ts read it. Change a value there, here and in the web's
/// ui-spec.ts together.
public enum UiSpec {
    /// How long the notice of a completion, edit or deletion stays, offering Undo.
    public static let undoSeconds = 10.0
    /// How long any other notice stays: long enough to read a line. The pointer on it keeps it longer.
    public static let noticeSeconds = 6.0

    public struct Size: Equatable, Sendable {
        public let width: Double
        public let height: Double
    }

    /// Task details and a new task at most, a step's narrower details (only as tall as their content, up to this
    /// height), and the window's margins around them.
    public static let taskDialog = Size(width: 920, height: 840)
    public static let stepDialog = Size(width: 640, height: 520)
    public static let dialogMargin = Size(width: 36, height: 56)
    /// The details dialog has two columns from this width.
    public static let twoColumnsFrom = 700.0

    /// A task's menu: the date icons, then (after the priority flags) the items, `-` a divider.
    public static let taskMenuDates = ["today", "tomorrow", "next-weekend", "next-week", "no-date", "more"]
    public static let taskMenuItems = [
        "edit", "open-details", "deadline", "complete", "-", "move", "duplicate", "copy-link", "go-to-project", "-",
        "select", "-", "delete",
    ]

    /// The details dialog's side column, its Planning group and a step's rows, in order.
    public static let detailsProperties = ["project", "date", "deadline", "start-ahead", "priority", "labels", "estimate"]
    public static let planningRows = ["stage", "context", "goal", "effort", "execution", "routine"]
    public static let stepRows = ["date", "estimate"]

    /// The minutes an estimate is picked from in the details dialog (the web's ESTIMATE_MINUTES); 0 is None.
    public static let estimateMinutes = [15, 30, 45, 60, 90, 120, 180, 240]

    /// The Estimate list of a task or step whose estimate is `current`: None, the shared minutes, and `current` in
    /// its place when it is not one of them (the web's estimateOptions).
    public static func estimateOptions(_ current: Int) -> [Int] {
        var options = [0] + estimateMinutes
        if current > 0, !options.contains(current) { options.append(current) }
        return options.sorted()
    }

    /// The date panel's shortcuts, and the times it offers under the month.
    public static let datePanelShortcuts = ["today", "tomorrow", "this-weekend", "next-week", "no-date"]
    public static let datePanelTimes = ["09:00", "12:00", "14:00", "18:00"]

    // ui: gtd/metrics
    /// The GTD metric strip of each view, in order, and each figure's title.
    public static let gtdMetrics: [String: [String]] = [
        "overview": ["planned-tasks", "planned-steps", "tasks-completed", "steps-completed", "routines"],
        "completion": ["tasks-completed", "steps-completed", "routines"],
        "time": ["recorded", "routine-time", "work", "personal"],
    ]
    public static let gtdMetricTitles = [
        "planned-tasks": "Planned tasks", "planned-steps": "Planned steps", "tasks-completed": "Tasks completed",
        "steps-completed": "Steps completed", "routines": "Routines", "recorded": "Recorded", "routine-time": "Routines",
        "work": "Work", "personal": "Personal",
    ]

    // ui: plan/cards
    /// An outcome card's steps line (the web's outcomeStepsLine): No steps yet (Area not set while it has no area)
    /// without open steps, else how many, and how many of them are planned on a day of this week once any are.
    public static func planCardSteps(_ steps: Int, planned: Int, noArea: Bool) -> String {
        if steps == 0 { return noArea ? "Area not set" : "No steps yet" }
        let count = "\(steps) \(steps == 1 ? "step" : "steps")"
        return planned == 0 ? count : "\(count) · \(planned) planned"
    }

    public enum Place: Sendable { case row, field }

    public enum DateTone: String, Sendable { case overdue, today, tomorrow, later, quiet }

    /// A date's colour by its day against today: overdue, today and tomorrow everywhere; a later day is quiet in a row
    /// and purple in a date field or chooser (cool colours ahead, so none looks overdue). A completed task's row date
    /// is quiet.
    public static func dateTone(_ date: String, today: String, place: Place, completed: Bool = false) -> DateTone {
        if date.isEmpty || (completed && place == .row) { return .quiet }
        if date < today { return .overdue }
        if date == today { return .today }
        if date == TaskDates.shift(today, days: 1) { return .tomorrow }
        return place == .row ? .quiet : .later
    }

    // ui: mail/row
    /// When a mail came, as both clients write it on its row (the web's mailReceivedLabel): today its time on 24
    /// hours, this year its day (Dec 13), older its day and year (Dec 31, 2025), all in `zone`.
    public static func mailReceived(_ time: Date, now: Date, zone: TimeZone) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_US_POSIX")
        format.timeZone = zone
        if calendar.isDate(time, inSameDayAs: now) {
            format.dateFormat = "HH:mm"
        } else if calendar.component(.year, from: time) == calendar.component(.year, from: now) {
            format.dateFormat = "MMM d"
        } else {
            format.dateFormat = "MMM d, yyyy"
        }
        return format.string(from: time)
    }
}
