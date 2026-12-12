import SwiftUI
import TasksKit

/// Plan (planning-ui PlanView): the week's bets, then Review (Parked and the four stage lanes, filtered by area;
/// cards drag between lanes) or Week (each commitment's steps, dragged onto the planning week's days).
struct PlanPage: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    @AppStorage("plan.tab") private var tab = "review"
    @AppStorage("plan.area") private var area = "all"
    @State private var selected = ""
    @State private var reviewing = false

    var body: some View {
        let byId = model.byId
        let committed = PlanLogic.committed(model.tasks, laneOrders: laneOrders)
        let count = { (area: String) in committed.filter { PlanLogic.effectiveArea($0, byId) == area }.count }
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack(alignment: .bottom, spacing: 16) {
                    PageTitle(title: "Plan", subtitle: model.plan.weekStart.isEmpty ? ""
                        : "Week of \(TaskDates.longDate(model.plan.weekStart)) · commitments reset on Sunday")
                    Spacer()
                    Picker("Planning view", selection: $tab) {
                        Text("Review").tag("review")
                        Text("Week").tag("week")
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                    .fixedSize()
                    Button {
                        reviewing.toggle()
                    } label: { Label("Weekly review", systemImage: "checklist") }
                    Button {
                        Task { await model.load(week: model.week) }
                    } label: { Label("Refresh", systemImage: "arrow.clockwise").labelStyle(.iconOnly) }
                        .buttonStyle(PageActionStyle())
                        .help("Refresh")
                        .disabled(model.loading)
                }
                HStack(spacing: 20) {
                    Spacer()
                    CommitMeter(title: "Work", count: count("work"), limit: 5, color: Palette.accent)
                    CommitMeter(title: "Personal", count: count("personal"), limit: 3, color: Palette.ok)
                }
                if !model.error.isEmpty { Text(model.error).foregroundStyle(Palette.danger) }
                if model.loading, model.tasks.isEmpty { ProgressView().controlSize(.small) }
                WeeklyBets()
                if reviewing {
                    WeeklyReviewPanel(onPlanSteps: { id in
                        tab = "week"
                        selected = id
                    }, onClose: { reviewing = false })
                }
                if tab == "review" { review } else { PlanWeek(selected: $selected, committed: committed) }
            }
            .pageColumn(Theme.boardWidth)
        }
        .background(Palette.surface)
        .task { if model.tasks.isEmpty { await model.load() } }
        .onChange(of: app.planRevision) { Task { await model.load(week: model.week) } }
    }

    private var laneOrders: [String: [String]] {
        Dictionary(model.plan.laneOrders.map { ($0.lane, $0.taskIds) }, uniquingKeysWith: { first, _ in first })
    }


    private var review: some View {
        let byId = model.byId
        let lanes = PlanLogic.boardLanes(model.tasks, laneOrders: laneOrders, today: model.today)
        let shown = { (tasks: [TaskItem]) in
            area == "all" ? tasks : tasks.filter { PlanLogic.effectiveArea($0, byId) == area }
        }
        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 4) {
                ForEach([("all", "All"), ("work", "Work"), ("personal", "Personal"), ("unassigned", "Not set")], id: \.0) { value, title in
                    FilterPill(title: title, selected: area == value) { area = value }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Outcome area")
            // The web's review board: the candidate lanes side by side, and Committed in its own row below with its
            // cards in the same columns.
            HStack(alignment: .top, spacing: 12) {
                ForEach([("parked", "Parked"), ("quarterly", "Quarter"), ("monthly", "Month"), ("weekly", "Week")], id: \.0) { lane in
                    ReviewLane(lane: lane.0, title: lane.1, tasks: shown(lanes[lane.0] ?? []), laneTasks: lanes[lane.0] ?? [])
                }
            }
            ReviewLane(lane: "committed", title: "Committed", tasks: shown(lanes["committed"] ?? []),
                       laneTasks: lanes["committed"] ?? [], columns: 4)
        }
    }
}

/// One Review lane: its cards, and a drop that moves a card here (a stage, or Parked).
struct ReviewLane: View {
    @State private var model = PlanningModel.shared
    let lane: String
    let title: String
    let tasks: [TaskItem]
    /// The whole lane, which an area filter never shortens: a reorder writes its order.
    let laneTasks: [TaskItem]
    /// Card columns: one in a candidate lane, the board's lane count in Committed.
    var columns = 1
    @State private var targeted = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Text(title).font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
                Text("\(tasks.count)").font(.system(size: 12)).foregroundStyle(Palette.muted).monospacedDigit()
            }
            .padding(.horizontal, 4)
            .padding(.top, 1)
            .padding(.bottom, 9)
            .overlay(alignment: .bottom) { if targeted { Rectangle().fill(Palette.accent).frame(height: 2) } }
            .padding(.bottom, 7)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 7, alignment: .top), count: columns),
                      alignment: .leading, spacing: 7) {
            ForEach(tasks.prefix(100), id: \.id) { task in
                OutcomeCard(task: task, lane: lane)
                    // feature: plan.board.lane-order
                    // A card of this lane dropped on another takes its place; one from another lane moves here.
                    .dropDestination(for: String.self) { ids, _ in
                        guard let id = ids.first, id != task.id, let dragged = model.byId[id] else { return false }
                        if let from = laneTasks.firstIndex(where: { $0.id == id }),
                            let to = laneTasks.firstIndex(where: { $0.id == task.id })
                        {
                            Task { await model.reorderLane(lane, laneTasks: laneTasks, from: from, to: to) }
                        } else {
                            Task { await moveHere(dragged) }
                        }
                        return true
                    }
            }
            }
            if tasks.isEmpty {
                Text(lane == "parked" ? "Drop here to park" : "Drop an outcome here").font(.system(size: 12)).foregroundStyle(Palette.subtle)
                    .frame(maxWidth: .infinity, minHeight: 50)
            }
        }
        .padding(.top, 9)
        .padding(.horizontal, 7)
        .padding(.bottom, 12)
        .frame(maxWidth: .infinity, minHeight: columns > 1 ? 0 : 170, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 7).fill(targeted ? Palette.accentBg : Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(targeted ? Palette.accent : Palette.line))
        .dropDestination(for: String.self) { ids, _ in
            guard let id = ids.first, let task = model.byId[id] else { return false }
            if laneTasks.contains(where: { $0.id == id }) { return false }
            Task { await moveHere(task) }
            return true
        } isTargeted: { targeted = $0 }
    }

    private func moveHere(_ task: TaskItem) async {
        if lane == "parked" {
            await model.updatePlanning(task, stage: "none", flags: ["parked": true, "active": false])
        } else {
            await model.updatePlanning(task, stage: lane, flags: ["parked": false, "waiting": false])
        }
    }
}

/// A Review card: title, area edge, deadline and readiness, steps planned; its menu moves it between lanes.
struct OutcomeCard: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    let task: TaskItem
    let lane: String

    var body: some View {
        let byId = model.byId
        let area = PlanLogic.effectiveArea(task, byId)
        VStack(alignment: .leading, spacing: 4) {
            Text(PlanLogic.displayedTitle(task.title)).font(.system(size: 14)).foregroundStyle(Palette.fg).lineLimit(2)
            FlowLayout(spacing: 7) {
                AreaChip(area: area)
                if lane == "parked", PlanLogic.ready(task, today: model.today) {
                    Text(task.dependencies.isEmpty ? "Start now" : "Prerequisites completed").foregroundStyle(Palette.warn)
                }
                if !task.deadline.isEmpty {
                    Text("Deadline \(TaskDates.label(task.deadline, today: model.today))")
                        .foregroundStyle(task.deadline < model.today ? Palette.danger : Palette.muted)
                }
                if !task.keyResultTitle.isEmpty { Label(task.keyResultTitle, systemImage: "target").lineLimit(1) }
            }
            .font(.system(size: 12))
            .foregroundStyle(Palette.muted)
        }
        .padding(8)
        .padding(.leading, 2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 6).fill(Palette.bg))
        .overlay(alignment: .leading) {
            UnevenRoundedRectangle(topLeadingRadius: 6, bottomLeadingRadius: 6).fill(AreaChip.color(area)).frame(width: 3)
        }
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Palette.line))
        .opacity(model.busy.contains(task.id) ? 0.5 : 1)
        .onTapGesture { Task { await app.openTask(task.id) } }
        .draggable(task.id)
        .contextMenu {
            Section("Move to") {
                ForEach([("quarterly", "Quarter"), ("monthly", "Month"), ("weekly", "Week"), ("committed", "Committed")], id: \.0) { stage in
                    Button(stage.1) { Task { await model.updatePlanning(task, stage: stage.0, flags: ["parked": false, "waiting": false]) } }
                }
                Button("Park") { Task { await model.updatePlanning(task, stage: "none", flags: ["parked": true, "active": false]) } }
                Button("Not planned") { Task { await model.updatePlanning(task, stage: "none") } }
            }
            Section("Context") {
                Button("Work") { Task { await model.updatePlanning(task, area: "work") } }
                Button("Personal") { Task { await model.updatePlanning(task, area: "personal") } }
                Button("Not set") { Task { await model.updatePlanning(task, area: "") } }
            }
            Button("Mark waiting") { Task { await model.updatePlanning(task, flags: ["waiting": true]) } }
            // feature: plan.dependencies
            // Plan's cards and steps open the task details, whose Depends on section picks dependencies from every
            // loaded task (one picker on the Mac; the web has a second copy in Plan's own editor).
            Button("Depends on…") { Task { await app.openTask(task.id) } }
            Button("Open details") { Task { await app.openTask(task.id) } }
        }
    }
}

// feature: plan.weekly-bets
/// This week's bets (WeeklyGoals): one line each for Work and Personal, with an optional key result.
struct WeeklyBets: View {
    @State private var model = PlanningModel.shared
    @State private var drafts: [String: String] = [:]
    /// The bets' week (a Monday); this week when empty. The weekly review writes next week's on Saturday.
    var week = ""

    private var shownWeek: String { week.isEmpty ? model.plan.weekStart : week }

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            ForEach([("work", "Work bet"), ("personal", "Personal bet")], id: \.0) { area, title in
                let bet = model.plan.weeklyBets.first { $0.area == area && $0.weekStart == shownWeek }
                VStack(alignment: .leading, spacing: 6) {
                    Text(title).font(.subheadline.bold())
                    TextField("What would make this week a win?", text: Binding(
                        get: { drafts[area] ?? bet?.text ?? "" },
                        set: { drafts[area] = $0 }
                    ), axis: .vertical)
                        .lineLimit(1...3)
                        .onSubmit { save(area) }
                    HStack {
                        GoalField(label: "Goal", keyResultId: Binding(
                            get: { bet?.keyResultId ?? "" },
                            set: { value in
                                Task { await model.setBet(area: area, text: drafts[area] ?? bet?.text ?? "", keyResultId: value, week: shownWeek) }
                            }
                        ), title: bet?.keyResultTitle ?? "")
                        Spacer()
                        if let draft = drafts[area], draft != (bet?.text ?? "") {
                            Button("Save") { save(area) }
                        }
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .card()
            }
        }
    }

    private func save(_ area: String) {
        guard let text = drafts[area] else { return }
        Task {
            await model.setBet(area: area, text: text, week: shownWeek)
            drafts[area] = nil
        }
    }
}

// feature: plan.week
/// Week (PlanningWeek): pick a commitment, see its steps (Add steps), drag them onto the seven days; a day lists
/// what is planned on it and takes a step back off.
struct PlanWeek: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    @Binding var selected: String
    let committed: [TaskItem]
    @State private var newSteps = ""
    @State private var minutes = 30

    var body: some View {
        let week = model.week.isEmpty ? model.plan.weekStart : model.week
        let outcome = committed.first { $0.id == selected } ?? committed.first
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Committed").font(.headline)
                    if committed.isEmpty { Text("Nothing committed this week.").foregroundStyle(Palette.muted).font(.callout) }
                    ForEach(committed, id: \.id) { task in
                        Button {
                            selected = task.id
                        } label: {
                            Text(PlanLogic.displayedTitle(task.title)).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                                .padding(6)
                                .background(RoundedRectangle(cornerRadius: 6).fill(task.id == outcome?.id ? Palette.accentBg : Color.clear))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .frame(width: 260)
                .padding(10)
                .card()
                if let outcome {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("Next steps · \(PlanLogic.displayedTitle(outcome.title))").font(.headline).lineLimit(1)
                            Spacer()
                            Button("Details") { Task { await app.openTask(outcome.id) } }.buttonStyle(.link)
                        }
                        let steps = PlanLogic.steps(of: outcome, in: model.tasks).filter { !$0.completed }
                        let planned = plannedDays(week)
                        ForEach(steps, id: \.id) { step in
                            HStack {
                                Image(systemName: "line.3.horizontal").foregroundStyle(Palette.muted)
                                Text(step.title).foregroundStyle(planned[step.id] != nil ? Palette.muted : Palette.fg)
                                Spacer()
                                if let day = planned[step.id] {
                                    Text(TaskDates.shortWeekday(day)).font(.caption).foregroundStyle(Palette.muted)
                                }
                                if step.durationMinutes > 0 {
                                    Text(TaskDates.minutes(step.durationMinutes)).font(.caption).foregroundStyle(Palette.muted)
                                }
                            }
                            .padding(6)
                            .background(RoundedRectangle(cornerRadius: 6).fill(Palette.surface2))
                            .contentShape(Rectangle())
                            .onTapGesture { Task { await app.openTask(step.id) } }
                            .contextMenu {
                                Button("Depends on…") { Task { await app.openTask(step.id) } }
                                Button("Open details") { Task { await app.openTask(step.id) } }
                            }
                            // Steps already arranged this week are greyed and stay put.
                            .modifier(DraggableUnlessPlanned(id: step.id, planned: planned[step.id] != nil))
                        }
                        if steps.isEmpty { Text("No open steps.").foregroundStyle(Palette.muted).font(.callout) }
                        HStack {
                            TextField("Add steps (one per line)", text: $newSteps, axis: .vertical).lineLimit(1...5)
                            Picker("", selection: $minutes) {
                                ForEach([15, 30, 60, 90], id: \.self) { Text(TaskDates.minutes($0)).tag($0) }
                            }
                            .labelsHidden()
                            .frame(width: 80)
                            Button("Add") {
                                let titles = PastedTasks.titles(newSteps).map { ($0, minutes) }
                                newSteps = ""
                                Task { await model.addSteps(to: outcome, titles: titles) }
                            }
                            .disabled(newSteps.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card()
                }
            }
            QuickTray(tasks: PlanLogic.quickTray(
                model.tasks, today: model.today, queued: queued(week),
                steps: outcome.map { PlanLogic.steps(of: $0, in: model.tasks).filter { !PlanLogic.isParked($0) } } ?? []))
            HStack {
                Button { Task { await model.loadWeek(TaskDates.shift(week, days: -7)) } } label: { Image(systemName: "chevron.left") }
                Text("Week of \(TaskDates.longDate(week))").font(.headline)
                Button { Task { await model.loadWeek(TaskDates.shift(week, days: 7)) } } label: { Image(systemName: "chevron.right") }
                if week != model.plan.weekStart { Button("This week") { Task { await model.loadWeek(model.plan.weekStart) } } }
            }
            ScrollView(.horizontal) {
                HStack(alignment: .top, spacing: 8) {
                    ForEach((0..<7).map { TaskDates.shift(week, days: $0) }, id: \.self) { day in
                        PlanDay(day: day)
                    }
                }
            }
        }
    }

    /// Open steps queued on a day of the shown week.
    private func queued(_ week: String) -> Set<String> {
        var result = Set<String>()
        for day in model.days where day.day >= week && day.day <= TaskDates.shift(week, days: 6) {
            result.formUnion(day.taskIds)
        }
        return result
    }

    private func plannedDays(_ week: String) -> [String: String] {
        var result: [String: String] = [:]
        for day in model.days where day.day >= week && day.day <= TaskDates.shift(week, days: 6) {
            for id in day.taskIds { result[id] = day.day }
        }
        return result
    }
}

// feature: plan.quick-tray
/// The week's Quick tasks (QuickTasks), a quiet line under Next steps: one-line cards that drag onto a day as a step
/// does; "N more" shows the rest. Nothing shows without one.
struct QuickTray: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    let tasks: [TaskItem]
    @State private var expanded = false
    private let shownCount = 6

    var body: some View {
        if !tasks.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                    Text("Quick tasks").font(.subheadline.bold())
                    Text("\(tasks.count)").foregroundStyle(Palette.muted)
                    if tasks.count > shownCount {
                        Text("·").foregroundStyle(Palette.muted)
                        Button(expanded ? "Show fewer" : "\(tasks.count - shownCount) more") { expanded.toggle() }
                            .buttonStyle(.link)
                    }
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 200), spacing: 8)], alignment: .leading, spacing: 6) {
                    ForEach(expanded ? tasks : Array(tasks.prefix(shownCount)), id: \.id) { task in
                        card(task)
                    }
                }
            }
        }
    }

    private func card(_ task: TaskItem) -> some View {
        let byId = model.byId
        let area = PlanLogic.effectiveArea(task, byId)
        // Its session is running or paused, so it cannot move.
        let timing = model.timer.taskId == task.id && (model.timer.state == .running || model.timer.state == .paused)
        return HStack(spacing: 6) {
            Image(systemName: "line.3.horizontal").foregroundStyle(Palette.muted)
                .help(timing ? "Stop the current session before moving this step" : "Drag onto a day")
            Button(PlanLogic.displayedTitle(task.title)) { Task { await app.openTask(task.id) } }
                .buttonStyle(.plain)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            CompleteButton(task: task, busy: model.busy.contains(task.id)) {
                Task {
                    await app.complete(task)
                    await model.load(week: model.week)
                }
            }
        }
        .padding(6)
        .background(RoundedRectangle(cornerRadius: 6).fill(Palette.surface2))
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 2).fill(area == "work" ? Palette.accent : (area == "personal" ? Palette.ok : Palette.border))
                .frame(width: 3)
        }
        .modifier(DraggableUnlessPlanned(id: task.id, planned: timing))
    }
}

struct DraggableUnlessPlanned: ViewModifier {
    let id: String
    let planned: Bool
    func body(content: Content) -> some View {
        if planned { content } else { content.draggable(id) }
    }
}

/// One day of the planning week: its queue with estimates; drop a step here; remove one.
struct PlanDay: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    let day: String
    @State private var targeted = false

    var body: some View {
        let queue = model.day(day)?.taskIds ?? []
        let done = model.day(day)?.doneTaskIds ?? []
        let total = queue.reduce(0) { $0 + model.minutes($1) }
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(day == model.today ? "Today" : TaskDates.shortWeekday(day)).font(.system(size: 12, weight: .semibold))
                Text(TaskDates.dayNumber(day)).font(.system(size: 15, weight: .bold))
                Spacer()
                if total > 0 { Text(TaskDates.minutes(total)).font(.caption).foregroundStyle(Palette.muted) }
            }
            .foregroundStyle(day == model.today ? Palette.accent : Palette.fg)
            ForEach(queue, id: \.self) { id in
                HStack {
                    Text(model.title(id)).font(.system(size: 12)).lineLimit(2)
                    Spacer()
                    if day >= model.today {
                        Button {
                            Task { await model.move(id, from: day, to: "") }
                        } label: { Image(systemName: "xmark").font(.system(size: 9)) }
                            .buttonStyle(.borderless)
                            .help("Remove from this day")
                    }
                }
                .padding(5)
                .background(RoundedRectangle(cornerRadius: 5).fill(Palette.surface2))
                .draggable(id)
                .onTapGesture { Task { await app.openTask(id) } }
            }
            ForEach(done, id: \.self) { id in
                Label(model.title(id), systemImage: "checkmark").font(.system(size: 11)).foregroundStyle(Palette.muted).lineLimit(1)
            }
        }
        .padding(8)
        .frame(width: 170, alignment: .topLeading)
        .frame(minHeight: 180, alignment: .top)
        .background(RoundedRectangle(cornerRadius: 8).fill(targeted ? Palette.accentBg : Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Palette.border))
        .dropDestination(for: String.self) { ids, _ in
            guard let id = ids.first, day >= model.today else { return false }
            let source = model.days.first { $0.taskIds.contains(id) }?.day ?? ""
            Task { await model.move(id, from: source, to: day) }
            return true
        } isTargeted: { targeted = $0 }
    }
}

/// A card's outcome area as a small tinted chip (Work, Personal, Not set).
struct AreaChip: View {
    let area: String

    /// The area's edge colour on an outcome card (the web's --area-color).
    static func color(_ area: String) -> Color {
        switch area {
        case "work": Palette.hueBlueFg
        case "personal": Palette.hueGreenFg
        default: Palette.subtle
        }
    }

    var body: some View {
        let (title, fg, bg): (String, Color, Color) = switch area {
        case "work": ("Work", Palette.hueBlueFg, Palette.hueBlueBg)
        case "personal": ("Personal", Palette.hueGreenFg, Palette.hueGreenBg)
        default: ("Not set", Palette.muted, Palette.line)
        }
        Text(title)
            .font(.system(size: 11.5))
            .foregroundStyle(fg)
            .padding(.horizontal, 7)
            .padding(.vertical, 1)
            .background(Capsule().fill(bg))
    }
}

/// A rounded filter choice (the Plan board's outcome areas): the selected one takes the accent tint.
struct FilterPill: View {
    let title: String
    let selected: Bool
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                .foregroundStyle(selected ? Palette.accentFg : Palette.fg2)
                .padding(.horizontal, 12)
                .frame(height: 28)
                .background(Capsule().fill(selected ? Palette.accentBg : (hover ? Palette.hover : Color.clear)))
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// How many of the week's commitment slots an area uses, as a row of small bars ("Work 3 of 5").
struct CommitMeter: View {
    let title: String
    let count: Int
    let limit: Int
    let color: Color

    var body: some View {
        HStack(spacing: 8) {
            Text("\(title) \(count) of \(limit)").font(.system(size: 12)).foregroundStyle(count > limit ? Palette.danger : Palette.muted)
            HStack(spacing: 3) {
                ForEach(0..<max(limit, count), id: \.self) { index in
                    RoundedRectangle(cornerRadius: 3)
                        .fill(index < count ? (index >= limit ? Palette.danger : color) : Palette.border)
                        .frame(width: 14, height: 6)
                }
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title): \(count) of \(limit) commitments")
    }
}
