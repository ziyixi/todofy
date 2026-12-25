import SwiftUI
import TasksKit

/// Focus (planning-ui FocusView): one day's steps with their estimates and logged time. Today they run: Start (count
/// up, 25 or 50 minutes), Pause, Resume, Stop, Complete and reorder by drag. Other days are read-only; records of
/// today and past days can be added, changed and deleted. Laid out as the web's: the header with Completed, the day's
/// navigation, the session card, the day's totals with the timer's settings, then a card for every step.
struct FocusPage: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    @State private var date = ""
    @State private var completedChoice: Bool?

    var body: some View {
        let shown = date.isEmpty ? model.today : date
        let isToday = shown == model.today
        let day = model.day(shown)
        // A dated link from GTD Time includes the completed steps whose time the report counted.
        let showCompleted = completedChoice ?? (app.route.id.count == 10)
        let done = day?.doneTaskIds ?? []
        let completed = showCompleted ? done : []
        let queue = (day?.taskIds ?? []).filter { !done.contains($0) }
        let dayEntries = model.entries.filter { $0.day == shown }
        // Steps with records here that left the day's queue: their time still counts and stays editable.
        let future = !model.today.isEmpty && shown > model.today
        let others = future ? [] : Self.others(dayEntries, queue: queue, done: done)
        let hero = heroStep(isToday: isToday, queue: queue)
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                PlanningHeader(title: "Focus", subtitle: shown.isEmpty ? "" : TaskDates.shortDate(shown, today: model.today),
                               timeZone: model.plan.timeZone.isEmpty ? app.timeZone : model.plan.timeZone) {
                    QuietToggle(isOn: Binding(get: { showCompleted }, set: { completedChoice = $0 }), label: "Completed")
                }
                toolbar(shown: shown, isToday: isToday)
                if !model.error.isEmpty {
                    Text(model.error).font(.system(size: 12.5)).foregroundStyle(Palette.danger).pageError(bottom: 12)
                }
                if model.loading, model.tasks.isEmpty { KitLoading(text: "Loading Focus…") }
                if let hero {
                    FocusHero(taskId: hero.taskId, day: shown, target: model.timerTarget, idleStart: hero.idle)
                        .padding(.bottom, 18)
                }
                FocusSummary(queue: queue, entries: dayEntries, day: shown, isToday: isToday)
                    .padding(.bottom, 18)
                notes(isToday: isToday)
                if queue.isEmpty && completed.isEmpty {
                    VStack(alignment: .leading, spacing: 14) {
                        Text(isToday ? "No steps planned for today." : "No steps planned for this day.")
                            .font(.system(size: 14)).foregroundStyle(Palette.fg)
                        if isToday { FocusDue() }
                        FocusAdjustPlan()
                    }
                    .padding(.vertical, 24)
                } else {
                    VStack(spacing: 8) {
                        // The snapshot's records panel opens on the first step without a session (SurfaceRequest).
                        let records = queue.first { hero?.idle != false || $0 != hero?.taskId }
                        ForEach(Array(queue.enumerated()), id: \.element) { index, id in
                            FocusCard(id: id, day: shown, mode: isToday ? .today : .readonly, index: index,
                                      heroed: isToday && id == hero?.taskId, opensRecords: isToday && id == records)
                                .dropDestination(for: String.self) { dropped, _ in
                                    guard isToday, let moving = dropped.first, moving != id else { return false }
                                    Task { await model.move(moving, from: shown, to: shown, before: id) }
                                    return true
                                }
                        }
                    }
                }
                if !completed.isEmpty {
                    // Never inside the queue: completed steps are not reordered or started.
                    FocusSection(title: "Completed") {
                        ForEach(Array(completed.enumerated()), id: \.element) { index, id in
                            FocusCard(id: id, day: shown, mode: .done, index: index)
                        }
                    }
                }
                if !others.isEmpty {
                    // Read-only: only their records change here.
                    FocusSection(title: "Other time") {
                        ForEach(Array(others.enumerated()), id: \.element) { index, id in
                            FocusCard(id: id, day: shown, mode: .other, index: index)
                        }
                    }
                }
            }
            .pageColumn(800)
        }
        .background(Palette.surface)
        .task {
            await model.follow(app.planRevision)
            if !app.route.id.isEmpty, app.route.id.count == 10 { navigate(app.route.id) }
        }
        .onChange(of: app.planRevision) { _, revision in Task { await model.follow(revision) } }
        .onChange(of: app.route.id) { _, day in
            guard app.route.page == .focus else { return }
            completedChoice = nil
            navigate(day.count == 10 ? day : model.today)
        }
    }

    /// The steps with records on the day that left its queue, each once, in the records' order.
    static func others(_ entries: [TasksApi.FocusEntry], queue: [String], done: [String]) -> [String] {
        var result: [String] = []
        for entry in entries where !queue.contains(entry.taskId) && !done.contains(entry.taskId) && !result.contains(entry.taskId) {
            result.append(entry.taskId)
        }
        return result
    }

    /// The step the session card shows today: the session's, running or paused, whatever day it began, else the day's
    /// first open step, offered with Start. None on another day.
    private func heroStep(isToday: Bool, queue: [String]) -> (taskId: String, idle: Bool)? {
        guard isToday else { return nil }
        let timer = model.timer
        if !timer.taskId.isEmpty, timer.state == .running || timer.state == .paused {
            return (timer.taskId, false)
        }
        return queue.first.map { ($0, true) }
    }

    /// Previous and next day and Today on the left, View statistics on the right (planning-ui FocusToolbar).
    private func toolbar(shown: String, isToday: Bool) -> some View {
        HStack(spacing: 5) {
            Button {
                navigate(TaskDates.shift(shown, days: -1))
            } label: {
                Image(systemName: "chevron.left")
            }
            .buttonStyle(.kitIcon(size: 28))
            .help("Previous day")
            .accessibilityLabel("Previous day")
            Button {
                navigate(TaskDates.shift(shown, days: 1))
            } label: {
                Image(systemName: "chevron.right")
            }
            .buttonStyle(.kitIcon(size: 28))
            .help("Next day")
            .accessibilityLabel("Next day")
            Button("Today") { navigate(model.today) }
                .buttonStyle(.kit(.secondary, small: true))
                .disabled(isToday)
            Spacer(minLength: 12)
            Button {
                app.route = Route(page: .gtd, id: "time")
            } label: {
                Text("View statistics").font(.system(size: 12)).underline().foregroundStyle(Palette.muted)
            }
            .buttonStyle(.kitBare)
        }
        .padding(.bottom, 18)
    }

    /// A finished pomodoro, then the quiet line that opens Plan's Parked lane when something ready is not planned.
    @ViewBuilder
    private func notes(isToday: Bool) -> some View {
        if isToday, !model.timer.finishedTaskId.isEmpty, model.timer.finishedSeconds > 0 {
            Text("\(TaskDates.minutes(model.timer.finishedSeconds / 60)) focus completed")
                .font(.system(size: 12)).foregroundStyle(Palette.muted)
                .padding(.bottom, 14)
        }
        if isToday {
            let queued = Set(model.days.flatMap { day in day.taskIds.filter { !day.doneTaskIds.contains($0) } })
            let due = PlanLogic.unplannedDue(model.tasks, queued: queued, today: model.today)
            if due.past + due.window + due.dependencies > 0 {
                Button {
                    app.route = Route(page: .plan, id: "parked")
                } label: {
                    Text(PlanLogic.unplannedText(due)).font(.system(size: 12)).foregroundStyle(Palette.warn)
                        .multilineTextAlignment(.leading)
                }
                .buttonStyle(.kitBare)
                .help("Show in Plan")
                .padding(.bottom, 14)
            }
        }
    }

    private func navigate(_ day: String) {
        date = day == model.today ? "" : day
        if model.day(day) == nil { Task { await model.loadDay(day) } }
    }
}

/// The page header Plan and Focus share (planning-ui PageHeader): the title over a calendar mark, the week or day and
/// the account's time zone; on the right the page's own control, then Refresh.
struct PlanningHeader<Trailing: View>: View {
    @State private var model = PlanningModel.shared
    let title: String
    let subtitle: String
    let timeZone: String
    /// The space under it: Focus' 27, Plan's board brings its own.
    var bottom: CGFloat = 27
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(title).font(Theme.titleFont).tracking(-0.65).foregroundStyle(Palette.fg).lineLimit(1)
                HStack(spacing: 5) {
                    Image(systemName: "calendar").font(.system(size: 11))
                    Text(timeZone.isEmpty ? subtitle : "\(subtitle) · \(timeZone)")
                }
                .font(.type(.pageSubtitle)).foregroundStyle(Palette.muted).lineLimit(1)
            }
            Spacer(minLength: 8)
            HStack(spacing: 7) {
                trailing()
                Button {
                    Task { await model.load(week: model.week) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .buttonStyle(.kitIcon(size: 28))
                .help("Refresh")
                .accessibilityLabel("Refresh")
                .disabled(model.loading)
            }
            .fixedSize()
        }
        .padding(.bottom, bottom)
    }
}

extension PlanningHeader where Trailing == EmptyView {
    init(title: String, subtitle: String, timeZone: String, bottom: CGFloat = 27) {
        self.init(title: title, subtitle: subtitle, timeZone: timeZone, bottom: bottom) { EmptyView() }
    }
}

/// A small muted check box and its label (planning-ui plus-completed-toggle): Focus' Completed and Pause when away.
struct QuietToggle: View {
    @Binding var isOn: Bool
    let label: String
    var help = ""

    var body: some View {
        Button {
            isOn.toggle()
        } label: {
            HStack(spacing: 5) {
                KitCheckMark(on: isOn)
                Text(label).font(.system(size: 11)).foregroundStyle(Palette.muted)
            }
            .frame(minHeight: 22)
            .contentShape(Rectangle())
        }
        .buttonStyle(.kitBare)
        .help(help)
        .accessibilityLabel(label)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .fixedSize()
    }
}

/// Plan's button under Focus' totals and in an empty day (planning-ui openPlan): back to Plan to change the day.
struct FocusAdjustPlan: View {
    @Environment(AppModel.self) private var app

    var body: some View {
        Button {
            app.route = Route(page: .plan)
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "arrow.left").font(.system(size: 11.5))
                Text("Adjust plan")
            }
        }
        .buttonStyle(.kit(.secondary, small: true))
        .fixedSize()
    }
}

// feature: focus.due-today
// ui: focus/due
/// Tasks due today, each with the button that puts it into today's empty Focus; nothing without one (planning-ui
/// FocusDue).
struct FocusDue: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared

    var body: some View {
        let due = TodayPlan.due(model.tasks, today: model.today)
        if !due.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Text("Due today").font(.system(size: 12, weight: .medium)).foregroundStyle(Palette.muted)
                    .padding(.bottom, 6)
                ForEach(due, id: \.id) { task in
                    HStack(spacing: 10) {
                        Button {
                            Task { await app.openTask(task.id) }
                        } label: {
                            Text(PlanLogic.displayedTitle(task.title)).font(.system(size: 14)).foregroundStyle(Palette.fg)
                                .multilineTextAlignment(.leading)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.kitBare)
                        let time = TaskDates.clock(task.dueDatetime, task.dueTimezone.isEmpty ? app.timeZone : task.dueTimezone)
                        if !time.isEmpty { Text(time).font(.system(size: 12)).foregroundStyle(Palette.muted) }
                        Button {
                            Task { await app.doToday(task) }
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: "plus").font(.system(size: 11))
                                Text("Do today")
                            }
                        }
                        .buttonStyle(.kit(.secondary, small: true))
                        .fixedSize()
                        .disabled(app.busyIds.contains(task.id))
                        .accessibilityLabel("Do today: \(PlanLogic.displayedTitle(task.title))")
                    }
                    .padding(.vertical, 6)
                    .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
                }
            }
            .frame(maxWidth: 560, alignment: .leading)
        }
    }
}

// ui: focus/settings
/// The day's totals, and today's timer length and Pause when away (planning-ui FocusSummary): "45m  3 steps  2 not
/// estimated · 46m logged" on the left, the controls and Adjust plan on the right.
struct FocusSummary: View {
    @State private var model = PlanningModel.shared
    @State private var idle = IdleWatcher.shared
    let queue: [String]
    let entries: [TasksApi.FocusEntry]
    let day: String
    let isToday: Bool

    var body: some View {
        let total = queue.reduce(0) { $0 + model.minutes($1) }
        let unknown = queue.filter { model.minutes($0) == 0 && !(model.byId[$0].map { PlanLogic.has($0, "quick") } ?? false) }.count
        let logged = entries.reduce(0) { $0 + $1.seconds }
        let session = model.timer.day == day && !model.timer.taskId.isEmpty
            && (model.timer.state == .running || model.timer.state == .paused)
        HStack(spacing: 12) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(TaskDates.minutes(total)).font(.system(size: 18, weight: .semibold)).foregroundStyle(Palette.fg)
                Text("\(queue.count) \(queue.count == 1 ? "step" : "steps")")
                if unknown > 0 { Text("\(unknown) not estimated") }
                if logged > 0 || session {
                    TimelineView(.periodic(from: Clock.tickStart, by: 1)) { context in
                        // A session that asks "Still going?" adds what it suggests, not its clock.
                        let seconds = logged + (session ? model.timer.logged(now: context.date) : 0)
                        Text("· \(TaskDates.minutes(seconds / 60)) logged")
                    }
                }
            }
            .font(.system(size: 12)).foregroundStyle(Palette.muted)
            .fixedSize()
            Spacer(minLength: 8)
            if !queue.isEmpty {
                HStack(spacing: 12) {
                    if isToday {
                        HStack(spacing: 8) {
                            Text("Timer").font(.system(size: 12)).foregroundStyle(Palette.muted)
                            KitSelect(selection: Binding(get: { model.timerTarget }, set: { model.timerTarget = $0 }), options: [
                                KitOption(value: 0, title: "Count up"),
                                KitOption(value: 25 * 60, title: "25 min"),
                                KitOption(value: 50 * 60, title: "50 min"),
                            ], width: 92, small: true)
                            .disabled(session)
                            .auditLabel("Timer duration")
                        }
                        .fixedSize()
                        QuietToggle(isOn: Binding(get: { idle.enabled }, set: { idle.enabled = $0 }), label: "Pause when away",
                                    help: "A count-up pauses when the screen locks, the Mac sleeps or after 10 minutes without input; when you are back it asks whether to count that time.")
                    }
                    FocusAdjustPlan()
                }
            }
        }
    }
}

/// A titled list of read-only cards below the day's queue (planning-ui FocusSection): a muted name and a rule.
struct FocusSection<Content: View>: View {
    let title: String
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Text(title).font(.system(size: 12)).foregroundStyle(Palette.muted)
                Rectangle().fill(Palette.line).frame(height: 1)
            }
            .padding(.top, 18)
            .padding(.bottom, 10)
            VStack(spacing: 8) { content() }
        }
    }
}

// feature: focus.timer
// ui: focus/hero
/// The session card: a ring with the clock, the step and its task, and Pause or Resume, Done, Stop. Before a session
/// starts it offers the first step of the day. Only the ring ticks every second; while the session asks "Still going?"
/// it stands still and holds the time to log.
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
        let asked = idleStart ? nil : model.question
        HStack(alignment: .center, spacing: compact ? 22 : 34) {
            if let asked {
                ring(seconds: asked.seconds, goal: 0, time: asked.time, caption: "to log")
            } else {
                TimelineView(.periodic(from: Clock.tickStart, by: 1)) { context in
                    let elapsed = idleStart ? 0 : model.elapsed(now: context.date)
                    let goal = idleStart ? target : (model.timer.targetSeconds ?? 0)
                    ring(seconds: elapsed, goal: goal, time: Clock.duration(elapsed), caption: caption(goal: goal))
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                chip(asks: asked != nil && idle.question == nil)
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
                actions(asked).padding(.top, 6)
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

    /// The ring for `seconds` of the session, with the clock or the time to log inside.
    private func ring(seconds: Int, goal: Int, time: String, caption: String) -> some View {
        let size: CGFloat = compact ? 118 : 148
        return ZStack {
            TimerRing(progress: UiSpec.ringProgress(elapsed: seconds, target: goal, minutes: model.minutes(taskId)),
                      running: model.timer.state == .running && !idleStart, lineWidth: compact ? 7 : 9)
            VStack(spacing: 2) {
                Text(time)
                    .font(.system(size: compact ? 27 : 34, weight: .bold)).monospacedDigit()
                    .foregroundStyle(Palette.fg)
                    // "3h 12m" is wider than a clock of as many digits.
                    .lineLimit(1).minimumScaleFactor(0.6)
                    .frame(maxWidth: size - 26)
                Text(caption).font(.system(size: 12)).foregroundStyle(Palette.muted)
            }
        }
        .frame(width: size, height: size)
    }

    private func chip(asks: Bool) -> KitChip {
        if idleStart { return KitChip(title: "Up first") }
        if asks { return KitChip(title: "Still going?", tone: .warn) }
        return model.timer.state == .running ? KitChip(title: "In focus", tone: .accent) : KitChip(title: "Paused", tone: .warn)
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
    private func actions(_ asked: TimerAsk.Question?) -> some View {
        let busy = model.busy.contains("timer")
        let task = model.byId[taskId]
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
        } else if let asked {
            // feature: focus.still-going
            StillGoing(question: asked, completes: task != nil, busy: busy) {
                if let task { done(task) }
            } command: { action in
                Task { await model.timerCommand(action, taskId: taskId) }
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
                if let task {
                    Button { done(task) } label: { Label("Done", systemImage: "checkmark") }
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

    private func done(_ task: TaskItem) {
        Task { await model.finishSession(task, day: day, app: app) }
    }
}

// feature: focus.timer
// ui: focus/queue
/// One step of a day as a card (planning-ui FocusBlock): the area's edge, the completion ring, the title with its
/// status (Up next, Now, Paused), the outcome it serves, the estimate and logged time, and Start. Today's open steps
/// run and reorder by drag; the session's card is tinted and leaves its controls to the session card above. A
/// completed one is checked and struck through; one on another day, or in Other time, has no controls.
struct FocusCard: View {
    enum Mode { case today, readonly, done, other }

    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    let id: String
    let day: String
    let mode: Mode
    let index: Int
    /// The session card above shows this step: its timer controls are there, not here.
    var heroed = false
    /// This card's records open for a snapshot scene.
    var opensRecords = false
    @State private var hover = false

    var body: some View {
        let task = model.byId[id]
        let timer = model.timer
        let session = mode == .today && timer.taskId == id && (timer.state == .running || timer.state == .paused)
        // On the session's tint the quiet words take the selected text colour, as the web's.
        let muted = session ? Palette.accentFg : Palette.muted
        HStack(alignment: .center, spacing: 12) {
            check(task)
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(PlanLogic.displayedTitle(model.title(id)))
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(mode == .done ? Palette.muted : Palette.fg)
                        .strikethrough(mode == .done)
                        .lineLimit(2)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let status = status(session: session) {
                        Text(status)
                            .font(.system(size: 12, weight: session ? .semibold : .regular))
                            .foregroundStyle(session ? Palette.accentFg : Palette.muted)
                    }
                }
                .padding(.top, 2)
                .padding(.bottom, 5)
                .opacity(quiet ? 0.72 : 1)
                if !parent.isEmpty {
                    Text(parent).font(.system(size: 12)).foregroundStyle(muted).lineLimit(1)
                        .padding(.bottom, 5)
                        .opacity(quiet ? 0.72 : 1)
                }
                HStack(spacing: 6) {
                    Text(estimate(task)).foregroundStyle(Palette.fg).opacity(quiet ? 0.72 : 1)
                    if day <= model.today {
                        Text("·").foregroundStyle(muted).opacity(quiet ? 0.72 : 1)
                        // A session's time counts on the day it began.
                        FocusLogged(taskId: id, day: day, first: opensRecords, session: session && timer.day == day)
                    }
                }
                .font(.system(size: 12))
                .monospacedDigit()
            }
            if task != nil, mode == .today, !heroed { start }
        }
        .padding(.vertical, 10)
        .padding(.horizontal, 12)
        .frame(minHeight: 82)
        .background(session ? Palette.accentBg : Palette.surface)
        .overlay(alignment: .leading) { Rectangle().fill(areaColor).frame(width: 3) }
        .clipShape(RoundedRectangle(cornerRadius: 7))
        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Palette.line))
        // The grip shows in the card's left padding on hover, as the web's; the whole card drags.
        .overlay(alignment: .leading) {
            if mode == .today {
                Image(systemName: "line.3.horizontal")
                    .font(.system(size: 9)).foregroundStyle(Palette.muted)
                    .frame(width: 12)
                    .opacity(hover ? 1 : 0)
                    .accessibilityHidden(true)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { Task { await app.openTask(id) } }
        .onHover { hover = $0 }
        .kitDraggableRow(id, radius: 7, enabled: mode == .today && !session) {
            Text(model.title(id)).font(.system(size: 13, weight: .medium)).foregroundStyle(Palette.fg).lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
        }
    }

    /// Completed and Other time read quieter, part by part (the web's 0.72), so an open records panel stays opaque.
    private var quiet: Bool { mode == .done || mode == .other }

    /// The outcome the step serves, its whole path in the help (CardParent); else the parent Tasks' Focus read names.
    private var parent: String {
        let index = model.byId
        guard let task = index[id] else { return PlanLogic.displayedTitle(model.focusTasks[id]?.parentTitle ?? "") }
        let outcome = PlanLogic.outcome(of: task, index)
        return outcome.id == id ? "" : PlanLogic.displayedTitle(outcome.title)
    }

    /// The card's edge: the step's area, else its parent's when Plan lists the parent, else the line colour.
    private var areaColor: Color {
        var area = model.effectiveArea(id)
        if area.isEmpty, model.byId[id] == nil, let parentId = model.focusTasks[id]?.parentId { area = model.effectiveArea(parentId) }
        return AreaChip.color(area)
    }

    private func status(session: Bool) -> String? {
        if session { return model.timer.state == .running ? "Now" : "Paused" }
        return mode == .today && index == 0 ? "Up next" : nil
    }

    private func estimate(_ task: TaskItem?) -> String {
        let minutes = model.minutes(id)
        if minutes > 0 { return "Est. \(TaskDates.minutes(minutes))" }
        if let task, PlanLogic.has(task, "quick") { return "Quick" }
        return "Not estimated"
    }

    /// Completed, the completion ring of today's open step, or an empty slot that keeps the title in line.
    @ViewBuilder
    private func check(_ task: TaskItem?) -> some View {
        if mode == .done {
            ZStack {
                Circle().fill(Palette.accent)
                Image(systemName: "checkmark").font(.system(size: 9, weight: .bold)).foregroundStyle(Palette.onAccent)
            }
            .frame(width: 18, height: 18)
            .opacity(0.72)
            .accessibilityLabel("Completed")
        } else if let task, mode == .today {
            // The session's own step: its check ends the session, so while that asks it saves the time chosen above.
            let asked = model.timer.taskId == id ? model.question : nil
            let ending = asked != nil && model.busy.contains("timer")
            CompleteButton(task: task, busy: model.busy.contains(id) || ending, hint: asked?.doneHelp ?? "") {
                Task {
                    if asked != nil { return await model.finishSession(task, day: day, app: app) }
                    // Completing settles Focus' queue in the same write (focus_day).
                    _ = await app.finishTask(task, requestId: TasksConnection.requestId(), focusDay: day)
                    await model.load(week: model.week)
                }
            }
        } else {
            Color.clear.frame(width: 18, height: 18)
        }
    }

    /// Start, bordered and quiet with the accent word (the web's plus-focus-timer-action); off while a session runs.
    private var start: some View {
        let timer = model.timer
        let busy = timer.state == .running || timer.state == .paused
        return Button {
            Task { await model.timerCommand(.start, taskId: id, target: model.timerTarget) }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "play").font(.system(size: 12))
                Text("Start")
            }
            .font(.system(size: 12))
            .foregroundStyle(Palette.accentFg)
            .padding(.horizontal, 8)
            .frame(minHeight: 32)
            .background(RoundedRectangle(cornerRadius: 5).fill(Palette.surface))
            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Palette.line))
            .contentShape(Rectangle())
        }
        .buttonStyle(.kitBare)
        .disabled(model.busy.contains("timer") || busy)
        .opacity(model.busy.contains("timer") || busy ? 0.5 : 1)
        .help(busy ? "Stop the current session first" : "Start a session")
        .accessibilityLabel("Start: \(model.title(id))")
    }
}

// feature: focus.records
// ui: focus/records
/// A Focus row's logged time (planning-ui FocusLogged): a quiet button that opens the task's records of the day, to
/// change, add or delete.
struct FocusLogged: View {
    @State private var model = PlanningModel.shared
    let taskId: String
    let day: String
    /// The first row of the day opens its records for a snapshot scene (SurfaceRequest).
    var first = false
    /// The card's session runs or is paused: the time ticks as a clock, the saved time plus the session's. Once that
    /// asks "Still going?" no clock shows: it stands at what the session suggests, in whole minutes.
    var session = false
    @State private var anchor = KitAnchorBox()

    var body: some View {
        let saved = model.entries.filter { $0.day == day && $0.taskId == taskId }.reduce(0) { $0 + $1.seconds }
        Button { open() } label: {
            if session {
                TimelineView(.periodic(from: Clock.tickStart, by: 1)) { context in
                    let total = saved + model.timer.logged(now: context.date)
                    Text("\(model.question == nil ? Clock.duration(total) : TaskDates.minutes(total / 60)) logged")
                }
            } else {
                Text(saved > 0 ? "\(TaskDates.minutes(max(1, saved / 60))) logged" : "Log time")
            }
        }
        .buttonStyle(.kitBare)
        .foregroundStyle(Palette.fg)
        .kitAnchor(anchor)
        .opensSurface(first ? "focus.entries" : "", open)
        .accessibilityLabel("\(saved > 0 || session ? "Logged time" : "Log time") (\(model.title(taskId)))")
    }

    private func open() {
        let overlays = Overlays.shared
        let taskId = taskId
        let day = day
        let title = "Time records · \(model.title(taskId))"
        // surface: focus.entries
        overlays.show("records-\(taskId)-\(day)", at: overlays.rect(of: anchor.view)) {
            FocusRecordsPanel(taskId: taskId, day: day).auditSurface("focus.entries", title: title)
        }
    }
}

/// The task's records of the day (planning-ui FocusEntries' popover): its title, each record's start and minutes with
/// Delete, then the day's total and Add time.
struct FocusRecordsPanel: View {
    @State private var model = PlanningModel.shared
    let taskId: String
    let day: String
    @State private var adding = false
    @State private var addMinutes = 15

    var body: some View {
        let records = model.entries.filter { $0.day == day && $0.taskId == taskId }
        let total = records.reduce(0) { $0 + $1.seconds }
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text("Time records · \(model.title(taskId))")
                    .font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
                    .lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 4)
                Button { Overlays.shared.close() } label: { Image(systemName: "xmark") }
                    .buttonStyle(.kitIcon(size: 24))
                    .accessibilityLabel("Close")
            }
            .padding(.bottom, 6)
            if records.isEmpty {
                Text("No time recorded.").font(.system(size: 13)).foregroundStyle(Palette.muted)
            }
            ForEach(records, id: \.name) { entry in RecordRow(entry: entry) }
            Rectangle().fill(Palette.line).frame(height: 1).padding(.top, 8)
            HStack(spacing: 8) {
                Text("Total \(TaskDates.minutes(total / 60))").font(.system(size: 13)).foregroundStyle(Palette.fg)
                Spacer(minLength: 4)
                if adding {
                    KitNumberField(value: $addMinutes, width: 56, range: 1...1440, suffix: "min").auditLabel("Add time")
                    Button("Add") {
                        let minutes = addMinutes
                        Task { await model.addEntry(taskId: taskId, day: day, seconds: minutes * 60) }
                        adding = false
                    }
                    .buttonStyle(.kit(.secondary, small: true))
                } else {
                    Button { adding = true } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "plus").font(.system(size: 10.5, weight: .semibold))
                            Text("Add time")
                        }
                    }
                    .buttonStyle(.kitLink)
                }
            }
            .frame(minHeight: 34)
            .padding(.top, 8)
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 12)
        .frame(width: 300)
        .glass()
    }
}

/// One record: its start (a timer's) or —, its minutes, which save on Return or leaving the field, and Delete. A record
/// shorter than its clock ran says so under the minutes, with the button that logs all of it.
private struct RecordRow: View {
    @State private var model = PlanningModel.shared
    let entry: TasksApi.FocusEntry
    @State private var minutes: Int
    /// Log it all is on its way: a second press would send the record's old etag and be refused.
    @State private var saving = false

    init(entry: TasksApi.FocusEntry) {
        self.entry = entry
        _minutes = State(initialValue: max(1, entry.seconds / 60))
    }

    var body: some View {
        let time = entry.source == .timer ? entry.startTime.map { TaskDates.clock($0, model.plan.timeZone) } : nil
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(time ?? "—").font(.system(size: 13)).foregroundStyle(Palette.muted).monospacedDigit()
                    .frame(width: 40, alignment: .leading)
                KitNumberField(value: $minutes, width: 56, range: 1...1440, suffix: "min") { value in
                    guard value * 60 != entry.seconds else { return }
                    Task { await model.updateEntry(entry, seconds: value * 60) }
                }
                .auditLabel(time.map { "Minutes, \($0)" } ?? "Minutes, added")
                Spacer(minLength: 4)
                Button { Task { await model.deleteEntry(entry) } } label: { Image(systemName: "xmark") }
                    .buttonStyle(.kitIcon(size: 24))
                    .accessibilityLabel("Delete record")
            }
            // feature: focus.still-going
            if let clock = TimerAsk.clockMinutes(seconds: entry.seconds, clockSeconds: entry.clockSeconds) {
                HStack(spacing: 6) {
                    Text("The clock ran \(TaskDates.minutes(clock)).").font(.system(size: 12)).foregroundStyle(Palette.muted)
                    Button("Log it all") {
                        saving = true
                        Task {
                            await model.updateEntry(entry, seconds: clock * 60)
                            saving = false
                        }
                    }
                    .buttonStyle(.kitLink)
                    .disabled(saving)
                }
                // Under the minutes, past the start's column.
                .padding(.leading, 46)
            }
        }
        .padding(.vertical, 4)
        // Log it all changes the record from outside the field.
        .onChange(of: entry.seconds) { _, seconds in minutes = max(1, seconds / 60) }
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
