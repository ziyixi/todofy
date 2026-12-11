import SwiftUI
import TasksKit

/// Focus (planning-ui FocusView): one day's steps with their estimates and logged time. Today they run: Start (count
/// up, 25 or 50 minutes), Pause, Resume, Stop, Complete, reorder by drag, remove from the day. Other days are read-
/// only; records of today and past days can be added, changed and deleted.
struct FocusPage: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    @State private var idle = IdleWatcher.shared
    @State private var date = ""
    @State private var target = 0
    @State private var showCompleted = false
    @State private var addingRecord = false

    var body: some View {
        let shown = date.isEmpty ? model.today : date
        let isToday = shown == model.today
        let day = model.day(shown)
        let queue = day?.taskIds ?? []
        let done = day?.doneTaskIds ?? []
        let dayEntries = model.entries.filter { $0.day == shown }
        let logged = dayEntries.reduce(0) { $0 + $1.seconds }
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    PageTitle(title: "Focus", subtitle: shown.isEmpty ? "" : TaskDates.longDate(shown))
                    Spacer()
                    Button {
                        navigate(TaskDates.shift(shown, days: -1))
                    } label: { Image(systemName: "chevron.left") }
                        .help("Previous day")
                    Button {
                        navigate(TaskDates.shift(shown, days: 1))
                    } label: { Image(systemName: "chevron.right") }
                        .help("Next day")
                    Button("Today") { navigate(model.today) }.disabled(isToday)
                    Button("View statistics") { app.route = Route(page: .gtd, id: "time") }
                    Button {
                        Task { await model.load(week: model.week) }
                    } label: { Image(systemName: "arrow.clockwise") }
                        .help("Refresh")
                        .disabled(model.loading)
                }
                if !model.error.isEmpty {
                    Text(model.error).foregroundStyle(Palette.danger)
                }
                HStack(spacing: 14) {
                    let total = queue.reduce(0) { $0 + model.minutes($1) }
                    Text(TaskDates.minutes(total)).font(.title2.bold())
                    Text("\(queue.count) \(queue.count == 1 ? "step" : "steps")").foregroundStyle(Palette.muted)
                    let unknown = queue.filter { model.minutes($0) == 0 }.count
                    if unknown > 0 { Text("\(unknown) unknown").foregroundStyle(Palette.muted) }
                    if logged > 0 || (isToday && model.timer.state == .running) {
                        TimelineView(.periodic(from: Clock.tickStart, by: 1)) { context in
                            let session = isToday && model.timer.day == shown ? model.elapsed(now: context.date) : 0
                            Text("· \(Clock.duration(logged + session)) logged").foregroundStyle(Palette.muted).monospacedDigit()
                        }
                    }
                    Spacer()
                    if isToday, !queue.isEmpty {
                        Picker("Timer", selection: $target) {
                            Text("Count up").tag(0)
                            Text("25 min").tag(25 * 60)
                            Text("50 min").tag(50 * 60)
                        }
                        .frame(width: 160)
                        .disabled(model.timer.state == .running || model.timer.state == .paused)
                    }
                    if isToday {
                        Toggle("Pause when away", isOn: Binding(get: { idle.enabled }, set: { idle.enabled = $0 }))
                            .toggleStyle(.checkbox)
                            .help("A count-up pauses when the screen locks, the Mac sleeps or after 10 minutes without input; when you are back it asks whether to count that time.")
                    }
                    Button("Open Plan") { app.route = Route(page: .plan) }
                }
                if isToday, !model.timer.finishedTaskId.isEmpty, model.timer.finishedSeconds > 0 {
                    Text("\(TaskDates.minutes(model.timer.finishedSeconds / 60)) focus completed").foregroundStyle(Palette.ok)
                }
                if queue.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(isToday ? "No steps planned for today." : "No steps planned for this day.").foregroundStyle(Palette.muted)
                        Button("Plan this week") { app.route = Route(page: .plan) }.buttonStyle(.link)
                    }
                    .padding(.vertical, 20)
                }
                VStack(spacing: 6) {
                    ForEach(Array(queue.enumerated()), id: \.element) { index, id in
                        FocusBlock(id: id, day: shown, isToday: isToday, target: target, done: false)
                            .dropDestination(for: String.self) { ids, _ in
                                guard isToday, let moving = ids.first, moving != id else { return false }
                                Task { await model.move(moving, from: shown, to: shown, before: id) }
                                return true
                            }
                    }
                }
                if !done.isEmpty {
                    Toggle("Show completed (\(done.count))", isOn: $showCompleted).toggleStyle(.checkbox)
                    if showCompleted {
                        ForEach(done, id: \.self) { id in
                            FocusBlock(id: id, day: shown, isToday: isToday, target: target, done: true)
                        }
                    }
                }
                Divider()
                FocusRecords(day: shown, entries: dayEntries, editable: shown <= model.today, adding: $addingRecord)
            }
            .pageColumn(760)
        }
        .background(Palette.surface)
        .task {
            if model.today.isEmpty || model.tasks.isEmpty { await model.load() }
            if !app.route.id.isEmpty, app.route.id.count == 10 { navigate(app.route.id) }
        }
        .onChange(of: app.planRevision) { Task { await model.load(week: model.week) } }
    }

    private func navigate(_ day: String) {
        date = day
        if model.day(day) == nil { Task { await model.loadDay(day) } }
    }
}

/// One step of a day (FocusBlock): completion, title with its parent, estimate, the timer's controls today, remove.
struct FocusBlock: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    @State private var idle = IdleWatcher.shared
    let id: String
    let day: String
    let isToday: Bool
    let target: Int
    let done: Bool

    var body: some View {
        let timerHere = model.timer.taskId == id && (model.timer.state == .running || model.timer.state == .paused)
        let task = model.byId[id]
        HStack(alignment: .center, spacing: 10) {
            if isToday, let task {
                CompleteButton(task: task, busy: model.busy.contains(id)) {
                    Task {
                        // Completing settles Focus' queue in the same write (focus_day).
                        _ = await app.finishTask(task, requestId: TasksConnection.requestId(), focusDay: day)
                        await model.load(week: model.week)
                    }
                }
            } else {
                Image(systemName: done ? "checkmark.circle.fill" : "circle").foregroundStyle(done ? Palette.ok : Palette.muted)
            }
            VStack(alignment: .leading, spacing: 2) {
                Button(model.title(id)) { Task { await app.openTask(id) } }
                    .buttonStyle(.plain)
                    .font(.system(size: 14, weight: .medium))
                    .strikethrough(done)
                let parent = model.parentTitle(id)
                if !parent.isEmpty { Text(parent).font(.caption).foregroundStyle(Palette.muted) }
            }
            Spacer()
            if model.minutes(id) > 0 {
                Text(TaskDates.minutes(model.minutes(id))).font(.caption).foregroundStyle(Palette.muted)
            }
            if isToday, !done {
                if timerHere {
                    TimelineView(.periodic(from: Clock.tickStart, by: 1)) { context in
                        Text(Clock.duration(model.elapsed(now: context.date))).monospacedDigit().font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(model.timer.state == .running ? Palette.accent : Palette.muted)
                    }
                    if let away = idle.question {
                        // The away question takes Resume's place: Keep counts the time away, Discard resumes now.
                        Text("Away for \(away.minutes) min — count it?").font(.callout).foregroundStyle(Palette.muted)
                        Button("Keep") { idle.answer(keep: true) }
                            .buttonStyle(.borderedProminent)
                            .disabled(away.answered || model.busy.contains("timer"))
                        Button("Discard") { idle.answer(keep: false) }
                            .disabled(away.answered || model.busy.contains("timer"))
                    } else if model.timer.state == .running {
                        Button { Task { await model.timerCommand(.pause, taskId: id) } } label: { Image(systemName: "pause.fill") }
                            .help("Pause")
                    } else {
                        Button { Task { await model.timerCommand(.resume, taskId: id) } } label: { Image(systemName: "play.fill") }
                            .help("Resume")
                    }
                    Button { Task { await model.timerCommand(.stop, taskId: id) } } label: { Image(systemName: "stop.fill") }
                        .help("Stop and save the time")
                } else {
                    Button {
                        Task { await model.timerCommand(.start, taskId: id, target: target) }
                    } label: {
                        Label("Start", systemImage: "play.fill")
                    }
                    .disabled(model.busy.contains("timer") || model.timer.state == .running || model.timer.state == .paused)
                }
                Button {
                    Task { await model.move(id, from: day, to: "") }
                } label: {
                    Image(systemName: "minus.circle")
                }
                .buttonStyle(.borderless)
                .help("Remove from this day")
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10).fill(timerHere ? Palette.accentBg.opacity(0.5) : Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(timerHere ? Palette.accent : Palette.border))
        .draggable(id)
    }
}

/// A day's time records (FocusEntries): each with its task, minutes and source; add a manual record, change, delete.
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
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Time records").font(.headline)
                Spacer()
                if editable { Button("Add record") { adding.toggle() } }
            }
            if entries.isEmpty { Text("No time recorded.").foregroundStyle(Palette.muted).font(.callout) }
            ForEach(entries, id: \.name) { entry in
                HStack {
                    Image(systemName: entry.source == .timer ? "timer" : "pencil").foregroundStyle(Palette.muted)
                    Text(model.title(entry.taskId))
                    if let start = entry.startTime {
                        Text(start.formatted(date: .omitted, time: .shortened)).font(.caption).foregroundStyle(Palette.muted)
                    }
                    Spacer()
                    if editing == entry.name {
                        TextField("", value: $editMinutes, format: .number).frame(width: 60)
                        Text("min")
                        Button("Save") {
                            Task { await model.updateEntry(entry, seconds: max(1, editMinutes) * 60) }
                            editing = ""
                        }
                        Button("Cancel") { editing = "" }
                    } else {
                        Text(Clock.duration(entry.seconds)).monospacedDigit()
                        if editable {
                            Button {
                                editing = entry.name
                                editMinutes = max(1, entry.seconds / 60)
                            } label: { Image(systemName: "pencil") }
                                .buttonStyle(.borderless)
                                .help("Change time")
                            Button {
                                Task { await model.deleteEntry(entry) }
                            } label: { Image(systemName: "trash") }
                                .buttonStyle(.borderless)
                                .help("Delete record")
                        }
                    }
                }
                .padding(.vertical, 2)
            }
            if adding {
                HStack {
                    Picker("Task", selection: $taskId) {
                        Text("Choose a step").tag("")
                        ForEach(model.tasks.filter { model.schedulable($0) && !$0.completed }, id: \.id) { task in
                            Text(task.title).tag(task.id)
                        }
                    }
                    TextField("", value: $minutes, format: .number).frame(width: 60)
                    Text("min")
                    Button("Add") {
                        Task { await model.addEntry(taskId: taskId, day: day, seconds: max(1, minutes) * 60) }
                        adding = false
                    }
                    .disabled(taskId.isEmpty)
                }
            }
        }
        .padding(14)
        .card()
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
