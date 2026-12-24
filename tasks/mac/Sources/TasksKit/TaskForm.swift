import Foundation

/// The editable state of a task form: content fields, the clock of a timed date, and planning facts.
public struct TaskForm: Equatable, Sendable {
    public var draft: TaskItem
    public var time: String
    public var planning: PlanningDraft

    public init(task: TaskItem?, defaults: TaskItem = TaskItem(), timeZone: String) {
        draft = task ?? defaults
        if task == nil, draft.priority == 0 { draft.priority = 4 }
        let zone = draft.dueTimezone.isEmpty ? timeZone : draft.dueTimezone
        time = draft.dueDatetime.isEmpty ? "" : TaskDates.clock(draft.dueDatetime, zone)
        if draft.dueDate.isEmpty, !draft.dueDatetime.isEmpty { draft.dueDate = String(draft.dueDatetime.prefix(10)) }
        planning = PlanningDraft(task ?? (defaults.planningFlags.isEmpty && defaults.stage.isEmpty ? nil : defaults))
    }

    /// Add task on a day of Upcoming's board goes over a kept draft's date: its time belonged to the old one.
    public mutating func place(on date: String) {
        draft.dueDate = date
        draft.dueDatetime = ""
        draft.dueTimezone = ""
        time = ""
    }

    public var isStep: Bool { draft.kind == "step" }
    public var executable: Bool { isStep || planning.singleAction }
    public var hasTitle: Bool { !draft.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}
