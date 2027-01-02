import Foundation

public typealias TaskItem = TasksApi.Task
public typealias Project = TasksApi.Project
public typealias TaskSection = TasksApi.Section
public typealias TaskLabel = TasksApi.Label
public typealias SavedFilter = TasksApi.SavedFilter
public typealias Catalog = TasksApi.Catalog

extension TaskItem {
    /// Where its priority sorts: 1 is the highest, and a task without one is normal, 4.
    public var priorityRank: Int { priority == 0 ? 4 : priority }
}

/// The fields a task's details write (tasks/web/src/api.ts TASK_EDIT_FIELDS).
public let taskEditFields = [
    "title", "description", "project_id", "section_id", "parent_id", "label_ids", "priority", "due_date",
    "due_datetime", "due_timezone", "deadline", "duration_minutes", "recurrence", "kind", "effort", "key_result_id",
]

/// A task's planning facts as details edit them (tasks/web/src/task-planning.ts).
public struct PlanningDraft: Equatable, Sendable {
    public var stage = "none"
    public var area = "unassigned"
    public var leadDays = 0
    public var singleAction = false
    public var quick = false
    public var active = false
    public var waiting = false
    public var onHold = false
    public var parked = false

    /// (field key path, stored flag, label), in the order rows show them.
    public static let options: [(WritableKeyPath<PlanningDraft, Bool>, String, String)] = [
        (\.singleAction, "task", "Standalone action"),
        (\.quick, "quick", "Quick action"),
        (\.active, "active", "In progress"),
        (\.waiting, "waiting", "Waiting"),
        (\.onHold, "onhold", "On hold"),
        (\.parked, "parked", "Parked"),
    ]

    public init() {}

    public init(_ task: TaskItem?) {
        guard let task else { return }
        var flags = Set(task.planningFlags)
        if flags.contains("quick") { flags.insert("task") }
        stage = task.stage.isEmpty ? "none" : task.stage
        area = task.area.isEmpty ? "unassigned" : task.area
        leadDays = task.leadDays
        for (path, flag, _) in Self.options { self[keyPath: path] = flags.contains(flag) }
    }

    public var flags: [String] { Self.options.compactMap { self[keyPath: $0.0] ? $0.1 : nil } }

    /// The execution mode: steps, standalone or quick (ExecutionFields).
    public var execution: ExecutionMode {
        get { quick ? .quick : singleAction ? .standalone : .steps }
        set {
            singleAction = newValue != .steps
            quick = newValue == .quick
        }
    }

    /// The execution mode as details choose it (useTaskPlanning's setExecution): Quick clears the stage, since a Quick
    /// action is never planned by stage; leaving Quick again brings back the stage the task was saved with (`base`),
    /// unless it was saved as Quick.
    public mutating func choose(_ mode: ExecutionMode, base: PlanningDraft) {
        execution = mode
        if mode == .quick {
            stage = "none"
        } else if stage == "none", !base.quick {
            stage = base.stage
        }
    }

    /// The Stage selector's shown value: Quick has no stage; otherwise a parked task shows Parked, and any other shows
    /// its saved stage (web task-planning.ts stageChoice, tasks/parity/fixtures/execution.json stageChoice).
    public var stageChoice: String { quick ? "none" : parked ? "parked" : stage }

    /// Choosing a Stage selector value: Parked sets parked and clears stage and active; Not planned clears stage and
    /// parked; any stage clears parked and waiting (web task-planning.ts chooseStage).
    public mutating func chooseStage(_ choice: String) {
        if choice == "parked" {
            set(\.parked, true)
        } else {
            set(\.stage, choice)
        }
    }

    /// One field's change with its side effects (useTaskPlanning's patch).
    public mutating func set<T>(_ path: WritableKeyPath<PlanningDraft, T>, _ value: T) {
        self[keyPath: path] = value
        if path == \PlanningDraft.quick, value as? Bool == true { singleAction = true }
        if path == \PlanningDraft.stage {
            parked = false
            if (value as? String) != "none" { waiting = false }
        }
        if path == \PlanningDraft.active, value as? Bool == true {
            parked = false
            waiting = false
        }
        if path == \PlanningDraft.parked, value as? Bool == true {
            stage = "none"
            active = false
        }
    }

    /// The paths and values a save writes for the changes from `base` (planningChanges).
    public func changes(from base: PlanningDraft) -> (paths: [String], apply: (inout TaskItem) -> Void) {
        var paths: [String] = []
        if stage != base.stage { paths.append("stage") }
        if area != base.area { paths.append("area") }
        if leadDays != base.leadDays { paths.append("lead_days") }
        if flags != base.flags { paths.append("planning_flags") }
        let copy = self
        return (
            paths,
            { task in
                task.stage = copy.stage
                task.area = copy.area
                task.leadDays = copy.leadDays
                task.planningFlags = copy.flags
            }
        )
    }
}

public enum ExecutionMode: String, CaseIterable, Sendable {
    case steps, standalone, quick

    public var title: String {
        switch self {
        case .steps: return "Steps"
        case .standalone: return "Standalone"
        case .quick: return "Quick"
        }
    }

    public var hint: String {
        switch self {
        case .steps: return "Plan the steps beneath this task."
        case .standalone: return "Schedule this task directly in Plan or Focus."
        case .quick: return "A short standalone action for the Quick tray."
        }
    }
}

public enum Vocabulary {
    public static let stages: [(String, String)] = [
        ("none", "Not planned"), ("parked", "Parked"), ("quarterly", "Quarter"), ("monthly", "Month"),
        ("weekly", "Week"), ("committed", "Committed"),
    ]
    public static let areas: [(String, String)] = [("unassigned", "Not set"), ("work", "Work"), ("personal", "Personal")]
    public static let efforts: [(String, String)] = [("", "Not set"), ("deep", "Deep work"), ("shallow", "Shallow work")]
    public static let orders: [(String, String)] = [
        ("sort_order", "Custom order"), ("title", "Name"), ("priority", "Priority"), ("due_date", "Date"),
    ]
    static let stageTags = ["quarterly": "Quarter", "monthly": "Month", "weekly": "Week", "committed": "Committed"]

    /// The property tags a row shows after its date (TaskMetadata): "#Week · #Deep · #Waiting".
    public static func properties(_ task: TaskItem, today: String) -> [String] {
        var out: [String] = []
        let open = !task.completed
        if open, let stage = stageTags[task.stage] { out.append("#\(stage)") }
        if open, task.mustStart { out.append("#Start now") }
        if !task.deadline.isEmpty { out.append("#Deadline \(TaskDates.label(task.deadline, today: today))") }
        if task.effort == "deep" { out.append("#Deep") }
        if task.effort == "shallow" { out.append("#Shallow") }
        if open {
            let draft = PlanningDraft(task)
            for (path, _, label) in PlanningDraft.options where draft[keyPath: path] { out.append("#\(label)") }
            if task.area == "work" { out.append("#Work") }
            if task.area == "personal" { out.append("#Personal") }
            if task.leadDays > 0, !task.mustStart { out.append("#Start \(task.leadDays)d") }
        }
        return out
    }

    /// Next week, in the row menu and the date panel: the coming Sunday, never today (dates.ts nextWeek).
    public static func nextWeek(_ today: String) -> String {
        let offset = (7 - TaskDates.weekday(today)) % 7
        return TaskDates.shift(today, days: offset == 0 ? 7 : offset)
    }

    /// This weekend, in both: the coming Saturday, or today on one (dates.ts thisWeekend).
    public static func thisWeekend(_ today: String) -> String {
        TaskDates.shift(today, days: 6 - TaskDates.weekday(today))
    }
}
