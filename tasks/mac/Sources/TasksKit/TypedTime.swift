import Foundation

/// A time typed with a date (the web's task-date-actions.ts): only a step, a Standalone or a Quick task keeps one
/// (PlanLogic.isSchedulable), and for any other the date panel says so and offers what to do about it. The shared
/// cases are tasks/parity/fixtures/typed-time.json.
public enum TypedTime {
    /// The typed time on 24 hours, or "" for a date alone.
    public static func clock(_ typed: TasksApi.PreviewDateResponse, timeZone: String) -> String {
        guard !typed.dueDatetime.isEmpty else { return "" }
        return TaskDates.clock(typed.dueDatetime, typed.dueTimezone.isEmpty ? timeZone : typed.dueTimezone)
    }

    /// Why the time is not kept; `several` when the date goes to a group of tasks.
    public static func note(_ time: String, several: Bool = false) -> String {
        "\(time) is not kept: \(several ? "several tasks share only the date" : "only a step or a Standalone action has a time")."
    }

    public static func keepLabel(_ time: String) -> String { "Make it Standalone and keep \(time)" }
    public static let dateOnly = "Use the date only"
}

extension TaskForm {
    /// Takes a typed date: its day and repeat, and its time (or none) when the task keeps times. `standalone`, the
    /// planning as saved, first makes the task Standalone, so that it does.
    public mutating func apply(_ typed: TasksApi.PreviewDateResponse, timeZone: String, standalone base: PlanningDraft? = nil) {
        if let base { planning.choose(.standalone, base: base) }
        draft.dueDate = typed.dueDate.isEmpty ? String(typed.dueDatetime.prefix(10)) : typed.dueDate
        draft.recurrence = typed.recurrence
        guard executable else { return }
        time = TypedTime.clock(typed, timeZone: timeZone)
        if !time.isEmpty { draft.dueTimezone = typed.dueTimezone }
    }
}
