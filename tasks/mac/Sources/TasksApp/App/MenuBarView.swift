import SwiftUI
import TasksKit

/// The menu bar item: Today's count (with a warning mark while something is overdue), or the running timer's clock.
struct MenuBarLabel: View {
    @Environment(NativeSurfaces.self) private var surfaces

    var body: some View {
        if let timer = surfaces.timer, timer.state == .running {
            Label(Clock.duration(surfaces.elapsed(now: surfaces.tick)), systemImage: "timer")
                .monospacedDigit()
        } else {
            let today = TaskDates.today(surfaces.timeZone)
            let overdue = surfaces.todayTasks.contains { let due = TaskDates.due($0); return !due.isEmpty && due < today }
            Label(surfaces.todayCount > 0 ? "\(surfaces.todayCount)" : "",
                  systemImage: overdue ? "exclamationmark.circle" : "checklist")
        }
    }
}

// feature: mac.menu-bar
/// The menu bar window: Today at a glance (count, overdue), a quick add to Today or a project (the title only; never
/// parsed), the Focus timer while one runs, Today's open tasks in Overdue and Today groups with Complete, and on
/// hover Start focus and Move to tomorrow. Open Tasks, Settings and Quit sit in the header.
struct MenuBarView: View {
    @Environment(AppModel.self) private var model
    @Environment(NativeSurfaces.self) private var surfaces
    @Environment(\.openWindow) private var openWindow
    @State private var title = ""
    @State private var today = true
    @State private var projectId = ""
    @State private var priority = 4
    @State private var adding = false
    @State private var message = ""
    @State private var idle = IdleWatcher.shared
    @State private var gearAnchor = KitAnchorBox()
    @State private var projectAnchor = KitAnchorBox()
    @State private var priorityAnchor = KitAnchorBox()
    @Environment(\.openSettings) private var openSettings

    private var todayDate: String { TaskDates.today(surfaces.timeZone) }
    private var overdue: [TaskItem] {
        surfaces.todayTasks.filter { let due = TaskDates.due($0); return !due.isEmpty && due < todayDate }
    }
    private var dueToday: [TaskItem] {
        surfaces.todayTasks.filter { let due = TaskDates.due($0); return due.isEmpty || due >= todayDate }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            quickAdd.padding(.horizontal, 12).padding(.top, 12)
            if let timer = surfaces.timer, timer.state == .running || timer.state == .paused {
                focusCard(timer).padding(.horizontal, 12).padding(.top, 10)
            }
            ScrollView {
                list.padding(.horizontal, 6).padding(.vertical, 4)
            }
            .frame(maxHeight: 380)
            .fixedSize(horizontal: false, vertical: true)
            footer
        }
        .frame(width: 384)
        .background(Palette.surface)
        .overlay { OverlayLayer() }
        .task {
            await surfaces.refreshToday()
            if model.catalog.projects.isEmpty { _ = await model.loadCatalog() }
        }
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 2) {
            VStack(alignment: .leading, spacing: 1) {
                Text("Today").font(.system(size: 16, weight: .bold)).foregroundStyle(Palette.fg)
                Text(summary).font(.system(size: 12)).foregroundStyle(Palette.subtle).lineLimit(1)
            }
            Spacer()
            Button { show() } label: {
                Image(systemName: "macwindow").frame(width: 28, height: 28).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(Palette.muted)
            .help("Open Tasks")
            Button { openGear() } label: { Image(systemName: "gearshape") }
                .buttonStyle(.kitIcon(on: Overlays.shared.isShowing("menu-bar-gear")))
                .kitAnchor(gearAnchor)
                .help("Settings")
                .accessibilityLabel("Settings and more")
        }
        .padding(.leading, 16)
        .padding(.trailing, 10)
        .padding(.top, 14)
    }

    private var summary: String {
        let date = TaskDates.longDate(todayDate)
        let open = surfaces.todayTasks.count
        if open == 0 { return surfaces.lastError.isEmpty ? "\(date) · all clear" : date }
        let left = open == 1 ? "1 left" : "\(open) left"
        return overdue.isEmpty ? "\(date) · \(left)" : "\(date) · \(left), \(overdue.count) overdue"
    }

    private func openGear() {
        let overlays = Overlays.shared
        let surfaces = surfaces
        let openSettings = openSettings
        overlays.show("menu-bar-gear", at: overlays.rect(of: gearAnchor.view)) {
            KitMenuPanel(width: 200) {
                KitMenuRow(title: "Settings…", icon: "gearshape") {
                    overlays.close()
                    NSApp.activate(ignoringOtherApps: true)
                    openSettings()
                }
                KitMenuRow(title: "Refresh", icon: "arrow.clockwise") {
                    overlays.close()
                    Task { await surfaces.refreshToday() }
                }
                KitMenuDivider()
                KitMenuRow(title: "Quit Tasks", icon: "power") { NSApp.terminate(nil) }
            }
        }
    }

    /// A chip's choices in a glass list under the chip.
    private func pick<Value: Hashable>(_ key: String, anchor: KitAnchorBox, selection: Binding<Value>, options: [KitOption<Value>]) {
        let overlays = Overlays.shared
        overlays.show(key, at: overlays.rect(of: anchor.view)) {
            KitOptionList(options: options, selected: selection.wrappedValue, width: 230) { value in
                selection.wrappedValue = value
                overlays.close()
            }
        }
    }

    // MARK: Quick add

    // feature: mac.quick-add
    private var quickAdd: some View {
        let projects = model.catalog.projects.filter { !$0.inbox && !$0.archived }
        let project = projects.first { $0.id == projectId }
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Image(systemName: "plus").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.accent)
                KitTextField(prompt: "Add a task", text: $title, font: .system(size: 13.5), bare: true, onSubmit: add)
            }
            HStack(spacing: 6) {
                Button { today.toggle() } label: {
                    MenuChip(title: today ? "Today" : "No date", icon: "calendar", selected: today)
                }
                .buttonStyle(.plain)
                .help(today ? "Scheduled for today" : "No date")
                Button {
                    pick("menu-bar-project", anchor: projectAnchor, selection: $projectId,
                         options: [KitOption(value: "", title: "Inbox", icon: "tray")]
                             + projects.map { KitOption(value: $0.id, title: $0.title, swatch: $0.color) })
                } label: {
                    MenuChip(title: project?.title ?? "Inbox", dot: project?.color.isEmpty == false ? project!.color : "#a1a697")
                }
                .buttonStyle(.plain)
                .kitAnchor(projectAnchor)
                .fixedSize()
                .help("Project")
                Button {
                    pick("menu-bar-priority", anchor: priorityAnchor, selection: $priority, options: (1...4).map { value in
                        KitOption(value: value, title: "Priority \(value)", icon: value < 4 ? "flag.fill" : "flag", iconColor: Theme.priority(value))
                    })
                } label: {
                    MenuChip(title: "P\(priority)", icon: "flag", tint: priority < 4 ? Theme.priority(priority) : nil)
                }
                .buttonStyle(.plain)
                .kitAnchor(priorityAnchor)
                .fixedSize()
                .help("Priority")
                Spacer()
                Button("Add", action: add)
                    .buttonStyle(.kit(.primary, small: true))
                    .disabled(adding || title.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            if !message.isEmpty { Text(message).font(.system(size: 11.5)).foregroundStyle(Palette.subtle) }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(RoundedRectangle(cornerRadius: 10).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.border))
    }

    // MARK: Focus

    // feature: focus.mini-timer
    private func focusCard(_ timer: TasksApi.FocusTimer) -> some View {
        let running = timer.state == .running
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                TimelineView(.periodic(from: Clock.tickStart, by: 1)) { context in
                    let elapsed = surfaces.elapsed(now: context.date)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(running ? "Focusing" : "Paused").font(.system(size: 11.5)).foregroundStyle(Palette.accentFg)
                        Text(surfaces.timerTitle.isEmpty ? "Focus" : surfaces.timerTitle)
                            .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(Palette.fg).lineLimit(1)
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(Clock.duration(elapsed))
                                .font(.system(size: 22, weight: .semibold)).monospacedDigit()
                                .foregroundStyle(running ? Palette.accentFg : Palette.muted)
                            if let target = timer.targetSeconds {
                                Text("of \(target / 60) min").font(.system(size: 12)).foregroundStyle(Palette.muted)
                            }
                        }
                        if let target = timer.targetSeconds, target > 0 {
                            KitProgressBar(value: min(Double(elapsed) / Double(target), 1))
                        }
                    }
                }
                Spacer(minLength: 0)
                Button {
                    command(running ? .pause : .resume, timer.taskId)
                } label: {
                    Image(systemName: running ? "pause.fill" : "play.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(Palette.onAccent)
                        .frame(width: 34, height: 34)
                        .background(Circle().fill(Palette.accent))
                }
                .buttonStyle(.plain)
                .help(running ? "Pause" : "Resume")
                Button { command(.stop, timer.taskId) } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 11))
                        .foregroundStyle(Palette.accentFg)
                        .frame(width: 34, height: 34)
                        .background(Circle().fill(Palette.surface))
                        .overlay(Circle().strokeBorder(Palette.border))
                }
                .buttonStyle(.plain)
                .help("Stop and save the time")
            }
            if let away = idle.question {
                HStack {
                    Text("Away for \(away.minutes) min — count it?").font(.callout)
                    Spacer()
                    Button("Keep") { idle.answer(keep: true) }.disabled(away.answered)
                    Button("Discard") { idle.answer(keep: false) }.disabled(away.answered)
                }
                .controlSize(.small)
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10).fill(Palette.accentBg))
    }

    // MARK: Today's tasks

    @ViewBuilder
    private var list: some View {
        VStack(alignment: .leading, spacing: 0) {
            if surfaces.todayTasks.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: "checkmark.circle").font(.system(size: 22)).foregroundStyle(Palette.ok)
                    Text(surfaces.lastError.isEmpty ? "Nothing left for today" : surfaces.lastError)
                        .font(.system(size: 13)).foregroundStyle(Palette.muted).multilineTextAlignment(.center)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 22)
            }
            if !overdue.isEmpty {
                MenuSectionHeading(title: "Overdue", count: overdue.count, color: Palette.tasksOverdue) {
                    Button("Move to today") { moveAll(overdue, to: todayDate) }
                        .buttonStyle(.plain)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Palette.accent)
                }
                ForEach(overdue.prefix(30), id: \.id) { row($0) }
            }
            if !dueToday.isEmpty {
                MenuSectionHeading(title: "Today", count: dueToday.count, color: Palette.fg) { EmptyView() }
                ForEach(dueToday.prefix(30), id: \.id) { row($0) }
            }
        }
    }

    private func row(_ task: TaskItem) -> some View {
        MenuTaskRow(
            task: task,
            today: todayDate,
            zone: surfaces.timeZone,
            project: model.catalog.projects.first { $0.id == task.projectId },
            complete: {
                Task {
                    _ = await model.complete(task)
                    await surfaces.refreshToday()
                }
            },
            open: {
                show()
                Task { await model.openTask(task.id) }
            },
            focus: { startFocus(task) },
            tomorrow: { moveAll([task], to: TaskDates.shift(todayDate, days: 1)) }
        )
    }

    // MARK: Footer

    private var footer: some View {
        HStack(spacing: 8) {
            Button("Open Tasks") { show() }.controlSize(.small)
            Spacer()
            Button { Task { await surfaces.refreshToday() } } label: {
                Image(systemName: "arrow.clockwise").frame(width: 24, height: 24).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .foregroundStyle(Palette.muted)
            .help("Refresh")
        }
        .padding(.leading, 16)
        .padding(.trailing, 10)
        .padding(.vertical, 9)
        .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
    }

    // MARK: Actions

    private func show() {
        openWindow(id: "main")
        NSApp.activate(ignoringOtherApps: true)
    }

    private func command(_ action: TasksApi.CommandFocusTimerRequest.Action, _ taskId: String) {
        Task {
            await PlanningModel.shared.refreshTimer()
            await PlanningModel.shared.timerCommand(action, taskId: taskId)
            await surfaces.refreshTimer()
        }
    }

    private func startFocus(_ task: TaskItem) {
        Task {
            await PlanningModel.shared.refreshTimer()
            await PlanningModel.shared.timerCommand(.start, taskId: task.id)
            await surfaces.refreshTimer()
        }
    }

    private func moveAll(_ tasks: [TaskItem], to date: String) {
        Task {
            for task in tasks { await model.dropOnDay(task, date: date) }
            await surfaces.refreshToday()
        }
    }

    private func add() {
        let value = title.trimmingCharacters(in: .whitespaces)
        guard !value.isEmpty, !adding else { return }
        adding = true
        let requestId = TasksConnection.requestId()
        Task {
            defer { adding = false }
            do {
                var draft = TaskItem()
                draft.title = value
                draft.priority = priority
                draft.projectId = projectId
                if today { draft.dueDate = TaskDates.today(surfaces.timeZone) }
                _ = try await model.saveTask(draft, original: nil, requestId: requestId)
                title = ""
                let place = model.catalog.projects.first { $0.id == projectId }?.title ?? "Inbox"
                message = today ? "Added to Today · \(place)." : "Added to \(place)."
                await surfaces.refreshToday()
            } catch {
                message = describeError(error)
            }
        }
    }
}

/// A small chip in the quick add: an icon or a project's dot, and its value.
struct MenuChip: View {
    let title: String
    var icon = ""
    var dot = ""
    var selected = false
    var tint: Color?

    var body: some View {
        HStack(spacing: 5) {
            if !dot.isEmpty { Circle().fill(Theme.color(hex: dot)).frame(width: 7, height: 7) }
            if !icon.isEmpty { Image(systemName: icon).font(.system(size: 10)).foregroundStyle(tint ?? (selected ? Palette.accentFg : Palette.muted)) }
            Text(title).lineLimit(1)
        }
        .font(.system(size: 12, weight: selected ? .semibold : .regular))
        .foregroundStyle(selected ? Palette.accentFg : Palette.fg2)
        .padding(.horizontal, 9)
        .frame(height: 24)
        .background(RoundedRectangle(cornerRadius: 6).fill(selected ? Palette.accentBg : Palette.line))
        .contentShape(Rectangle())
    }
}

/// A group heading in the menu bar list: Overdue (with Move to today) or Today, and the count.
struct MenuSectionHeading<Trailing: View>: View {
    let title: String
    let count: Int
    let color: Color
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(title).font(.system(size: 12, weight: .semibold)).foregroundStyle(color)
            Text("\(count)").font(.system(size: 12)).foregroundStyle(Palette.subtle).monospacedDigit()
            Spacer()
            trailing()
        }
        .padding(.horizontal, 10)
        .padding(.top, 10)
        .padding(.bottom, 2)
    }
}

/// One task in the menu bar: Complete, the title and its time or overdue date, the project; on hover, Start focus
/// and Move to tomorrow. A click opens the task in the main window.
struct MenuTaskRow: View {
    let task: TaskItem
    let today: String
    let zone: String
    let project: Project?
    let complete: () -> Void
    let open: () -> Void
    let focus: () -> Void
    let tomorrow: () -> Void
    @State private var hover = false

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            CompleteButton(task: task, size: 16, action: complete)
            VStack(alignment: .leading, spacing: 1) {
                Text(task.title).font(.system(size: 13.5)).foregroundStyle(Palette.fg).lineLimit(2)
                if !meta.isEmpty {
                    Text(meta).font(.system(size: 11.5)).foregroundStyle(late ? Palette.tasksOverdue : Palette.subtle).lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture(perform: open)
            if hover {
                rowButton("play.fill", "Start focus", action: focus)
                rowButton("arrow.right", "Move to tomorrow", action: tomorrow)
            } else {
                HStack(spacing: 5) {
                    Text(project?.title ?? "Inbox").lineLimit(1)
                    Circle().fill(Theme.color(hex: project?.color.isEmpty == false ? project!.color : "#a1a697")).frame(width: 7, height: 7)
                }
                .font(.system(size: 11.5))
                .foregroundStyle(Palette.subtle)
                .frame(maxWidth: 110, alignment: .trailing)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 8).fill(hover ? Palette.hover.opacity(0.7) : Color.clear))
        .onHover { hover = $0 }
        .accessibilityElement(children: .contain)
    }

    private var late: Bool {
        let due = TaskDates.due(task)
        return !due.isEmpty && due < today
    }

    /// "Yesterday" for an overdue task, "2:00 PM · 45 min" for a timed one, the duration alone otherwise.
    private var meta: String {
        let due = TaskDates.due(task)
        if late { return TaskDates.label(due, today: today) }
        var parts: [String] = []
        if !task.dueDatetime.isEmpty {
            parts.append(TaskDates.clock(task.dueDatetime, task.dueTimezone.isEmpty ? zone : task.dueTimezone))
        }
        if task.durationMinutes > 0 { parts.append("\(task.durationMinutes) min") }
        if task.childCount > 0 { parts.append("\(task.completedChildCount) / \(task.childCount) steps") }
        return parts.joined(separator: " · ")
    }

    private func rowButton(_ icon: String, _ help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(Palette.fg2)
                .frame(width: 26, height: 26)
                .background(RoundedRectangle(cornerRadius: 7).fill(Palette.border.opacity(0.6)))
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel("\(help): \(task.title)")
    }
}
