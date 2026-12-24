import AppKit
import Foundation
import Observation
import TasksKit
import ZiyixiProto

/// The batch actions of the selection bar (useTaskActions BatchAction).
enum BatchAction: String, Sendable {
    case complete, move, date, deadline, priority, label, duplicate, delete

    var planKind: UndoPlan.BatchActionKind {
        UndoPlan.BatchActionKind(rawValue: rawValue) ?? .complete
    }

    var notice: String {
        switch self {
        case .complete: return "Selected tasks completed"
        case .move: return "Selected tasks moved"
        case .date: return "Selected tasks rescheduled"
        case .deadline: return "Deadline set on selected tasks"
        case .priority: return "Selected tasks updated"
        case .label: return "Label added to selected tasks"
        case .duplicate: return "Selected tasks duplicated"
        case .delete: return "Selected tasks deleted"
        }
    }
}

enum CatalogKind: String, Sendable { case project, section, label, filter }

struct CatalogEditorRequest: Identifiable {
    let id = UUID()
    var kind: CatalogKind
    var project: Project?
    var section: TaskSection?
    var label: TaskLabel?
    var filter: SavedFilter?
    var projectId = ""
}

/// The app's state and actions: the port of the web app's App, useTaskView and useTaskActions. Every write goes
/// through the Tasks API with its etag and a request ID; the view reads again after a write.
@MainActor
@Observable
final class AppModel {
    static let shared = AppModel()

    let api = TasksConnection.shared
    // Catalog
    var catalog = Catalog()
    var catalogError = ""
    private var catalogGeneration = 0
    var offlineStart = false
    var catalogLoading = true
    // Navigation and view options
    var route = Route.today {
        didSet {
            guard route != oldValue else { return }
            selected = []
            selectMode = false
            anchor = ""
            // A notice that offers Undo stays for its time on the next page too; any other belongs to the page left.
            if !canUndo { notice = "" }
            if route.page.isList { scheduleRead(clear: true) }
        }
    }
    var search = "" { didSet { if route.page == .search { scheduleRead(clear: false, delay: 0.22) } } }
    /// The query whose completed matches were asked for: they show for this one search, not in every list.
    private var completedSearch = ""
    var upcomingDate = "" { didSet { if route.page == .upcoming { scheduleRead(clear: false) } } }
    /// The order of the list on screen: each list keeps its own, across lists and launches (the web's list-order.ts).
    // feature: view.sort-remembered
    var orderBy: String {
        get { listOrders[listKey] ?? "sort_order" }
        set {
            listOrders[listKey] = newValue == "sort_order" ? nil : newValue
            UserDefaults.standard.set(listOrders, forKey: Self.listOrderKey)
            scheduleRead(clear: false)
        }
    }

    private static let listOrderKey = "tasks.list-order"
    private var listOrders = (UserDefaults.standard.dictionary(forKey: AppModel.listOrderKey) as? [String: String]) ?? [:]
    private var listKey: String { "\(route.page.rawValue):\(route.id)" }
    private var everyCompleted = false
    var includeCompleted: Bool {
        get { everyCompleted || (!searchQuery.isEmpty && searchQuery == completedSearch) }
        set {
            everyCompleted = newValue
            completedSearch = ""
            scheduleRead(clear: false)
        }
    }

    /// The Search page's query, without spaces around it; empty on every other page.
    private var searchQuery: String { route.page == .search ? search.trimmingCharacters(in: .whitespaces) : "" }

    /// Shows the completed tasks this search found, for this search only.
    // feature: search.completed-matches
    func showCompletedMatches() {
        completedSearch = searchQuery
        scheduleRead(clear: false)
    }

    // The list
    var tasks: [TaskItem] = []
    var nextPage = ""
    /// For a search that found no open task: how many completed ones match.
    private(set) var completedMatches = 0
    var loading = false
    var listError = ""
    private var generation = 0
    private var loadedPages = 0
    private var readTask: Task<Void, Never>?
    /// The last rows of each list shown, the newest list last, for a return to it: in memory only, never on disk.
    @ObservationIgnored private var kept: [(list: String, tasks: [TaskItem])] = []
    private static let keptLists = 20
    private static let pageSize = 100
    // Selection, busy rows and notices
    var selected: Set<String> = []
    var selectMode = false
    var anchor = ""
    var busyIds: Set<String> = []
    /// The notice at the foot of the window. It goes by itself (useNotice): after `noticeSeconds`, or `undoSeconds`
    /// with Undo (the Undo with it), unless the pointer is on it.
    var notice = "" {
        didSet {
            if let offer = noticeOffer, offer.notice != notice { noticeOffer = nil }
            noticeHeld = false
            scheduleNoticeEnd()
        }
    }
    private var noticeOffer: (notice: String, taskId: String, run: (() async throws -> Void)?)?
    @ObservationIgnored private var noticeHeld = false
    @ObservationIgnored private var noticeTimer: Task<Void, Never>?
    static let noticeSeconds = UiSpec.noticeSeconds
    static let undoSeconds = UiSpec.undoSeconds
    var canUndo: Bool { noticeOffer?.run != nil && noticeOffer?.notice == notice }
    /// A task the notice offers to open: one that was just added, wherever it went. Empty without one.
    var noticeTask: String { noticeOffer?.notice == notice ? noticeOffer?.taskId ?? "" : "" }
    // Revisions other pages watch to read again
    var returnRevision = 0
    var mutationRevision = 0
    var planRevision = 0
    // Sheets
    var editor: EditorRequest?
    /// A new task that was closed before it was added (TaskOpening), in memory only.
    @ObservationIgnored var keptDraft: KeptDraft?
    /// Counts the tasks asked for, so a slow read never opens over what came next.
    @ObservationIgnored var opening = 0
    var catalogEditor: CatalogEditorRequest?
    var needsSignIn = false
    private var completionRequests = KeptRequests()
    private var duplicateRequests = KeptRequests()

    var timeZone: String { catalog.timeZone }
    var today: String { TaskDates.today(catalog.timeZone) }
    var effectiveUpcomingDate: String { upcomingDate.isEmpty ? today : upcomingDate }
    var selecting: Bool { selectMode || !selected.isEmpty }

    // MARK: Catalog

    @discardableResult
    func loadCatalog() async -> Catalog? {
        catalogGeneration += 1
        let request = catalogGeneration
        catalogError = ""
        defer { if request == catalogGeneration { catalogLoading = false } }
        do {
            let loaded = try await api.getCatalog(.with {
                $0.name = "catalog"
                $0.includeTaskCounts = true
            })
            guard request == catalogGeneration else { return loaded }
            catalog = loaded
            offlineStart = false
            needsSignIn = false
            NativeSurfaces.shared.catalogChanged(loaded)
            return loaded
        } catch {
            guard request == catalogGeneration else { return nil }
            if error is SignInRequired { needsSignIn = true }
            catalogError = describeError(error)
            offlineStart = catalog.timeZone.isEmpty && (error as? URLError)?.code == .notConnectedToInternet
            return nil
        }
    }

    func count(_ view: String, _ id: String = "") -> Int? {
        catalog.taskCounts.first { $0.view == view && $0.id == id }?.count
    }

    var title: String {
        switch route.page {
        case .project: return catalog.projects.first { $0.id == route.id }?.title ?? "Project"
        case .label: return catalog.labels.first { $0.id == route.id }?.title ?? "Label"
        case .filter: return catalog.filters.first { $0.id == route.id }?.title ?? "Filter"
        case .inbox: return "Inbox"
        case .today: return "Today"
        case .upcoming: return "Upcoming"
        case .search: return "Search"
        case .completed: return "Completed tasks"
        case .plan: return "Plan"
        case .focus: return "Focus"
        case .mail: return "Mail"
        case .gtd: return "GTD"
        case .goals: return "Goals"
        case .catalog: return "Labels & filters"
        }
    }

    // MARK: The list (useTaskView)

    /// What a list's rows were read with; the same again shows the same list.
    private var listRequest: String {
        let date = route.page == .upcoming ? effectiveUpcomingDate : ""
        return [listKey, searchQuery, date, orderBy, String(includeCompleted)].joined(separator: "|")
    }

    /// Reads the list on screen. A list seen before shows the rows it had meanwhile; with `clear`, one that was not
    /// starts empty.
    private func scheduleRead(clear: Bool, delay: Double = 0) {
        guard route.page.isList else { return }
        if let before = kept.first(where: { $0.list == listRequest }) {
            tasks = before.tasks
            nextPage = ""
        } else if clear {
            tasks = []
            nextPage = ""
        }
        completedMatches = 0
        readTask?.cancel()
        readTask = Task { [weak self] in
            if delay > 0 { try? await Task.sleep(for: .seconds(delay)) }
            guard !Task.isCancelled else { return }
            await self?.read()
        }
    }

    private func keep(_ rows: [TaskItem], as list: String) {
        kept.removeAll { $0.list == list }
        kept.append((list: list, tasks: Array(rows.prefix(Self.pageSize))))
        if kept.count > Self.keptLists { kept.removeFirst() }
    }

    /// A write's change, to the rows shown and to every kept list, which would otherwise show the old task on return.
    private func change(_ apply: ([TaskItem]) -> [TaskItem]) {
        tasks = apply(tasks)
        kept = kept.map { (list: $0.list, tasks: apply($0.tasks)) }
    }

    /// One page, or with `keepRows` the first pages until they hold that many rows (at most five).
    func read(pageToken: String = "", keepRows: Int = 0) async {
        guard route.page.isList, !(route.page == .search && search.trimmingCharacters(in: .whitespaces).isEmpty) else {
            generation += 1
            tasks = []
            nextPage = ""
            completedMatches = 0
            listError = ""
            loading = false
            return
        }
        generation += 1
        let request = generation
        loading = true
        listError = ""
        let route = self.route
        let list = listRequest
        do {
            var loaded: [TaskItem] = []
            var matches = 0
            var seen = Set<String>()
            var token = pageToken
            var pages = 0
            repeat {
                let response = try await api.listTasks(.with {
                    $0.view = route.page.rawValue
                    $0.projectId = route.page == .project ? route.id : ""
                    $0.labelId = route.page == .label ? route.id : ""
                    $0.filterId = route.page == .filter ? route.id : ""
                    $0.query = route.page == .search ? search : ""
                    $0.date = route.page == .upcoming ? effectiveUpcomingDate : ""
                    $0.pageSize = Self.pageSize
                    $0.pageToken = token
                    $0.orderBy = orderBy
                    $0.includeCompleted = includeCompleted
                })
                guard generation == request else { return }
                for task in response.tasks where !seen.contains(task.id) {
                    seen.insert(task.id)
                    loaded.append(task)
                }
                token = response.nextPageToken
                matches += response.completedMatchCount
                pages += 1
            } while !token.isEmpty && loaded.count < keepRows && pages < 5
            loadedPages = pageToken.isEmpty ? pages : loadedPages + pages
            if pageToken.isEmpty {
                tasks = loaded
                completedMatches = matches
                keep(loaded, as: list)
            } else {
                let known = Set(tasks.map(\.id))
                tasks += loaded.filter { !known.contains($0.id) }
            }
            nextPage = token
            needsSignIn = false
            if !catalogError.isEmpty { await loadCatalog() }
            if generation == request, route.page == .today { NativeSurfaces.shared.todayChanged(tasks, catalog: catalog) }
        } catch {
            if generation == request {
                if error is SignInRequired { needsSignIn = true }
                listError = describeError(error)
            }
        }
        if generation == request { loading = false }
    }

    /// After a write: page 1 as before, or as many rows as were shown when the owner loaded more pages.
    func refresh() async {
        await read(pageToken: "", keepRows: loadedPages > 1 ? tasks.count : 0)
    }

    func replace(_ task: TaskItem) {
        change { rows in rows.map { $0.id == task.id ? task : $0 } }
    }

    func remove(_ id: String) { change { rows in rows.filter { $0.id != id } } }

    /// Everything a return to the app reads again (useReturnRefresh).
    /// Coming back to the app (at most once a minute): the catalog, the list, the rows' children, and Plan and Focus
    /// (now if shown, else when next opened), for writes made elsewhere (the web, Duet).
    func refreshAll() async {
        await loadCatalog()
        if route.page.isList { await refresh() }
        returnRevision += 1
        mutationRevision += 1
        planRevision += 1
        await NativeSurfaces.shared.refreshToday()
    }

    // MARK: Notices and Undo

    /// Shows `message` with Undo (and Open, for `taskId`); the Undo goes with the notice (by itself, or with the next
    /// notice or Dismiss).
    func offerUndo(_ message: String, taskId: String = "", _ run: @escaping () async throws -> Void) {
        // The offer first, so the notice's timer counts Undo's longer time.
        noticeOffer = (message, taskId, run)
        notice = message
    }

    /// Filing mail has no Undo. Its notice can still open the resulting task.
    func offerOpen(_ message: String, taskId: String) {
        noticeOffer = (message, taskId, nil)
        notice = message
    }

    /// The pointer is on the notice (true), which keeps it, or has left it (false), which starts its time again.
    func holdNotice(_ on: Bool) {
        noticeHeld = on
        scheduleNoticeEnd()
    }

    private func scheduleNoticeEnd() {
        noticeTimer?.cancel()
        guard !notice.isEmpty, !noticeHeld else { return }
        let shown = notice
        let seconds = canUndo ? Self.undoSeconds : Self.noticeSeconds
        noticeTimer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, let self, self.notice == shown else { return }
            self.notice = ""
        }
    }

    // feature: task.undo
    func undo() async {
        guard let run = noticeOffer?.run else { return }
        noticeOffer = nil
        notice = ""
        var message = "Undone"
        do { try await run() } catch { message = "Could not undo: \(describeError(error))" }
        taskChanged()
        if route.page.isList { await refresh() }
        notice = message
    }

    func taskChanged() {
        mutationRevision += 1
        planRevision += 1
        Task { await loadCatalog() }
    }

    private func refreshAfterWrite() async {
        if route.page.isList { await refresh() }
    }

    // MARK: Writes (useTaskActions)

    private func update(_ task: TaskItem, paths: [String], requestId: String = TasksConnection.requestId(),
                        _ set: (inout TaskItem) -> Void) async throws -> TaskItem
    {
        var body = TaskItem()
        body.name = task.name
        body.etag = task.etag
        set(&body)
        return try await api.updateTask(.with {
            $0.requestId = requestId
            $0.etag = task.etag
            $0.task = body
            $0.updateMask = paths
        })
    }

    /// The write that puts `before`'s values of `paths` back over `after` (restoreWrite). Clearing a deadline also
    /// clears its start-ahead days, so a deadline's undo brings those back too.
    func restoreWrite(_ before: TaskItem, _ after: TaskItem, paths: [String], undoCompletionId: String? = nil) -> () async throws -> Void {
        let all = UndoPlan.restoreMaskPaths(paths)
        return { [api] in
            _ = try await api.updateTask(.with {
                $0.requestId = TasksConnection.requestId()
                $0.etag = after.etag
                $0.undoCompletionId = undoCompletionId
                $0.task = TaskItem.restoreBody(from: before, name: after.name, etag: after.etag, paths: all)
                $0.updateMask = all
            })
        }
    }

    /// Reverses a completion: reopening it, or for a recurring task, which advanced instead, moving its dates back.
    /// `focusDay` is the day queue that a completion from Plan or Focus settled: reopening a task returns its steps
    /// there, and a recurring one goes back too, to the end of that day.
    func restoreCompletion(_ before: TaskItem, _ written: (task: TaskItem, requestId: String), focusDay: String = "") -> () async throws -> Void {
        let (after, completionId) = written
        if after.completed {
            return { [api] in
                _ = try await api.reopenTask(.with {
                    $0.name = after.name
                    $0.etag = after.etag
                    $0.undoCompletionId = completionId
                    $0.requestId = TasksConnection.requestId()
                })
            }
        }
        let restoreDates = restoreWrite(before, after, paths: UndoPlan.completionUndoPaths, undoCompletionId: completionId)
        return { [api] in
            try await restoreDates()
            guard !focusDay.isEmpty else { return }
            let read = try await api.listFocusDays(.with { $0.startDay = focusDay; $0.endDay = focusDay })
            guard read.days.contains(where: { $0.doneTaskIds.contains(after.id) }) else { return }
            _ = try await api.moveFocusStep(.with {
                $0.requestId = TasksConnection.requestId()
                $0.taskId = after.id
                $0.sourceDay = focusDay
                $0.destinationDay = focusDay
            })
        }
    }

    /// The notice of a confirmed save, with the Undo that puts back what it changed or deletes what it added.
    private func noticeSaved(_ task: TaskItem, original: TaskItem?) {
        guard let original else {
            let message = NewTask.addedNotice(task, projects: catalog.projects, sections: catalog.sections)
            offerUndo(message, taskId: task.id) { [api] in
                try await api.deleteTask(.with {
                    $0.name = task.name
                    $0.etag = task.etag
                    $0.requestId = TasksConnection.requestId()
                })
            }
            return
        }
        let paths = TaskItem.pathsToRestore(original, task)
        if paths.isEmpty { notice = "Task saved" } else { offerUndo("Task saved", restoreWrite(original, task, paths: paths)) }
    }

    /// One write of the task from details: its content and the planning paths details changed. It answers once the
    /// write is confirmed; the list is read again behind it.
    @discardableResult
    func saveTask(_ draft: TaskItem, original: TaskItem?, requestId: String = TasksConnection.requestId(),
                  planning: (paths: [String], apply: (inout TaskItem) -> Void)? = nil) async throws -> TaskItem
    {
        var writable = draft
        if draft.kind != "step" { writable.keyResultId = draft.keyResultId } else { writable.keyResultId = "" }
        let planningPaths = planning?.paths ?? []
        if let original, planningPaths.isEmpty, TaskItem.sameContent(writable, original) {
            notice = "Task saved"
            return original
        }
        let saved: TaskItem
        if let original {
            var paths = taskEditFields.filter { $0 != "key_result_id" || draft.kind != "step" }
            paths += planningPaths
            saved = try await update(original, paths: paths, requestId: requestId) { body in
                TaskItem.copyContent(from: writable, into: &body)
                planning?.apply(&body)
            }
        } else {
            var body = TaskItem()
            TaskItem.copyContent(from: writable, into: &body)
            if !planningPaths.isEmpty { planning?.apply(&body) }
            saved = try await api.createTask(.with {
                $0.requestId = requestId
                $0.taskId = requestId
                $0.task = body
            })
        }
        taskChanged()
        if original != nil { replace(saved) }
        noticeSaved(saved, original: original)
        Task { await refreshAfterWrite() }
        return saved
    }

    func deleteTask(_ task: TaskItem) async throws {
        try await api.deleteTask(.with {
            $0.name = task.name
            $0.etag = task.etag
            $0.requestId = TasksConnection.requestId()
        })
        taskChanged()
        selected.remove(task.id)
        remove(task.id)
        offerUndo("Task deleted") { [api] in
            _ = try await api.undeleteTask(.with {
                $0.name = task.name
                $0.requestId = TasksConnection.requestId()
            })
        }
        if !task.parentId.isEmpty { await refreshAfterWrite() }
    }

    /// Tasks created together from pasted lines, each under the request ID its line keeps; Undo deletes them.
    // feature: task.paste-lines
    func addTasks(_ drafts: [(draft: TaskItem, requestId: String)], planning: (paths: [String], apply: (inout TaskItem) -> Void)?) async throws {
        var created: [TaskItem] = []
        defer {
            if !created.isEmpty {
                taskChanged()
                let made = created
                offerUndo("\(made.count) \(made.count == 1 ? "task" : "tasks") added") { [api] in
                    for task in made.reversed() {
                        try await api.deleteTask(.with {
                            $0.name = task.name
                            $0.etag = task.etag
                            $0.requestId = TasksConnection.requestId()
                        })
                    }
                }
                Task { await self.refreshAfterWrite() }
            }
        }
        for (draft, requestId) in drafts {
            var body = TaskItem()
            TaskItem.copyContent(from: draft, into: &body)
            if draft.kind == "step" { body.keyResultId = "" }
            planning?.apply(&body)
            created.append(try await api.createTask(.with {
                $0.requestId = requestId
                $0.taskId = requestId
                $0.task = body
            }))
        }
    }

    /// Adds a subtask or step under `parent`; or writes its line over `landed`, the child that a try with a lost answer
    /// turned out to have added (the web's writeChild).
    func writeChild(_ form: ChildForm, under parent: TaskItem, over landed: TaskItem?, requestId: String) async throws -> TaskItem {
        if let landed {
            return try await update(landed, paths: ["title", "kind", "duration_minutes"], requestId: requestId) { form.apply(to: &$0) }
        }
        return try await api.createTask(.with {
            $0.requestId = requestId
            $0.taskId = requestId
            $0.task = .with {
                form.apply(to: &$0)
                $0.parentId = parent.id
                $0.projectId = parent.projectId
                $0.sectionId = parent.sectionId
                $0.priority = 4
            }
        })
    }

    func childAdded() {
        taskChanged()
        notice = "Task added"
        Task { await refreshAfterWrite() }
    }

    /// Completes or reopens; a completion from Plan or Focus brings its request ID and Focus day. One from a list whose
    /// answer was lost is retried under its first ID while the task is unchanged or for five minutes (KeptRequests).
    func writeCompletion(_ task: TaskItem, reopen: Bool = false, requestId: String? = nil, focusDay: String = "")
        async throws -> (task: TaskItem, requestId: String)
    {
        let key = "\(requestId != nil ? "queued" : (reopen ? "reopen" : "complete")):\(task.id)"
        let completion = if let requestId {
            completionRequests.next(key, etag: task.etag, requestId: requestId)
        } else {
            completionRequests.next(key, etag: task.etag, whileUnchanged: true)
        }
        do {
            let result: TaskItem
            if reopen {
                result = try await api.reopenTask(.with {
                    $0.name = task.name
                    $0.etag = completion.etag
                    $0.requestId = completion.requestId
                })
            } else {
                result = try await api.completeTask(.with {
                    $0.name = task.name
                    $0.etag = completion.etag
                    $0.requestId = completion.requestId
                    $0.focusDay = focusDay
                })
            }
            if requestId == nil { completionRequests.done(key) }
            return (result, completion.requestId)
        } catch let error as RpcStatusError where [400, 409].contains(error.httpStatus) {
            completionRequests.done(key)
            throw error
        }
    }

    /// Completes (or reopens a completed) task from a list; the notice offers Undo. Answers an error message.
    // feature: task.complete
    @discardableResult
    func complete(_ task: TaskItem) async -> String? {
        await applyCompletion(task, reopen: task.completed)
    }

    /// A completion from Plan, Focus or the menu bar, which settles `focusDay`'s queue; the notice offers Undo.
    @discardableResult
    func finishTask(_ task: TaskItem, requestId: String, focusDay: String) async -> String? {
        await applyCompletion(task, reopen: false, planned: (requestId, focusDay))
    }

    private func applyCompletion(_ task: TaskItem, reopen: Bool, planned: (String, String)? = nil) async -> String? {
        busyIds.insert(task.id)
        defer { busyIds.remove(task.id) }
        notice = ""
        do {
            let written = try await writeCompletion(task, reopen: reopen, requestId: planned?.0, focusDay: planned?.1 ?? "")
            let result = written.task
            if !reopen { selected.remove(task.id) }
            if planned != nil { mutationRevision += 1 } else { taskChanged() }
            if result.completed == (route.page == .completed) { replace(result) } else { remove(task.id) }
            let confirmed = reopen ? "Task reopened" : (result.recurrence.isEmpty ? "Task completed" : "Occurrence completed · next date scheduled")
            await refreshAfterWrite()
            if reopen { notice = confirmed } else { offerUndo(confirmed, restoreCompletion(task, written, focusDay: planned?.1 ?? "")) }
            if reopen {
                NativeSurfaces.shared.taskReopened(result)
            } else if result.completed {
                NativeSurfaces.shared.taskCompleted(task.id)
            } else {
                let due = TaskDates.due(result)
                if due.isEmpty || due > today {
                    NativeSurfaces.shared.taskCompleted(task.id)
                } else {
                    NativeSurfaces.shared.taskReopened(result)
                }
            }
            return nil
        } catch {
            let message = describeError(error)
            notice = message
            return message
        }
    }

    /// One narrow write from a list; its notice offers Undo.
    func patchTask(_ task: TaskItem, paths: [String], message: String = "Task updated", _ set: @escaping (inout TaskItem) -> Void) async throws {
        busyIds.insert(task.id)
        defer { busyIds.remove(task.id) }
        notice = ""
        do {
            let result = try await update(task, paths: paths, set)
            taskChanged()
            replace(result)
            await refresh()
            offerUndo(message, restoreWrite(task, result, paths: paths))
        } catch {
            notice = describeError(error)
            throw error
        }
    }

    // feature: task.menu.priority
    func setPriority(_ task: TaskItem, _ priority: Int) async {
        try? await patchTask(task, paths: ["priority"]) { $0.priority = priority }
    }

    /// The task's date; a timed task keeps its clock on the new day, and no date clears the repeat.
    // feature: task.menu.schedule
    func scheduleTask(_ task: TaskItem, date: String) async {
        do {
            let zone = task.dueTimezone.isEmpty ? timeZone : task.dueTimezone
            let schedule = try await scheduled(date: date, time: TaskDates.clock(task.dueDatetime, zone), zone: zone)
            var paths = ["due_date", "due_datetime", "due_timezone"]
            if date.isEmpty { paths.append("recurrence") }
            try await patchTask(task, paths: paths) { body in
                body.dueDate = schedule.date
                body.dueDatetime = schedule.datetime
                body.dueTimezone = schedule.zone
                if date.isEmpty { body.recurrence = "" }
            }
        } catch {
            notice = describeError(error)
        }
    }

    /// A date and clock time as the Worker stores them (scheduledDate): PreviewDate resolves the instant.
    func scheduled(date: String, time: String, zone: String) async throws -> (date: String, datetime: String, zone: String) {
        guard !date.isEmpty, !time.isEmpty else { return (date, "", "") }
        let result = try await api.previewDate(.with {
            $0.text = "\(date) at \(time)"
            $0.timeZone = zone
        })
        return (result.dueDate, result.dueDatetime, result.dueTimezone)
    }

    /// A typed date from the row's menu (the web's saveTypedSchedule). Only a step, a Standalone or a Quick task keeps
    /// its time; `standalone` makes the task Standalone in the same write, so that it does.
    func applyParsed(_ task: TaskItem, _ result: TasksApi.PreviewDateResponse, standalone: Bool = false) async {
        let timed = standalone || PlanLogic.isSchedulable(task)
        var planning = PlanningDraft(task)
        planning.choose(.standalone, base: planning)
        let flags = standalone ? planning.flags : task.planningFlags
        let paths = ["due_date", "due_datetime", "due_timezone", "recurrence"] + (standalone ? ["planning_flags"] : [])
        try? await patchTask(task, paths: paths) { body in
            body.dueDate = result.dueDate
            body.dueDatetime = timed ? result.dueDatetime : ""
            body.dueTimezone = timed ? result.dueTimezone : ""
            body.recurrence = result.recurrence
            body.planningFlags = flags
        }
    }

    // feature: task.menu.deadline
    func setDeadline(_ task: TaskItem, _ deadline: String) async {
        try? await patchTask(task, paths: ["deadline"]) { $0.deadline = deadline }
    }

    // feature: task.menu.move
    func moveTask(_ task: TaskItem, projectId: String, sectionId: String) async {
        try? await patchTask(task, paths: ["project_id", "section_id", "parent_id"]) { body in
            body.projectId = projectId
            body.sectionId = sectionId
            body.parentId = task.projectId == projectId ? task.parentId : ""
        }
    }

    /// Puts the task, or its next open step, into today's Focus and offers Undo; its date stays. A task that is
    /// neither a step nor Standalone becomes Standalone, and goes back as it was when the day refuses it (useToday).
    // feature: task.do-today
    func doToday(_ task: TaskItem) async {
        busyIds.insert(task.id)
        defer { busyIds.remove(task.id) }
        notice = ""
        do {
            let day = today
            async let queues = api.listFocusDays(.with { $0.startDay = day; $0.endDay = TaskDates.shift(day, days: 6) })
            var children: [TaskItem] = []
            if !PlanLogic.isSchedulable(task), task.childCount > task.completedChildCount {
                children = try await api.listTasks(.with { $0.parentId = task.id; $0.pageSize = 100 }).tasks
            }
            guard let pick = TodayPlan.pick(task, children: children, days: try await queues.days, today: day) else {
                notice = TodayPlan.already
                return
            }
            let saved = pick.standalone
                ? try await update(task, paths: ["planning_flags"]) { $0.planningFlags = task.planningFlags + ["task"] } : nil
            let restore = saved.map { restoreWrite(task, $0, paths: ["planning_flags"]) }
            do {
                try await moveStep(pick.id, from: pick.from, to: day)
            } catch {
                // The refusal is what the owner reads, not a failed restore.
                try? await restore?()
                throw error
            }
            taskChanged()
            await refreshAfterWrite()
            offerUndo(TodayPlan.notice(step: children.first { $0.id == pick.id }?.title ?? "")) { [weak self] in
                try await self?.moveStep(pick.id, from: day, to: pick.from)
                try await restore?()
            }
        } catch {
            notice = describeError(error)
        }
    }

    /// One MoveFocusStep: no source adds the step, no destination takes it out.
    private func moveStep(_ id: String, from source: String, to destination: String) async throws {
        _ = try await api.moveFocusStep(.with {
            $0.requestId = TasksConnection.requestId()
            $0.taskId = id
            $0.sourceDay = source
            $0.destinationDay = destination
        })
    }

    // feature: task.menu.duplicate
    func duplicateTask(_ task: TaskItem) async {
        busyIds.insert(task.id)
        defer { busyIds.remove(task.id) }
        notice = ""
        let request = duplicateRequests.next(task.id, etag: task.etag)
        do {
            _ = try await api.duplicateTask(.with {
                $0.name = task.name
                $0.etag = request.etag
                $0.requestId = request.requestId
            })
            duplicateRequests.done(task.id)
            taskChanged()
            await refresh()
            notice = "Task duplicated"
        } catch {
            if let status = error as? RpcStatusError, [400, 409].contains(status.httpStatus) { duplicateRequests.done(task.id) }
            notice = describeError(error)
        }
    }

    // feature: task.menu.copy-link
    func copyTaskLink(_ task: TaskItem) {
        let link = "\(TasksServer.production.absoluteString)/?task=\(task.id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? task.id)"
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(link, forType: .string)
        notice = "Task link copied"
    }

    /// A task (or the whole selection) dropped on Today, a project, Inbox or a label in the sidebar.
    // feature: task.drag.sidebar
    func dropOnCategory(_ id: String, route target: Route) async {
        guard CatalogDrag.isTask(id) else { return }
        if selected.contains(id), selected.count > 1 {
            switch target.page {
            case .today: await batch(.date, value: today)
            case .label: await batch(.label, value: target.id)
            default: await batch(.move, value: target.page == .project ? target.id : "")
            }
            return
        }
        do {
            let task = try await api.getTask(.with { $0.name = "tasks/\(id)" })
            switch target.page {
            case .today:
                await scheduleTask(task, date: today)
            case .label:
                if task.labelIds.contains(target.id) {
                    notice = "Label already applied"
                    return
                }
                try await patchTask(task, paths: ["label_ids"]) { $0.labelIds = task.labelIds + [target.id] }
            default:
                try await patchTask(task, paths: ["project_id", "section_id", "parent_id"]) { body in
                    body.projectId = target.page == .project ? target.id : ""
                    body.sectionId = ""
                    body.parentId = ""
                }
            }
        } catch {
            notice = describeError(error)
        }
    }

    /// A task dropped on a day of Upcoming's board; with others selected the whole selection moves.
    // feature: view.upcoming.board
    func dropOnDay(_ task: TaskItem, date: String) async {
        if selected.contains(task.id), selected.count > 1 {
            await batch(.date, value: date)
            return
        }
        if TaskDates.due(task) == date { return }
        await scheduleTask(task, date: date)
    }

    /// The task of a drag: a row's sibling, one of the list, or else read by its ID, as a subtask under its parent in
    /// Inbox or a project is in neither.
    func dragged(_ id: String, peers: [TaskItem] = []) async -> TaskItem? {
        if let known = peers.first(where: { $0.id == id }) ?? tasks.first(where: { $0.id == id }) { return known }
        do {
            return try await api.getTask(.with { $0.name = "tasks/\(id)" })
        } catch {
            notice = describeError(error)
            return nil
        }
    }

    /// Custom order: the task goes before or after `target`, or inside it as its first child (dropInList).
    // feature: task.drag.reorder
    func dropInList(_ task: TaskItem, target: TaskItem, position: DropPosition, peers: [TaskItem]) async {
        guard task.id != target.id else { return }
        let inside = position == .inside
        // Before or after a row only among its kind, as the web's drop zones: a step has no place between tasks.
        if !inside, (task.kind == "step") != (target.kind == "step") { return }
        let parentId = inside ? target.id : target.parentId
        let sameGroup = task.parentId == parentId && task.projectId == target.projectId && task.sectionId == target.sectionId
        if inside && sameGroup { return }
        if !inside && sameGroup && orderBy != "sort_order" {
            notice = "Choose Custom order before dragging tasks."
            return
        }
        var sortOrder: Double?
        do {
            if inside {
                let children = try await api.listTasks(.with {
                    $0.parentId = target.id
                    $0.pageSize = 1
                    $0.orderBy = "sort_order"
                    $0.includeCompleted = true
                })
                sortOrder = (children.tasks.first?.sortOrder ?? 0) - 1
            } else {
                let siblings = peers
                    .filter { $0.parentId == target.parentId && $0.sectionId == target.sectionId && $0.projectId == target.projectId }
                    .sorted { ($0.sortOrder ?? 0) < ($1.sortOrder ?? 0) }
                sortOrder = TaskOrder.dropOrder(siblings, moving: task.id, target: target.id, after: position == .after)
            }
            guard let sortOrder, !(sameGroup && sortOrder == task.sortOrder) else { return }
            try await patchTask(task, paths: ["parent_id", "project_id", "section_id", "sort_order"]) { body in
                body.parentId = parentId
                body.projectId = target.projectId
                body.sectionId = target.sectionId
                body.sortOrder = sortOrder
            }
        } catch {
            notice = describeError(error)
        }
    }

    /// A task dropped on a section without rows goes into it (the web's dropInSection).
    func dropInSection(_ id: String, _ section: TaskSection) async {
        guard CatalogDrag.isTask(id), let task = await dragged(id), task.kind != "step" else { return }
        try? await patchTask(task, paths: ["parent_id", "project_id", "section_id"]) { body in
            body.parentId = ""
            body.projectId = section.projectId
            body.sectionId = section.id
        }
    }

    /// Moves a subtask out of its parent, to the end of its group (detach).
    // feature: task.drag.detach
    func detach(_ task: TaskItem) async {
        guard !task.parentId.isEmpty, task.kind != "step" else { return }
        let peers = tasks.filter { $0.parentId.isEmpty && $0.projectId == task.projectId && $0.sectionId == task.sectionId }
        let sortOrder = max(0, peers.map { $0.sortOrder ?? 0 }.max() ?? 0) + 1
        try? await patchTask(task, paths: ["parent_id", "sort_order"], message: "Task moved out of its parent") { body in
            body.parentId = ""
            body.sortOrder = sortOrder
        }
    }

    // MARK: Selection and batch (TaskWorkspace, useTaskActions.batch)

    /// A click toggles one task; a Shift-click adds every row between the last clicked one and this one.
    // feature: task.select
    func select(_ id: String, range: Bool, visible: [String]) {
        let from = anchor
        anchor = id
        if range, !from.isEmpty, from != id, let start = visible.firstIndex(of: from), let end = visible.firstIndex(of: id) {
            selected.formUnion(visible[min(start, end)...max(start, end)])
            return
        }
        if selected.contains(id) { selected.remove(id) } else { selected.insert(id) }
    }

    func stopSelecting() {
        selectMode = false
        selected = []
        anchor = ""
    }

    /// One action on every selected task (`value`: project with its section (`ProjectChoice.id`), date, deadline,
    /// priority or label).
    // feature: task.bulk
    func batch(_ action: BatchAction, value: String = "") async {
        await run(action, value: value, on: Array(selected), notice: action.notice)
    }

    /// Every overdue task of a group to `date` ("" clears it), without selecting them, with one Undo.
    // feature: task.reschedule-overdue
    func rescheduleOverdue(_ ids: [String], date: String) async {
        await run(.date, value: date, on: ids, notice: TaskGrouping.rescheduledNotice(ids.count))
    }

    private func run(_ action: BatchAction, value: String, on ids: [String], notice done: String) async {
        guard !ids.isEmpty else { return }
        busyIds = Set(ids)
        notice = ""
        let subtree = UndoPlan.isSubtree(action.planKind)
        let keepsSelection = UndoPlan.keepsSelection(action.planKind)
        var reversals: [() async throws -> Void] = []
        let undoAll: () async throws -> Void = {
            for reverse in reversals.reversed() { try await reverse() }
        }
        do {
            var chosen: [TaskItem] = []
            for id in ids {
                let candidate: TaskItem?
                if let known = tasks.first(where: { $0.id == id }) {
                    candidate = known
                } else {
                    do {
                        candidate = try await api.getTask(.with { $0.name = "tasks/\(id)" })
                    } catch let error as RpcStatusError where error.httpStatus == 404 {
                        candidate = nil
                    }
                }
                if let candidate, UndoPlan.eligible(action.planKind, completed: candidate.completed) {
                    chosen.append(candidate)
                } else {
                    selected.remove(id)
                }
            }
            var byId = UndoPlan.byId(tasks + chosen)
            func ancestor(_ id: String) async throws -> TaskItem? {
                if id.isEmpty { return nil }
                if let known = byId[id] { return known }
                let read = try await api.getTask(.with { $0.name = "tasks/\(id)" })
                byId[id] = read
                return read
            }
            if subtree, chosen.count > 1 {
                for task in chosen {
                    var parent = try await ancestor(task.parentId)
                    var depth = 0
                    while let current = parent, depth < 32 {
                        parent = try await ancestor(current.parentId)
                        depth += 1
                    }
                }
            }
            let covered = UndoPlan.coveringRoots(
                selectedIds: chosen.map(\.id),
                parentOf: { id in
                    let parent = byId[id]?.parentId ?? ""
                    return parent.isEmpty ? nil : parent
                },
                subtree: subtree
            ).covered
            for task in chosen where covered[task.id] != nil {
                if let reverse = try await writeBatch(task, action, value) { reversals.append(reverse) }
                if keepsSelection { continue }
                selected.subtract(covered[task.id] ?? [task.id])
            }
            let skipped = ids.count - chosen.count
            let left = skipped == 0 ? "" : " (\(skipped) \(skipped == 1 ? "was" : "were") deleted or done already)"
            if reversals.isEmpty {
                switch action {
                case .label: notice = "The selected tasks have this label already"
                case .complete: notice = "The selected tasks are done or deleted already"
                default: notice = "The selected tasks are deleted already"
                }
            } else {
                offerUndo(done + left, undoAll)
            }
        } catch {
            if reversals.isEmpty { notice = describeError(error) } else { offerUndo(describeError(error), undoAll) }
        }
        taskChanged()
        await refresh()
        busyIds = []
    }

    private func writeBatch(_ task: TaskItem, _ action: BatchAction, _ value: String) async throws -> (() async throws -> Void)? {
        func write(_ paths: [String], _ set: @escaping (inout TaskItem) -> Void) async throws -> () async throws -> Void {
            let result = try await update(task, paths: paths, set)
            return restoreWrite(task, result, paths: paths)
        }
        switch action {
        case .complete:
            return restoreCompletion(task, try await writeCompletion(task))
        case .delete:
            try await api.deleteTask(.with {
                $0.name = task.name
                $0.etag = task.etag
                $0.requestId = TasksConnection.requestId()
            })
            return { [api] in
                _ = try await api.undeleteTask(.with {
                    $0.name = task.name
                    $0.requestId = TasksConnection.requestId()
                })
            }
        case .move:
            let place = ProjectChoice.place(value)
            return try await write(["project_id", "section_id", "parent_id"]) { body in
                body.projectId = place.projectId
                body.sectionId = place.sectionId
                body.parentId = ""
            }
        case .priority:
            return try await write(["priority"]) { $0.priority = Int(value) ?? 4 }
        case .deadline:
            return try await write(["deadline"]) { $0.deadline = value }
        case .duplicate:
            let source = try await api.getTask(.with { $0.name = task.name })
            let copy = try await api.duplicateTask(.with {
                $0.name = source.name
                $0.etag = source.etag
                $0.requestId = TasksConnection.requestId()
            })
            return { [api] in
                let current = try await api.getTask(.with { $0.name = copy.name })
                try await api.deleteTask(.with {
                    $0.name = current.name
                    $0.etag = current.etag
                    $0.requestId = TasksConnection.requestId()
                })
            }
        case .label:
            if task.labelIds.contains(value) { return nil }
            return try await write(["label_ids"]) { $0.labelIds = task.labelIds + [value] }
        case .date:
            let zone = task.dueTimezone.isEmpty ? timeZone : task.dueTimezone
            let schedule = try await scheduled(date: value, time: TaskDates.clock(task.dueDatetime, zone), zone: zone)
            var paths = ["due_date", "due_datetime", "due_timezone"]
            if value.isEmpty { paths.append("recurrence") }
            return try await write(paths) { body in
                body.dueDate = schedule.date
                body.dueDatetime = schedule.datetime
                body.dueTimezone = schedule.zone
                if value.isEmpty { body.recurrence = "" }
            }
        }
    }
}

enum DropPosition: Sendable { case before, after, inside }

/// The sort order of a task dropped before or after a sibling.
enum TaskOrder {
    static func dropOrder(_ siblings: [TaskItem], moving: String, target: String, after: Bool) -> Double? {
        SiblingOrder.drop(siblings.map { ($0.id, $0.sortOrder ?? 0) }, moving: moving, target: target, after: after)
    }
}
