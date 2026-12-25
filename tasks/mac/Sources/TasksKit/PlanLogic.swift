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

    /// takesSteps: a Standalone or Quick task is one action of its own, so neither Plan's Next steps nor the details
    /// offer Add step for it; subtasks stay (tasks/parity/fixtures/execution.json takesSteps).
    public static func takesSteps(flags: [String]) -> Bool { !flags.contains("task") && !flags.contains("quick") }
    public static func takesSteps(_ task: TaskItem) -> Bool { takesSteps(flags: task.planningFlags) }

    public static func isRoutine(_ task: TaskItem) -> Bool { !task.recurrence.trimmingCharacters(in: .whitespaces).isEmpty }
    public static func isParked(_ task: TaskItem) -> Bool { !isRoutine(task) && has(task, "parked") }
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
            guard !isRoutine(task), lane(task) != "none" else { return false }
            let chain = [task] + ancestors(task, byId).reversed()
            let found = candidates(chain)
            return found.first?.id == task.id && !found.dropFirst().contains { lane($0) == lane(task) }
        }
        return ["work", "personal", "unassigned"].flatMap { area in
            outcomes.filter { effectiveArea($0, byId) == area }
        }
    }

    /// The card a task sits under (outcomeForTask): the innermost stage task along its branch that no outer task of
    /// the same stage covers, else its parent, else itself.
    public static func outcome(of task: TaskItem, _ byId: [String: TaskItem]) -> TaskItem {
        let parents = Array(ancestors(task, byId).reversed())
        let found = candidates([task] + parents)
        let index = found.indices.first { index in !found[(index + 1)...].contains { lane($0) == lane(found[index]) } }
        return index.map { found[$0] } ?? parents.first ?? task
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
        if isRoutine(task) { return false }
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

    /// startDate (native): the day a deadline's start-ahead window opens, or empty without a lead.
    public static func startDate(_ deadline: String, leadDays: Int) -> String {
        guard !deadline.isEmpty, leadDays > 0 else { return "" }
        return TaskDates.shift(deadline, days: -leadDays)
    }

    // feature: plan.quick-tray
    /// The native Quick / Ops filter's tasks (weekly-review.ts quickTasks): the `quick` label, and no due date, or a
    /// due day or a deadline at most two days after `today`, overdue included. A deadline keeps it out until its start
    /// window opens (the deadline day without a lead), unless already active. Dated ones first, by day, then the
    /// undated; higher priority first within each.
    public static func quickTasks(_ tasks: [TaskItem], today: String) -> [TaskItem] {
        let last = TaskDates.shift(today, days: 2)
        let window = { (task: TaskItem) -> String in
            let start = startDate(task.deadline, leadDays: task.leadDays)
            return start.isEmpty ? task.deadline : start
        }
        let shown = tasks.filter { task in
            let day = String(task.dueDate.prefix(10))
            return task.planningFlags.contains("quick")
                && (task.deadline.isEmpty || has(task, "active") || today >= window(task))
                && (day.isEmpty || day <= last || (!task.deadline.isEmpty && task.deadline <= last))
        }
        return shown.enumerated().sorted { left, right in
            let (a, b) = (left.element, right.element)
            let (dayA, dayB) = (String(a.dueDate.prefix(10)), String(b.dueDate.prefix(10)))
            if dayA.isEmpty != dayB.isEmpty { return !dayA.isEmpty }
            if dayA != dayB { return dayA < dayB }
            if a.priority != b.priority { return a.priority > b.priority }
            return left.offset < right.offset
        }.map(\.element)
    }

    /// The week's Quick tasks (quickTray): none already queued open in a shown day, among the next steps shown, or
    /// set aside in Parked.
    public static func quickTray(_ tasks: [TaskItem], today: String, queued: Set<String>, steps: [TaskItem]) -> [TaskItem] {
        let shown = Set(steps.map(\.id))
        return quickTasks(tasks, today: today).filter {
            isSchedulable($0) && !queued.contains($0.id) && !shown.contains($0.id) && !isParked($0)
        }
    }

    // MARK: Weekly review (weekly-review.ts)

    /// Labels a someday task carries.
    public static let somedayFlags = ["parked", "onhold"]

    /// Tasks with a deadline but no start-ahead choice (missing_lead), earliest deadline first.
    public static func withoutLead(_ tasks: [TaskItem]) -> [TaskItem] {
        tasks.filter(\.missingLead).sorted { $0.deadline < $1.deadline }
    }

    /// Why a task Plan shows should start now (planning-ui planningReadiness): past its deadline, in its start
    /// window, or with every prerequisite completed; nil while it waits, runs, is parked or has nothing that says so.
    public static func readiness(_ task: TaskItem, today: String) -> String? {
        if isRoutine(task) { return nil }
        if ["waiting", "blocked", "active", "parked"].contains(where: { has(task, $0) }) { return nil }
        if task.dependencies.contains(where: { !$0.done }) { return nil }
        if !task.deadline.isEmpty, task.mustStart { return task.deadline < today ? "past" : "window" }
        return task.dependencies.isEmpty ? nil : "dependencies"
    }

    /// Ready tasks Plan shows that are not committed and have nothing open in these queues, neither the task nor
    /// any of its steps (planning-ui unplannedDue): Focus' quiet line that opens Plan's Parked lane.
    public static func unplannedDue(_ tasks: [TaskItem], queued: Set<String>, today: String)
        -> (past: Int, window: Int, dependencies: Int) {
        let byId = Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var planned = Set<String>()
        for id in queued {
            var seen = Set<String>()
            var current = byId[id]
            while let task = current, !seen.contains(task.id) {
                seen.insert(task.id)
                planned.insert(task.id)
                current = byId[task.parentId]
            }
        }
        var counts = (past: 0, window: 0, dependencies: 0)
        for task in visible(tasks) where task.stage != "committed" && !planned.contains(task.id) {
            switch readiness(task, today: today) {
            case "past": counts.past += 1
            case "window": counts.window += 1
            case "dependencies": counts.dependencies += 1
            default: break
            }
        }
        return counts
    }

    /// "1 past deadline and 2 in their start window, not planned this week" (planning-ui unplannedText).
    public static func unplannedText(_ counts: (past: Int, window: Int, dependencies: Int)) -> String {
        var parts: [String] = []
        if counts.past > 0 { parts.append("\(counts.past) past deadline") }
        if counts.window > 0 { parts.append("\(counts.window) in \(counts.window == 1 ? "its" : "their") start window") }
        if counts.dependencies > 0 { parts.append("\(counts.dependencies) with prerequisites completed") }
        return parts.joined(separator: " and ") + ", not planned this week"
    }

    /// Commitments with nothing open queued in these days: neither the outcome nor any of its steps.
    public static func unscheduledCommitments(_ committed: [TaskItem], tasks: [TaskItem], queued: Set<String>) -> [TaskItem] {
        committed.filter { task in
            !queued.contains(task.id) && !steps(of: task, in: tasks).contains { queued.contains($0.id) }
        }
    }

    /// Tasks carrying any of the flags, untouched the longest first; unknown ages come last.
    public static func oldestUntouched(_ tasks: [TaskItem], flags: [String]) -> [TaskItem] {
        tasks.filter { task in flags.contains { has(task, $0) } }
            .enumerated()
            .sorted { left, right in
                let (a, b) = (left.element.updateTime ?? .distantFuture, right.element.updateTime ?? .distantFuture)
                return a != b ? a < b : left.offset < right.offset
            }
            .map(\.element)
    }

    /// "No change in 12 days", in whole 24-hour periods since the last edit; empty when unknown.
    public static func untouchedText(_ task: TaskItem, now: Date = Date()) -> String {
        guard let changed = task.updateTime else { return "" }
        let days = max(0, Int(now.timeIntervalSince(changed) / 86_400))
        return days == 0 ? "Changed within a day" : "No change in \(days) \(days == 1 ? "day" : "days")"
    }

    /// displayedTitle: without [TASK]/[EXP]/[COL] prefixes and <k:…> markers.
    public static func displayedTitle(_ title: String) -> String {
        var value = title.replacing(#/^\[(?:TASK|EXP|COL)\]\s*/#, with: "")
        value = value.replacing(#/\s*<k:[^<>]*>/#, with: "")
        let trimmed = value.trimmingCharacters(in: .whitespaces)
        return trimmed.isEmpty ? title : trimmed
    }

    /// The first day of the week Plan shows: the chosen one, or the Sunday of the current week while none is chosen, so
    /// that an app left open follows the date.
    public static func shownWeek(_ chosen: String, today: String) -> String {
        chosen.isEmpty ? GtdLogic.planningWeekStart(today) : chosen
    }

    /// What Plan keeps as its chosen week when it goes to the week from `start`: nothing for the current one.
    public static func chosenWeek(_ start: String, today: String) -> String {
        start == GtdLogic.planningWeekStart(today) ? "" : start
    }

    /// The day a dragged step leaves: its card's own day, or for one from Next steps or Quick tasks the first day from
    /// today on that has it in its queue. Empty when none has: the drop adds it. A past day it was left open on keeps it.
    // feature: plan.day-queue
    public static func dragSource(_ id: String, card day: String, days: [TasksApi.FocusDay], today: String) -> String {
        if !day.isEmpty { return day }
        return days.first { $0.day >= today && $0.taskIds.contains(id) }?.day ?? ""
    }
}
