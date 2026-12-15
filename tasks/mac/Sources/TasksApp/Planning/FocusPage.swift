import SwiftUI
import TasksKit

/// Focus (planning-ui FocusView): one day's steps with their estimates and logged time. Today they run: Start (count
/// up, 25 or 50 minutes), Pause, Resume, Stop, Complete, reorder by drag, remove from the day. Other days are read-
/// only; records of today and past days can be added, changed and deleted.
struct FocusPage: View {
    @Environment(AppModel.self) private var app
    @Environment(\.compactPage) private var compact
    @State private var model = PlanningModel.shared
    @State private var idle = IdleWatcher.shared
    @State private var date = ""
    @State private var showCompleted = false
    @State private var addingRecord = false

    var body: some View {
        let shown = date.isEmpty ? model.today : date
        let isToday = shown == model.today
        let day = model.day(shown)
        let queue = day?.taskIds ?? []
        let done = day?.doneTaskIds ?? []
        let dayEntries = model.entries.filter { $0.day == shown }
        let active = isToday && model.timer.day == shown && !model.timer.taskId.isEmpty
            && (model.timer.state == .running || model.timer.state == .paused)
        let upNext = queue.filter { !(active && $0 == model.timer.taskId) }
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                header(shown: shown, isToday: isToday, queue: queue, entries: dayEntries)
                if !model.error.isEmpty {
                    Text(model.error).font(.system(size: 12.5)).foregroundStyle(Palette.danger)
                }
                if model.loading, model.tasks.isEmpty { KitLoading(text: "Loading Focus…") }
                if active {
                    FocusHero(taskId: model.timer.taskId, day: shown, target: model.timerTarget)
                } else if isToday, let first = queue.first {
                    FocusHero(taskId: first, day: shown, target: model.timerTarget, idleStart: true)
                }
                if isToday, !queue.isEmpty || active || !done.isEmpty {
                    settings(active: active, done: done.count)
                } else if !done.isEmpty {
                    HStack {
                        Spacer()
                        KitCheckbox(isOn: $showCompleted, label: "Show completed (\(done.count))")
                    }
                }
                if isToday, !model.timer.finishedTaskId.isEmpty, model.timer.finishedSeconds > 0 {
                    KitChip(title: "\(TaskDates.minutes(model.timer.finishedSeconds / 60)) focus completed", icon: "checkmark",
                            tone: .ok)
                }
                upNextSection(upNext, shown: shown, isToday: isToday, emptyDay: queue.isEmpty)
                if showCompleted, !done.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(done, id: \.self) { id in
                            FocusRow(id: id, day: shown, isToday: isToday, target: model.timerTarget, done: true, first: false, timerBusy: active)
                        }
                    }
                }
                FocusRecords(day: shown, entries: dayEntries, editable: shown <= model.today, adding: $addingRecord)
            }
            .pageColumn(820)
        }
        .background(Palette.surface)
        .task {
            await model.follow(app.planRevision)
            if !app.route.id.isEmpty, app.route.id.count == 10 { navigate(app.route.id) }
        }
        .onChange(of: app.planRevision) { _, revision in Task { await model.follow(revision) } }
    }

    private func header(shown: String, isToday: Bool, queue: [String], entries: [TasksApi.FocusEntry]) -> some View {
        let planned = queue.reduce(0) { $0 + model.minutes($1) }
        let logged = entries.reduce(0) { $0 + $1.seconds }
        var parts = shown.isEmpty ? [] : [TaskDates.longDate(shown)]
        if planned > 0 { parts.append("\(TaskDates.minutes(planned)) planned") }
        if logged > 0 { parts.append("\(TaskDates.minutes(max(1, logged / 60))) logged") }
        return HStack(alignment: .top, spacing: 12) {
            PageTitle(title: "Focus", subtitle: parts.joined(separator: " · "))
            Spacer(minLength: 8)
            HStack(spacing: 6) {
                HStack(spacing: 0) {
                    Button {
                        navigate(TaskDates.shift(shown, days: -1))
                    } label: {
                        Image(systemName: "chevron.left")
                    }
                    .buttonStyle(.kitIcon(size: 28))
                    .help("Previous day")
                    .accessibilityLabel("Previous day")
                    Button(isToday ? "Today" : TaskDates.label(shown, today: model.today)) { navigate(model.today) }
                        .buttonStyle(.kit(.quiet, small: true))
                        .help(isToday ? "" : "Back to today")
                    Button {
                        navigate(TaskDates.shift(shown, days: 1))
                    } label: {
                        Image(systemName: "chevron.right")
                    }
                    .buttonStyle(.kitIcon(size: 28))
                    .help("Next day")
                    .accessibilityLabel("Next day")
                }
                .padding(2)
                .background(RoundedRectangle(cornerRadius: 9).fill(Palette.surface2))
                Button {
                    app.route = Route(page: .gtd, id: "time")
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "chart.xyaxis.line").font(.system(size: 11.5))
                        if !compact { Text("Statistics") }
                    }
                }
                .buttonStyle(.kit(.quiet, small: true))
                .help("View statistics")
                Button {
                    app.route = Route(page: .plan)
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "square.grid.3x2").font(.system(size: 11.5))
                        Text("Open Plan")
                    }
                }
                .buttonStyle(.kit(.secondary, small: true))
                Button {
                    Task { await model.load(week: model.week) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.kitIcon(size: 30))
                .help("Refresh")
                .accessibilityLabel("Refresh")
                .disabled(model.loading)
            }
            .fixedSize()
            .padding(.top, 4)
        }
    }

    // ui: focus/settings
    /// Timer kind, Pause when away and Show completed, in one quiet line under the session.
    private func settings(active: Bool, done: Int) -> some View {
        HStack(spacing: 14) {
            HStack(spacing: 8) {
                Text("Timer").font(.system(size: 13)).foregroundStyle(Palette.muted)
                KitSelect(selection: Binding(get: { model.timerTarget }, set: { model.timerTarget = $0 }), options: [
                    KitOption(value: 0, title: "Count up"),
                    KitOption(value: 25 * 60, title: "25 min"),
                    KitOption(value: 50 * 60, title: "50 min"),
                ], width: 160)
                .disabled(active)
            }
            .fixedSize()
            KitSwitch(isOn: Binding(get: { idle.enabled }, set: { idle.enabled = $0 }), label: "Pause when I am away")
                .fixedSize()
                .help("A count-up pauses when the screen locks, the Mac sleeps or after 10 minutes without input; when you are back it asks whether to count that time.")
            Spacer(minLength: 0)
            if done > 0 {
                KitCheckbox(isOn: $showCompleted, label: "Show completed (\(done))").fixedSize()
            }
        }
    }

    // ui: focus/queue
    private func upNextSection(_ ids: [String], shown: String, isToday: Bool, emptyDay: Bool) -> some View {
        let minutes = ids.reduce(0) { $0 + model.minutes($1) }
        let unknown = ids.filter { model.minutes($0) == 0 }.count
        var summary = "\(ids.count) \(ids.count == 1 ? "step" : "steps")"
        if minutes > 0 { summary += " · \(TaskDates.minutes(minutes))" }
        if unknown > 0, minutes > 0 { summary += " · \(unknown) without estimate" }
        let timerBusy = model.timer.state == .running || model.timer.state == .paused
        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(isToday ? "Up next" : "Planned").font(.system(size: 13.5, weight: .semibold)).foregroundStyle(Palette.fg)
                if !ids.isEmpty { Text(summary).font(.system(size: 12.5)).foregroundStyle(Palette.muted) }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 8)
            Rectangle().fill(Palette.line).frame(height: 1)
            if ids.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(emptyDay ? (isToday ? "No steps planned for today." : "No steps planned for this day.")
                        : "Nothing else planned today.")
                        .font(.system(size: 13)).foregroundStyle(Palette.muted)
                    if emptyDay {
                        Button("Plan this week") { app.route = Route(page: .plan) }.buttonStyle(.kitLink)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 16)
            }
            ForEach(Array(ids.enumerated()), id: \.element) { index, id in
                FocusRow(id: id, day: shown, isToday: isToday, target: model.timerTarget, done: false, first: index == 0, timerBusy: timerBusy)
                    .dropDestination(for: String.self) { dropped, _ in
                        guard isToday, let moving = dropped.first, moving != id else { return false }
                        Task { await model.move(moving, from: shown, to: shown, before: id) }
                        return true
                    }
            }
        }
    }

    private func navigate(_ day: String) {
        date = day
        if model.day(day) == nil { Task { await model.loadDay(day) } }
    }
}

// feature: focus.timer
// ui: focus/hero
/// The session card: a ring with the clock, the step and its task, and Pause or Resume, Done, Stop. Before a session
/// starts it offers the first step of the day. Only this card ticks every second.
struct FocusHero: View {
    @Environment(AppModel.self) private var app
    @Environment(\.compactPage) private var compact
    @State private var model = PlanningModel.shared
    @State private var idle = IdleWatcher.shared
    let taskId: String
    let day: String
    let target: Int
    var idleStart = false

    var body: some View {
        let ring = compact ? 118.0 : 148.0
        HStack(alignment: .center, spacing: compact ? 22 : 34) {
            TimelineView(.periodic(from: Clock.tickStart, by: 1)) { context in
                let elapsed = idleStart ? 0 : model.elapsed(now: context.date)
                let goal = idleStart ? target : (model.timer.targetSeconds ?? 0)
                ZStack {
                    TimerRing(progress: idleStart ? 0 : TimerRing.progress(elapsed: elapsed, target: goal),
                              running: model.timer.state == .running && !idleStart, lineWidth: compact ? 7 : 9)
                    VStack(spacing: 2) {
                        Text(Clock.duration(elapsed))
                            .font(.system(size: compact ? 27 : 34, weight: .bold)).monospacedDigit()
                            .foregroundStyle(Palette.fg)
                        Text(caption(goal: goal)).font(.system(size: 12)).foregroundStyle(Palette.muted)
                    }
                }
                .frame(width: ring, height: ring)
            }
            VStack(alignment: .leading, spacing: 8) {
                KitChip(title: idleStart ? "Up first" : (model.timer.state == .running ? "In focus" : "Paused"),
                        tone: idleStart ? .neutral : (model.timer.state == .running ? .accent : .warn))
                Text(title).font(.system(size: compact ? 18 : 22, weight: .bold)).foregroundStyle(Palette.fg)
                    .lineLimit(2)
                    .contentShape(Rectangle())
                    .onTapGesture { Task { await app.openTask(taskId) } }
                if !lineage.isEmpty {
                    HStack(spacing: 6) {
                        Circle().fill(AreaChip.color(model.effectiveArea(taskId))).frame(width: 7, height: 7)
                        Text(lineage).font(.system(size: 13)).foregroundStyle(Palette.muted).lineLimit(1)
                    }
                }
                actions.padding(.top, 6)
            }
            Spacer(minLength: 0)
        }
        .padding(.vertical, compact ? 20 : 26)
        .padding(.horizontal, compact ? 22 : 34)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 16, style: .continuous).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Palette.line))
        .shadow(color: .black.opacity(0.06), radius: 14, y: 8)
    }

    /// The step's title; a session on a task Plan did not load takes the name the menu bar read.
    private var title: String {
        let surfaces = NativeSurfaces.shared
        if model.byId[taskId] == nil, model.timer.taskId == taskId, !surfaces.timerTitle.isEmpty { return surfaces.timerTitle }
        return model.title(taskId)
    }

    private func caption(goal: Int) -> String {
        if goal > 0 { return "of \(TaskDates.minutes(goal / 60))" }
        let estimate = model.minutes(taskId)
        return estimate > 0 ? "of \(TaskDates.minutes(estimate)) planned" : "counting up"
    }

    /// The step's task and where it stands among that task's steps ("Draft the review · step 2 of 3").
    private var lineage: String {
        let parent = model.parentTitle(taskId)
        guard !parent.isEmpty, let task = model.byId[taskId], let owner = model.byId[task.parentId] else { return parent }
        let steps = PlanLogic.steps(of: owner, in: model.tasks)
        guard let index = steps.firstIndex(where: { $0.id == taskId }) else { return parent }
        return "\(parent) · step \(index + 1) of \(steps.count)"
    }

    @ViewBuilder
    private var actions: some View {
        let busy = model.busy.contains("timer")
        if idleStart {
            Button {
                Task { await model.timerCommand(.start, taskId: taskId, target: target) }
            } label: {
                Label("Start", systemImage: "play.fill")
            }
            .buttonStyle(.kit(.primary))
            .disabled(busy)
        } else if let away = idle.question {
            // The away question takes Resume's place: Keep counts the time away, Discard resumes now.
            HStack(spacing: 8) {
                Text("Away for \(away.minutes) min. Count it?").font(.system(size: 13)).foregroundStyle(Palette.muted)
                Button("Keep") { idle.answer(keep: true) }
                    .buttonStyle(.kit(.primary, small: true))
                    .disabled(away.answered || busy)
                Button("Discard") { idle.answer(keep: false) }
                    .buttonStyle(.kit(.secondary, small: true))
                    .disabled(away.answered || busy)
            }
        } else {
            HStack(spacing: 8) {
                if model.timer.state == .running {
                    Button {
                        Task { await model.timerCommand(.pause, taskId: taskId) }
                    } label: {
                        Label("Pause", systemImage: "pause.fill")
                    }
                    .buttonStyle(.kit(.primary))
                } else {
                    Button {
                        Task { await model.timerCommand(.resume, taskId: taskId) }
                    } label: {
                        Label("Resume", systemImage: "play.fill")
                    }
                    .buttonStyle(.kit(.primary))
                }
                if let task = model.byId[taskId] {
                    Button {
                        Task {
                            // Done = Stop (the time is saved) and Complete, as the two buttons would.
                            await model.timerCommand(.stop, taskId: taskId)
                            _ = await app.finishTask(task, requestId: TasksConnection.requestId(), focusDay: day)
                            await model.load(week: model.week)
                        }
                    } label: {
                        Label("Done", systemImage: "checkmark")
                    }
                    .buttonStyle(.kit(.secondary))
                    .help("Stop the session and complete the step")
                }
                Button {
                    Task { await model.timerCommand(.stop, taskId: taskId) }
                } label: {
                    Label("Stop", systemImage: "stop")
                }
                .buttonStyle(.kit(.quiet))
                .help("Stop and save the time")
            }
            .disabled(busy)
        }
    }
}

/// One step of a day (FocusBlock): drag handle, completion, title with its task, estimate, Start, remove.
struct FocusRow: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    let id: String
    let day: String
    let isToday: Bool
    let target: Int
    let done: Bool
    let first: Bool
    let timerBusy: Bool
    @State private var hover = false

    var body: some View {
        let task = model.byId[id]
        HStack(alignment: .center, spacing: 10) {
            if isToday, !done {
                Image(systemName: "line.3.horizontal")
                    .font(.system(size: 11)).foregroundStyle(Palette.tick)
                    .opacity(hover ? 1 : 0.5)
                    .frame(width: 12)
                    .help("Drag to reorder")
            }
            if isToday, let task {
                CompleteButton(task: task, busy: model.busy.contains(id)) {
                    Task {
                        // Completing settles Focus' queue in the same write (focus_day).
                        _ = await app.finishTask(task, requestId: TasksConnection.requestId(), focusDay: day)
                        await model.load(week: model.week)
                    }
                }
            } else {
                Image(systemName: done ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 16)).foregroundStyle(done ? Palette.ok : Palette.tick)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(model.title(id))
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(done ? Palette.muted : Palette.fg)
                    .strikethrough(done)
                    .lineLimit(1)
                let parent = model.parentTitle(id)
                if !parent.isEmpty { Text(parent).font(.system(size: 12)).foregroundStyle(Palette.muted).lineLimit(1) }
            }
            .contentShape(Rectangle())
            .onTapGesture { Task { await app.openTask(id) } }
            Spacer(minLength: 8)
            if model.minutes(id) > 0 {
                Text(TaskDates.minutes(model.minutes(id))).font(.system(size: 12.5)).foregroundStyle(Palette.muted)
                    .monospacedDigit()
            }
            if isToday, !done {
                Button {
                    Task { await model.timerCommand(.start, taskId: id, target: target) }
                } label: {
                    Label("Start", systemImage: "play.fill")
                }
                .buttonStyle(.kit(first ? .tint : .quiet, small: true))
                .disabled(model.busy.contains("timer") || timerBusy)
                .help(timerBusy ? "Stop the current session first" : "Start a session")
                Button {
                    Task { await model.move(id, from: day, to: "") }
                } label: {
                    Image(systemName: "xmark")
                }
                .buttonStyle(.kitIcon(size: 26))
                .help("Remove from this day")
                .accessibilityLabel("Remove from this day")
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: 9).fill(hover ? Palette.hover : Color.clear))
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1).padding(.horizontal, 4) }
        .contentShape(Rectangle())
        .onTapGesture { Task { await app.openTask(id) } }
        .onHover { hover = $0 }
        .kitDraggableRow(id, radius: 9) {
            Text(model.title(id)).font(.system(size: 13, weight: .medium)).foregroundStyle(Palette.fg).lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
        }
    }
}

// feature: focus.records
// ui: focus/records
/// A day's time records (FocusEntries): each with its start, task and duration; add a manual record, change, delete.
struct FocusRecords: View {
    @State private var model = PlanningModel.shared
    let day: String
    let entries: [TasksApi.FocusEntry]
    let editable: Bool
    @Binding var adding: Bool
    @State private var taskId = ""
    @State private var minutes = 30
    @State private var editing = ""
    @State private var editMinutes = 0

    var body: some View {
        let total = entries.reduce(0) { $0 + $1.seconds }
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Time records").font(.system(size: 13.5, weight: .semibold)).foregroundStyle(Palette.fg)
                if total > 0 { Text(TaskDates.minutes(max(1, total / 60))).font(.system(size: 12.5)).foregroundStyle(Palette.muted) }
                Spacer()
                if editable {
                    Button {
                        adding.toggle()
                    } label: {
                        Label("Add record", systemImage: "plus")
                    }
                    .buttonStyle(.kitLink)
                }
            }
            .padding(.horizontal, 8)
            .padding(.bottom, 8)
            Rectangle().fill(Palette.line).frame(height: 1)
            if adding { addRow }
            if entries.isEmpty, !adding {
                Text("No time recorded.").font(.system(size: 13)).foregroundStyle(Palette.muted)
                    .padding(.horizontal, 8).padding(.vertical, 14)
            }
            ForEach(entries, id: \.name) { entry in
                RecordRow(entry: entry, editable: editable, editing: $editing, editMinutes: $editMinutes)
            }
        }
        .padding(.top, 8)
    }

    private var addRow: some View {
        let steps = model.tasks.filter { model.schedulable($0) && !$0.completed }
        return HStack(spacing: 8) {
            KitSelect(selection: $taskId, options: steps.map { KitOption(value: $0.id, title: $0.title) },
                      placeholder: "Choose a step", width: 300)
            KitNumberField(value: $minutes, width: 52, range: 1...1440, suffix: "min")
            Spacer()
            Button("Cancel") { adding = false }.buttonStyle(.kit(.quiet, small: true))
            Button("Add") {
                Task { await model.addEntry(taskId: taskId, day: day, seconds: max(1, minutes) * 60) }
                adding = false
            }
            .buttonStyle(.kit(.primary, small: true))
            .disabled(taskId.isEmpty)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 10)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1).padding(.horizontal, 4) }
    }
}

/// One time record: when it started (or how it was made), the task, the time; change or delete it.
private struct RecordRow: View {
    @State private var model = PlanningModel.shared
    let entry: TasksApi.FocusEntry
    let editable: Bool
    @Binding var editing: String
    @Binding var editMinutes: Int
    @State private var hover = false

    var body: some View {
        HStack(spacing: 12) {
            Group {
                if let start = entry.startTime {
                    Text(start.formatted(date: .omitted, time: .shortened))
                } else {
                    Label(entry.source == .timer ? "Timer" : "Manual", systemImage: entry.source == .timer ? "timer" : "pencil")
                }
            }
            .font(.system(size: 12.5)).foregroundStyle(Palette.muted).monospacedDigit()
            .frame(width: 78, alignment: .leading)
            Text(model.title(entry.taskId)).font(.system(size: 13.5)).foregroundStyle(Palette.fg).lineLimit(1)
            Spacer(minLength: 8)
            if editing == entry.name {
                KitNumberField(value: $editMinutes, width: 52, range: 1...1440, suffix: "min")
                Button("Cancel") { editing = "" }.buttonStyle(.kit(.quiet, small: true))
                Button("Save") {
                    Task { await model.updateEntry(entry, seconds: max(1, editMinutes) * 60) }
                    editing = ""
                }
                .buttonStyle(.kit(.primary, small: true))
            } else {
                Text(Clock.duration(entry.seconds)).font(.system(size: 13.5, weight: .semibold)).monospacedDigit()
                    .foregroundStyle(Palette.fg)
                if editable {
                    HStack(spacing: 0) {
                        Button {
                            editing = entry.name
                            editMinutes = max(1, entry.seconds / 60)
                        } label: {
                            Image(systemName: "pencil")
                        }
                        .buttonStyle(.kitIcon(size: 26))
                        .help("Change time")
                        .accessibilityLabel("Change time")
                        Button {
                            Task { await model.deleteEntry(entry) }
                        } label: {
                            Image(systemName: "trash")
                        }
                        .buttonStyle(.kitIcon(size: 26))
                        .help("Delete record")
                        .accessibilityLabel("Delete record")
                    }
                    .opacity(hover ? 1 : 0.45)
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 9).fill(hover ? Palette.hover : Color.clear))
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1).padding(.horizontal, 4) }
        // A click anywhere on an editable record changes its time, as its pencil does.
        .contentShape(Rectangle())
        .onTapGesture {
            guard editable, editing != entry.name else { return }
            editing = entry.name
            editMinutes = max(1, entry.seconds / 60)
        }
        .onHover { hover = $0 }
    }
}

enum Clock {
    /// A fixed start for the one-second timelines. A schedule starting `.now` is a new schedule on every render, and in
    /// the menu bar that re-rendered the label without pause (a busy main thread while a timer ran).
    static let tickStart = Date(timeIntervalSinceReferenceDate: 0)

    /// H:MM:SS or MM:SS (planning-ui duration()).
    static func duration(_ seconds: Int) -> String {
        let value = max(0, seconds)
        let hours = value / 3600
        let rest = String(format: "%02d:%02d", (value / 60) % 60, value % 60)
        return hours > 0 ? "\(hours):\(rest)" : rest
    }
}
