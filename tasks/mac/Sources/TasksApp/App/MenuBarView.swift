import SwiftUI
import TasksKit

/// The menu bar item: Today's count, or the running timer's clock.
struct MenuBarLabel: View {
    @Environment(NativeSurfaces.self) private var surfaces

    var body: some View {
        if let timer = surfaces.timer, timer.state == .running {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Label(Clock.duration(surfaces.elapsed(now: context.date)), systemImage: "timer")
                    .monospacedDigit()
            }
        } else {
            Label(surfaces.todayCount > 0 ? "\(surfaces.todayCount)" : "", systemImage: "checklist")
        }
    }
}

// feature: mac.menu-bar
/// The menu bar window: the Focus timer with its controls, a quick add to Inbox (the title only; never parsed),
/// Today's open tasks with Complete, and Open Tasks.
struct MenuBarView: View {
    @Environment(AppModel.self) private var model
    @Environment(NativeSurfaces.self) private var surfaces
    @Environment(\.openWindow) private var openWindow
    @State private var title = ""
    @State private var today = true
    @State private var adding = false
    @State private var message = ""
    @State private var idle = IdleWatcher.shared

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Today").font(.headline)
                Text("\(surfaces.todayTasks.count)").foregroundStyle(Palette.muted)
                Spacer()
                Text(TaskDates.longDate(TaskDates.today(surfaces.timeZone))).font(.caption).foregroundStyle(Palette.muted)
            }
            if let timer = surfaces.timer, timer.state == .running || timer.state == .paused {
                // feature: focus.mini-timer
                VStack(alignment: .leading, spacing: 6) {
                    Text(surfaces.timerTitle.isEmpty ? "Focus" : surfaces.timerTitle).font(.system(size: 13, weight: .medium)).lineLimit(2)
                    HStack {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            Text(Clock.duration(surfaces.elapsed(now: context.date)))
                                .font(.system(size: 22, weight: .semibold)).monospacedDigit()
                                .foregroundStyle(timer.state == .running ? Palette.accent : Palette.muted)
                        }
                        if let target = timer.targetSeconds { Text("of \(target / 60)m").foregroundStyle(Palette.muted) }
                        Spacer()
                        Button {
                            command(timer.state == .running ? .pause : .resume, timer.taskId)
                        } label: {
                            Image(systemName: timer.state == .running ? "pause.fill" : "play.fill")
                        }
                        .help(timer.state == .running ? "Pause" : "Resume")
                        Button { command(.stop, timer.taskId) } label: { Image(systemName: "stop.fill") }.help("Stop and save the time")
                    }
                    if let away = idle.question {
                        HStack {
                            Text("Away for \(away.minutes) min — count it?").font(.callout)
                            Spacer()
                            Button("Keep") { idle.answer(keep: true) }.disabled(away.answered)
                            Button("Discard") { idle.answer(keep: false) }.disabled(away.answered)
                        }
                    }
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 8).fill(Palette.accentBg.opacity(0.5)))
            }
            // feature: mac.quick-add
            HStack {
                TextField("Add a task", text: $title)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit(add)
                Toggle("Today", isOn: $today).toggleStyle(.checkbox).help("Schedule it for today")
                Button("Add", action: add).disabled(adding || title.trimmingCharacters(in: .whitespaces).isEmpty)
            }
            if !message.isEmpty { Text(message).font(.caption).foregroundStyle(Palette.muted) }
            Divider()
            if surfaces.todayTasks.isEmpty {
                Text(surfaces.lastError.isEmpty ? "Nothing scheduled for today" : surfaces.lastError)
                    .foregroundStyle(Palette.muted).font(.callout).padding(.vertical, 6)
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(surfaces.todayTasks.prefix(30), id: \.id) { task in
                        HStack(spacing: 8) {
                            CompleteButton(task: task) {
                                Task {
                                    _ = await model.complete(task)
                                    await surfaces.refreshToday()
                                }
                            }
                            Button {
                                show()
                                Task { await model.openTask(task.id) }
                            } label: {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(task.title).lineLimit(2).foregroundStyle(Palette.fg)
                                    let due = TaskDates.due(task)
                                    let today = TaskDates.today(surfaces.timeZone)
                                    if !task.dueDatetime.isEmpty || (!due.isEmpty && due < today) {
                                        Text(due < today ? "Overdue · \(TaskDates.label(due, today: today))"
                                            : TaskDates.clock(task.dueDatetime, task.dueTimezone.isEmpty ? surfaces.timeZone : task.dueTimezone))
                                            .font(.caption).foregroundStyle(due < today ? Palette.tasksOverdue : Palette.muted)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(.vertical, 3)
                    }
                }
            }
            .frame(maxHeight: 340)
            Divider()
            HStack {
                Button("Open Tasks") { show() }
                Spacer()
                Button { Task { await surfaces.refreshToday() } } label: { Image(systemName: "arrow.clockwise") }.help("Refresh")
                Button("Quit") { NSApp.terminate(nil) }
            }
        }
        .padding(14)
        .frame(width: 360)
        .task { await surfaces.refreshToday() }
    }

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
                draft.priority = 4
                if today { draft.dueDate = TaskDates.today(surfaces.timeZone) }
                _ = try await model.saveTask(draft, original: nil, requestId: requestId)
                title = ""
                message = today ? "Added to Today." : "Added to Inbox."
                await surfaces.refreshToday()
            } catch {
                message = describeError(error)
            }
        }
    }
}
