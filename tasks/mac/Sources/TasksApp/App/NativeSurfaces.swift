import AppKit
import SwiftUI
import TasksKit
import UserNotifications
import WidgetKit

/// What the app shows outside its window: the Dock badge (Today's count), the menu bar's Today list and timer, the
/// widget's snapshot and due-time notifications. All of it is read from the same online data as the window; nothing
/// here writes tasks.
@MainActor @Observable
final class NativeSurfaces {
    static let shared = NativeSurfaces()

    var todayTasks: [TaskItem] = []
    var todayCount = 0
    var timeZone = ""
    var timer: TasksApi.FocusTimer? {
        // Pause when away follows every confirmed change of the timer.
        didSet { IdleWatcher.shared.timerChanged(timer) }
    }
    var timerTitle = ""
    var lastError = ""
    private var catalog = Catalog()
    private var refreshing = false

    /// Settings › General (SettingsView writes the same keys).
    var dockBadge: Bool { UserDefaults.standard.object(forKey: "native.dockBadge") as? Bool ?? true }
    var notifications: Bool { UserDefaults.standard.object(forKey: "native.notifications") as? Bool ?? true }

    // feature: mac.dock-badge
    func catalogChanged(_ catalog: Catalog) {
        self.catalog = catalog
        timeZone = catalog.timeZone
        todayCount = catalog.taskCounts.first { $0.view == "today" && $0.id.isEmpty }?.count ?? 0
        NSApp?.dockTile.badgeLabel = dockBadge && todayCount > 0 ? "\(todayCount)" : nil
    }

    func todayChanged(_ tasks: [TaskItem], catalog: Catalog) {
        self.catalog = catalog
        todayTasks = tasks.filter { !$0.completed }
        publish()
    }

    func taskCompleted(_ id: String) {
        todayTasks.removeAll { $0.id == id }
        todayCount = max(0, todayCount - 1)
        NSApp?.dockTile.badgeLabel = dockBadge && todayCount > 0 ? "\(todayCount)" : nil
        publish()
    }

    /// Reads Today and the Focus timer again: on launch, every few minutes, after writes and when the menu opens.
    func refreshToday() async {
        guard !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        let api = TasksConnection.shared
        do {
            if catalog.timeZone.isEmpty {
                catalogChanged(try await api.getCatalog(.with { $0.name = "catalog"; $0.includeTaskCounts = true }))
            }
            let page = try await api.listTasks(.with { $0.view = "today"; $0.pageSize = 100 })
            todayTasks = page.tasks.filter { !$0.completed }
            await refreshTimer()
            lastError = ""
            publish()
        } catch {
            lastError = describeError(error)
        }
    }

    // feature: focus.timer
    func refreshTimer() async {
        guard let timer = try? await TasksConnection.shared.getFocusTimer(.with { $0.name = "focusTimer" }) else { return }
        self.timer = timer
        if !timer.taskId.isEmpty, timer.state == .running || timer.state == .paused {
            if let task = todayTasks.first(where: { $0.id == timer.taskId }) {
                timerTitle = task.title
            } else if let task = try? await TasksConnection.shared.getTask(.with { $0.name = "tasks/\(timer.taskId)" }) {
                timerTitle = task.title
            }
        } else {
            timerTitle = ""
        }
    }

    /// Seconds on the running or paused timer now (planning-ui elapsed()).
    func elapsed(now: Date = Date()) -> Int {
        guard let timer, timer.state == .running || timer.state == .paused else { return 0 }
        var seconds = timer.savedSeconds
        if timer.state == .running, let start = timer.segmentStartTime {
            seconds += max(0, Int(now.timeIntervalSince(start)))
        }
        let cap = timer.targetSeconds ?? 4 * 60 * 60
        return min(seconds, cap)
    }

    private func publish() {
        let today = TaskDates.today(catalog.timeZone)
        let rows = todayTasks.prefix(12).map { task -> WidgetSnapshot.Row in
            let due = TaskDates.due(task)
            let zone = task.dueTimezone.isEmpty ? catalog.timeZone : task.dueTimezone
            return WidgetSnapshot.Row(
                id: task.id, title: task.title, priority: task.priority, overdue: !due.isEmpty && due < today,
                time: task.dueDatetime.isEmpty ? "" : TaskDates.clock(task.dueDatetime, zone),
                project: catalog.projects.first { $0.id == task.projectId }?.title ?? "Inbox"
            )
        }
        // feature: mac.widget
        let snapshot = WidgetSnapshot(updated: Date(), today: today, count: todayTasks.count, rows: Array(rows))
        if (try? snapshot.save()) != nil { WidgetCenter.shared.reloadAllTimelines() }
        scheduleNotifications()
    }

    // feature: mac.notifications
    /// One local notification at each timed task's due time today (the system shows it even when the app is hidden).
    private func scheduleNotifications() {
        guard notifications else { return }
        let center = UNUserNotificationCenter.current()
        let timed = todayTasks.compactMap { task -> (TaskItem, Date)? in
            guard let date = TaskDates.parseInstant(task.dueDatetime), date > Date() else { return nil }
            return (task, date)
        }
        let zone = catalog.timeZone
        Task {
            let settings = await center.notificationSettings()
            if settings.authorizationStatus == .notDetermined {
                _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            }
            let pending = await center.pendingNotificationRequests().map(\.identifier).filter { $0.hasPrefix("due-") }
            center.removePendingNotificationRequests(withIdentifiers: pending)
            for (task, date) in timed {
                let content = UNMutableNotificationContent()
                content.title = task.title
                content.body = "Due \(TaskDates.clock(task.dueDatetime, task.dueTimezone.isEmpty ? zone : task.dueTimezone))"
                content.sound = .default
                content.userInfo = ["task": task.id]
                let parts = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: date)
                let trigger = UNCalendarNotificationTrigger(dateMatching: parts, repeats: false)
                try? await center.add(UNNotificationRequest(identifier: "due-\(task.id)", content: content, trigger: trigger))
            }
        }
    }
}
