import Foundation
import SwiftUI
import TasksKit

/// Plan's and Focus' data and writes (packages/planning-ui api.ts createPlanningActions): the plan, every open
/// task, the shown week's day queues and records, and the Focus timer. Each write answers what the server
/// confirmed and is merged in; a refused etag reads everything again.
@MainActor @Observable
final class PlanningModel {
    static let shared = PlanningModel()
    let api = TasksConnection.shared

    var plan = TasksApi.Plan()
    var tasks: [TaskItem] = []
    var days: [TasksApi.FocusDay] = []
    var entries: [TasksApi.FocusEntry] = []
    var focusTasks: [String: TasksApi.FocusTask] = [:]
    var timer = TasksApi.FocusTimer()
    var today = ""
    /// The week chosen in Plan, by its Sunday; empty for the current week, which follows the date (`shownWeek`).
    var week = ""
    var loading = false
    var error = ""
    var busy: Set<String> = []
    /// One request ID per identical write until it is answered (once in planning-ui's api.ts). A key that names no etag
    /// holds for five minutes only: the same record or move made later is the owner's next one.
    @ObservationIgnored private var requests = KeptRequests()
    /// The app's planRevision this model last read for (follow).
    @ObservationIgnored private var readRevision = 0
    /// Plan's own confirmed writes: a load that began before one reads Plan again rather than take it back.
    @ObservationIgnored private var planWrites = 0
    /// Start's timer kind, shared by Focus and the menu bar and kept on this Mac: a pomodoro's seconds, 0 counts up.
    var timerTarget: Int = UserDefaults.standard.object(forKey: "focus.timer-target") as? Int ?? 25 * 60 {
        didSet { UserDefaults.standard.set(timerTarget, forKey: "focus.timer-target") }
    }

    var byId: [String: TaskItem] { Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first }) }

    /// The first day (a Sunday) of the week Plan shows.
    var shownWeek: String { PlanLogic.shownWeek(week, today: today) }

    /// Steps queued and not done on a day of the week Plan shows: an outcome card's "· N planned".
    var plannedThisWeek: Set<String> {
        let start = shownWeek
        let end = TaskDates.shift(start, days: 6)
        var result = Set<String>()
        for day in days where day.day >= start && day.day <= end {
            result.formUnion(day.taskIds.filter { !day.doneTaskIds.contains($0) })
        }
        return result
    }

    // MARK: Reads

    /// Reads again when a task was written outside Plan and Focus since the last read (the app's planRevision): Plan
    /// and Focus call it as they appear and when the revision moves while they show, so a task made Committed, Week,
    /// Waiting and so on from its details or a list shows in Plan without a manual refresh. Nothing written means no
    /// read: there is no polling.
    func follow(_ revision: Int) async {
        guard revision != readRevision || tasks.isEmpty || today.isEmpty else { return }
        readRevision = revision
        await load(week: tasks.isEmpty ? "" : week)
    }

    /// GetPlan, every open task (at most 20 pages of 100), the timer and the week's days, together; then today's day,
    /// which Focus shows, when the week is another one (as planning-ui's load).
    func load(week requested: String = "") async {
        loading = true
        error = ""
        defer { loading = false }
        let writes = planWrites
        do {
            async let plan = readPlan()
            async let listed = loadTasks()
            async let timer = api.getFocusTimer(.with { $0.name = "focusTimer" })
            async let shown = readWeek(requested)
            let (planRead, tasksValue, timerValue, daysValue) = try await (plan, listed, timer, shown)
            let day = daysValue.today
            var current: TasksApi.ListFocusDaysResponse?
            if !day.isEmpty, !daysValue.days.contains(where: { $0.day == day }) { current = try await readDays(day, day) }
            let planValue = try await writes == planWrites ? planRead : readPlan()
            self.plan = planValue
            tasks = tasksValue
            self.timer = timerValue
            apply(daysValue)
            if let current { apply(current) }
            today = day.isEmpty ? planValue.today : day
            week = PlanLogic.chosenWeek(requested, today: today)
            NativeSurfaces.shared.timer = timerValue
        } catch {
            self.error = describeError(error)
        }
    }

    private func readPlan() async throws -> TasksApi.Plan { try await api.getPlan(.with { $0.name = "plan" }) }

    private func loadTasks() async throws -> [TaskItem] {
        var listed: [TaskItem] = []
        var token = ""
        for _ in 0..<20 {
            let page = try await api.listTasks(.with { $0.view = "all"; $0.pageSize = 100; $0.pageToken = token })
            listed += page.tasks
            token = page.nextPageToken
            if token.isEmpty { return listed }
        }
        throw NSError(domain: "Tasks", code: 1, userInfo: [NSLocalizedDescriptionKey: "Task list is incomplete. Counts have not been shown."])
    }

    private func readDays(_ start: String, _ end: String) async throws -> TasksApi.ListFocusDaysResponse {
        try await api.listFocusDays(.with { $0.startDay = start; $0.endDay = end })
    }

    /// The seven days from `start`; empty reads Tasks' current week.
    private func readWeek(_ start: String) async throws -> TasksApi.ListFocusDaysResponse {
        try await readDays(start, start.isEmpty ? "" : TaskDates.shift(start, days: 6))
    }

    private func apply(_ range: TasksApi.ListFocusDaysResponse) {
        for day in range.days {
            if let index = days.firstIndex(where: { $0.day == day.day }) { days[index] = day } else { days.append(day) }
        }
        days.sort { $0.day < $1.day }
        let read = Set(range.days.map(\.day))
        entries = entries.filter { !read.contains($0.day) } + range.entries
        for task in range.tasks { focusTasks[task.taskId] = task }
        if !range.today.isEmpty { today = range.today }
    }

    /// One day (Focus' day navigation reads it alone when it is outside the loaded week, and today is read every few
    /// minutes). Once it says that a new week has begun or Committed was reset, the plan and its week are read again.
    func loadDay(_ day: String) async {
        let before = GtdLogic.planningWeekStart(today)
        do {
            apply(try await readDays(day, day))
        } catch {
            self.error = describeError(error)
            return
        }
        let reset = plan.commitmentReset?.resetDate ?? ""
        let isOver = !reset.isEmpty && reset <= today
        if !tasks.isEmpty, isOver || GtdLogic.planningWeekStart(today) != before { await load(week: week) }
    }

    /// Shows the week from `start`, a Sunday; empty goes back to the current week.
    func loadWeek(_ start: String) async {
        week = PlanLogic.chosenWeek(start, today: today)
        do {
            apply(try await readWeek(week))
        } catch {
            self.error = describeError(error)
        }
    }

    func day(_ date: String) -> TasksApi.FocusDay? { days.first { $0.day == date } }

    func title(_ id: String) -> String { byId[id]?.title ?? focusTasks[id]?.title ?? "Task" }

    func parentTitle(_ id: String) -> String {
        if let task = byId[id], let parent = byId[task.parentId] { return parent.title }
        return focusTasks[id]?.parentTitle ?? ""
    }

    func minutes(_ id: String) -> Int { byId[id]?.durationMinutes ?? focusTasks[id]?.durationMinutes ?? 0 }

    /// What a day card says under its title (the web's stepMeta): the outcome it serves (its area when it is its own
    /// outcome; for a task Plan does not list, the parent the Focus read names), then its time, estimate or Quick.
    func dayMeta(_ id: String, timeZone: String) -> (parent: String, amount: String) {
        let index = byId
        guard let task = index[id] else {
            let minutes = focusTasks[id]?.durationMinutes ?? 0
            return (PlanLogic.displayedTitle(focusTasks[id]?.parentTitle ?? ""), minutes > 0 ? TaskDates.minutes(minutes) : "?")
        }
        let outcome = PlanLogic.outcome(of: task, index)
        let parent = outcome.id == id
            ? AreaChip.title(PlanLogic.effectiveArea(task, index)) : PlanLogic.displayedTitle(outcome.title)
        let time = TaskDates.clock(task.dueDatetime, task.dueTimezone.isEmpty ? timeZone : task.dueTimezone)
        if !time.isEmpty { return (parent, time) }
        if task.durationMinutes > 0 { return (parent, TaskDates.minutes(task.durationMinutes)) }
        return (parent, PlanLogic.has(task, "quick") ? "Quick" : "?")
    }

    /// Steps and standalone actions that can go on a day (isSchedulable).
    func schedulable(_ task: TaskItem) -> Bool {
        task.kind == "step" || task.planningFlags.contains("task") || task.planningFlags.contains("quick")
    }

    // MARK: Day queues (MoveFocusStep)

    // feature: plan.day-queue
    @discardableResult
    func move(_ taskId: String, from source: String, to destination: String, before: String = "") async -> Bool {
        if source == destination, before == taskId { return true }
        guard CatalogDrag.isTask(taskId) else { return true }
        let key = "move:\(taskId):\(source):\(destination):\(before)"
        let requestId = requests.next(key).requestId
        busy.insert(taskId)
        defer { busy.remove(taskId) }
        do {
            let result = try await api.moveFocusStep(.with {
                $0.requestId = requestId
                $0.taskId = taskId
                $0.sourceDay = source
                $0.destinationDay = destination
                $0.beforeTaskId = before
            })
            requests.done(key)
            for day in result.days {
                if let index = days.firstIndex(where: { $0.day == day.day }) { days[index] = day } else { days.append(day) }
            }
            days.sort { $0.day < $1.day }
            if focusTasks[taskId] == nil, let task = byId[taskId] {
                focusTasks[taskId] = .with {
                    $0.taskId = task.id
                    $0.title = task.title
                    $0.parentId = task.parentId
                    $0.parentTitle = byId[task.parentId]?.title ?? ""
                    $0.durationMinutes = task.durationMinutes
                }
            }
            return true
        } catch {
            self.error = describeError(error)
            return false
        }
    }

    /// The day the step being dropped on a day leaves (PlanLogic.dragSource).
    func dragSource(_ id: String) -> String {
        PlanLogic.dragSource(id, card: KitDrag.shared.day(of: id), days: days, today: today)
    }

    // MARK: Timer (CommandFocusTimer)

    // feature: focus.timer
    // feature: focus.still-going
    /// Answers whether Tasks took the command. Every Stop is sent here: while the session asks, it says how long the
    /// session was, the time its surfaces show.
    @discardableResult
    func timerCommand(_ action: TasksApi.CommandFocusTimerRequest.Action, taskId: String, target: Int = 0) async -> Bool {
        let area = effectiveArea(taskId)
        let recorded = action == .stop ? NativeSurfaces.shared.stillGoing(timer, now: Date())?.seconds : nil
        let key = "timer:\(action.rawValue):\(taskId):\(timer.etag):\(target):\(area):\(recorded ?? 0)"
        let requestId = requests.next(key, whileUnchanged: true).requestId
        busy.insert("timer")
        defer { busy.remove("timer") }
        do {
            let result = try await api.commandFocusTimer(.with {
                $0.name = "focusTimer"
                $0.requestId = requestId
                $0.etag = timer.etag.isEmpty ? "0" : timer.etag
                $0.action = action
                $0.taskId = taskId
                $0.recordedSeconds = recorded
                if action == .start {
                    if target > 0 { $0.targetSeconds = target }
                    $0.area = area
                }
            })
            requests.done(key)
            if let value = result.timer { timer = value }
            if let entry = result.entry { upsert(entry) }
            NativeSurfaces.shared.timer = timer
            await NativeSurfaces.shared.refreshTimer()
            return true
        } catch {
            self.error = describeError(error)
            await refreshTimer()
            return false
        }
    }

    /// Pause when away's Pause or Resume, taking effect at `at` (now without it): answers the confirmed timer, or nil
    /// when the write failed (`quiet`: a retry, whose failure was shown already).
    func idleCommand(_ action: TasksApi.CommandFocusTimerRequest.Action, at: Date?, quiet: Bool) async -> TasksApi.FocusTimer? {
        // The latest confirmed timer, which the menu bar keeps fresh even while Focus was never opened.
        let current = NativeSurfaces.shared.timer ?? timer
        let taskId = current.taskId
        let key = "idle:\(action.rawValue):\(taskId):\(current.etag):\(at.map { WireTimestamp.format($0) } ?? "now")"
        let requestId = requests.next(key, whileUnchanged: true).requestId
        do {
            let result = try await api.commandFocusTimer(.with {
                $0.name = "focusTimer"
                $0.requestId = requestId
                $0.etag = current.etag.isEmpty ? "0" : current.etag
                $0.action = action
                $0.taskId = taskId
                $0.effectiveTime = at
            })
            requests.done(key)
            if let value = result.timer { timer = value }
            if let entry = result.entry { upsert(entry) }
            NativeSurfaces.shared.timer = timer
            return result.timer ?? timer
        } catch {
            if !quiet { self.error = describeError(error) }
            if let value = try? await api.getFocusTimer(.with { $0.name = "focusTimer" }) {
                timer = value
                NativeSurfaces.shared.timer = value
            }
            return nil
        }
    }

    /// A command another surface sent (the menu bar's pomodoro finish): its timer and record, merged in.
    func adopt(_ result: TasksApi.CommandFocusTimerResponse) {
        if let value = result.timer { timer = value }
        if let entry = result.entry { upsert(entry) }
    }

    func refreshTimer() async {
        if let value = try? await api.getFocusTimer(.with { $0.name = "focusTimer" }) {
            timer = value
            NativeSurfaces.shared.timer = value
        }
    }

    /// Seconds on the timer now (elapsed()).
    func elapsed(now: Date = Date()) -> Int { timer.counted(now: now) }

    /// A task's own area, else its nearest ancestor's (effectiveArea).
    func effectiveArea(_ id: String) -> String {
        var seen = Set<String>()
        var current = byId[id]
        while let task = current, !seen.contains(task.id) {
            if task.area == "work" || task.area == "personal" { return task.area }
            seen.insert(task.id)
            current = byId[task.parentId]
        }
        return ""
    }

    // MARK: Records (FocusEntries)

    // feature: focus.records
    func addEntry(taskId: String, day: String, seconds: Int) async {
        let area = effectiveArea(taskId)
        let key = "add:\(taskId):\(day):\(seconds):\(area)"
        let requestId = requests.next(key).requestId
        do {
            let saved = try await api.createFocusEntry(.with {
                $0.requestId = requestId
                $0.focusEntry = .with { $0.taskId = taskId; $0.day = day; $0.seconds = seconds; $0.area = area }
            })
            requests.done(key)
            upsert(saved)
        } catch {
            self.error = describeError(error)
        }
    }

    func updateEntry(_ entry: TasksApi.FocusEntry, seconds: Int) async {
        do {
            let saved = try await api.updateFocusEntry(.with {
                $0.requestId = TasksConnection.requestId()
                $0.etag = entry.etag
                $0.focusEntry = .with { $0.name = entry.name; $0.seconds = seconds }
                $0.updateMask = ["seconds"]
            })
            upsert(saved)
        } catch {
            self.error = describeError(error)
        }
    }

    func deleteEntry(_ entry: TasksApi.FocusEntry) async {
        do {
            _ = try await api.deleteFocusEntry(.with {
                $0.name = entry.name
                $0.etag = entry.etag
                $0.requestId = TasksConnection.requestId()
            })
            entries.removeAll { $0.name == entry.name }
        } catch {
            self.error = describeError(error)
        }
    }

    private func upsert(_ entry: TasksApi.FocusEntry) {
        if let index = entries.firstIndex(where: { $0.name == entry.name }) { entries[index] = entry } else { entries.append(entry) }
    }

    // MARK: Task planning writes

    /// Stage, area and flags in one write under the etag Plan holds (createPlanningActions' updateTask).
    // feature: plan.board
    func updatePlanning(_ task: TaskItem, stage: String? = nil, area: String? = nil, flags: [String: Bool] = [:]) async {
        var set = Set(task.planningFlags)
        for (flag, on) in flags { if on { set.insert(flag) } else { set.remove(flag) } }
        var paths: [String] = []
        if stage != nil { paths.append("stage") }
        if area != nil { paths.append("area") }
        if !flags.isEmpty { paths.append("planning_flags") }
        await save(task, paths: paths) {
            $0.stage = stage ?? ""
            $0.area = area ?? ""
            $0.planningFlags = Array(set).sorted()
        }
    }

    func updateLead(_ task: TaskItem, deadline: String, leadDays: Int) async {
        await save(task, paths: ["deadline", "lead_days"]) { $0.deadline = deadline; $0.leadDays = leadDays }
    }

    func updateEstimate(_ task: TaskItem, minutes: Int) async {
        await save(task, paths: ["duration_minutes"]) { $0.durationMinutes = minutes }
    }

    private func save(_ task: TaskItem, paths: [String], _ set: (inout TaskItem) -> Void) async {
        var body = TaskItem()
        body.name = task.name
        set(&body)
        busy.insert(task.id)
        defer { busy.remove(task.id) }
        do {
            let saved = try await api.updateTask(.with {
                $0.requestId = TasksConnection.requestId()
                $0.etag = task.etag
                $0.task = body
                $0.updateMask = paths
            })
            if let index = tasks.firstIndex(where: { $0.id == saved.id }) { tasks[index] = saved }
            keep(saved, chosen: paths.contains("stage") && saved.stage == "committed")
        } catch let failure as RpcStatusError where failure.reason == "ETAG_MISMATCH" {
            error = "This task changed elsewhere. Plan has been read again."
            await load(week: week)
        } catch {
            self.error = describeError(error)
        }
    }

    /// On the last day before the weekly reset a commitment chosen now is kept over it: the review shows it at once.
    private func keep(_ saved: TaskItem, chosen: Bool) {
        let reset = plan.commitmentReset?.resetDate ?? ""
        guard WeeklyReset.reviewLine(week: plan.weekStart, today: today, reset: reset).keep else { return }
        plan.nextWeekTaskIds = WeeklyReset.kept(
            plan.nextWeekTaskIds, task: saved.id, chosen: chosen, committed: saved.stage == "committed")
        planWrites += 1
    }

    // feature: mac.menu-bar
    /// The menu bar's Add step: a step of `parentId` (a quick task of its own without one) with its estimate, queued
    /// last on `day`. Answers the error to show, or nil once both writes are confirmed.
    func addStep(_ title: String, minutes: Int, parentId: String, day: String) async -> String? {
        let key = "add-step:\(title):\(minutes):\(parentId)"
        let requestId = requests.next(key).requestId
        do {
            let saved = try await api.createTask(.with {
                $0.requestId = requestId
                $0.taskId = requestId
                $0.task = .with {
                    $0.title = title
                    $0.durationMinutes = minutes
                    if parentId.isEmpty {
                        $0.planningFlags = ["quick"]
                    } else {
                        $0.parentId = parentId
                        $0.kind = "step"
                    }
                }
            })
            requests.done(key)
            tasks.append(saved)
            return await move(saved.id, from: "", to: day) ? nil : error
        } catch {
            return describeError(error)
        }
    }

    // feature: plan.add-steps
    /// Adds the titles as steps of `parent`, in order, until one fails. Answers the titles not added: trying one again
    /// is the same request, so it is never added twice.
    func addSteps(to parent: TaskItem, titles: [String], minutes: Int) async -> [String] {
        for (index, title) in titles.enumerated() {
            let key = "add-steps:\(parent.id):\(minutes):\(title)"
            let requestId = requests.next(key).requestId
            do {
                let saved = try await api.createTask(.with {
                    $0.requestId = requestId
                    $0.taskId = requestId
                    $0.task = .with { $0.title = title; $0.parentId = parent.id; $0.kind = "step"; $0.durationMinutes = minutes }
                })
                requests.done(key)
                tasks.append(saved)
            } catch {
                self.error = describeError(error)
                return Array(titles[index...])
            }
        }
        return []
    }

    // MARK: Weekly bets

    // feature: plan.weekly-bets
    /// Answers whether the bet was saved; the error says why not.
    @discardableResult
    func setBet(area: String, text: String, keyResultId: String? = nil, week: String = "") async -> Bool {
        let weekStart = week.isEmpty ? plan.weekStart : week
        let current = plan.weeklyBets.first { $0.area == area && $0.weekStart == weekStart }
        let paths = keyResultId == nil ? ["text"] : ["key_result_id"]
        do {
            let saved = try await api.updateWeeklyBet(.with {
                $0.weeklyBet = .with {
                    $0.name = "weeklyBets/\(weekStart)-\(area)"
                    $0.text = text
                    $0.keyResultId = keyResultId ?? current?.keyResultId ?? ""
                }
                $0.updateMask = paths
                $0.etag = current?.etag ?? ""
            })
            plan.weeklyBets = plan.weeklyBets.filter { !($0.area == area && $0.weekStart == weekStart) } + [saved]
            planWrites += 1
            return true
        } catch let failure as RpcStatusError where failure.reason == "ETAG_MISMATCH" {
            error = "This goal changed elsewhere. It has been read again."
            if let value = try? await readPlan() { plan = value }
        } catch {
            self.error = describeError(error)
        }
        return false
    }

    // MARK: Weekly reset

    // feature: plan.reset
    /// Moves the next weekly reset of Committed to `day`; the ones after it stay on Sundays. The new day shows at
    /// once, and Plan is read again for the commitments it now keeps.
    func moveReset(to day: String) async {
        guard let current = plan.commitmentReset, current.resetDate != day, !busy.contains("reset") else { return }
        busy.insert("reset")
        defer { busy.remove("reset") }
        do {
            plan.commitmentReset = try await api.updateCommitmentReset(.with {
                $0.commitmentReset = .with {
                    $0.name = "commitmentReset"
                    $0.resetDate = day
                }
                $0.updateMask = ["reset_date"]
                $0.etag = current.etag
            })
            planWrites += 1
            if let value = try? await readPlan() { plan = value }
        } catch let failure as RpcStatusError where failure.reason == "ETAG_MISMATCH" {
            error = "The reset was moved elsewhere. It has been read again."
            if let value = try? await readPlan() { plan = value }
        } catch {
            self.error = describeError(error)
        }
    }

    // MARK: Lane order (ReorderTasks)

    /// Moves a card from `from` to `to` in its whole lane (the web's useLaneReorder): one ReorderTasks with the lane's
    /// new order (at most 100) and, outside Waiting and Parked, the moved task's siblings' positions in that order.
    func reorderLane(_ lane: String, laneTasks: [TaskItem], from: Int, to: Int) async {
        var ordered = laneTasks
        let moved = ordered.remove(at: from)
        ordered.insert(moved, at: min(to, ordered.count))
        guard ordered.map(\.id) != laneTasks.map(\.id) else { return }
        if ordered.count > 100 {
            guard let index = ordered.firstIndex(where: { $0.id == moved.id }), index < 100 else { return }
            ordered = Array(ordered.prefix(100))
        }
        do {
            let result = try await api.reorderTasks(.with {
                $0.requestId = TasksConnection.requestId()
                $0.positions = ["waiting", "parked"].contains(lane) ? [] : Self.siblingPositions(ordered, movedId: moved.id)
                $0.laneOrder = .with { $0.lane = lane; $0.taskIds = ordered.map(\.id) }
            })
            if let order = result.laneOrder {
                plan.laneOrders = plan.laneOrders.filter { $0.lane != order.lane } + [order]
            }
            for saved in result.tasks {
                if let index = tasks.firstIndex(where: { $0.id == saved.id }) { tasks[index] = saved }
            }
        } catch {
            self.error = describeError(error)
            await load(week: week)
        }
    }

    // feature: plan.steps.reorder
    /// Puts a next step before or after a sibling (the web's useStepReorder): one ReorderTasks with the siblings' own
    /// positions in the new order and no lane, shown at once and replaced by what Tasks confirms. Nothing is written
    /// while a sibling's position is missing or repeated, or with more siblings than one request takes.
    func reorderStep(_ id: String, onto targetId: String, after: Bool) async {
        guard id != targetId, let step = byId[id], let target = byId[targetId], !step.parentId.isEmpty,
              step.parentId == target.parentId, step.projectId == target.projectId else { return }
        let siblings = tasks.filter { $0.parentId == step.parentId && $0.projectId == step.projectId }
            .sorted { ($0.sortOrder ?? 0) < ($1.sortOrder ?? 0) }
        let orders = siblings.compactMap(\.sortOrder)
        guard orders.count == siblings.count, Set(orders).count == orders.count, siblings.count <= 100 else { return }
        var ordered = siblings.filter { $0.id != id }
        guard let index = ordered.firstIndex(where: { $0.id == targetId }) else { return }
        ordered.insert(step, at: after ? index + 1 : index)
        guard ordered.map(\.id) != siblings.map(\.id) else { return }
        let positions = Self.siblingPositions(ordered, movedId: id)
        let before = tasks
        for position in positions {
            if let index = tasks.firstIndex(where: { "tasks/\($0.id)" == position.name }) { tasks[index].sortOrder = position.sortOrder }
        }
        busy.insert(id)
        defer { busy.remove(id) }
        do {
            let result = try await api.reorderTasks(.with {
                $0.requestId = TasksConnection.requestId()
                $0.positions = positions
            })
            for saved in result.tasks {
                if let index = tasks.firstIndex(where: { $0.id == saved.id }) { tasks[index] = saved }
            }
        } catch {
            tasks = before
            self.error = describeError(error)
            await load(week: week)
        }
    }

    /// The moved task's siblings (same project, section and parent) take their own positions in the new order
    /// (siblingPositions): only those whose position changes are written.
    static func siblingPositions(_ ordered: [TaskItem], movedId: String) -> [TasksApi.TaskPosition] {
        guard let moved = ordered.first(where: { $0.id == movedId }) else { return [] }
        let siblings = ordered.filter {
            $0.projectId == moved.projectId && $0.sectionId == moved.sectionId && $0.parentId == moved.parentId
        }
        let positions = siblings.map { $0.sortOrder ?? 0 }.sorted()
        return zip(siblings, positions).compactMap { task, position in
            position == (task.sortOrder ?? 0)
                ? nil : .with { $0.name = "tasks/\(task.id)"; $0.etag = task.etag; $0.sortOrder = position }
        }
    }
}
