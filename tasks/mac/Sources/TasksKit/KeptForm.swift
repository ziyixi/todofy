import Foundation

/// A Goals form that is not saved, kept in memory (never on disk) until Save or Cancel, whatever closed its dialog (the
/// web's useGoalForm.ts).
public struct KeptForm<Form: Equatable & Sendable, Saved: Equatable & Sendable>: Equatable, Sendable {
    /// What the form showed before anything was changed.
    public let start: Form
    public let form: Form
    /// The save whose answer was lost: it may be done, so the next save starts from it.
    public let lost: WriteAttempt<Form, Saved>?

    public init(start: Form, form: Form, lost: WriteAttempt<Form, Saved>? = nil) {
        self.start = start
        self.form = form
        self.lost = lost
    }

    /// Whether closing the dialog would lose something.
    public var worthKeeping: Bool { form != start || lost != nil }

    /// Puts the field on `now` when it was changed.
    private func lay<Value: Equatable>(_ field: WritableKeyPath<Form, Value>, on now: inout Form) {
        if form[keyPath: field] != start[keyPath: field] { now[keyPath: field] = form[keyPath: field] }
    }
}

extension KeptForm where Form == TasksApi.Objective {
    /// The form as it opens again: what was changed, over the objective as it is now.
    public func over(_ now: Form) -> Form {
        var next = now
        lay(\.title, on: &next)
        lay(\.description, on: &next)
        lay(\.sourceUrl, on: &next)
        lay(\.archived, on: &next)
        return next
    }
}

extension KeptForm where Form == TasksApi.KeyResult {
    /// The same for a key result and its focus. The page confirms milestones, not this form: one confirmed since it was
    /// typed in stays confirmed.
    public func over(_ now: Form) -> Form {
        var next = now
        lay(\.title, on: &next)
        lay(\.objectiveId, on: &next)
        lay(\.kind, on: &next)
        lay(\.floorText, on: &next)
        lay(\.targetText, on: &next)
        lay(\.notes, on: &next)
        lay(\.sourceUrl, on: &next)
        lay(\.archived, on: &next)
        lay(\.focusStartMonth, on: &next)
        lay(\.focusEndMonth, on: &next)
        lay(\.focusText, on: &next)
        lay(\.milestones, on: &next)
        next.milestones = next.milestones.map { typed in
            let current = now.milestones.first { $0.id == typed.id }
            var milestone = typed
            milestone.completed = current?.completed ?? false
            milestone.completeTime = current?.completeTime
            return milestone
        }
        return next
    }
}

/// What a progress note's form holds.
public struct GoalNoteForm: Equatable, Sendable {
    public var note: String
    public var evidenceUrl: String

    public init(note: String, evidenceUrl: String) {
        self.note = note
        self.evidenceUrl = evidenceUrl
    }
}

extension KeptForm where Form == GoalNoteForm {
    /// The same for a progress note.
    public func over(_ now: Form) -> Form {
        var next = now
        lay(\.note, on: &next)
        lay(\.evidenceUrl, on: &next)
        return next
    }
}
