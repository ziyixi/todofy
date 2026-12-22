import Foundation
import Observation

// feature: task.save-on-close
// feature: task.add-next
/// How the task dialog saves (web useTaskSave). Save closes it. Enter in the name saves and stays: a saved task shows
/// Saved until the form changes, a new one leaves its project, date and the rest for the next. Every other way out
/// (`leave`) saves a saved task's changes first and keeps a new one's form; only the footer's Cancel and Discard
/// changes give the form up.
@MainActor
@Observable
public final class TaskEditing {
    /// One write of a form: the task it changes (nothing for a new one), and the request ID it goes under. It answers
    /// the task as saved.
    public typealias Write = @MainActor (_ form: TaskForm, _ original: TaskItem?, _ requestId: String) async throws -> TaskItem

    public var form: TaskForm
    public var error = ""
    /// The saved task the form changes; nothing for a new one.
    public private(set) var current: TaskItem?
    public private(set) var busy = false
    /// How many tasks a new task's form has added.
    public private(set) var added = 0
    public private(set) var goalTitle: String

    private var savedForm: TaskForm?
    private let timeZone: String
    @ObservationIgnored private let send: Write
    @ObservationIgnored private let keep: @MainActor (KeptDraft) -> Void
    /// Kept until a write succeeds, so a repeated Save is the same request.
    @ObservationIgnored private var requestId = TasksConnection.requestId()
    /// The write that is on its way.
    @ObservationIgnored private var writing: Task<Bool, Never>?
    @ObservationIgnored private var leaving = false

    public init(task: TaskItem?, form: TaskForm? = nil, goalTitle: String = "", timeZone: String, write: @escaping Write,
                keep: @escaping @MainActor (KeptDraft) -> Void)
    {
        current = task
        self.form = form ?? TaskForm(task: task, timeZone: timeZone)
        self.goalTitle = goalTitle
        self.timeZone = timeZone
        send = write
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
    public var changed: Bool {
        guard let current else { return false }
        let base = TaskForm(task: current, timeZone: timeZone)
        let value = content
        return !value.planning.changes(from: base.planning).paths.isEmpty || value.time != base.time
            || !TaskItem.sameContent(value.draft, base.draft)
    }

    /// Sends the form; false when it could not be saved (the error line says why).
    private func write() async -> Bool {
        if let writing { return await writing.value }
        let value = content
        guard value.hasTitle else { return false }
        let shown = form
        let write = Task { () -> Bool in
            defer {
                writing = nil
                busy = false
            }
            do {
                let result = try await send(value, current, requestId)
                requestId = TasksConnection.requestId()
                // What was saved is the form's new baseline; what was changed meanwhile stays.
                if current != nil {
                    current = result
                    if form == shown { form = TaskForm(task: result, timeZone: timeZone) }
                }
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
        } else {
            savedForm = form
        }
        return true
    }

    /// Saves for a dialog that closes then; at once when nothing changed since the last save.
    public func saveToClose() async -> Bool {
        guard !busy else { return false }
        return saved ? true : await write()
    }

    /// Any other way out: true once the form is saved or kept, false while the dialog has to stay.
    public func leave() async -> Bool {
        guard !leaving else { return false }
        leaving = true
        defer { leaving = false }
        if let writing {
            // It carries the form, a new task's too.
            guard await writing.value else { return false }
        } else if isNew {
            keep(KeptDraft(form: form, goalTitle: form.draft.keyResultId.isEmpty ? "" : goalTitle))
        }
        return changed ? await write() : true
    }

    /// Runs another write of the saved task (completing it) after the form's own changes are saved.
    public func after(_ work: () async -> TaskItem?) async {
        guard !busy else { return }
        if changed { guard await write() else { return } }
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
