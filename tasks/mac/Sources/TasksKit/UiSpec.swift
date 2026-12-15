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

    /// Task details and a new task at most, a step's narrower details, and the window's margins around them.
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

    /// The date panel's shortcuts, and the times it offers under the month.
    public static let datePanelShortcuts = ["today", "tomorrow", "this-weekend", "next-week", "no-date"]
    public static let datePanelTimes = ["09:00", "12:00", "14:00", "18:00"]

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
}
