import Charts
import SwiftUI
import TasksKit

// feature: gtd.report
/// GTD (GtdPage): one bounded report per week (Sunday to Saturday, the planning week) or month, by area, shown as
/// Overview, Completion and Time.
struct GtdPage: View {
    @Environment(AppModel.self) private var app
    @State private var tab = "overview"
    @State private var period = "week"
    @State private var anchor = ""
    @State private var area = ""
    @State private var report: TasksApi.GtdReport?
    @State private var loading = false
    @State private var error = ""

    private var today: String { report?.today ?? app.today }
    private var range: (String, String) {
        let date = anchor.isEmpty ? today : anchor
        if period == "week" {
            let start = PlanningDates.weekStart(date)
            return (start, TaskDates.shift(start, days: 6))
        }
        let start = String(date.prefix(7)) + "-01"
        return (start, TaskDates.shift(PlanningDates.monthStart(start, months: 1), days: -1))
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    PageTitle(title: "GTD")
                    Spacer()
                    Button { Task { await read() } } label: { Image(systemName: "arrow.clockwise") }.help("Refresh GTD").disabled(loading)
                }
                Picker("GTD views", selection: $tab) {
                    Text("Overview").tag("overview")
                    Text("Completion").tag("completion")
                    Text("Time").tag("time")
                }
                .pickerStyle(.segmented)
                .frame(width: 320)
                HStack {
                    Button { move(-1) } label: { Image(systemName: "chevron.left") }.help("Previous \(period)")
                    Text(label).font(.headline)
                    Button { move(1) } label: { Image(systemName: "chevron.right") }.help("Next \(period)")
                    Button(period == "week" ? "This week" : "This month") { anchor = "" }.disabled(anchor.isEmpty)
                    Spacer()
                    Picker("GTD period", selection: $period) {
                        Text("Week").tag("week")
                        Text("Month").tag("month")
                    }
                    .pickerStyle(.segmented)
                    .frame(width: 140)
                    Picker("GTD area", selection: $area) {
                        Text("All areas").tag("")
                        Text("Work").tag("work")
                        Text("Personal").tag("personal")
                    }
                    .frame(width: 140)
                }
                if !error.isEmpty { Text(error).foregroundStyle(Palette.danger) }
                if let report {
                    switch tab {
                    case "completion": completion(report)
                    case "time": time(report)
                    default: overview(report)
                    }
                } else if loading {
                    ProgressView().controlSize(.small)
                }
            }
            .padding(28)
            .frame(maxWidth: 980, alignment: .leading)
        }
        .background(Palette.bg)
        .task(id: "\(range.0)/\(range.1)/\(area)") { await read() }
        .onAppear { if app.route.id == "time" || app.route.id == "completion" { tab = app.route.id } }
    }

    private var label: String {
        if period == "month" { return TaskDates.monthYear(range.0) }
        return "\(TaskDates.label(range.0, today: "")) – \(TaskDates.label(range.1, today: ""))"
    }

    private func move(_ direction: Int) {
        let date = anchor.isEmpty ? today : anchor
        anchor = period == "week" ? TaskDates.shift(date, days: direction * 7) : PlanningDates.monthStart(date, months: direction)
    }

    private func read() async {
        loading = true
        defer { loading = false }
        do {
            report = try await app.api.getGtdReport(.with { $0.name = "gtdReport"; $0.startDay = range.0; $0.endDay = range.1; $0.area = area })
            error = ""
        } catch {
            self.error = describeError(error)
        }
    }

    private func metric(_ title: String, _ done: Int, _ total: Int?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.caption).foregroundStyle(Palette.muted)
            if let total {
                Text("\(done)/\(total)").font(.title2.bold())
                ProgressView(value: Double(done), total: Double(max(total, 1)))
            } else {
                Text("\(done)").font(.title2.bold())
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }

    @ViewBuilder
    private func overview(_ report: TasksApi.GtdReport) -> some View {
        HStack(spacing: 10) {
            metric("Planned tasks", report.completedPlannedTaskCount ?? 0, report.plannedTaskCount)
            metric("Planned steps", report.completedPlannedStepCount, report.plannedStepCount)
            metric("Tasks completed", report.taskCompletionCount, nil)
            metric("Steps completed", report.stepCompletionCount, nil)
            metric("Routines", report.routineCompletionCount, nil)
        }
        VStack(alignment: .leading, spacing: 8) {
            Text("Time allocation").font(.headline)
            let total = report.workSeconds + report.personalSeconds + report.unassignedSeconds
            ForEach([("Work", report.workSeconds), ("Personal", report.personalSeconds), ("Not set", report.unassignedSeconds)], id: \.0) { title, seconds in
                HStack {
                    Text(title).frame(width: 80, alignment: .leading)
                    ProgressView(value: Double(seconds), total: Double(max(total, 1)))
                    Text(TaskDates.minutes(seconds / 60)).frame(width: 70, alignment: .trailing).monospacedDigit()
                }
            }
        }
        .padding(14)
        .card()
        progressList(report.tasks.filter { $0.planned }, title: "Task progress")
    }

    @ViewBuilder
    private func completion(_ report: TasksApi.GtdReport) -> some View {
        Chart(report.days, id: \.day) { day in
            BarMark(x: .value("Day", TaskDates.shortWeekday(day.day) + " " + TaskDates.dayNumber(day.day)), y: .value("Tasks", day.taskCompletionCount))
                .foregroundStyle(by: .value("Kind", "Tasks"))
            BarMark(x: .value("Day", TaskDates.shortWeekday(day.day) + " " + TaskDates.dayNumber(day.day)), y: .value("Steps", day.stepCompletionCount))
                .foregroundStyle(by: .value("Kind", "Steps"))
        }
        .chartForegroundStyleScale(["Tasks": Palette.series1, "Steps": Palette.series2])
        .frame(height: 220)
        .padding(14)
        .card()
        progressList(report.tasks.filter { $0.completionCount > 0 || $0.completed }, title: "Completed")
        if report.tasksTruncated { Text("Only the first items are shown.").font(.caption).foregroundStyle(Palette.muted) }
    }

    @ViewBuilder
    private func time(_ report: TasksApi.GtdReport) -> some View {
        HStack(spacing: 10) {
            metric("Recorded", report.recordedSeconds / 60, nil)
            metric("Routines", report.routineRecordedSeconds / 60, nil)
            metric("Work (min)", report.workSeconds / 60, nil)
            metric("Personal (min)", report.personalSeconds / 60, nil)
        }
        Chart(report.days, id: \.day) { day in
            BarMark(x: .value("Day", TaskDates.shortWeekday(day.day) + " " + TaskDates.dayNumber(day.day)), y: .value("Minutes", day.recordedSeconds / 60))
                .foregroundStyle(Palette.series1)
        }
        .frame(height: 200)
        .padding(14)
        .card()
        VStack(alignment: .leading, spacing: 4) {
            Text("Time by task").font(.headline)
            ForEach(report.tasks.filter { $0.recordedSeconds > 0 }.sorted { $0.recordedSeconds > $1.recordedSeconds }, id: \.taskId) { task in
                HStack {
                    Button(task.title) { Task { await app.openTask(task.taskId) } }.buttonStyle(.plain)
                    if !task.parentTitle.isEmpty { Text(task.parentTitle).font(.caption).foregroundStyle(Palette.muted) }
                    Spacer()
                    Text(Clock.duration(task.recordedSeconds)).monospacedDigit()
                }
            }
        }
        .padding(14)
        .card()
        VStack(alignment: .leading, spacing: 2) {
            Text("Days").font(.headline)
            ForEach(report.days.filter { $0.recordedSeconds > 0 }, id: \.day) { day in
                Button("\(TaskDates.longDate(day.day)) · \(TaskDates.minutes(day.recordedSeconds / 60))") {
                    app.route = Route(page: .focus, id: day.day)
                }
                .buttonStyle(.link)
            }
        }
    }

    private func progressList(_ tasks: [TasksApi.GtdTaskProgress], title: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.headline)
            if tasks.isEmpty { Text("Nothing in this period.").font(.callout).foregroundStyle(Palette.muted) }
            ForEach(tasks, id: \.taskId) { task in
                HStack {
                    Image(systemName: task.completed ? "checkmark.circle.fill" : "circle").foregroundStyle(task.completed ? Palette.ok : Palette.muted)
                    Button(task.title) { Task { await app.openTask(task.taskId) } }.buttonStyle(.plain)
                    if task.routine { Text("Routine").font(.caption).foregroundStyle(Palette.muted) }
                    Spacer()
                    if task.stepCount > 0 {
                        ProgressView(value: Double(task.completedStepCount), total: Double(task.stepCount)).frame(width: 80)
                        Text("\(task.completedStepCount)/\(task.stepCount)").font(.caption).monospacedDigit()
                    }
                }
            }
        }
        .padding(14)
        .card()
    }
}

/// The planning week starts on Sunday (planningWeekStart).
enum PlanningDates {
    static func weekStart(_ day: String) -> String {
        let next = TaskDates.shift(day, days: 1)
        let monday = TaskDates.shift(next, days: -((TaskDates.weekday(next) + 6) % 7))
        return TaskDates.shift(monday, days: -1)
    }

    static func monthStart(_ date: String, months: Int) -> String {
        let parts = date.split(separator: "-").compactMap { Int($0) }
        guard parts.count >= 2 else { return date }
        let total = parts[0] * 12 + (parts[1] - 1) + months
        return String(format: "%04d-%02d-01", total / 12, total % 12 + 1)
    }
}
