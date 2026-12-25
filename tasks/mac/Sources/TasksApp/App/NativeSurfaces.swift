import AppKit
import SwiftUI
import TasksKit
import UserNotifications
import WidgetKit

/// What the app shows outside its window: the Dock badge (Today's count), the menu bar's Focus day and timer, the
/// widget's snapshot and the reminders (local notifications that follow the account's reminder settings). All of it is
/// read from the same online data as the window. The one write is the timer's: a pomodoro whose time is up finishes
/// (as the web's usePomodoroFinish does), says so in a notification and starts a short break that only this Mac keeps.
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
            updateQuestion(now: Date())
        }
    }
    // feature: focus.still-going
    /// "Still going?" while the session asks (TasksKit TimerAsk), with the one time chosen for every surface. It is
    /// worked out each second and set only when it changes, so what shows it is not drawn again every second.
    private(set) var question: TimerAsk.Question?
    @ObservationIgnored private var choice: TimerAsk.Choice?
    /// The etag of the last question read out.
    @ObservationIgnored private var announced = ""
    /// The menu bar clock's second, ticking only while a timer runs. A TimelineView inside the menu bar label kept the
    /// status item re-rendering without pause, so the label reads this instead.
    var tick = Date()
    @ObservationIgnored private var ticker: Timer?
    var timerTitle = ""
    var lastError = ""
    /// The break after a finished pomodoro, kept on this Mac only: when it ends and how long it is.
    var breakEnd: Date? { didSet { updateTicker() } }
    var breakSeconds = 0
    /// The step the finished pomodoro timed, for the break's caption.
    var breakAfter = ""
    @ObservationIgnored private var finishing = PomodoroFinish()
    /// The account's reminder settings, the same ones the web's Notifications dialog edits.
    var reminders = ReminderPlan.Values()
    /// Callbacks wired by the main window to route notification taps to a task or Today.
    @ObservationIgnored var onOpenTask: ((String) -> Void)?
    @ObservationIgnored var onOpenToday: (() -> Void)?
    @ObservationIgnored private let notificationDelegate = NotificationDelegate()
    private var timedTasks: [TaskItem] = []
    private var upcomingTasks: [TaskItem] = []
    private var catalog = Catalog()
    private var refreshing = false

    /// Settings › General (SettingsView writes the same keys). `notifications` is this Mac's own switch, as a browser's
    /// subscription is on the web; what and when come from `reminders`.
    var dockBadge: Bool { UserDefaults.standard.object(forKey: "native.dockBadge") as? Bool ?? true }
    var notifications: Bool { UserDefaults.standard.object(forKey: "native.notifications") as? Bool ?? true }

    /// Installs the UNUserNotificationCenter delegate so notifications display while active and route clicks.
    func installNotificationDelegate() {
        guard !TasksServer.isDevelopment else { return }
        UNUserNotificationCenter.current().delegate = notificationDelegate
    }

    func handleNotificationTap(taskId: String) {
        if !taskId.isEmpty {
            onOpenTask?(taskId)
        } else {
            onOpenToday?()
        }
        NSApp.activate(ignoringOtherApps: true)
    }

    func syncDockBadge() {
        NSApp?.dockTile.badgeLabel = dockBadge && todayCount > 0 ? "\(todayCount)" : nil
    }

    // feature: mac.dock-badge
    func catalogChanged(_ catalog: Catalog) {
        self.catalog = catalog
        timeZone = catalog.timeZone
        todayCount = catalog.taskCounts.first { $0.view == "today" && $0.id.isEmpty }?.count ?? 0
        syncDockBadge()
    }

    func todayChanged(_ tasks: [TaskItem], catalog: Catalog) {
        self.catalog = catalog
        todayTasks = tasks.filter { !$0.completed }
        todayCount = todayTasks.count
        syncDockBadge()
        publish()
    }

    func taskCompleted(_ id: String) {
        let removed = todayTasks.contains { $0.id == id }
        todayTasks.removeAll { $0.id == id }
        timedTasks.removeAll { $0.id == id }
        upcomingTasks.removeAll { $0.id == id }
        if removed { todayCount = max(0, todayCount - 1) }
        syncDockBadge()
        publish()
    }

    func taskReopened(_ task: TaskItem) {
        let today = TaskDates.today(catalog.timeZone)
        let due = TaskDates.due(task)
        if !task.completed, task.kind != "step", !due.isEmpty, due <= today {
            if let index = todayTasks.firstIndex(where: { $0.id == task.id }) {
                todayTasks[index] = task
            } else {
                todayTasks.append(task)
                todayCount = max(todayCount + 1, todayTasks.count)
            }
        }
        if !task.completed, !task.dueDatetime.isEmpty {
            if let index = timedTasks.firstIndex(where: { $0.id == task.id }) {
                timedTasks[index] = task
            } else {
                timedTasks.append(task)
            }
        }
        syncDockBadge()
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
            todayCount = todayTasks.count
            syncDockBadge()
            await refreshReminders()
            await refreshTimer()
            // Today's Focus queue, read into the same model the Focus page shows, so both always agree.
            await PlanningModel.shared.loadDay(TaskDates.today(catalog.timeZone))
            lastError = ""
            publish()
        } catch {
            lastError = describeError(error)
        }
    }

    // feature: reminders.settings
    /// The reminder settings, open timed tasks/steps (`view = "reminders"`), and upcoming tasks for tomorrow's summary.
    func refreshReminders() async {
        let api = TasksConnection.shared
        if let settings = try? await api.getReminderSettings(.with { $0.name = "reminderSettings" }) {
            reminders = ReminderPlan.Values(settings)
        }
        timedTasks = []
        if reminders.timed,
           let page = try? await api.listTasks(.with {
               $0.view = "reminders"
               $0.orderBy = "due_date"
               $0.pageSize = 100
           }) {
            timedTasks = page.tasks
        }
        upcomingTasks = []
        if reminders.dailySummary,
           let page = try? await api.listTasks(.with { $0.view = "upcoming"; $0.pageSize = 100 }) {
            upcomingTasks = page.tasks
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
        // Focus shows the same session, also one that a phone or the web started, and asks about it too.
        PlanningModel.shared.timer = timer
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
        let running = timer?.state == .running || breakEnd != nil
        if running, ticker == nil {
            ticker = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
                Task { @MainActor in NativeSurfaces.shared.second() }
            }
        } else if !running {
            ticker?.invalidate()
            ticker = nil
        }
    }

    /// Each second while a session runs or a break counts down.
    private func second() {
        tick = Date()
        updateQuestion(now: tick)
        if let end = breakEnd, tick >= end { endBreak(notify: true) }
        if let timer, timer.state == .running, let target = timer.targetSeconds, target > 0, elapsed(now: tick) >= target {
            Task { await finishPomodoro(timer) }
        }
    }

    // feature: focus.still-going
    /// What `timer` asks at `now`, with the time chosen for it. The counted seconds alone decide, so the question also
    /// shows once the Mac wakes, without a read.
    func stillGoing(_ timer: TasksApi.FocusTimer, now: Date) -> TimerAsk.Question? {
        let planning = PlanningModel.shared
        let zone = timeZone.isEmpty ? planning.plan.timeZone : timeZone
        return TimerAsk.question(
            timer, counted: timer.counted(now: now), choice: choice,
            today: planning.today.isEmpty ? TaskDates.today(zone, now: now) : planning.today, timeZone: zone)
    }

    /// The owner chose how long the session was, `minutes` or TimerAsk.all.
    func choose(_ minutes: Int) {
        guard let question else { return }
        choice = TimerAsk.Choice(etag: question.etag, minutes: minutes)
        updateQuestion(now: Date())
    }

    private func updateQuestion(now: Date) {
        let next = timer.flatMap { stillGoing($0, now: now) }
        guard next != question else { return }
        question = next
        // Read out once, as it appears. The away question goes first; its answer changes the etag, and this one is read
        // out then.
        guard let next, next.etag != announced, IdleWatcher.shared.question == nil else { return }
        announced = next.etag
        NSAccessibility.post(element: NSApplication.shared, notification: .announcementRequested, userInfo: [
            .announcement: next.words, .priority: NSAccessibilityPriorityLevel.medium.rawValue,
        ])
    }

    // feature: mac.menu-bar
    /// Ends a pomodoro whose time is up, once per session (the web may finish it first: then the timer is read
    /// again), tells the owner, and starts a break of a fifth of its length. A request that failed is sent again a
    /// little later while the session still runs (PomodoroFinish).
    private func finishPomodoro(_ current: TasksApi.FocusTimer) async {
        let key = "\(current.etag):\(current.taskId)"
        guard let requestId = finishing.next(key, now: Date()) else { return }
        let planning = PlanningModel.shared
        let title = planning.byId[current.taskId]?.title ?? planning.focusTasks[current.taskId]?.title ?? timerTitle
        do {
            let result = try await TasksConnection.shared.commandFocusTimer(.with {
                $0.name = "focusTimer"
                $0.requestId = requestId
                $0.etag = current.etag
                $0.action = .finish
                $0.taskId = current.taskId
            })
            planning.adopt(result)
            if let value = result.timer { timer = value }
            let length = current.targetSeconds ?? 25 * 60
            startBreak(seconds: max(60, length / 5), after: title)
            notify(id: "focus-done", title: "\(TaskDates.minutes(length / 60)) of focus done",
                   body: title.isEmpty ? "Take a short break." : "\(title) · take a short break.")
        } catch {
            await refreshTimer()
            planning.timer = timer ?? planning.timer
            finishing.failed(key, now: Date())
        }
    }

    func startBreak(seconds: Int, after title: String) {
        breakSeconds = seconds
        breakAfter = title
        breakEnd = Date().addingTimeInterval(TimeInterval(seconds))
    }

    /// Ends the break early (Skip) or when its time is up, with a notice naming the next step.
    func endBreak(notify finished: Bool = false) {
        guard breakEnd != nil else { return }
        breakEnd = nil
        guard finished else { return }
        let planning = PlanningModel.shared
        let next = planning.day(planning.today)?.taskIds.first.map { planning.title($0) } ?? ""
        notify(id: "focus-break", title: "Break is over", body: next.isEmpty ? "Ready for the next step." : "Next: \(next)")
    }

    /// Seconds left of the break.
    func breakLeft(now: Date = Date()) -> Int {
        guard let breakEnd else { return 0 }
        return max(0, Int(breakEnd.timeIntervalSince(now).rounded(.up)))
    }

    private func notify(id: String, title: String, body: String) {
        guard notifications, !TasksServer.isDevelopment else { return }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.sound = .default
        Task {
            try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
        }
    }

    /// Seconds on the running or paused timer now (planning-ui elapsed()).
    func elapsed(now: Date = Date()) -> Int {
        timer?.counted(now: now) ?? 0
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
    /// task or step the lead before its time, and the next morning summary (today if ahead, else tomorrow). They are
    /// rebuilt on every refresh, so the summary always counts the open list as it is now.
    func scheduleNotifications() {
        guard !TasksServer.isDevelopment else { return }
        let center = UNUserNotificationCenter.current()
        let now = Date()
        let zone = catalog.timeZone
        var alerts = notifications ? ReminderPlan.timed(timedTasks + todayTasks, values: reminders, zone: zone, now: now) : []
        // The system keeps at most 64 pending requests per app.
        alerts = Array(alerts.prefix(60))
        if notifications, reminders.dailySummary {
            let at = ReminderPlan.nextSummary(hour: reminders.summaryHour, zone: zone, now: now)
            let summaryDay = TaskDates.format(at, zone)
            if let summary = ReminderPlan.summary(todayTasks + upcomingTasks, today: summaryDay) {
                alerts.append(.init(id: "summary-\(summaryDay)", title: summary.title, body: summary.body, at: at, task: ""))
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

private final class NotificationDelegate: NSObject, UNUserNotificationCenterDelegate {
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let taskId = response.notification.request.content.userInfo["task"] as? String ?? ""
        await MainActor.run {
            NativeSurfaces.shared.handleNotificationTap(taskId: taskId)
        }
    }
}
