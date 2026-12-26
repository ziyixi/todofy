import Foundation

/// The text field, placement, schedule and planning choices have the same merge boundaries as web task-merge.ts.
extension TaskForm {
    func merging(from base: Self, onto fresh: Self) -> (form: Self, conflicts: [String]) {
        var merged = fresh
        var conflicts = [String]()
        func keep<Value: Equatable>(_ label: String, _ fields: WritableKeyPath<Self, Value>...) {
            func same(_ a: Self, _ b: Self) -> Bool {
                fields.allSatisfy { a[keyPath: $0] == b[keyPath: $0] }
            }
            guard !same(self, base) else { return }
            if !same(fresh, base), !same(fresh, self) { conflicts.append(label) }
            for field in fields { merged[keyPath: field] = self[keyPath: field] }
        }
        keep("name", \.draft.title)
        keep("description", \.draft.description)
        keep("project", \.draft.projectId, \.draft.sectionId, \.draft.parentId)
        keep("labels", \.draft.labelIds)
        keep("priority", \.draft.priority)
        keep("date", \.draft.dueDate, \.draft.dueDatetime, \.draft.dueTimezone, \.draft.recurrence, \.time)
        keep("deadline", \.draft.deadline)
        keep("estimate", \.draft.durationMinutes)
        keep("kind", \.draft.kind)
        keep("effort", \.draft.effort)
        keep("goal", \.draft.keyResultId)
        // The stage and its flags travel together. Area and start-ahead are independent.
        if planning.stage != base.planning.stage || planning.flags != base.planning.flags {
            if (fresh.planning.stage != base.planning.stage || fresh.planning.flags != base.planning.flags),
               (fresh.planning.stage != planning.stage || fresh.planning.flags != planning.flags) {
                conflicts.append("planning")
            }
            merged.planning.stage = planning.stage
            for (key, _, _) in PlanningDraft.options { merged.planning[keyPath: key] = planning[keyPath: key] }
        }
        keep("area", \.planning.area)
        keep("start ahead", \.planning.leadDays)
        return (merged, conflicts)
    }
}

struct TaskEditConflict: LocalizedError {
    let parts: [String]

    var errorDescription: String? {
        if parts.isEmpty { return "The task changed while it was being saved. Review it and save again." }
        return "Another device changed this too: \(parts.joined(separator: ", ")). Save again to keep yours instead."
    }
}
