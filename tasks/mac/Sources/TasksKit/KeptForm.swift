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
    /// The same for a key result and its focus.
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
        next.milestones = laidMilestones(over: now.milestones)
        return next
    }

    /// The goal's milestones as they are now, confirmed or not, with what was done in the form over them (the web's
    /// goal-milestones.ts, parity/fixtures/kept-milestones.json). One added elsewhere stays and one removed elsewhere
    /// stays away. A new one is not added twice when a save whose answer was lost added it already.
    private func laidMilestones(over now: [TasksApi.KeyResultMilestone]) -> [TasksApi.KeyResultMilestone] {
        var laid: [TasksApi.KeyResultMilestone] = []
        var elsewhere: Set<String> = []
        for current in now {
            guard let before = start.milestones.first(where: { $0.id == current.id }) else {
                elsewhere.insert(current.title)
                laid.append(current)
                continue
            }
            guard let typed = form.milestones.first(where: { $0.id == current.id }) else { continue }
            var milestone = current
            if typed.title != before.title { milestone.title = typed.title }
            laid.append(milestone)
        }
        let new = form.milestones.filter { milestone in
            milestone.id.isEmpty && !elsewhere.contains(milestone.title.trimmingCharacters(in: .whitespacesAndNewlines))
        }
        return laid + new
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
