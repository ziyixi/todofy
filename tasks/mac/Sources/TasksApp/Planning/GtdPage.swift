import Charts
import SwiftUI
import TasksKit

// feature: gtd.report
/// GTD (GtdPage): one bounded report per week (Sunday to Saturday, the planning week) or month, by area, shown as
/// Overview, Completion and Time. Drawn with the app's own controls: underlined tabs, a period switcher, one metric
/// strip, and thin bars instead of system progress views.
struct GtdPage: View {
    @Environment(AppModel.self) private var app
    @Environment(\.pageWidth) private var pageWidth
    /// The tab the owner picked; until then the one the route names (rule MAC-APPEAR-STATE: read in body, not set in
    /// onAppear).
    @State private var picked: String?
    @State private var period = "week"
    @State private var anchor = ""
    @State private var area = ""
    @State private var report: TasksApi.GtdReport?
    @State private var loading = false
    @State private var error = ""

    private var tab: String {
        picked ?? (app.route.id == "time" || app.route.id == "completion" ? app.route.id : "overview")
    }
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
    /// Two columns side by side while each keeps about 340 pt.
    private var twoColumns: Bool { pageWidth >= 820 }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HStack(alignment: .top) {
                    PageTitle(title: "GTD")
                    Spacer()
                    Button { Task { await read() } } label: { Image(systemName: "arrow.clockwise") }
                        .buttonStyle(.kitIcon())
                        .help("Refresh GTD")
                        .accessibilityLabel("Refresh GTD")
                        .disabled(loading)
                }
                KitTabs(selection: Binding(get: { tab }, set: { picked = $0 }), options: [("overview", "Overview", nil), ("completion", "Completion", nil), ("time", "Time", nil)])
                toolbar
                if !error.isEmpty {
                    HStack(spacing: 8) {
                        Text(error).font(.system(size: 13)).foregroundStyle(Palette.danger)
                        Button("Retry") { Task { await read() } }.buttonStyle(.kitLink)
                    }
                }
                if let report {
                    switch tab {
                    case "completion": completion(report)
                    case "time": time(report)
                    default: overview(report)
                    }
                } else if loading {
                    KitLoading(text: "Loading the report…").padding(.vertical, 20)
                }
            }
            .pageColumn(980)
        }
        .background(Palette.surface)
        .task(id: "\(range.0)/\(range.1)/\(area)") { await read() }
    }

    private var toolbar: some View {
        HStack(spacing: 10) {
            HStack(spacing: 0) {
                Button { move(-1) } label: { Image(systemName: "chevron.left") }
                    .buttonStyle(.kitIcon(size: 28))
                    .help("Previous \(period)")
                    .accessibilityLabel("Previous \(period)")
                Text(label)
                    .font(.system(size: 13, weight: .semibold))
                    .monospacedDigit()
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 6)
                Button { move(1) } label: { Image(systemName: "chevron.right") }
                    .buttonStyle(.kitIcon(size: 28))
                    .help("Next \(period)")
                    .accessibilityLabel("Next \(period)")
            }
            .padding(2)
            .background(RoundedRectangle(cornerRadius: 9).fill(Palette.surface2))
            if anchor.isEmpty {
                Text(period == "week" ? "This week" : "This month")
                    .font(.system(size: 12.5)).foregroundStyle(Palette.muted).lineLimit(1).fixedSize()
            } else {
                Button(period == "week" ? "This week" : "This month") { anchor = "" }.buttonStyle(.kitLink).fixedSize()
            }
            Spacer(minLength: 8)
            KitSegmented(selection: $period, options: [("week", "Week"), ("month", "Month")], small: true)
            KitSelect(selection: $area, options: [
                KitOption(value: "", title: "All areas"),
                KitOption(value: "work", title: "Work", icon: "circle.fill", iconColor: AreaChip.color("work")),
                KitOption(value: "personal", title: "Personal", icon: "circle.fill", iconColor: AreaChip.color("personal")),
            ], width: 180)
            .frame(width: 132)
        }
    }

    private var label: String {
        if period == "month" { return TaskDates.monthYear(range.0) }
        return Self.span(range.0, range.1)
    }

    /// A week as "Dec 6 – 12", "Nov 29 – Dec 5" or "Dec 27, 2026 – Jan 2, 2027".
    static func span(_ start: String, _ end: String) -> String {
        func parts(_ day: String) -> (Int, Int, Int)? {
            let values = day.split(separator: "-").compactMap { Int($0) }
            return values.count == 3 ? (values[0], values[1], values[2]) : nil
        }
        guard let (y1, m1, d1) = parts(start), let (y2, m2, d2) = parts(end) else { return "\(start) – \(end)" }
        let calendar = Calendar(identifier: .gregorian)
        func month(_ year: Int, _ month: Int) -> String {
            calendar.date(from: DateComponents(year: year, month: month, day: 1))?.formatted(.dateTime.month(.abbreviated)) ?? "\(month)"
        }
        if y1 != y2 { return "\(month(y1, m1)) \(d1), \(y1) – \(month(y2, m2)) \(d2), \(y2)" }
        if m1 != m2 { return "\(month(y1, m1)) \(d1) – \(month(y2, m2)) \(d2)" }
        return "\(month(y1, m1)) \(d1) – \(d2)"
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

    // MARK: Metrics

    /// A view's metric strip, its figures in the order both clients share (UiSpec.gtdMetrics).
    private func metrics(_ view: String, _ report: TasksApi.GtdReport) -> MetricStrip {
        MetricStrip(metrics: UiSpec.gtdMetrics[view, default: []].map { metric($0, report) })
    }

    private func metric(_ key: String, _ report: TasksApi.GtdReport) -> Metric {
        var metric = Metric(key: key, value: "")
        switch key {
        case "planned-tasks":
            // Without the period's plan history there is no count to show, not a zero.
            guard let planned = report.plannedTaskCount else { metric.value = "—"; break }
            metric.planned(report.completedPlannedTaskCount ?? 0, of: planned)
        case "planned-steps":
            metric.planned(report.completedPlannedStepCount, of: report.plannedStepCount)
        case "tasks-completed": metric.value = "\(report.taskCompletionCount)"
        case "steps-completed": metric.value = "\(report.stepCompletionCount)"
        case "routines": metric.value = "\(report.routineCompletionCount)"
        case "recorded": metric.value = TaskDates.minutes(report.recordedSeconds / 60)
        case "routine-time": metric.value = TaskDates.minutes(report.routineRecordedSeconds / 60)
        case "work": metric.value = TaskDates.minutes(report.workSeconds / 60)
        case "personal": metric.value = TaskDates.minutes(report.personalSeconds / 60)
        default: break
        }
        return metric
    }

    // MARK: Overview

    @ViewBuilder
    private func overview(_ report: TasksApi.GtdReport) -> some View {
        metrics("overview", report)
        let columns = twoColumns ? AnyLayout(HStackLayout(alignment: .top, spacing: 36)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 26))
        columns {
            allocation(report).frame(maxWidth: .infinity, alignment: .leading)
            progressList(report.tasks.filter { $0.planned }, title: "Task progress").frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func allocation(_ report: TasksApi.GtdReport) -> some View {
        let total = report.workSeconds + report.personalSeconds + report.unassignedSeconds
        return VStack(alignment: .leading, spacing: 12) {
            Text("Time allocation").font(Theme.sectionFont).foregroundStyle(Palette.fg)
            ForEach([("work", "Work", report.workSeconds), ("personal", "Personal", report.personalSeconds),
                     ("", "Not set", report.unassignedSeconds)], id: \.1) { key, title, seconds in
                HStack(spacing: 10) {
                    Circle().fill(AreaChip.color(key)).frame(width: 7, height: 7)
                    Text(title).font(.system(size: 13)).foregroundStyle(Palette.fg).lineLimit(1).frame(width: 74, alignment: .leading)
                    KitProgressBar(value: Double(seconds) / Double(max(total, 1)), color: AreaChip.color(key))
                    Text(TaskDates.minutes(seconds / 60))
                        .font(.system(size: 13, weight: .semibold)).monospacedDigit().foregroundStyle(Palette.fg)
                        .lineLimit(1).frame(width: 64, alignment: .trailing)
                }
            }
        }
    }

    // MARK: Completion

    // ui: gtd/completion
    @ViewBuilder
    private func completion(_ report: TasksApi.GtdReport) -> some View {
        metrics("completion", report)
        ChartCard(title: "Completed per day", legend: [("Tasks", Palette.series1), ("Steps", Palette.series2)]) {
            Chart(report.days, id: \.day) { day in
                BarMark(x: .value("Day", dayLabel(day.day)), y: .value("Tasks", day.taskCompletionCount))
                    .foregroundStyle(by: .value("Kind", "Tasks"))
                    .cornerRadius(3)
                BarMark(x: .value("Day", dayLabel(day.day)), y: .value("Steps", day.stepCompletionCount))
                    .foregroundStyle(by: .value("Kind", "Steps"))
                    .cornerRadius(3)
            }
            .chartForegroundStyleScale(["Tasks": Palette.series1, "Steps": Palette.series2])
            .chartLegend(.hidden)
            .chartYAxis { AxisMarks(position: .leading) { _ in AxisGridLine().foregroundStyle(Palette.line); AxisValueLabel() } }
            .frame(height: 200)
        }
        progressList(report.tasks.filter { $0.completionCount > 0 || $0.completed }, title: "Completed")
        if report.tasksTruncated { Text("Only the first items are shown.").font(.system(size: 12)).foregroundStyle(Palette.muted) }
    }

    // MARK: Time

    // ui: gtd/time
    @ViewBuilder
    private func time(_ report: TasksApi.GtdReport) -> some View {
        metrics("time", report)
        ChartCard(title: "Minutes per day", legend: []) {
            Chart(report.days, id: \.day) { day in
                BarMark(x: .value("Day", dayLabel(day.day)), y: .value("Minutes", day.recordedSeconds / 60))
                    .foregroundStyle(Palette.series1)
                    .cornerRadius(3)
            }
            .chartYAxis { AxisMarks(position: .leading) { _ in AxisGridLine().foregroundStyle(Palette.line); AxisValueLabel() } }
            .frame(height: 180)
        }
        let columns = twoColumns ? AnyLayout(HStackLayout(alignment: .top, spacing: 36)) : AnyLayout(VStackLayout(alignment: .leading, spacing: 26))
        columns {
            VStack(alignment: .leading, spacing: 0) {
                heading("Time by task", count: nil)
                let tasks = report.tasks.filter { $0.recordedSeconds > 0 }.sorted { $0.recordedSeconds > $1.recordedSeconds }
                if tasks.isEmpty { empty }
                ForEach(tasks, id: \.taskId) { task in
                    Button {
                        Task { await app.openTask(task.taskId) }
                    } label: {
                        HStack(spacing: 10) {
                            VStack(alignment: .leading, spacing: 1) {
                                Text(task.title).font(.system(size: 13.5)).foregroundStyle(Palette.fg).lineLimit(1)
                                if !task.parentTitle.isEmpty {
                                    Text(task.parentTitle).font(.system(size: 11.5)).foregroundStyle(Palette.muted).lineLimit(1)
                                }
                            }
                            Spacer(minLength: 8)
                            Text(Clock.duration(task.recordedSeconds))
                                .font(.system(size: 13, weight: .semibold)).monospacedDigit().foregroundStyle(Palette.fg)
                        }
                        .padding(.vertical, 8)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.kitPlain)
                    .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            VStack(alignment: .leading, spacing: 0) {
                heading("Days", count: nil)
                let days = report.days.filter { $0.recordedSeconds > 0 }
                if days.isEmpty { empty }
                ForEach(days, id: \.day) { day in
                    Button {
                        app.route = Route(page: .focus, id: day.day)
                    } label: {
                        HStack {
                            Text(TaskDates.longDate(day.day)).font(.system(size: 13.5)).foregroundStyle(Palette.fg).lineLimit(1)
                            Spacer(minLength: 8)
                            Text(TaskDates.minutes(day.recordedSeconds / 60))
                                .font(.system(size: 13, weight: .semibold)).monospacedDigit().foregroundStyle(Palette.fg)
                            Image(systemName: "chevron.right").font(.system(size: 9, weight: .bold)).foregroundStyle(Palette.tick)
                        }
                        .padding(.vertical, 8)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.kitPlain)
                    .help("Open this day in Focus")
                    .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: Parts

    private func dayLabel(_ day: String) -> String {
        period == "week" ? TaskDates.shortWeekday(day) + " " + TaskDates.dayNumber(day) : TaskDates.dayNumber(day)
    }

    private var empty: some View {
        Text("Nothing in this period.").font(.system(size: 13)).foregroundStyle(Palette.muted).padding(.vertical, 8)
    }

    private func heading(_ title: String, count: Int?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Text(title).font(Theme.sectionFont).foregroundStyle(Palette.fg)
            if let count { Text("\(count)").font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.subtle) }
        }
        .padding(.bottom, 6)
    }

    // ui: gtd/progress
    private func progressList(_ tasks: [TasksApi.GtdTaskProgress], title: String) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            heading(title, count: tasks.isEmpty ? nil : tasks.count)
            if tasks.isEmpty { empty }
            ForEach(tasks, id: \.taskId) { task in
                Button {
                    Task { await app.openTask(task.taskId) }
                } label: {
                    HStack(spacing: 10) {
                        KitCheckMark(on: task.completed, round: true)
                        Text(task.title).font(.system(size: 13.5)).foregroundStyle(Palette.fg).lineLimit(1)
                        if task.routine { KitChip(title: "Routine", tone: .outline).fixedSize() }
                        Spacer(minLength: 8)
                        if task.stepCount > 0 {
                            KitProgressBar(value: Double(task.completedStepCount) / Double(task.stepCount)).frame(width: 96)
                            Text("\(task.completedStepCount)/\(task.stepCount)")
                                .font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.muted)
                                .frame(minWidth: 30, alignment: .trailing)
                        } else {
                            Text("No steps").font(.system(size: 12)).foregroundStyle(Palette.subtle).lineLimit(1).fixedSize()
                        }
                    }
                    .padding(.vertical, 8)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.kitPlain)
                .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
            }
        }
    }
}

/// One figure of a metric strip: a caption, a big value, an optional "of N" and an optional bar.
struct Metric: Identifiable {
    var key: String
    var value: String
    var total: String?
    var fraction: Double?
    var id: String { key }
    var title: String { UiSpec.gtdMetricTitles[key] ?? key }

    /// A planned count reads "n of m", with a bar when anything was planned.
    mutating func planned<Count: BinaryInteger>(_ done: Count, of total: Count) {
        value = "\(done)"
        self.total = "of \(total)"
        fraction = total > 0 ? Double(done) / Double(total) : nil
    }
}

// ui: gtd/metrics
/// The report's figures in one paper card with hairlines between them; they wrap onto more rows in a narrow page.
struct MetricStrip: View {
    let metrics: [Metric]

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 0) {
                ForEach(Array(metrics.enumerated()), id: \.element.id) { index, metric in
                    if index > 0 { Rectangle().fill(Palette.line).frame(width: 1).padding(.vertical, 4) }
                    cell(metric).frame(minWidth: 128, idealWidth: 150, maxWidth: .infinity, alignment: .leading)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 128), spacing: 0, alignment: .topLeading)], alignment: .leading, spacing: 14) {
                ForEach(metrics) { cell($0) }
            }
        }
        .padding(.vertical, 16)
        .padding(.horizontal, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .kitCard(radius: 14)
    }

    private func cell(_ metric: Metric) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(metric.title).font(.system(size: 12.5)).foregroundStyle(Palette.muted).lineLimit(1)
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(metric.value).font(.system(size: 24, weight: .bold)).monospacedDigit().foregroundStyle(Palette.fg).lineLimit(1)
                if let total = metric.total {
                    Text(total).font(.system(size: 12.5)).foregroundStyle(Palette.muted).lineLimit(1)
                }
            }
            if let fraction = metric.fraction { KitProgressBar(value: fraction).frame(maxWidth: 160) }
        }
        .padding(.horizontal, 16)
    }
}

/// A chart in a paper card with its title and a small legend.
private struct ChartCard<Content: View>: View {
    let title: String
    let legend: [(String, Color)]
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 14) {
                Text(title).font(Theme.sectionFont).foregroundStyle(Palette.fg)
                Spacer(minLength: 8)
                ForEach(legend, id: \.0) { name, color in
                    HStack(spacing: 5) {
                        RoundedRectangle(cornerRadius: 2).fill(color).frame(width: 9, height: 9)
                        Text(name).font(.system(size: 12)).foregroundStyle(Palette.muted)
                    }
                }
            }
            content()
        }
        .padding(16)
        .kitCard(radius: 14)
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
