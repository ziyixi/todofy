import AppIntents
import AppKit
import TasksKit

// feature: mac.shortcuts
// Shortcuts, Spotlight and Siri actions. They call the same API as the app (TasksConnection) with the stored
// credential, so they work while the app is closed; a title is never parsed for dates or projects.

struct AddTaskIntent: AppIntent {
    static let title: LocalizedStringResource = "Add Task"
    static let description = IntentDescription("Adds a task to the Inbox, optionally due today.")

    @Parameter(title: "Title")
    var taskTitle: String

    @Parameter(title: "Due today", default: false)
    var dueToday: Bool

    static var parameterSummary: some ParameterSummary {
        Summary("Add \(\.$taskTitle) to Tasks") {
            \.$dueToday
        }
    }

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let title = taskTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { throw IntentFailure("The title is empty.") }
        let api = TasksConnection.shared
        var body = TaskItem()
        body.title = String(title.prefix(500))
        body.priority = 4
        if dueToday {
            let catalog = try await IntentFailure.wrap { try await api.getCatalog(.with { $0.name = "catalog" }) }
            body.dueDate = TaskDates.today(catalog.timeZone)
        }
        let requestId = TasksConnection.requestId()
        _ = try await IntentFailure.wrap {
            try await api.createTask(.with {
                $0.requestId = requestId
                $0.taskId = requestId
                $0.task = body
            })
        }
        Task { @MainActor in await NativeSurfaces.shared.refreshToday() }
        return .result(dialog: dueToday ? "Added to Today." : "Added to Inbox.")
    }
}

struct TodayTasksIntent: AppIntent {
    static let title: LocalizedStringResource = "Get Today's Tasks"
    static let description = IntentDescription("Returns the titles of the open tasks due today or overdue.")

    func perform() async throws -> some IntentResult & ReturnsValue<[String]> & ProvidesDialog {
        let page = try await IntentFailure.wrap {
            try await TasksConnection.shared.listTasks(.with { $0.view = "today"; $0.pageSize = 100 })
        }
        let titles = page.tasks.filter { !$0.completed }.map(\.title)
        let dialog: IntentDialog = titles.isEmpty
            ? "Nothing left today."
            : "\(titles.count) \(titles.count == 1 ? "task" : "tasks") today: \(titles.prefix(5).joined(separator: ", "))"
        return .result(value: titles, dialog: dialog)
    }
}

enum TasksView: String, AppEnum {
    case inbox, today, upcoming, plan, focus, mail, goals

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "View"
    static let caseDisplayRepresentations: [TasksView: DisplayRepresentation] = [
        .inbox: "Inbox", .today: "Today", .upcoming: "Upcoming", .plan: "Plan", .focus: "Focus", .mail: "Mail",
        .goals: "Goals",
    ]
}

struct OpenViewIntent: AppIntent {
    static let title: LocalizedStringResource = "Open in Tasks"
    static let description = IntentDescription("Opens Tasks on a view.")
    static let openAppWhenRun = true

    @Parameter(title: "View", default: .today)
    var view: TasksView

    @MainActor
    func perform() async throws -> some IntentResult {
        if let url = URL(string: "ziyixi-tasks://\(view.rawValue)") { NSWorkspace.shared.open(url) }
        return .result()
    }
}

struct TasksShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: AddTaskIntent(), phrases: ["Add a task in \(.applicationName)", "New \(.applicationName) task"],
            shortTitle: "Add Task", systemImageName: "plus.circle")
        AppShortcut(
            intent: TodayTasksIntent(), phrases: ["What's due today in \(.applicationName)"],
            shortTitle: "Today's Tasks", systemImageName: "star")
        AppShortcut(
            intent: OpenViewIntent(), phrases: ["Open \(.applicationName)"],
            shortTitle: "Open View", systemImageName: "sidebar.left")
    }
}

/// An intent's failure in the words the app shows for the same error (describeError).
struct IntentFailure: Error, CustomLocalizedStringResourceConvertible {
    let message: String
    init(_ message: String) { self.message = message }

    var localizedStringResource: LocalizedStringResource { "\(message)" }

    static func wrap<T>(_ body: () async throws -> T) async throws -> T {
        do { return try await body() } catch { throw IntentFailure(describeError(error)) }
    }
}
