import Foundation
import Observation

// feature: task.save-on-close
// feature: task.add-next
/// How the task dialog saves (web useTaskSave). Save closes it. Enter in the name saves and stays: a saved task shows
/// Saved until the form changes, a new one leaves its project, date and the rest for the next. Every other way out
/// (`leave`) saves a saved task's changes first and keeps a new one's form; only the footer's Cancel and Discard
/// changes give the form up. Save and `leave` also add the subtask or step whose name is typed and not entered yet. A
/// write whose answer was lost is sent again before what was typed since (RetriedWrite).
@MainActor
@Observable
public final class TaskEditing {
    /// One write of a form: the task it changes (nothing for a new one), and the request ID it goes under. It answers
    /// the task as saved.
    public typealias Write = @MainActor (_ form: TaskForm, _ original: TaskItem?, _ requestId: String) async throws -> TaskItem
    /// Adds a subtask or step under `parent`; or writes the line over `landed`, the child that a try with a lost answer
    /// turned out to have added.
    public typealias WriteChild = @MainActor (_ form: ChildForm, _ parent: TaskItem, _ landed: TaskItem?, _ requestId: String)
        async throws -> TaskItem

    public var form: TaskForm
    /// The line of a new subtask or step.
    public var child = ChildDraft()
    /// The subtask or step added last, for the list that shows them.
    public private(set) var newChild: TaskItem?
    public var error = ""
    /// The saved task the form changes; nothing for a new one.
    public private(set) var current: TaskItem?
    public private(set) var busy = false
    /// How many tasks a new task's form has added.
    public private(set) var added = 0
    public private(set) var goalTitle: String

    private var savedForm: TaskForm?
    private let timeZone: String
    @ObservationIgnored private let read: @MainActor (TaskItem) async throws -> TaskItem
    @ObservationIgnored private let send: Write
    @ObservationIgnored private let sendChild: WriteChild
    @ObservationIgnored private let keep: @MainActor (KeptDraft) -> Void
    @ObservationIgnored private let retried: RetriedWrite<TaskForm, TaskItem>
    @ObservationIgnored private let retriedChild = RetriedWrite<ChildForm, TaskItem>()
    /// The write that is on its way: the form's, or a new child's.
    @ObservationIgnored private var writing: Task<Bool, Never>?
    @ObservationIgnored private var leaving = false
    /// Closing the dialog or clicking Complete cannot accept a conflicting edit on the owner's behalf.
    @ObservationIgnored private var needsSave = false

    /// `lost` is the add of a kept draft whose answer was lost.
    public init(task: TaskItem?, form: TaskForm? = nil, goalTitle: String = "", lost: WriteAttempt<TaskForm, TaskItem>? = nil,
                timeZone: String, read: @escaping @MainActor (TaskItem) async throws -> TaskItem,
                write: @escaping Write, writeChild: @escaping WriteChild,
                keep: @escaping @MainActor (KeptDraft) -> Void)
    {
        current = task
        self.form = form ?? TaskForm(task: task, timeZone: timeZone)
        self.goalTitle = goalTitle
        self.timeZone = timeZone
        self.read = read
        send = write
        sendChild = writeChild
        retried = RetriedWrite(lost: lost)
        self.keep = keep
    }

    public var isNew: Bool { current == nil }
    /// The planning facts of the saved task, which the form's are compared with.
    public var base: PlanningDraft { PlanningDraft(current) }
    /// The form is exactly what the last save wrote.
    public var saved: Bool { savedForm == form }

    /// The form as it is sent: the name trimmed, and a saved task's name that was cleared as it was saved.
    private var content: TaskForm {
        var value = form
        value.draft.title = form.draft.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.draft.title.isEmpty, let current { value.draft.title = current.title }
        return value
    }

    /// Whether the form holds something a saved task does not.
    private var formChanged: Bool {
        guard let current else { return false }
        let base = TaskForm(task: current, timeZone: timeZone)
        let value = content
        return !value.planning.changes(from: base.planning).paths.isEmpty || value.time != base.time
            || !TaskItem.sameContent(value.draft, base.draft)
    }

    /// Whether the dialog holds something that is not saved: the form of a saved task, or a child's name typed in its
    /// line.
    public var changed: Bool { formChanged || (current != nil && child.form != nil) }

    /// Runs one write, after the one that is on its way; false when it failed (the error line says why).
    private func run(_ work: @escaping @MainActor () async throws -> Void) async -> Bool {
        while let writing { _ = await writing.value }
        let write = Task { () -> Bool in
            defer {
                writing = nil
                busy = false
            }
            do {
                try await work()
                return true
            } catch {
                self.error = describeError(error)
                return false
            }
        }
        busy = true
        error = ""
        writing = write
        return await write.value
    }

    /// Only a definite version refusal starts a merge. Timeouts and lost replies stay with RetriedWrite.
    private func sendForm() async throws -> (TaskForm, TaskItem) {
        let shown = form
        do {
            let result = try await retried.write(content, over: current, send)
            return (shown, result)
        } catch let status as RpcStatusError where status.reason == "ETAG_MISMATCH" && status.httpStatus < 500 {
            guard let base = retried.landed ?? current else { throw status }
            let fresh = try await read(base)
            guard fresh.id == base.id, !fresh.etag.isEmpty else { throw status }
            let edited = form != shown
            let merged = content.merging(from: TaskForm(task: base, timeZone: timeZone),
                                         onto: TaskForm(task: fresh, timeZone: timeZone))
            retried.replacedBase()
            current = fresh
            form = merged.form
            if form.draft.keyResultId == fresh.keyResultId { goalTitle = fresh.keyResultTitle }
            if !merged.conflicts.isEmpty || edited {
                needsSave = true
                throw TaskEditConflict(parts: merged.conflicts)
            }
            // Retry once against exactly the task just read, with a new request ID.
            let rebased = form
            let result = try await retried.write(content, over: fresh, send)
            return (rebased, result)
        }
    }

    /// Sends the form; false when it could not be saved.
    private func write() async -> Bool {
        guard content.hasTitle else { return false }
        return await run { [self] in
            let (shown, result) = try await sendForm()
            if current != nil {
                let saved = TaskForm(task: result, timeZone: timeZone)
                if form == shown {
                    form = saved
                } else {
                    form = form.merging(from: shown, onto: saved).form
                }
                current = result
            }
            needsSave = false
        }
    }

    /// Adds the subtask or step typed in its line, which stays open for the next; true when none is typed, false when it
    /// could not be added.
    private func writeChild() async -> Bool {
        guard current != nil, child.form != nil else { return true }
        return await run { [self] in
            guard let parent = current, let line = child.form else { return }
            newChild = try await retriedChild.write(line, over: nil) { form, landed, requestId in
                try await self.sendChild(form, parent, landed, requestId)
            }
            child.title = ""
        }
    }

    /// Enter in the line of a new child, or its Add.
    public func addChild() async {
        if !busy { _ = await writeChild() }
    }

    /// Saves and keeps the dialog: a new task's form is ready for the next one.
    @discardableResult
    public func save() async -> Bool {
        guard !busy else { return false }
        savedForm = nil
        guard await write() else { return false }
        if isNew {
            form.draft.title = ""
            form.draft.description = ""
            added += 1
        } else if !formChanged {
            savedForm = form
        }
        return true
    }

    /// Saves for a dialog that closes then; at once when nothing changed since the last save.
    public func saveToClose() async -> Bool {
        guard !busy, await writeChild() else { return false }
        return saved ? true : await write()
    }

    /// Any other way out: true once the form is saved or kept, false while the dialog has to stay.
    public func leave() async -> Bool {
        guard !leaving, !needsSave else { return false }
        leaving = true
        defer { leaving = false }
        if writing == nil, isNew {
            keep(KeptDraft(form: form, goalTitle: form.draft.keyResultId.isEmpty ? "" : goalTitle, lost: retried.lost))
        }
        // It carries the form, a new task's too, or the child.
        while let writing { guard await writing.value else { return false } }
        if formChanged { guard await write() else { return false } }
        return await writeChild()
    }

    /// Before another task is read, which may show this one: a saved task's changes are written. A new task's form is
    /// kept only once that task is there to open (`leave`): kept before a read that fails, it would be both open and kept.
    public func saveBeforeReading() async -> Bool { isNew ? true : await leave() }

    /// Runs another write of the saved task (completing it) after a typed child and the form's own changes are saved.
    public func after(_ work: () async -> TaskItem?) async {
        guard !busy, !needsSave, await writeChild() else { return }
        if formChanged { guard await write() else { return } }
        busy = true
        defer { busy = false }
        if let fresh = await work() {
            current = fresh
            form = TaskForm(task: fresh, timeZone: timeZone)
        }
    }

    /// Another write of the same task answered `task` (its dependencies): a new etag, and the form stays.
    public func adopt(_ task: TaskItem) { current = task }
}
