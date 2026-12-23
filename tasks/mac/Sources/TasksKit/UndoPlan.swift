import Foundation

/// Shared batch targeting and Undo planning rules (parity fixture `tasks/parity/fixtures/undo-plan.json`,
/// exported by `contracts/task-lifecycle-v2/TaskLifecycle.lean` and matched by web `tasks/web/src/undo-plan.ts`).
public enum UndoPlan {
    public enum BatchActionKind: String, CaseIterable, Sendable {
        case complete, move, date, deadline, priority, label, duplicate, delete
    }

    public enum SingleActionKind: String, Sendable {
        case edit, complete, delete, reopen
    }

    public struct UndoCall: Equatable, Sendable {
        public var call: String
        public var paths: [String]

        public init(call: String, paths: [String] = []) {
            self.call = call
            self.paths = paths
        }
    }

    public struct BatchUndoStep: Equatable, Sendable {
        public var call: String
        public var task: String
        public var paths: [String]

        public init(call: String, task: String, paths: [String] = []) {
            self.call = call
            self.task = task
            self.paths = paths
        }
    }

    /// A missing task cannot be changed. Only Complete also skips a task already done.
    public static func eligible(_ action: BatchActionKind, completed: Bool?) -> Bool {
        guard let completed else { return false }
        return action != .complete || !completed
    }

    /// Actions that write or copy a task together with its descendants: only topmost selected ancestors are sent.
    public static func isSubtree(_ action: BatchActionKind) -> Bool {
        switch action {
        case .complete, .move, .duplicate, .delete: return true
        case .date, .deadline, .priority, .label: return false
        }
    }

    /// Actions that leave the selection active after running.
    public static func keepsSelection(_ action: BatchActionKind) -> Bool {
        switch action {
        case .deadline, .priority, .label: return true
        case .complete, .move, .date, .duplicate, .delete: return false
        }
    }

    /// The tasks by ID. A selected task that is also in the list shown is given twice: the last one counts, as in the
    /// web's Map (a dictionary of unique keys would stop the app).
    public static func byId(_ tasks: [TaskItem]) -> [String: TaskItem] {
        Dictionary(tasks.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    }

    /// Clearing a deadline also clears its start-ahead days, so restoring `deadline` brings `lead_days` back too.
    public static func restoreMaskPaths(_ paths: [String]) -> [String] {
        paths.contains("deadline") && !paths.contains("lead_days") ? paths + ["lead_days"] : paths
    }

    /// The fields restored when undoing a recurring task's completion (which moved dates instead of closing).
    public static let completionUndoPaths: [String] = restoreMaskPaths([
        "due_date", "due_datetime", "due_timezone", "deadline",
    ])

    /// Reverses a single completion: reopens a closed task, or restores dates on a recurring one.
    public static func completionUndoCall(resultCompleted: Bool) -> UndoCall {
        resultCompleted ? UndoCall(call: "reopen_task") : UndoCall(call: "update_task", paths: completionUndoPaths)
    }

    /// The Undo call for one single-task action, or nil when the action offers no Undo.
    public static func singleUndoCall(
        _ action: SingleActionKind,
        paths: [String] = [],
        resultCompleted: Bool = false
    ) -> UndoCall? {
        switch action {
        case .edit:
            return UndoCall(call: "update_task", paths: restoreMaskPaths(paths))
        case .complete:
            return completionUndoCall(resultCompleted: resultCompleted)
        case .delete:
            return UndoCall(call: "undelete_task")
        case .reopen:
            return nil
        }
    }

    /// The Undo call for one target written by a batch action.
    public static func batchUndoCall(
        _ action: BatchActionKind,
        clearDate: Bool = false,
        recurring: Bool = false
    ) -> UndoCall {
        switch action {
        case .complete:
            return completionUndoCall(resultCompleted: !recurring)
        case .delete:
            return UndoCall(call: "undelete_task")
        case .move:
            return UndoCall(call: "update_task", paths: restoreMaskPaths(["project_id", "section_id", "parent_id"]))
        case .priority:
            return UndoCall(call: "update_task", paths: restoreMaskPaths(["priority"]))
        case .deadline:
            return UndoCall(call: "update_task", paths: restoreMaskPaths(["deadline"]))
        case .duplicate:
            return UndoCall(call: "delete_task")
        case .label:
            return UndoCall(call: "update_task", paths: restoreMaskPaths(["label_ids"]))
        case .date:
            var base = ["due_date", "due_datetime", "due_timezone"]
            if clearDate { base.append("recurrence") }
            return UndoCall(call: "update_task", paths: restoreMaskPaths(base))
        }
    }

    /// Deduplicates `selectedIds` to the roots a batch writes (in selection order), mapping each written root to all
    /// selected IDs it covers. When `subtree` is false, each selected task covers only itself.
    public static func coveringRoots(
        selectedIds: [String],
        parentOf: (String) -> String?,
        subtree: Bool
    ) -> (targets: [String], covered: [String: [String]]) {
        let selected = Set(selectedIds)
        var covered: [String: [String]] = [:]
        for id in selectedIds {
            var root = id
            var parent = subtree && selectedIds.count > 1 ? parentOf(id) : nil
            var depth = 0
            while let current = parent, depth < 32 {
                if selected.contains(current) { root = current }
                parent = parentOf(current)
                depth += 1
            }
            covered[root, default: []].append(id)
        }
        let targets = selectedIds.filter { covered[$0] != nil }
        return (targets, covered)
    }

    /// Full batch targeting and newest-first Undo plan for parity testing and batch orchestration.
    public static func planBatchUndo(
        selectedIds: [String],
        parentOf: (String) -> String?,
        action: BatchActionKind,
        clearDate: Bool = false,
        stopAfter: Int? = nil,
        skipped: Set<String> = [],
        recurring: Set<String> = [],
        gone: Set<String> = [],
        completed: Set<String> = []
    ) -> (targets: [String], covered: [String: [String]], keepsSelection: Bool, undo: [BatchUndoStep]) {
        let ready = selectedIds.filter { eligible(action, completed: gone.contains($0) ? nil : completed.contains($0)) }
        let (targets, covered) = coveringRoots(selectedIds: ready, parentOf: parentOf, subtree: isSubtree(action))
        let ran = stopAfter.map { Array(targets.prefix($0)) } ?? targets
        let applied = ran.filter { !skipped.contains($0) }
        let undo = applied.reversed().map { id -> BatchUndoStep in
            let call = batchUndoCall(action, clearDate: clearDate, recurring: recurring.contains(id))
            return BatchUndoStep(call: call.call, task: id, paths: call.paths)
        }
        return (targets, covered, keepsSelection(action), undo)
    }
}
