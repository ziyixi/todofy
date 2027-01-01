import Foundation

/// What Plan leaves out because it waits, and Review's Blocked lane that shows it instead: the Swift twin of
/// planning-ui's plan-visibility.ts (planVisibility) and review-lanes.ts (blockedCards, blockedBy).
extension PlanLogic {
    /// Plan's tasks without the waiting ones and their descendants, which only the Blocked lane shows.
    public struct Visibility {
        public let tasks: [TaskItem]
        public let hidden: Set<String>
        /// The hidden tasks that wait themselves, by flag or on an open prerequisite; the others are beneath one.
        public let waiting: Set<String>
    }

    public static func visibility(_ tasks: [TaskItem]) -> Visibility {
        let byId = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let waiting = Set(tasks.filter { task in
            waits(task) || task.dependencies.contains { !$0.done } || task.planningFlags.contains("blocked")
        }.map(\.id))
        let hidden = waiting.isEmpty ? [] : Set(tasks.filter { task in
            waiting.contains(task.id) || ancestors(task, byId).contains { waiting.contains($0.id) }
        }.map(\.id))
        return Visibility(tasks: tasks.filter { !hidden.contains($0.id) }, hidden: hidden, waiting: waiting)
    }

    public static func visible(_ tasks: [TaskItem]) -> [TaskItem] { visibility(tasks).tasks }

    /// The Blocked lane: what Plan shows nowhere else because it waits, whatever its stage. Every task that waits
    /// itself has a card, and so does a task beneath one that would have a card of its own (a stage, Parked, or ready
    /// to start); other steps beneath one are on its card. The nearest horizon comes first, then the earliest deadline.
    static func blockedCards(_ tasks: [TaskItem], _ visibility: Visibility, today: String) -> [TaskItem] {
        if visibility.hidden.isEmpty { return [] }
        let byId = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let staged = Set(outcomes(tasks).map(\.id))
        let horizons = ["committed", "weekly", "monthly", "quarterly", "none"]
        let cards = tasks.enumerated().compactMap { offset, task -> (key: (Int, String, Int, Int), task: TaskItem)? in
            guard visibility.hidden.contains(task.id), !isRoutine(task),
                  visibility.waiting.contains(task.id) || isParked(task) || staged.contains(task.id)
                    || ready(task, today: today) else { return nil }
            let horizon = isParked(task) ? horizons.count : horizons.firstIndex(of: lane(outcome(of: task, byId))) ?? 0
            return ((horizon, task.deadline.isEmpty ? "9999" : task.deadline, task.priority == 0 ? 4 : task.priority, offset), task)
        }
        return cards.sorted { $0.key < $1.key }.map(\.task)
    }

    /// What a Blocked card waits for: its own open prerequisites, else those of the nearest task above it that has some.
    public static func blockedBy(_ task: TaskItem, _ byId: [String: TaskItem]) -> [TasksApi.TaskDependency] {
        for item in [task] + ancestors(task, byId).reversed() {
            let open = item.dependencies.filter { !$0.done }
            if !open.isEmpty { return open }
        }
        return []
    }

    /// A Blocked card's line (planning-ui cardStatus): "Waiting for “Book the venue”", "Waiting for 2 tasks", or how
    /// long a task that waits by its flag has not changed.
    public static func blockedText(_ task: TaskItem, _ byId: [String: TaskItem], now: Date = Date()) -> String {
        let open = blockedBy(task, byId)
        switch open.count {
        case 0: return untouchedText(task, now: now)
        case 1: return "Waiting for “\(displayedTitle(open[0].title))”"
        default: return "Waiting for \(open.count) tasks"
        }
    }
}
