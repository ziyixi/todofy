import SwiftUI
import TasksKit

/// Plan (planning-ui PlanView): the week's bets, then Review (Parked, Blocked and the four stage lanes, filtered by
/// area; cards drag between lanes) or Week (each commitment's steps, dragged onto the planning week's days). What
/// waits for another task shows in Blocked and nowhere else here.
struct PlanPage: View {
    @Environment(AppModel.self) private var app
    @Environment(\.compactPage) private var compact
    @Environment(\.pageWidth) private var pageWidth
    @State private var model = PlanningModel.shared
    @AppStorage("plan.tab") private var tab = "review"
    @AppStorage("plan.area") private var area = "all"
    @State private var selected = ""
    @State private var reviewing = false

    var body: some View {
        let byId = model.byId
        let plan = PlanLogic.visibility(model.tasks)
        let committed = PlanLogic.committed(plan.tasks, laneOrders: laneOrders)
        let counts = Dictionary(grouping: committed) { PlanLogic.effectiveArea($0, byId) }.mapValues(\.count)
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                header
                if !model.error.isEmpty {
                    Text(model.error).font(.system(size: 12.5)).foregroundStyle(Palette.danger).pageError()
                }
                if model.loading, model.tasks.isEmpty { KitLoading(text: "Loading Plan…") }
                WeeklyBets(counts: counts)
                toolbar
                if reviewing {
                    WeeklyReviewPanel(onPlanSteps: { id in
                        tab = "week"
                        selected = id
                    }, onClose: { reviewing = false })
                }
                if tab == "review" { review(plan.tasks) } else { PlanWeek(selected: $selected, committed: committed, plan: plan) }
                // Under Review and Week alike, as the web's planning-reset-note.
                Text("Unfinished commitments return to candidates on Sunday; those chosen in Plan on Saturday stay for next week.")
                    .font(.system(size: 12)).foregroundStyle(Palette.muted)
                    .padding(.top, 2)
            }
            .pageColumn(Theme.boardWidth)
        }
        .background(Palette.surface)
        .task { await model.follow(app.planRevision) }
        .onChange(of: app.planRevision) { _, revision in Task { await model.follow(revision) } }
    }

    private var laneOrders: [String: [String]] {
        Dictionary(model.plan.laneOrders.map { ($0.lane, $0.taskIds) }, uniquingKeysWith: { first, _ in first })
    }

    /// The header Focus shares: Plan, the planning week as "Week 50 · from Dec 6" and the time zone, and Refresh.
    private var header: some View {
        let week = model.shownWeek
        return PlanningHeader(title: "Plan", subtitle: week.isEmpty ? "" : TaskDates.planWeekLabel(week, today: model.today),
                              timeZone: model.plan.timeZone.isEmpty ? app.timeZone : model.plan.timeZone, bottom: 0)
    }

    /// Review or Week, the area filter (Review only), a hint on dragging and Weekly review, whose checklist opens
    /// under the row (the web's PlanToolbar).
    private var toolbar: some View {
        HStack(spacing: 12) {
            // ui: plan/toolbar
            KitSegmented(selection: $tab, options: [("review", "Review"), ("week", "Week")], small: true)
                .fixedSize()
            if tab == "review" {
                HStack(spacing: 4) {
                    ForEach([("all", "All"), ("work", "Work"), ("personal", "Personal"), ("unassigned", "Unassigned")], id: \.0) { value, title in
                        FilterPill(title: title, selected: area == value, dot: value == "all" || value == "unassigned"
                            ? nil : AreaChip.color(value)) { area = value }
                    }
                }
                .fixedSize()
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Outcome area")
            }
            Spacer(minLength: 0)
            if !compact {
                Text(tab == "review" ? "Drag a card to another lane, or onto Committed" : "Drag a step onto a day")
                    .font(.system(size: 12)).foregroundStyle(Palette.subtle).lineLimit(1)
            }
            // ui: plan/review-button
            Button {
                reviewing.toggle()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "checklist").font(.system(size: 11.5))
                    Text("Weekly review")
                }
            }
            .buttonStyle(.kit(reviewing ? .tint : .secondary, small: true))
            .fixedSize()
        }
    }

    private func review(_ planTasks: [TaskItem]) -> some View {
        let byId = model.byId
        let lanes = PlanLogic.boardLanes(model.tasks, laneOrders: laneOrders, today: model.today)
        let shown = { (tasks: [TaskItem]) in
            area == "all" ? tasks : tasks.filter { PlanLogic.effectiveArea($0, byId) == area }
        }
        // The web's review board: the candidate lanes side by side (two to a row where five would get less than about
        // 160 pt each), and Committed in its own row below.
        let columns = pageWidth < 950 ? 2 : 5
        return VStack(alignment: .leading, spacing: 14) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12, alignment: .top), count: columns),
                      alignment: .leading, spacing: 12) {
                ForEach([("parked", "Parked"), ("waiting", "Blocked"), ("quarterly", "Quarter"), ("monthly", "Month"),
                         ("weekly", "Week")], id: \.0) { lane in
                    ReviewLane(lane: lane.0, title: lane.1, tasks: shown(lanes[lane.0] ?? []), laneTasks: lanes[lane.0] ?? [],
                               planTasks: planTasks)
                }
            }
            ReviewLane(lane: "committed", title: "Committed", tasks: shown(lanes["committed"] ?? []),
                       laneTasks: lanes["committed"] ?? [], planTasks: planTasks, wide: true)
        }
    }
}

// ui: plan/lanes
/// One Review lane: a tinted column of cards, and a drop that moves a card here (a stage, or Parked). Blocked only
/// shows: nothing is dropped there or dragged out, since a card is in it for as long as it waits and no longer.
struct ReviewLane: View {
    @Environment(\.compactPage) private var compact
    @State private var model = PlanningModel.shared
    let lane: String
    let title: String
    let tasks: [TaskItem]
    /// The whole lane, which an area filter never shortens: a reorder writes its order.
    let laneTasks: [TaskItem]
    /// Every task Plan shows, without the waiting ones: a card counts its steps among them.
    let planTasks: [TaskItem]
    /// Committed: a full-width row whose cards flow in columns.
    var wide = false
    @State private var targeted = false
    private var blocked: Bool { lane == "waiting" }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Text(title).font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
                Text("\(tasks.count)").font(.system(size: 12)).foregroundStyle(Palette.muted).monospacedDigit()
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 6)
            .padding(.bottom, 10)
            LazyVGrid(columns: wide ? [GridItem(.adaptive(minimum: 230), spacing: 8, alignment: .top)]
                : [GridItem(.flexible(), alignment: .top)], alignment: .leading, spacing: 8) {
                ForEach(tasks.prefix(100), id: \.id) { task in
                    OutcomeCard(task: task, lane: lane, laneTasks: laneTasks, planTasks: planTasks)
                }
            }
            if tasks.isEmpty, blocked {
                Text("Nothing is blocked").font(.system(size: 12)).foregroundStyle(Palette.subtle)
                    .frame(maxWidth: .infinity, minHeight: 52)
            } else if tasks.isEmpty {
                Text(lane == "parked" ? "Drop here to park" : "Drop an outcome here")
                    .font(.system(size: 12)).foregroundStyle(Palette.subtle)
                    .frame(maxWidth: .infinity, minHeight: 52)
                    .background(RoundedRectangle(cornerRadius: 9).strokeBorder(Palette.border, style: StrokeStyle(lineWidth: 1, dash: [4, 3])))
            }
        }
        .padding(.top, 12)
        .padding(.horizontal, 8)
        .padding(.bottom, 10)
        .frame(maxWidth: .infinity, minHeight: wide ? 0 : 160, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(targeted ? Palette.accentBg.opacity(0.7) : Palette.surface2))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous)
            .strokeBorder(targeted ? Palette.accent : Color.clear, lineWidth: 1.5))
        .animation(.easeOut(duration: 0.12), value: targeted)
        .dropDestination(for: String.self) { ids, _ in
            guard !blocked, let id = ids.first, let task = model.byId[id] else { return false }
            if laneTasks.contains(where: { $0.id == id }) { return false }
            Task { await OutcomeMoves.move(task, to: lane) }
            return true
        } isTargeted: { targeted = $0 && !blocked }
    }
}

/// Moving an outcome between the Review lanes, from a drop or the card's menu.
@MainActor
enum OutcomeMoves {
    static func move(_ task: TaskItem, to lane: String) async {
        let model = PlanningModel.shared
        if lane == "parked" {
            await model.updatePlanning(task, stage: "none", flags: ["parked": true, "active": false])
        } else {
            await model.updatePlanning(task, stage: lane, flags: ["parked": false, "waiting": false])
        }
    }

    /// Removes a task's manual planning state (saved stage and Parked flag), returning it to Not planned.
    static func unplan(_ task: TaskItem) async {
        let model = PlanningModel.shared
        let hasStage = PlanLogic.explicitStage(task) != "none"
        let parked = PlanLogic.isParked(task)
        guard hasStage || parked else { return }
        await model.updatePlanning(
            task,
            stage: hasStage ? "none" : nil,
            flags: parked ? ["parked": false] : [:]
        )
    }
}

// ui: plan/cards
/// A Review card (planning-ui DraggableOutcome): title, area edge, steps, deadline and readiness, then Complete and,
/// when it can start, Start. It drags between lanes; a click opens its details, where the rest is set. In Blocked it
/// says what it waits for and stays put, with Complete alone.
struct OutcomeCard: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    let task: TaskItem
    let lane: String
    let laneTasks: [TaskItem]
    let planTasks: [TaskItem]
    @State private var hover = false
    @State private var dropAbove = false
    // ui: plan/lanes.blocked
    private var blocked: Bool { lane == "waiting" }

    var body: some View {
        let area = PlanLogic.effectiveArea(task, model.byId)
        HStack(alignment: .top, spacing: 9) {
            Capsule().fill(AreaChip.color(area)).frame(width: 3).padding(.vertical, 2)
            VStack(alignment: .leading, spacing: 4) {
                Text(PlanLogic.displayedTitle(task.title))
                    .font(.system(size: 13.5, weight: .medium)).foregroundStyle(Palette.fg)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                meta
            }
            let busy = model.busy.contains(task.id) || app.busyIds.contains(task.id)
            // As the web's card: Complete shows on hover (it stays in place, so nothing moves).
            CompleteButton(task: task, busy: busy, size: 16) {
                Task { await app.complete(task) }
            }
            .opacity(hover ? 1 : 0)
        }
        // Start marks a ready task in progress; Remove from Plan clears a saved stage or manual Parked flag. Both
        // show on hover left of Complete, so at rest the title keeps the card's width.
        .overlay(alignment: .topTrailing) {
            let ready = !blocked && PlanLogic.ready(task, today: model.today)
            let removable = !blocked && (PlanLogic.explicitStage(task) != "none" || PlanLogic.isParked(task))
            if hover, ready || removable {
                let busy = model.busy.contains(task.id) || app.busyIds.contains(task.id)
                HStack(spacing: 4) {
                    if ready {
                        Button { Task { await model.updatePlanning(task, flags: ["active": true]) } } label: {
                            Text("Start").font(.system(size: 12)).foregroundStyle(Palette.accent)
                                .padding(.leading, 14)
                                .background(LinearGradient(colors: [Palette.surface.opacity(0), Palette.surface],
                                                           startPoint: .leading, endPoint: UnitPoint(x: 0.4, y: 0.5)))
                        }
                        .buttonStyle(.kitBare)
                        .disabled(busy)
                        .accessibilityLabel("Start: \(task.title)")
                    }
                    if removable {
                        Button { Task { await OutcomeMoves.unplan(task) } } label: {
                            Image(systemName: "xmark")
                        }
                        .buttonStyle(.kitIcon(size: 18))
                        .background(RoundedRectangle(cornerRadius: 6).fill(Palette.surface))
                        .disabled(busy)
                        .help("Remove from Plan")
                        .accessibilityLabel("Remove from Plan: \(task.title)")
                    }
                }
                .padding(.trailing, 25)
            }
        }
        .padding(.leading, 9)
        .padding(.trailing, 6)
        .padding(.vertical, 9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 9, style: .continuous).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(hover ? Palette.border : Palette.line))
        .shadow(color: .black.opacity(hover ? 0.07 : 0.03), radius: hover ? 6 : 2, y: hover ? 3 : 1)
        .overlay(alignment: .top) {
            if dropAbove { Capsule().fill(Palette.accent).frame(height: 3).offset(y: -6) }
        }
        .opacity(model.busy.contains(task.id) ? 0.5 : 1)
        // feature: plan.dependencies
        // Plan's cards and steps open the task details, whose Depends on section picks dependencies from every
        // loaded task, as on the web.
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .onTapGesture { Task { await app.openTask(task.id) } }
        .kitDraggableRow(task.id, radius: 9, enabled: !blocked) {
            HStack(alignment: .top, spacing: 9) {
                Capsule().fill(AreaChip.color(area)).frame(width: 3).padding(.vertical, 2)
                Text(PlanLogic.displayedTitle(task.title))
                    .font(.system(size: 13.5, weight: .medium)).foregroundStyle(Palette.fg)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.leading, 9)
            .padding(.trailing, 6)
            .padding(.vertical, 9)
        }
        // feature: plan.board.lane-order
        // A card of this lane dropped on another takes its place; one from another lane moves here.
        .dropDestination(for: String.self) { ids, _ in
            guard !blocked, let id = ids.first, id != task.id, let dragged = model.byId[id] else { return false }
            if let from = laneTasks.firstIndex(where: { $0.id == id }), let to = laneTasks.firstIndex(where: { $0.id == task.id }) {
                Task { await model.reorderLane(lane, laneTasks: laneTasks, from: from, to: to) }
            } else {
                Task { await OutcomeMoves.move(dragged, to: lane) }
            }
            return true
        } isTargeted: { dropAbove = $0 && !blocked }
    }

    private var meta: some View {
        let deadline = task.deadline.isEmpty ? [] : [Text("Deadline \(TaskDates.label(task.deadline, today: model.today))")
            .foregroundColor(task.deadline < model.today ? Palette.danger : Palette.muted)]
        var parts: [Text] = []
        if blocked {
            // The deadline first, as on the web: the line may end in an ellipsis.
            let waits = PlanLogic.blockedText(task, model.byId)
            parts = deadline + (waits.isEmpty ? [] : [Text(waits)])
        } else {
            if lane == "parked", PlanLogic.ready(task, today: model.today) {
                parts.append(Text(task.dependencies.isEmpty ? "Start now" : "Prerequisites completed").foregroundColor(Palette.warn))
            }
            parts += [stepsLine] + deadline
        }
        if !task.keyResultTitle.isEmpty { parts.append(Text(Image(systemName: "target")) + Text(" \(task.keyResultTitle)")) }
        return parts.dropFirst().reduce(parts.first ?? stepsLine) { $0 + Text("  ·  ") + $1 }
        .font(.system(size: 12))
        .foregroundStyle(Palette.muted)
        .lineLimit(2)
    }

    /// The steps line both clients write (UiSpec.planCardSteps, fixtures/ui.json planCard).
    private var stepsLine: Text {
        let steps = PlanLogic.steps(of: task, in: planTasks).filter { !$0.completed }
        let planned = model.plannedThisWeek
        return Text(UiSpec.planCardSteps(steps.count, planned: steps.filter { planned.contains($0.id) }.count,
                                         noArea: PlanLogic.effectiveArea(task, model.byId) == "unassigned"))
    }
}

// feature: plan.weekly-bets
// ui: plan/bets
/// This week's bets (WeeklyGoals): Work and Personal side by side in one card, each a line of text with an optional
/// key result and, on Plan, how many of the area's commitment slots the week uses.
struct WeeklyBets: View {
    @Environment(\.pageWidth) private var pageWidth
    @State private var model = PlanningModel.shared
    @State private var drafts: [String: String] = [:]
    /// The bets' week (a Monday); this week when empty. The weekly review writes next week's on Saturday.
    var week = ""
    /// Committed outcomes per area, for the slot meters (Plan only).
    var counts: [String: Int]?

    private var shownWeek: String { week.isEmpty ? model.plan.weekStart : week }

    var body: some View {
        // Side by side while each half keeps about 260 pt; stacked in a very narrow page.
        let compact = pageWidth < 620
        let layout = compact ? AnyLayout(VStackLayout(alignment: .leading, spacing: 14))
            : AnyLayout(HStackLayout(alignment: .top, spacing: 18))
        layout {
            half("work", "Work bet", limit: 5)
            Rectangle().fill(Palette.line).frame(width: compact ? nil : 1, height: compact ? 1 : nil)
            half("personal", "Personal bet", limit: 3)
        }
        // Both halves and the rule between them take the taller half's height.
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.line))
        .shadow(color: .black.opacity(0.04), radius: 8, y: 4)
        .holdsUpdate(drafts.contains { area, text in text != (bet(area)?.text ?? "") })
    }

    private func bet(_ area: String) -> TasksApi.WeeklyBet? {
        model.plan.weeklyBets.first { $0.area == area && $0.weekStart == shownWeek }
    }

    private func half(_ area: String, _ title: String, limit: Int) -> some View {
        let bet = bet(area)
        let draft = drafts[area]
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 7) {
                Circle().fill(AreaChip.color(area)).frame(width: 7, height: 7)
                Text(title).font(.system(size: 12.5, weight: .medium)).foregroundStyle(Palette.muted)
                Spacer(minLength: 6)
                if let counts { CommitMeter(title: area == "work" ? "Work" : "Personal", count: counts[area] ?? 0, limit: limit,
                                            color: AreaChip.color(area)) }
            }
            KitTextField(prompt: "What would make this week a win?", text: Binding(
                get: { draft ?? bet?.text ?? "" },
                set: { drafts[area] = $0 }
            ), font: .system(size: 16, weight: .semibold), bare: true, height: 30) { save(area) }
            HStack(spacing: 8) {
                GoalField(label: "", keyResultId: Binding(
                    get: { bet?.keyResultId ?? "" },
                    set: { value in
                        Task { await model.setBet(area: area, text: drafts[area] ?? bet?.text ?? "", keyResultId: value, week: shownWeek) }
                    }
                ), title: bet?.keyResultTitle ?? "", placeholder: "Link a goal")
                .padding(.leading, -8)
                Spacer(minLength: 0)
                if let draft, draft != (bet?.text ?? "") {
                    Button("Cancel") { drafts[area] = nil }.buttonStyle(.kit(.quiet, small: true))
                    Button("Save") { save(area) }.buttonStyle(.kit(.primary, small: true))
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func save(_ area: String) {
        guard let text = drafts[area] else { return }
        Task {
            // A refusal keeps the draft, and so does typing on while it was saved.
            guard await model.setBet(area: area, text: text, week: shownWeek), drafts[area] == text else { return }
            drafts[area] = nil
        }
    }
}

// feature: plan.week
/// Week (PlanningWeek): pick a commitment, see its steps (Add steps), drag them onto the seven days; a day lists
/// what is planned on it and takes a step back off.
struct PlanWeek: View {
    @Environment(AppModel.self) private var app
    @Environment(\.compactPage) private var compact
    @State private var model = PlanningModel.shared
    @Binding var selected: String
    let committed: [TaskItem]
    /// The plan without what waits, which the week leaves out of its steps, Quick tasks and days.
    let plan: PlanLogic.Visibility

    var body: some View {
        let week = model.shownWeek
        let outcome = committed.first { $0.id == selected } ?? committed.first
        VStack(alignment: .leading, spacing: 16) {
            let layout = compact ? AnyLayout(VStackLayout(alignment: .leading, spacing: 12))
                : AnyLayout(HStackLayout(alignment: .top, spacing: 12))
            layout {
                commitments(outcome)
                if let outcome { steps(outcome, week: week) }
            }
            QuickTray(tasks: PlanLogic.quickTray(
                plan.tasks, today: model.today, queued: queued(week),
                steps: outcome.map { PlanLogic.steps(of: $0, in: plan.tasks).filter { !PlanLogic.isParked($0) } } ?? []))
            HStack(spacing: 4) {
                Button {
                    Task { await model.loadWeek(TaskDates.shift(week, days: -7)) }
                } label: {
                    Image(systemName: "chevron.left")
                }
                .buttonStyle(.kitIcon(size: 28))
                .help("Previous week")
                .accessibilityLabel("Previous week")
                Text("Week of \(TaskDates.longDate(week))").font(.system(size: 14, weight: .semibold)).foregroundStyle(Palette.fg)
                    .padding(.horizontal, 4)
                Button {
                    Task { await model.loadWeek(TaskDates.shift(week, days: 7)) }
                } label: {
                    Image(systemName: "chevron.right")
                }
                .buttonStyle(.kitIcon(size: 28))
                .help("Next week")
                .accessibilityLabel("Next week")
                if !model.week.isEmpty {
                    Button("This week") { Task { await model.loadWeek("") } }
                        .buttonStyle(.kit(.quiet, small: true))
                }
            }
            let days = (0..<7).map { TaskDates.shift(week, days: $0) }
            // Seven equal columns when they fit at 116 pt each; otherwise the days scroll sideways.
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: 8) {
                    ForEach(days, id: \.self) { day in PlanDay(day: day, hidden: plan.hidden).frame(minWidth: 116, idealWidth: 116, maxWidth: .infinity) }
                }
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(alignment: .top, spacing: 8) {
                        ForEach(days, id: \.self) { day in PlanDay(day: day, hidden: plan.hidden).frame(width: 150) }
                    }
                }
            }
        }
    }

    // ui: plan/week.committed
    private func commitments(_ outcome: TaskItem?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("Committed").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
                .padding(.horizontal, 6).padding(.bottom, 6)
            if committed.isEmpty {
                Text("Nothing committed this week.").font(.system(size: 12.5)).foregroundStyle(Palette.muted).padding(.horizontal, 6)
            }
            ForEach(committed, id: \.id) { task in
                Button {
                    selected = task.id
                } label: {
                    HStack(alignment: .top, spacing: 8) {
                        Circle().fill(AreaChip.color(PlanLogic.effectiveArea(task, model.byId))).frame(width: 7, height: 7).padding(.top, 5)
                        Text(PlanLogic.displayedTitle(task.title)).font(.system(size: 13))
                            .foregroundStyle(task.id == outcome?.id ? Palette.accentFg : Palette.fg)
                            .lineLimit(2)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .padding(.horizontal, 6)
                    .padding(.vertical, 6)
                    .background(RoundedRectangle(cornerRadius: 7).fill(task.id == outcome?.id ? Palette.accentBg : Color.clear))
                    .contentShape(Rectangle())
                }
                .buttonStyle(KitHoverFill())
            }
        }
        .padding(10)
        .frame(width: compact ? nil : 260, alignment: .leading)
        .frame(maxWidth: compact ? .infinity : nil, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Palette.surface2))
    }

    private func steps(_ outcome: TaskItem, week: String) -> some View {
        let steps = PlanLogic.steps(of: outcome, in: plan.tasks).filter { !$0.completed }
        let planned = plannedDays(week)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Next steps").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
                Text(PlanLogic.displayedTitle(outcome.title)).font(.system(size: 12.5)).foregroundStyle(Palette.muted).lineLimit(1)
                Spacer(minLength: 6)
                Button("Details") { Task { await app.openTask(outcome.id) } }.buttonStyle(.kitLink)
            }
            .padding(.bottom, 2)
            ForEach(steps, id: \.id) { step in
                StepCard(step: step, plannedDay: planned[step.id])
            }
            if steps.isEmpty { Text("No open steps.").font(.system(size: 12.5)).foregroundStyle(Palette.muted) }
            // Keyed by the commitment: choosing another one closes it and drops the draft (AddStep). A Standalone or
            // Quick commitment is one action of its own, so it takes no new steps.
            if PlanLogic.takesSteps(outcome) { AddStepRow(outcome: outcome).id(outcome.id) }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.line))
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

// ui: plan/steps.order
/// One open step under Next steps, a whole-width card: its grip, title, day and estimate, Complete, and Delete on
/// hover. It drags as a lifted copy of the whole card onto a day, or onto a sibling step to take that place (a line
/// shows where); the card left behind is a dashed origin. Once planned this week it shows the day and stays put.
private struct StepCard: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    let step: TaskItem
    let plannedDay: String?
    @State private var hover = false

    var body: some View {
        let planned = plannedDay != nil
        let busy = model.busy.contains(step.id) || app.busyIds.contains(step.id)
        HStack(spacing: 8) {
            face(planned: planned)
            if hover {
                // feature: plan.steps.delete
                Button {
                    Task { try? await app.deleteTask(step) }
                } label: {
                    Image(systemName: "trash")
                }
                .buttonStyle(.kitIcon(size: 22))
                .disabled(busy)
                .help("Delete step")
                .accessibilityLabel("Delete step \(step.title)")
            }
            CompleteButton(task: step, busy: busy, size: 16) {
                Task { await app.complete(step) }
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 8).fill(hover ? Palette.hover : Palette.surface2))
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .onTapGesture { Task { await app.openTask(step.id) } }
        .help(planned ? "Already planned this week" : "Drag onto a day, or onto another step to move it there")
        // Steps already arranged this week are greyed and stay put.
        .kitDraggableRow(step.id, enabled: !planned && !busy) {
            face(planned: false).padding(.horizontal, 9).padding(.vertical, 7)
        }
        // feature: plan.steps.reorder
        .kitReorderDrop(step.id) { dragged in
            guard let other = model.byId[dragged] else { return false }
            return other.parentId == step.parentId && other.projectId == step.projectId
        } perform: { dragged, after in
            Task { await model.reorderStep(dragged, onto: step.id, after: after) }
        }
    }

    private func face(planned: Bool) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "line.3.horizontal").font(.system(size: 11)).foregroundStyle(Palette.tick)
                .opacity(planned ? 0.3 : 1)
            Text(step.title).font(.system(size: 13)).foregroundStyle(planned ? Palette.muted : Palette.fg).lineLimit(1)
            Spacer(minLength: 6)
            if let plannedDay { KitChip(title: TaskDates.shortWeekday(plannedDay), icon: "calendar") }
            if step.durationMinutes > 0 {
                Text(TaskDates.minutes(step.durationMinutes)).font(.system(size: 12)).foregroundStyle(Palette.muted)
            }
        }
    }
}

// feature: plan.add-steps
// ui: plan/steps.add
/// Next steps' last row (AddStep): Todoist's own "Add step" row, which opens a one-line input in its place with the
/// new step's time beside it (30 min unless another is chosen). Return adds the typed lines as steps of the
/// commitment, clears the input and keeps it open for the next; Return with nothing typed, Escape or Cancel closes
/// it. PlanPage keys it by the commitment, so a draft never moves to another one.
private struct AddStepRow: View {
    @State private var model = PlanningModel.shared
    let outcome: TaskItem
    @State private var open = false
    @State private var text = ""
    @State private var minutes = 30
    @State private var hover = false

    var body: some View {
        if open {
            HStack(alignment: .top, spacing: 8) {
                KitTextField(prompt: "Step name (paste several lines for several steps)", text: $text, axis: .vertical,
                             lines: 1...5, autofocus: true, onSubmit: add)
                KitSelect(selection: $minutes, options: [15, 30, 60, 90].map { KitOption(value: $0, title: TaskDates.minutes($0)) },
                          width: 120)
                    .fixedSize()
                    .accessibilityLabel("Step estimate")
                Button("Add", action: add)
                    .buttonStyle(.kit(.primary, small: true))
                    .padding(.top, 3)
                    .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("Cancel", action: close)
                    .buttonStyle(.kit(.quiet, small: true))
                    .padding(.top, 3)
            }
            .padding(.top, 4)
            .onExitCommand(perform: close)
            .holdsUpdate(!text.isEmpty)
        } else {
            Button {
                open = true
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "plus").font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.accent)
                    Text("Add steps").font(.system(size: 13)).foregroundStyle(hover ? Palette.accent : Palette.muted)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 7)
                .contentShape(Rectangle())
            }
            .buttonStyle(.kitBare)
            .onHover { hover = $0 }
        }
    }

    private func add() {
        let titles = PastedTasks.titles(text)
        guard !titles.isEmpty else { return close() }
        let estimate = minutes
        text = ""
        Task {
            let left = await model.addSteps(to: outcome, titles: titles, minutes: estimate)
            guard !left.isEmpty else { return }
            // What was not added comes back, above what was typed since.
            text = (left + (text.isEmpty ? [] : [text])).joined(separator: "\n")
            minutes = estimate
            open = true
        }
    }

    private func close() {
        text = ""
        minutes = 30
        open = false
    }
}

// feature: plan.quick-tray
// ui: plan/quick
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
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("Quick tasks").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
                    Text("\(tasks.count)").font(.system(size: 12)).foregroundStyle(Palette.muted)
                    if tasks.count > shownCount {
                        Button(expanded ? "Show fewer" : "\(tasks.count - shownCount) more") { expanded.toggle() }
                            .buttonStyle(.kitLink)
                    }
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 210), spacing: 8)], alignment: .leading, spacing: 8) {
                    ForEach(expanded ? tasks : Array(tasks.prefix(shownCount)), id: \.id) { task in
                        card(task)
                    }
                }
            }
        }
    }

    /// A card's own time in small type, as calendar cards show theirs: its clock time, else its estimate.
    private func amount(_ task: TaskItem) -> String {
        let time = TaskDates.clock(task.dueDatetime, task.dueTimezone.isEmpty ? app.timeZone : task.dueTimezone)
        if !time.isEmpty { return time }
        return task.durationMinutes > 0 ? TaskDates.minutes(task.durationMinutes) : ""
    }

    @ViewBuilder private func amountLabel(_ task: TaskItem) -> some View {
        let value = amount(task)
        if !value.isEmpty {
            Text(value).font(.system(size: 11)).foregroundStyle(Palette.muted).monospacedDigit().fixedSize()
        }
    }

    private func card(_ task: TaskItem) -> some View {
        let area = PlanLogic.effectiveArea(task, model.byId)
        // Its session is running or paused, so it cannot move.
        let timing = model.timer.taskId == task.id && (model.timer.state == .running || model.timer.state == .paused)
        return HStack(spacing: 8) {
            Capsule().fill(AreaChip.color(area)).frame(width: 3, height: 18)
            Text(PlanLogic.displayedTitle(task.title)).font(.system(size: 13)).foregroundStyle(Palette.fg).lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .onTapGesture { Task { await app.openTask(task.id) } }
            amountLabel(task)
            CompleteButton(task: task, busy: model.busy.contains(task.id)) {
                Task {
                    await app.complete(task)
                    await model.load(week: model.week)
                }
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 9).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(Palette.line))
        .help(timing ? "Stop the current session before moving this step" : "Drag onto a day")
        // Its session is running or paused, so it stays put.
        .kitDraggableRow(task.id, radius: 9, enabled: !timing) {
            HStack(spacing: 8) {
                Capsule().fill(AreaChip.color(area)).frame(width: 3, height: 18)
                Text(PlanLogic.displayedTitle(task.title)).font(.system(size: 13)).foregroundStyle(Palette.fg).lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                amountLabel(task)
            }
            .padding(.horizontal, 9)
        }
    }
}

// feature: plan.day-queue
// ui: plan/week.days
/// One day of the planning week: a tinted column with its queue and estimates; drop a step here; remove one.
struct PlanDay: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    let day: String
    /// What waits (PlanLogic.visibility): still in the day's queue, and on Focus, but not shown here.
    let hidden: Set<String>
    @State private var targeted = false

    private func shown(_ ids: [String]) -> [String] {
        ids.filter { !hidden.contains($0) && !hidden.contains(model.focusTasks[$0]?.parentId ?? "") }
    }

    var body: some View {
        let queue = shown(model.day(day)?.taskIds ?? [])
        let done = shown(model.day(day)?.doneTaskIds ?? [])
        let total = queue.reduce(0) { $0 + model.minutes($1) }
        let today = day == model.today
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(today ? "Today" : TaskDates.shortWeekday(day)).font(.system(size: 12, weight: .semibold))
                    .lineLimit(1).fixedSize()
                Text(TaskDates.dayNumber(day)).font(.system(size: 16, weight: .bold)).monospacedDigit().fixedSize()
                Spacer(minLength: 2)
                if total > 0 {
                    Text(TaskDates.minutes(total)).font(.system(size: 11.5)).foregroundStyle(Palette.muted).lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
            }
            .foregroundStyle(today ? Palette.accentFg : Palette.fg)
            .padding(.horizontal, 2)
            .padding(.bottom, 2)
            ForEach(queue, id: \.self) { id in
                DayItem(id: id, day: day)
            }
            ForEach(done, id: \.self) { id in
                let parent = model.dayMeta(id, timeZone: app.timeZone).parent
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    Image(systemName: "checkmark").font(.system(size: 9.5, weight: .bold))
                    VStack(alignment: .leading, spacing: 1) {
                        Text(PlanLogic.displayedTitle(model.title(id))).lineLimit(1)
                        if !parent.isEmpty { Text(parent).font(.system(size: 10.5)).lineLimit(1).help(parent) }
                    }
                }
                .font(.system(size: 11.5))
                .foregroundStyle(Palette.subtle)
                .padding(.horizontal, 4)
            }
            if queue.isEmpty, done.isEmpty {
                Text(day >= model.today ? "Drop a step" : "Nothing planned")
                    .font(.system(size: 11.5)).foregroundStyle(Palette.subtle)
                    .frame(maxWidth: .infinity, minHeight: 40)
            }
        }
        .padding(8)
        .frame(maxWidth: .infinity, minHeight: 190, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 11, style: .continuous)
            .fill(targeted ? Palette.accentBg : (today ? Palette.accentBg.opacity(0.45) : Palette.surface2)))
        .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous)
            .strokeBorder(targeted ? Palette.accent : Color.clear, lineWidth: 1.5))
        .animation(.easeOut(duration: 0.12), value: targeted)
        .dropDestination(for: String.self) { ids, _ in
            KitDrag.shared.end()
            guard let id = ids.first, day >= model.today else { return false }
            let source = model.dragSource(id)
            Task { await model.move(id, from: source, to: day) }
            return true
        } isTargeted: { targeted = $0 && day >= model.today }
    }
}

// ui: plan/week.step-outcome
/// A step planned on a day: a small white card that drags to another day or to another place in its day; × takes
/// it off.
private struct DayItem: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    let id: String
    let day: String
    @State private var hover = false

    var body: some View {
        HStack(alignment: .top, spacing: 4) {
            face
            if day >= model.today, hover {
                Button {
                    Task { await model.move(id, from: day, to: "") }
                } label: {
                    Image(systemName: "xmark")
                }
                .buttonStyle(.kitIcon(size: 18))
                .help("Remove from this day")
                .accessibilityLabel("Remove from this day")
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 7).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Palette.line))
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .onTapGesture { Task { await app.openTask(id) } }
        .kitDraggableRow(id, day: day, radius: 7) { face.padding(.horizontal, 7) }
        // A step dropped on a card goes above or below it, from this day, another day or Next steps (as on the web).
        .kitReorderDrop(id) { _ in day >= model.today } perform: { dragged, after in
            let source = model.dragSource(dragged)
            Task { await place(dragged, from: source, after: after) }
        }
    }

    /// MoveFocusStep with the card it now stands before ("" = the end of the day).
    private func place(_ dragged: String, from source: String, after: Bool) async {
        let queue = model.day(day)?.taskIds ?? []
        var before = id
        if after {
            let next = (queue.firstIndex(of: id) ?? queue.count) + 1
            before = next < queue.count ? queue[next] : ""
        }
        guard before != dragged else { return }
        _ = await model.move(dragged, from: source, to: day, before: before)
    }

    /// Title, then a small line with the outcome it serves (several outcomes' steps share a day) and its time or
    /// estimate, as on the web's calendar.
    private var face: some View {
        let meta = model.dayMeta(id, timeZone: app.timeZone)
        return VStack(alignment: .leading, spacing: 2) {
            Text(PlanLogic.displayedTitle(model.title(id))).font(.system(size: 12)).foregroundStyle(Palette.fg)
                .lineLimit(2)
            HStack(spacing: 6) {
                Text(meta.parent).lineLimit(1).truncationMode(.tail).help(meta.parent)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text(meta.amount).monospacedDigit().fixedSize()
            }
            .font(.system(size: 10.5))
            .foregroundStyle(Palette.muted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A card's outcome area as a small tinted chip (Work, Personal, Not set).
struct AreaChip: View {
    let area: String

    /// The area's edge colour on an outcome card (the web's --area-color: --pc-area-work, --pc-area-personal, and the
    /// line colour for none).
    static func color(_ area: String) -> Color {
        switch area {
        case "work": Palette.areaWork
        case "personal": Palette.areaPersonal
        default: Palette.line
        }
    }

    /// The area's name, also used where a day card is its own outcome.
    static func title(_ area: String) -> String {
        switch area {
        case "work": "Work"
        case "personal": "Personal"
        default: "Not set"
        }
    }

    var body: some View {
        let (fg, bg): (Color, Color) = switch area {
        case "work": (Palette.hueBlueFg, Palette.hueBlueBg)
        case "personal": (Palette.hueGreenFg, Palette.hueGreenBg)
        default: (Palette.muted, Palette.line)
        }
        Text(Self.title(area))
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
    var dot: Color?
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                if let dot { Circle().fill(dot).frame(width: 6, height: 6) }
                Text(title)
            }
            .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
            .foregroundStyle(selected ? Palette.accentFg : Palette.fg2)
            .padding(.horizontal, 11)
            .frame(height: 28)
            .background(Capsule().fill(selected ? Palette.accentBg : (hover ? Palette.hover : Color.clear)))
            .overlay(Capsule().strokeBorder(selected ? Color.clear : Palette.line))
            .contentShape(Capsule())
        }
        .buttonStyle(.kitBare)
        .onHover { hover = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// How many of the week's commitment slots an area uses, as a row of small bars ("1 of 5").
struct CommitMeter: View {
    let title: String
    let count: Int
    let limit: Int
    let color: Color

    var body: some View {
        HStack(spacing: 8) {
            Text("\(count) of \(limit)").font(.system(size: 12)).monospacedDigit()
                .foregroundStyle(count > limit ? Palette.danger : Palette.muted)
                .lineLimit(1).fixedSize()
            HStack(spacing: 3) {
                ForEach(0..<max(limit, count), id: \.self) { index in
                    Capsule()
                        .fill(index < count ? (index >= limit ? Palette.danger : color) : Palette.track)
                        .frame(width: 16, height: 5)
                }
            }
        }
        .fixedSize()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(title): \(count) of \(limit) commitments")
    }
}
