import Foundation

/// A task's content fields: what details write, whether a save would write anything, and what an Undo puts back
/// (tasks/web/src/task-draft.ts; the shared cases are tasks/parity/fixtures/task-capture.json).
extension TaskItem {
    /// The content fields details write, copied from a draft.
    public static func copyContent(from draft: TaskItem, into body: inout TaskItem) {
        body.title = draft.title
        body.description = draft.description
        body.projectId = draft.projectId
        body.sectionId = draft.sectionId
        body.parentId = draft.parentId
        body.labelIds = draft.labelIds
        body.priority = draft.priority
        body.dueDate = draft.dueDate
        body.dueDatetime = draft.dueDatetime
        body.dueTimezone = draft.dueTimezone
        body.deadline = draft.deadline
        body.durationMinutes = draft.durationMinutes
        body.recurrence = draft.recurrence
        body.kind = draft.kind
        body.effort = draft.effort
        body.keyResultId = draft.keyResultId
    }

    /// Puts a draft into `projectId`. A subtask that goes to another project leaves its parent, whose project it would
    /// have to share (the web's TaskFields and TaskQuickEdit).
    public mutating func place(projectId: String, sectionId: String) {
        if projectId != self.projectId { parentId = "" }
        self.projectId = projectId
        self.sectionId = sectionId
    }

    public static func sameContent(_ a: TaskItem, _ b: TaskItem) -> Bool {
        var left = TaskItem()
        var right = TaskItem()
        copyContent(from: a, into: &left)
        copyContent(from: b, into: &right)
        return left == right
    }

    /// A body holding `before`'s values of `paths` (snake_case), for Undo.
    public static func restoreBody(from before: TaskItem, name: String, etag: String, paths: [String]) -> TaskItem {
        let object = before.wireObject().filter { paths.contains($0.key) }
        var body = (try? TaskItem(wireObject: object)) ?? TaskItem()
        body.name = name
        body.etag = etag
        return body
    }

    /// Fields that only make sense together: where a task is, and when it is due.
    private static let together = [
        ["project_id", "section_id", "parent_id"],
        ["due_date", "due_datetime", "due_timezone", "recurrence"],
    ]
    private static let planningFields = ["stage", "area", "lead_days", "planning_flags"]

    /// The paths the Undo of a details save writes back: every field the answer shows changed, with a place or a
    /// schedule as a whole (valuesToRestore). Empty when the save changed nothing.
    public static func pathsToRestore(_ before: TaskItem, _ after: TaskItem) -> [String] {
        let old = before.wireObject()
        let new = after.wireObject()
        let fields = (taskEditFields + planningFields).filter { $0 != "key_result_id" || before.kind != "step" }
        var changed = Set(fields.filter { old[$0] != new[$0] })
        for group in together where !changed.isDisjoint(with: group) { changed.formUnion(group) }
        return fields.filter(changed.contains)
    }
}
