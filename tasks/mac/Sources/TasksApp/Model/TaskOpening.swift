import Foundation
import TasksKit

/// What the task dialog opens with (web useTaskOpening's EditorState): an existing task, or a new one's form.
struct EditorRequest: Identifiable {
    let id = UUID()
    /// The task as it was opened; nothing for a new one.
    var task: TaskItem?
    /// What the dialog holds and how that is saved.
    let edit: TaskEditing
    /// The tasks it came from.
    var previous: [String] = []
}

extension TaskForm {
    /// The draft as saved: the date with its clock (PreviewDate "date at time" in the task's zone), only for an
    /// executable task.
    @MainActor func resolved(_ model: AppModel) async throws -> TaskItem {
        var value = draft
        value.title = draft.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let zone = draft.dueTimezone.isEmpty ? model.timeZone : draft.dueTimezone
        let schedule = try await model.scheduled(date: draft.dueDate, time: executable ? time : "", zone: zone)
        value.dueDate = schedule.date
        value.dueDatetime = schedule.datetime
        value.dueTimezone = schedule.datetime.isEmpty ? "" : (schedule.zone.isEmpty ? zone : schedule.zone)
        if value.dueDate.isEmpty { value.recurrence = "" }
        return value
    }
}

/// The task dialog: what opens it and what may close it (web useTaskOpening). Another task, a new one and every way out
/// but Cancel save what the open dialog holds first (TaskEditing.leave).
extension AppModel {
    private func editing(_ task: TaskItem?, form: TaskForm? = nil, goalTitle: String = "",
                         lost: WriteAttempt<TaskForm, TaskItem>? = nil) -> TaskEditing
    {
        TaskEditing(task: task, form: form, goalTitle: goalTitle, lost: lost, timeZone: timeZone, read: { [api] original in
            try await api.getTask(.with { $0.name = original.name })
        }) { [weak self] form, original, requestId in
            guard let self else { throw CancellationError() }
            let changes = form.planning.changes(from: PlanningDraft(original))
            return try await saveTask(try await form.resolved(self), original: original, requestId: requestId,
                                      planning: changes.paths.isEmpty ? nil : changes)
        } writeChild: { [weak self] form, parent, landed, requestId in
            guard let self else { throw CancellationError() }
            let child = try await writeChild(form, under: parent, over: landed, requestId: requestId)
            childAdded()
            return child
        } keep: { [weak self] in
            self?.keepDraft($0)
        }
    }

    // feature: task.draft-kept
    /// A new task's form closed before it was added: the next Add task opens it again. A form without words is nothing
    /// to keep.
    private func keepDraft(_ kept: KeptDraft) {
        guard kept.worthKeeping else { return }
        keptDraft = kept
        notice = "Draft kept. Add task opens it again."
    }

    /// Whether the open dialog may go: what it holds is saved or kept first. False while it has to stay.
    private func leaveEditor() async -> Bool {
        guard let open = editor else { return true }
        guard await Overlays.shared.takeTypedDate(), editor?.id == open.id else { return false }
        return await open.edit.leave()
    }

    /// Closes the dialog as its ✕, Esc, a click outside and its links do; it stays when it could not be saved.
    func closeEditor(then proceed: @escaping @MainActor () -> Void = {}) {
        let open = editor?.id
        Task {
            guard await leaveEditor() else { return }
            if editor?.id == open { editor = nil }
            proceed()
        }
    }

    /// A new task: the kept draft, else `defaults`; `place` puts the form where Add task was pressed.
    private func openNew(_ defaults: TaskItem = TaskItem(), goalTitle: String = "", place: (inout TaskForm) -> Void = { _ in }) {
        let kept = keptDraft
        keptDraft = nil
        var form = kept?.form ?? TaskForm(task: nil, defaults: defaults, timeZone: timeZone)
        place(&form)
        editor = EditorRequest(edit: editing(nil, form: form, goalTitle: goalTitle.isEmpty ? kept?.goalTitle ?? "" : goalTitle,
                                             lost: kept?.lost))
    }

    /// Add task from the current page, with what the page fills in; a kept draft comes back as it was closed. The
    /// keyboard, the menu bar and a link can ask for it over an open task, which is saved first.
    // feature: task.add
    func addTask() {
        if let open = editor {
            if !open.edit.isNew { closeEditor { self.addTask() } }
            return
        }
        // An archived project takes no tasks: one added from its page starts in Inbox.
        if route.page == .project, ArchivedProjects.keeping(route.id, in: catalog.projects) != nil { return openNew() }
        openNew(NewTask.pageDefaults(page: route.page.rawValue, id: route.id, upcomingDate: effectiveUpcomingDate, today: today))
    }

    /// Add task on a day of Upcoming's board.
    func addTask(on date: String) {
        openNew { $0.place(on: date) }
    }

    /// Add task in a project's section.
    func addTask(in section: TasksApi.Section) {
        openNew { form in
            form.draft.projectId = section.projectId
            form.draft.sectionId = section.id
        }
    }

    /// A new task for a key result (Goals' Add task for this goal), its Goal already chosen.
    func addTask(keyResult id: String, title: String) {
        openNew(goalTitle: title) { $0.draft.keyResultId = id }
    }

    /// The details of a task: GetTask answers the whole task, planning facts included.
    // feature: task.details
    func openTask(_ id: String, previous: [String] = []) async {
        opening += 1
        let request = opening
        guard await editor?.edit.saveBeforeReading() ?? true else { return }
        do {
            let task = try await api.getTask(.with { $0.name = "tasks/\(id)" })
            // What was typed while the task was read is saved too, and a new task's form kept; a later open wins.
            guard request == opening, await leaveEditor() else { return }
            editor = EditorRequest(task: task, edit: editing(task, goalTitle: task.keyResultTitle), previous: previous)
        } catch {
            notice = describeError(error)
        }
    }

    /// After Save: back to the task the dialog came from, read fresh, or closed.
    func returnAfterSave(_ request: EditorRequest) async {
        if let previous = request.previous.last {
            await openTask(previous, previous: Array(request.previous.dropLast()))
        } else if editor?.id == request.id {
            editor = nil
        }
    }
}
