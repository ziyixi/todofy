import Foundation

// The Review board's and Week's rules, the Swift twin of packages/planning-ui (planning-outcomes.ts, review-lanes.ts,
// plan-visibility.ts, domain.ts). A task's Review lane is the server's board_stage; its saved stage is `stage`.
// feature: plan.board
public enum PlanLogic {
    public static let stages = ["quarterly", "monthly", "weekly", "committed"]

    public static func lane(_ task: TaskItem) -> String { stages.contains(task.boardStage) ? task.boardStage : "none" }
    public static func explicitStage(_ task: TaskItem) -> String { stages.contains(task.stage) ? task.stage : "none" }

    /// hasPlanningFlag: Quick implies Standalone. Plan's tasks always have a kind (task or step), so the flag
    /// `blocked` never counts here; only visibility reads it directly.
    public static func has(_ task: TaskItem, _ flag: String) -> Bool {
        if flag == "blocked" { return false }
        return task.planningFlags.contains(flag) || (flag == "task" && task.planningFlags.contains("quick"))
    }

    public static func isParked(_ task: TaskItem) -> Bool { has(task, "parked") }
    public static func waits(_ task: TaskItem) -> Bool { has(task, "waiting") || has(task, "blocked") }
    public static func isSchedulable(_ task: TaskItem) -> Bool { task.kind == "step" || has(task, "task") }

    public static func ancestors(_ task: TaskItem, _ byId: [String: TaskItem]) -> [TaskItem] {
        var result: [TaskItem] = []
        var seen: Set<String> = [task.id]
        var parent = byId[task.parentId]
        while let current = parent, !seen.contains(current.id) {
            result.insert(current, at: 0)
            seen.insert(current.id)
            parent = byId[current.parentId]
        }
        return result
    }

    public static func effectiveArea(_ task: TaskItem, _ byId: [String: TaskItem]) -> String {
        if task.area == "work" || task.area == "personal" { return task.area }
        for ancestor in ancestors(task, byId).reversed() where ancestor.area == "work" || ancestor.area == "personal" {
            return ancestor.area
        }
        return "unassigned"
    }

    /// A Week-lane task that is there only for its date (isDateCandidate).
    public static func isDateCandidate(_ task: TaskItem) -> Bool {
        lane(task) == "weekly" && explicitStage(task) == "none" && (!task.dueDate.isEmpty || !task.deadline.isEmpty)
    }

    private static func candidates(_ chain: [TaskItem]) -> [TaskItem] {
        chain.enumerated().filter { index, task in
            lane(task) != "none"
                && (!isDateCandidate(task) || !chain[(index + 1)...].contains { lane($0) != "none" })
        }.map(\.element)
    }

    /// Tasks waiting by flag or on an open prerequisite, and their descendants, are off the board (planVisibility).
    public static func visible(_ tasks: [TaskItem]) -> [TaskItem] {
        let byId = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let waiting = { (task: TaskItem) in
            waits(task) || task.dependencies.contains { !$0.done } || task.planningFlags.contains("blocked")
        }
        return tasks.filter { task in !waiting(task) && !ancestors(task, byId).contains(where: waiting) }
    }

    /// The board's cards: the outermost task of each stage along a branch, work first, then personal, then the rest.
    public static func outcomes(_ tasks: [TaskItem]) -> [TaskItem] {
        let byId = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let outcomes = tasks.filter { task in
            guard lane(task) != "none" else { return false }
            let chain = [task] + ancestors(task, byId).reversed()
            let found = candidates(chain)
            return found.first?.id == task.id && !found.dropFirst().contains { lane($0) == lane(task) }
        }
        return ["work", "personal", "unassigned"].flatMap { area in
            outcomes.filter { effectiveArea($0, byId) == area }
        }
    }

    /// A lane's saved order first (Start: unsaved first), then the rest (inLaneOrder).
    public static func inLaneOrder(_ lane: String, _ tasks: [TaskItem], _ stored: [String]) -> [TaskItem] {
        let positions = Dictionary(stored.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        let arranged = tasks.filter { positions[$0.id] != nil }.sorted { positions[$0.id]! < positions[$1.id]! }
        let rest = tasks.filter { positions[$0.id] == nil }
        return lane == "start" ? rest + arranged : arranged + rest
    }

    /// Ready to start: its start window is open or past, or every prerequisite is done (planningReadiness).
    public static func ready(_ task: TaskItem, today: String) -> Bool {
        if ["waiting", "blocked", "active", "parked"].contains(where: { has(task, $0) }) { return false }
        if task.dependencies.contains(where: { !$0.done }) { return false }
        if task.mustStart || (!task.deadline.isEmpty && task.deadline < today) { return true }
        return !task.dependencies.isEmpty
    }

    /// Parked and the four stage lanes (boardLanes): ready tasks surface in Parked, then parked ones, the
    /// longest-untouched first.
    public static func boardLanes(_ tasks: [TaskItem], laneOrders: [String: [String]], today: String) -> [String: [TaskItem]] {
        let shown = visible(tasks)
        let readyTasks = shown.filter { lane($0) != "committed" && ready($0, today: today) }
            .sorted { ($0.deadline.isEmpty ? "9999" : $0.deadline, 5 - $0.priority) < ($1.deadline.isEmpty ? "9999" : $1.deadline, 5 - $1.priority) }
        let readyIds = Set(readyTasks.map(\.id))
        let parked = shown.filter(isParked).sorted {
            ($0.updateTime ?? .distantFuture) < ($1.updateTime ?? .distantFuture)
        }
        var lanes: [String: [TaskItem]] = ["parked": inLaneOrder("start", readyTasks, laneOrders["parked"] ?? [])
            + inLaneOrder("parked", parked, laneOrders["parked"] ?? [])]
        for stage in stages { lanes[stage] = [] }
        for task in outcomes(shown) where !isParked(task) && !readyIds.contains(task.id) {
            lanes[lane(task), default: []].append(task)
        }
        for stage in stages { lanes[stage] = inLaneOrder(stage, lanes[stage] ?? [], laneOrders[stage] ?? []) }
        return lanes
    }

    public static func committed(_ tasks: [TaskItem], laneOrders: [String: [String]]) -> [TaskItem] {
        inLaneOrder("committed", outcomes(tasks).filter { lane($0) == "committed" && !isParked($0) }, laneOrders["committed"] ?? [])
    }

    /// An outcome's schedulable leaves (outcomeSteps): steps and standalone actions beneath it, not crossing into
    /// another stage.
    public static func steps(of outcome: TaskItem, in tasks: [TaskItem]) -> [TaskItem] {
        var children: [String: [TaskItem]] = [:]
        for task in tasks { children[task.parentId, default: []].append(task) }
        for key in children.keys { children[key]?.sort { ($0.sortOrder ?? 0) < ($1.sortOrder ?? 0) } }
        var leaves: [TaskItem] = []
        var seen = Set<String>()
        func visit(_ task: TaskItem) {
            guard !seen.contains(task.id) else { return }
            seen.insert(task.id)
            if task.id != outcome.id, lane(task) != "none", lane(task) != lane(outcome), !isDateCandidate(task) { return }
            let next = children[task.id] ?? []
            if isSchedulable(task) { leaves.append(task) }
            next.forEach(visit)
        }
        visit(outcome)
        return leaves
    }

    /// displayedTitle: without [TASK]/[EXP]/[COL] prefixes and <k:…> markers.
    public static func displayedTitle(_ title: String) -> String {
        var value = title.replacing(#/^\[(?:TASK|EXP|COL)\]\s*/#, with: "")
        value = value.replacing(#/\s*<k:[^<>]*>/#, with: "")
        let trimmed = value.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? title : trimmed
    }
}
