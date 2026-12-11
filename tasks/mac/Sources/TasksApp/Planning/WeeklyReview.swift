import SwiftUI
import TasksKit

// feature: plan.weekly-review
/// Plan's weekly review (planning-ui WeeklyReview): mail still to clarify, deadlines without a start-ahead, commitments
/// with nothing planned, the someday list, and on Saturday next week's commitments and bets (on Sunday this week's
/// bets). It only guides: every write is one of the existing single-task actions, made when clicked. Ticked lines
/// and kept someday tasks are remembered per week on this Mac.
struct WeeklyReviewPanel: View {
    @Environment(AppModel.self) private var app
    @State private var model = PlanningModel.shared
    /// Week view at this commitment, with its Add steps.
    let onPlanSteps: (String) -> Void
    let onClose: () -> Void
    @State private var facts: TasksApi.WeeklyReview?
    @State private var progress = ReviewProgress()
    @State private var shown: Set<Int> = []
    @State private var reviewDone = false

    private let somedayShown = 10

    var body: some View {
        let week = model.plan.weekStart
        let today = model.today
        let tasks = PlanLogic.visible(model.tasks)
        let noLead = PlanLogic.withoutLead(tasks)
        let committed = PlanLogic.committed(tasks, laneOrders: laneOrders)
        let unscheduled = PlanLogic.unscheduledCommitments(committed, tasks: tasks, queued: queued(week))
        let someday = PlanLogic.oldestUntouched(tasks, flags: PlanLogic.somedayFlags)
            .filter { $0.boardStage != "monthly" && !progress.kept.contains($0.id) }
        let saturday = TaskDates.shift(week, days: 5) == today
        // The automatic rollover happens on Sunday: the week just begun is this one.
        let sunday = TaskDates.shift(week, days: -1) == today
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Label("Weekly review", systemImage: "checklist").font(.headline)
                Text("Week of \(TaskDates.longDate(week))").foregroundStyle(Palette.muted)
                Spacer()
                Button { onClose() } label: { Image(systemName: "xmark") }.buttonStyle(.borderless).help("Close")
            }
            line(1, "Mail to clarify") {
                Text(facts?.mailPendingCount.map(String.init) ?? "—").monospacedDigit()
                Button("Open") { app.route = Route(page: .mail) }.buttonStyle(.link)
            }
            if !noLead.isEmpty {
                line(6, "\(noLead.count) \(noLead.count == 1 ? "deadline has" : "deadlines have") no start-ahead set") {
                    toggle(6, "Show")
                } items: {
                    ForEach(noLead, id: \.id) { task in
                        HStack {
                            title(task)
                            Text("Deadline \(TaskDates.label(task.deadline, today: today))")
                                .foregroundStyle(task.deadline < today ? Palette.danger : Palette.muted)
                            Spacer()
                            Picker("Start ahead", selection: Binding(
                                get: { task.leadDays },
                                set: { days in Task { await model.updateLead(task, deadline: task.deadline, leadDays: days) } }
                            )) {
                                ForEach([0, 1, 3, 7, 14, 30], id: \.self) { days in
                                    Text(days == 0 ? "No lead" : "\(days) \(days == 1 ? "day" : "days")").tag(days)
                                }
                            }
                            .labelsHidden()
                            .frame(width: 110)
                            .disabled(model.busy.contains(task.id))
                        }
                    }
                }
            }
            line(3, "Commitments not planned") {
                Text("\(unscheduled.count)").monospacedDigit()
                if let first = unscheduled.first { Button("Plan steps") { onPlanSteps(first.id) }.buttonStyle(.link) }
            }
            line(4, "Someday") {
                Text("\(someday.count)").monospacedDigit()
                if !someday.isEmpty { toggle(4, "Show") }
            } items: {
                ForEach(someday.prefix(somedayShown), id: \.id) { task in
                    HStack {
                        title(task)
                        Text(PlanLogic.untouchedText(task)).font(.caption).foregroundStyle(Palette.muted)
                        Spacer()
                        Button("Move to this month") {
                            // Into this month takes a parked task out of Parked too.
                            Task {
                                await model.updatePlanning(
                                    task, stage: "monthly", flags: PlanLogic.isParked(task) ? ["parked": false] : [:])
                            }
                        }
                        .disabled(model.busy.contains(task.id))
                        Button("Keep") { save { $0.kept.append(task.id) } }
                    }
                }
            }
            if saturday {
                line(5, "Next week's commitments and goals") {
                    if !committed.isEmpty {
                        let toKeep = committed.filter { !model.plan.nextWeekTaskIds.contains($0.id) }
                        toggle(5, "Choose commitments to keep (\(toKeep.count))")
                    }
                } items: {
                    Text("Commitments chosen on Saturday stay for next week; the rest reset on Sunday. Goals are kept per week.")
                        .font(.caption).foregroundStyle(Palette.muted)
                    ForEach(shown.contains(5) ? committed : [], id: \.id) { task in
                        HStack {
                            Text(PlanLogic.displayedTitle(task.title))
                            Spacer()
                            if model.plan.nextWeekTaskIds.contains(task.id) {
                                Text("Kept for next week").foregroundStyle(Palette.muted)
                            } else {
                                // Sending the commitment again on Saturday keeps it for next week.
                                Button("Keep for next week") { Task { await model.updatePlanning(task, stage: "committed") } }
                                    .disabled(model.busy.contains(task.id))
                            }
                        }
                    }
                    WeeklyBets(week: TaskDates.shift(week, days: 7))
                }
            } else if sunday {
                line(5, "This week's goals") {
                    EmptyView()
                } items: {
                    WeeklyBets(week: week)
                }
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Next week's commitments and goals").font(.system(size: 13, weight: .semibold))
                    Text("On Saturday, choose commitments to keep and write next week's goals here")
                        .font(.caption).foregroundStyle(Palette.muted)
                }
                .padding(.leading, 26)
            }
            HStack {
                Button("GTD overview") { app.route = Route(page: .gtd) }.buttonStyle(.link)
                Spacer()
                if let reviewTask = facts.flatMap({ facts in model.byId[facts.reviewTaskId] }), !reviewDone {
                    Button("Finish review") {
                        Task {
                            if await app.complete(reviewTask) == nil { reviewDone = true }
                        }
                    }
                    .buttonStyle(.borderedProminent)
                } else if !(facts?.reviewTaskId ?? "").isEmpty {
                    // Tasks no longer creates a weekly review task (2026-12-07): without one there is nothing to finish.
                    Text("Review task completed").foregroundStyle(Palette.muted)
                }
            }
        }
        .padding(14)
        .card()
        .task(id: week) {
            progress = ReviewProgress.load(week)
            guard !week.isEmpty else { return }
            facts = try? await model.api.getWeeklyReview(.with { $0.name = "weeklyReviews/\(week)" })
        }
    }

    private var laneOrders: [String: [String]] {
        Dictionary(model.plan.laneOrders.map { ($0.lane, $0.taskIds) }, uniquingKeysWith: { first, _ in first })
    }

    /// Open steps queued on a day of the week.
    private func queued(_ week: String) -> Set<String> {
        var result = Set<String>()
        for day in model.days where day.day >= week && day.day <= TaskDates.shift(week, days: 6) {
            result.formUnion(day.taskIds)
        }
        return result
    }

    private func save(_ change: (inout ReviewProgress) -> Void) {
        change(&progress)
        progress.save(model.plan.weekStart)
    }

    private func title(_ task: TaskItem) -> some View {
        Button(PlanLogic.displayedTitle(task.title)) { Task { await app.openTask(task.id) } }
            .buttonStyle(.plain)
            .lineLimit(1)
    }

    private func toggle(_ index: Int, _ label: String) -> some View {
        Button(shown.contains(index) ? "Hide" : label) {
            if shown.contains(index) { shown.remove(index) } else { shown.insert(index) }
        }
        .buttonStyle(.link)
    }

    /// One review line: its tick box, title and summary, and its items while shown.
    private func line<Summary: View, Items: View>(
        _ index: Int, _ title: String, @ViewBuilder summary: () -> Summary, @ViewBuilder items: () -> Items
    ) -> some View {
        let ticked = progress.lines.contains(index)
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                Toggle(isOn: Binding(
                    get: { ticked },
                    set: { value in save { $0.lines = value ? $0.lines + [index] : $0.lines.filter { $0 != index } } }
                )) { EmptyView() }
                    .toggleStyle(.checkbox)
                    .help("Reviewed")
                Text(title).font(.system(size: 13, weight: .semibold)).strikethrough(ticked).foregroundStyle(ticked ? Palette.muted : Palette.fg)
                summary()
                Spacer()
            }
            if shown.contains(index) || index == 5 {
                VStack(alignment: .leading, spacing: 6) { items() }.padding(.leading, 26)
            }
        }
    }

    private func line<Summary: View>(_ index: Int, _ title: String, @ViewBuilder summary: () -> Summary) -> some View {
        line(index, title, summary: summary) { EmptyView() }
    }
}

/// One week's review progress: ticked lines and kept someday tasks. IDs only, on this Mac.
struct ReviewProgress: Codable, Equatable {
    var lines: [Int] = []
    var kept: [String] = []

    static func load(_ week: String) -> ReviewProgress {
        guard let data = UserDefaults.standard.data(forKey: "plan.review.\(week)"),
              let value = try? JSONDecoder().decode(ReviewProgress.self, from: data) else { return ReviewProgress() }
        return value
    }

    func save(_ week: String) {
        guard let data = try? JSONEncoder().encode(self) else { return }
        UserDefaults.standard.set(data, forKey: "plan.review.\(week)")
    }
}
