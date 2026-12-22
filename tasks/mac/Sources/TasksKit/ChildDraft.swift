import Foundation

/// What a new child's line holds: a subtask ("task") or a step, whose estimate it is (the web's ChildForm).
public struct ChildForm: Equatable, Sendable {
    public var title: String
    public var kind: String
    public var minutes: Int

    public init(title: String, kind: String, minutes: Int) {
        self.title = title
        self.kind = kind
        self.minutes = minutes
    }

    /// Its values in the task that is written.
    public func apply(to task: inout TaskItem) {
        task.title = title
        task.kind = kind
        task.durationMinutes = kind == "step" ? minutes : 0
    }
}

// feature: task.children
/// The line in task details that adds a subtask or step (the web's useChildDraft). TaskEditing holds it, so that saving
/// or leaving with a name typed there adds the child first.
public struct ChildDraft: Equatable, Sendable {
    /// The kind whose line is open.
    public private(set) var adding: String?
    public var title = ""
    public var minutes = 30

    public init() {}

    /// Opens the line for `kind`; what is typed in it stays.
    public mutating func open(_ kind: String) { adding = kind }

    /// Gives up the line and what is typed in it.
    public mutating func close() {
        adding = nil
        title = ""
    }

    /// The child to add: nothing while the line is closed or empty.
    public var form: ChildForm? {
        let name = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let adding, !name.isEmpty else { return nil }
        return ChildForm(title: name, kind: adding, minutes: minutes)
    }
}
