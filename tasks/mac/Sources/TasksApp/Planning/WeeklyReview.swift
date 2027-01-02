import SwiftUI
import TasksKit

// feature: plan.weekly-review
// ui: plan/review
/// Plan's weekly review (planning-ui WeeklyReview): mail still to clarify, deadlines without a start-ahead, commitments
/// with nothing planned, the someday list, on the last day before the weekly reset the commitments to keep, and on
/// Saturday next week's bets (on Sunday this week's). It only guides: every write is one of the existing single-task actions, made when clicked. Ticked lines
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
        let goals = WeeklyReset.reviewLine(week: week, today: today, reset: model.plan.commitmentReset?.resetDate ?? "")
        let title5 = ["next": "Next week's commitments and goals", "this": "This week's goals"][goals.bets] ?? "Commitments to keep"
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 9) {
                Image(systemName: "checklist").font(.system(size: 14, weight: .medium)).foregroundStyle(Palette.accent)
                Text("Weekly review").font(.system(size: 15, weight: .semibold)).foregroundStyle(Palette.fg)
                Text("Week of \(TaskDates.longDate(week))").font(.system(size: 12.5)).foregroundStyle(Palette.muted).lineLimit(1)
                Spacer()
                Button { onClose() } label: { Image(systemName: "xmark") }
                    .buttonStyle(.kitIcon(size: 26))
                    .help("Close")
                    .accessibilityLabel("Close the weekly review")
            }
            .padding(.bottom, 6)
            line(1, "Mail to clarify") {
                count(facts?.mailPendingCount.map(String.init) ?? "—")
                Button("Open") { app.route = Route(page: .mail) }.buttonStyle(.kitLink)
            }
            if !noLead.isEmpty {
                line(6, "\(noLead.count) \(noLead.count == 1 ? "deadline has" : "deadlines have") no start-ahead set") {
                    toggle(6, "Show")
                } items: {
                    ForEach(noLead, id: \.id) { task in
                        HStack(spacing: 10) {
                            title(task)
                            Text("Deadline \(TaskDates.label(task.deadline, today: today))")
                                .font(.system(size: 12))
                                .foregroundStyle(task.deadline < today ? Palette.danger : Palette.muted)
                                .lineLimit(1)
                            Spacer(minLength: 8)
                            KitSelect(selection: Binding(
                                get: { task.leadDays },
                                set: { days in Task { await model.updateLead(task, deadline: task.deadline, leadDays: days) } }
                            ), options: [0, 1, 3, 7, 14, 30].map { days in
                                KitOption(value: days, title: days == 0 ? "No lead" : "\(days) \(days == 1 ? "day" : "days") ahead")
                            }, width: 160)
                            .frame(width: 130)
                            .disabled(model.busy.contains(task.id))
                        }
                    }
                }
            }
            line(3, "Commitments not planned") {
                count("\(unscheduled.count)")
                if let first = unscheduled.first { Button("Plan steps") { onPlanSteps(first.id) }.buttonStyle(.kitLink) }
            }
            line(4, "Someday") {
                count("\(someday.count)")
                if !someday.isEmpty { toggle(4, "Show") }
            } items: {
                ForEach(someday.prefix(somedayShown), id: \.id) { task in
                    HStack(spacing: 8) {
                        title(task)
                        Text(PlanLogic.untouchedText(task)).font(.system(size: 12)).foregroundStyle(Palette.muted).lineLimit(1)
                        Spacer(minLength: 8)
                        Button("Move to this month") {
                            // Into this month takes a parked task out of Parked too.
                            Task {
                                await model.updatePlanning(
                                    task, stage: "monthly", flags: PlanLogic.isParked(task) ? ["parked": false] : [:])
                            }
                        }
                        .buttonStyle(.kit(.secondary, small: true))
                        .fixedSize()
                        .disabled(model.busy.contains(task.id))
                        Button("Keep") { save { $0.kept.append(task.id) } }.buttonStyle(.kit(.quiet, small: true)).fixedSize()
                    }
                }
            }
            if goals.keep || !goals.bets.isEmpty {
                line(5, title5) {
                    if goals.keep, !committed.isEmpty {
                        let toKeep = committed.filter { !model.plan.nextWeekTaskIds.contains($0.id) }
                        toggle(5, "Choose commitments to keep (\(toKeep.count))")
                    }
                } items: {
                    if goals.keep { keepRows(committed) }
                    if !goals.note.isEmpty { Text(goals.note).font(.system(size: 12)).foregroundStyle(Palette.muted) }
                    if !goals.bets.isEmpty { WeeklyBets(week: goals.bets == "next" ? TaskDates.shift(week, days: 7) : week) }
                }
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Next week's commitments and goals").font(.system(size: 13.5, weight: .semibold)).foregroundStyle(Palette.muted)
                    Text(goals.note).font(.system(size: 12)).foregroundStyle(Palette.subtle)
                }
                .padding(.leading, 27)
                .padding(.vertical, 8)
            }
            HStack {
                Button("GTD overview") { app.route = Route(page: .gtd) }.buttonStyle(.kitLink)
                Spacer()
                if let reviewTask = facts.flatMap({ facts in model.byId[facts.reviewTaskId] }), !reviewDone {
                    Button("Finish review") {
                        Task {
                            if await app.complete(reviewTask) == nil { reviewDone = true }
                        }
                    }
                    .buttonStyle(.kit(.primary, small: true))
                } else if !(facts?.reviewTaskId ?? "").isEmpty {
                    // Tasks no longer creates a weekly review task (2026-12-07): without one there is nothing to finish.
                    Text("Review task completed").font(.system(size: 12.5)).foregroundStyle(Palette.muted)
                }
            }
            .padding(.top, 8)
        }
        .padding(18)
        .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.line))
        .shadow(color: .black.opacity(0.05), radius: 10, y: 5)
        .task(id: week) {
            progress = ReviewProgress.load(week)
            guard !week.isEmpty else { return }
            facts = try? await model.api.getWeeklyReview(.with { $0.name = "weeklyReviews/\(week)" })
        }
    }

    /// The last day before the weekly reset: each commitment, kept over it with a click.
    @ViewBuilder private func keepRows(_ committed: [TaskItem]) -> some View {
        Text("Commitments kept for next week stay; the rest go back to Week at midnight. Goals are saved for each week and never cleared.")
            .font(.system(size: 12)).foregroundStyle(Palette.muted)
        ForEach(shown.contains(5) ? committed : [], id: \.id) { task in
            HStack {
                Text(PlanLogic.displayedTitle(task.title)).font(.system(size: 13)).foregroundStyle(Palette.fg).lineLimit(1)
                Spacer(minLength: 8)
                if model.plan.nextWeekTaskIds.contains(task.id) {
                    KitChip(title: "Kept for next week", icon: "checkmark", tone: .ok).fixedSize()
                } else {
                    // Sending the commitment again on that day keeps it over the reset.
                    Button("Keep for next week") { Task { await model.updatePlanning(task, stage: "committed") } }
                        .buttonStyle(.kit(.secondary, small: true))
                        .fixedSize()
                        .disabled(model.busy.contains(task.id))
                }
            }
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
        Button {
            Task { await app.openTask(task.id) }
        } label: {
            Text(PlanLogic.displayedTitle(task.title)).font(.system(size: 13)).foregroundStyle(Palette.fg).lineLimit(1)
        }
        .buttonStyle(.kitBare)
    }

    private func count(_ value: String) -> some View {
        Text(value).font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.muted)
            .padding(.horizontal, 7)
            .padding(.vertical, 1)
            .background(Capsule().fill(Palette.surface2))
    }

    private func toggle(_ index: Int, _ label: String) -> some View {
        Button(shown.contains(index) ? "Hide" : label) {
            withAnimation(.easeOut(duration: 0.16)) {
                if shown.contains(index) { shown.remove(index) } else { shown.insert(index) }
            }
        }
        .buttonStyle(.kitLink)
    }

    /// One review line: its tick box, title and summary, and its items while shown.
    private func line<Summary: View, Items: View>(
        _ index: Int, _ title: String, @ViewBuilder summary: () -> Summary, @ViewBuilder items: () -> Items
    ) -> some View {
        let ticked = progress.lines.contains(index)
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                KitCheckbox(isOn: Binding(
                    get: { ticked },
                    set: { value in save { $0.lines = value ? $0.lines + [index] : $0.lines.filter { $0 != index } } }
                ), round: true)
                .help("Reviewed")
                .accessibilityLabel("Reviewed: \(title)")
                Text(title).font(.system(size: 13.5, weight: .semibold)).strikethrough(ticked, color: Palette.subtle)
                    .foregroundStyle(ticked ? Palette.muted : Palette.fg)
                summary()
                Spacer()
            }
            if shown.contains(index) || index == 5 {
                VStack(alignment: .leading, spacing: 8) { items() }.padding(.leading, 27)
            }
        }
        .padding(.vertical, 8)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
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
