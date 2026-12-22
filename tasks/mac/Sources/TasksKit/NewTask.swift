import Foundation

/// What a new task starts with, and what stays of one that was closed before it was added (web useTaskOpening.ts and
/// task-draft.ts; the shared cases are tasks/parity/fixtures/task-capture.json).
public enum NewTask {
    /// What Add task fills in from the page it is on: its project, its label, today on Today, and on Upcoming the
    /// first day shown (today, when that day is over).
    public static func pageDefaults(page: String, id: String, upcomingDate: String, today: String) -> TaskItem {
        var defaults = TaskItem()
        switch page {
        case "project": defaults.projectId = id
        case "label": defaults.labelIds = [id]
        case "today": defaults.dueDate = today
        case "upcoming": defaults.dueDate = max(upcomingDate, today)
        default: break
        }
        return defaults
    }

    /// Where a new task went, for its notice: "Added to Work", or "Added to Work › Drafts" in a section.
    public static func addedNotice(_ task: TaskItem, projects: [TasksApi.Project], sections: [TasksApi.Section]) -> String {
        let project = projects.first { $0.id == task.projectId } ?? projects.first { $0.inbox }
        let section = sections.first { $0.id == task.sectionId }
        let place = [project?.title ?? "", section?.title ?? ""].filter { !$0.isEmpty }
        return "Added to \(place.isEmpty ? "Inbox" : place.joined(separator: " › "))"
    }
}

/// A new task that was closed before it was added, kept in memory (never on disk) for the next Add task.
public struct KeptDraft: Equatable, Sendable {
    public var form: TaskForm
    /// The title of the draft's goal, for the goal picker.
    public var goalTitle: String
    /// The add whose answer was lost: the task may be there already, so the next add starts from it.
    public var lost: WriteAttempt<TaskForm, TaskItem>?

    public init(form: TaskForm, goalTitle: String = "", lost: WriteAttempt<TaskForm, TaskItem>? = nil) {
        self.form = form
        self.goalTitle = goalTitle
        self.lost = lost
    }

    /// Whether closing it would lose something typed. A date or project alone comes from the page.
    public var worthKeeping: Bool {
        ![form.draft.title, form.draft.description].allSatisfy {
            $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }
}
