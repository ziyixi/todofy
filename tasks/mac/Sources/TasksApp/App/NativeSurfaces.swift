import AppKit
import SwiftUI
import TasksKit
import UserNotifications
import WidgetKit

/// What the app shows outside its window: the Dock badge (Today's count), the menu bar's Today list and timer, the
/// widget's snapshot and the reminders (local notifications that follow the account's reminder settings). All of it is
/// read from the same online data as the window; nothing here writes tasks.
@MainActor @Observable
final class NativeSurfaces {
    static let shared = NativeSurfaces()

    var todayTasks: [TaskItem] = []
    var todayCount = 0
    var timeZone = ""
    var timer: TasksApi.FocusTimer? {
        // Pause when away follows every confirmed change of the timer.
        didSet {
            IdleWatcher.shared.timerChanged(timer)
            updateTicker()
        }
    }
    /// The menu bar clock's second, ticking only while a timer runs. A TimelineView inside the menu bar label kept the
    /// status item re-rendering without pause, so the label reads this instead.
    var tick = Date()
    @ObservationIgnored private var ticker: Timer?
    var timerTitle = ""
    var lastError = ""
    /// The account's reminder settings, the same ones the web's Notifications dialog edits.
    var reminders = ReminderPlan.Values()
    private var soon: [TaskItem] = []
    private var catalog = Catalog()
    private var refreshing = false

    /// Settings › General (SettingsView writes the same keys). `notifications` is this Mac's own switch, as a browser's
    /// subscription is on the web; what and when come from `reminders`.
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
            await refreshReminders()
            await refreshTimer()
            lastError = ""
            publish()
        } catch {
            lastError = describeError(error)
        }
    }

    // feature: reminders.settings
    /// The reminder settings, and with a lead the upcoming tasks whose reminder falls before tomorrow's Today.
    func refreshReminders() async {
        let api = TasksConnection.shared
        if let settings = try? await api.getReminderSettings(.with { $0.name = "reminderSettings" }) {
            reminders = ReminderPlan.Values(settings)
        }
        soon = []
        if reminders.timed, reminders.leadMinutes > 0,
           let page = try? await api.listTasks(.with { $0.view = "upcoming"; $0.pageSize = 100 }) {
            soon = page.tasks
        }
    }

    /// Saves changed reminder settings for the whole account (every device follows them) and reschedules this Mac's.
    func saveReminders(_ values: ReminderPlan.Values) async throws {
        var mask: [String] = []
        if values.timed != reminders.timed { mask.append("timed") }
        if values.leadMinutes != reminders.leadMinutes { mask.append("timed_lead_minutes") }
        if values.dailySummary != reminders.dailySummary { mask.append("daily_summary") }
        if values.summaryHour != reminders.summaryHour { mask.append("summary_hour") }
        guard !mask.isEmpty else { return }
        let saved = try await TasksConnection.shared.updateReminderSettings(.with {
            $0.reminderSettings = .with {
                $0.name = "reminderSettings"
                $0.timed = values.timed
                $0.timedLeadMinutes = values.leadMinutes
                $0.dailySummary = values.dailySummary
                $0.summaryHour = values.summaryHour
            }
            $0.updateMask = mask
        })
        reminders = ReminderPlan.Values(saved)
        await refreshReminders()
        scheduleNotifications()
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

    private func updateTicker() {
        let running = timer?.state == .running
        if running, ticker == nil {
            ticker = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
                Task { @MainActor in NativeSurfaces.shared.tick = Date() }
            }
        } else if !running {
            ticker?.invalidate()
            ticker = nil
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
        if !TasksServer.isDevelopment, (try? snapshot.save()) != nil { WidgetCenter.shared.reloadAllTimelines() }
        scheduleNotifications()
    }

    // feature: mac.notifications
    /// This Mac's reminders as local notifications (the system shows them even when the app is hidden): one per timed
    /// task the lead before its time, and today's summary at the summary hour. They are rebuilt on every refresh, so the
    /// summary always counts the Today list as it is now.
    func scheduleNotifications() {
        guard !TasksServer.isDevelopment else { return }
        let center = UNUserNotificationCenter.current()
        let now = Date()
        let zone = catalog.timeZone
        let today = TaskDates.today(zone, now: now)
        var alerts = notifications ? ReminderPlan.timed(todayTasks + soon, values: reminders, zone: zone, now: now) : []
        // The system keeps at most 64 pending requests per app.
        alerts = Array(alerts.prefix(60))
        if notifications, reminders.dailySummary, let summary = ReminderPlan.summary(todayTasks, today: today) {
            let at = ReminderPlan.nextSummary(hour: reminders.summaryHour, zone: zone, now: now)
            if TaskDates.format(at, zone) == today {
                alerts.append(.init(id: "summary-\(today)", title: summary.title, body: summary.body, at: at, task: ""))
            }
        }
        Task {
            let settings = await center.notificationSettings()
            if !alerts.isEmpty, settings.authorizationStatus == .notDetermined {
                _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            }
            let ours = await center.pendingNotificationRequests().map(\.identifier)
                .filter { $0.hasPrefix("due-") || $0.hasPrefix("summary-") }
            center.removePendingNotificationRequests(withIdentifiers: ours)
            for alert in alerts {
                let content = UNMutableNotificationContent()
                content.title = alert.title
                content.body = alert.body
                content.sound = .default
                if !alert.task.isEmpty { content.userInfo = ["task": alert.task] }
                let parts = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: alert.at)
                let trigger = UNCalendarNotificationTrigger(dateMatching: parts, repeats: false)
                try? await center.add(UNNotificationRequest(identifier: alert.id, content: content, trigger: trigger))
            }
        }
    }
}
