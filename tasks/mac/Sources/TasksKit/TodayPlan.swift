import Foundation

/// "Do today in Focus" and "Plan for today" (the web's task-today.ts), and what Focus offers while today has no steps
/// (planning-ui today.ts); the shared cases are tasks/parity/fixtures/today.json.
public enum TodayPlan {
    /// What goes into today's Focus: `standalone` when the task first becomes a Standalone action, `from` its later day.
    public struct Pick: Equatable, Sendable {
        public var id: String
        public var standalone: Bool
        public var from: String

        public init(id: String, standalone: Bool, from: String) {
            self.id = id
            self.standalone = standalone
            self.from = from
        }
    }

    /// A step, a Standalone or a Quick task itself; for a task with open steps the first that is not there yet; any
    /// other task itself, as a Standalone action. Nil when it is there already. `days` are today's queue and the days
    /// after it: one planned later moves here.
    public static func pick(_ task: TaskItem, children: [TaskItem], days: [TasksApi.FocusDay], today: String) -> Pick? {
        let itself = PlanLogic.isSchedulable(task)
        let steps = itself ? [] : children.filter { $0.kind == "step" && !$0.completed }
        let queuedOn = { (id: String) in
            days.first { $0.taskIds.contains(id) && !$0.doneTaskIds.contains(id) }?.day ?? ""
        }
        guard let id = (steps.isEmpty ? [task.id] : steps.map(\.id)).first(where: { queuedOn($0) != today }) else { return nil }
        return Pick(id: id, standalone: !itself && steps.isEmpty, from: queuedOn(id))
    }

    public static let already = "Already planned for today in Focus"
    /// The notice; `step` is the title of a step chosen for its task.
    public static func notice(step: String = "") -> String {
        step.isEmpty ? "Planned for today in Focus" : "Next step planned for today in Focus: \(step)"
    }

    /// The open tasks and steps due today, highest priority first and otherwise as listed. A step whose task is offered
    /// is left out, since adding the task adds its next step.
    public static func due(_ tasks: [TaskItem], today: String) -> [TaskItem] {
        let due = tasks.filter { TaskDates.due($0) == today }
        let offered = Set(due.map(\.id))
        let rank = { (task: TaskItem) in task.priority == 0 ? 4 : task.priority }
        return due.filter { $0.kind != "step" || !offered.contains($0.parentId) }.enumerated()
            .sorted { (rank($0.element), $0.offset) < (rank($1.element), $1.offset) }
            .map(\.element)
    }
}
