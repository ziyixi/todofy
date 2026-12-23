import SwiftUI
import TasksKit

// feature: gtd.report
/// GTD (GtdPage, laid out as the web's): one bounded report per week (Sunday to Saturday, the planning week) or month,
/// by area, shown as Overview, Completion and Time. Each view starts with its metric strip; its two columns share the
/// width three to two, the side column behind a hairline. Every text is a shared role (fixture ui.json `type`).
struct GtdPage: View {
    @Environment(AppModel.self) private var app
    @Environment(\.pageWidth) private var pageWidth
    /// The tab the owner picked; until then the one the route names (rule MAC-APPEAR-STATE: read in body, not set in
    /// onAppear).
    @State private var picked: String?
    @State private var period = "week"
    @State private var anchor = ""
    @State private var area = ""
    /// The Completion view's list: tasks with their steps, tasks only, or steps only.
    @State private var kind = "all"
    @State private var report: TasksApi.GtdReport?
    @State private var loading = false
    @State private var error = ""

    private var tab: String {
        picked ?? (app.route.id == "time" || app.route.id == "completion" ? app.route.id : "overview")
    }
    private var today: String { report?.today ?? app.today }
    private var month: Bool { period == "month" }
    private var range: (String, String) {
        let date = anchor.isEmpty ? today : anchor
        if !month {
            let start = PlanningDates.weekStart(date)
            return (start, TaskDates.shift(start, days: 6))
        }
        let start = String(date.prefix(7)) + "-01"
        return (start, TaskDates.shift(PlanningDates.monthStart(start, months: 1), days: -1))
    }
    /// The period that holds today is shown (then there is no Today button).
    private var thisPeriod: Bool {
        month ? today.prefix(7) == range.0.prefix(7) : PlanningDates.weekStart(today) == range.0
    }
    /// The report on screen is for another period or area than the one chosen (it dims while the new one loads).
    private var stale: Bool {
        guard let report else { return false }
        return (report.startDay, report.endDay, report.area) != (range.0, range.1, area)
    }
    /// Two columns while the page is wide (the web's from a 1150 px window).
    private var twoColumns: Bool { pageWidth >= 860 }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top) {
                    PageTitle(title: "GTD", subtitle: "Progress & time")
                    Spacer()
                    Button { Task { await read() } } label: { Image(systemName: "arrow.clockwise") }
                        .buttonStyle(.kitIcon())
                        .help("Refresh GTD")
                        .accessibilityLabel("Refresh GTD")
                        .disabled(loading)
                }
                .padding(.bottom, 23)
                PageTabs(selection: Binding(get: { tab }, set: { picked = $0 }),
                         options: [("overview", "Overview"), ("completion", "Completion"), ("time", "Time")])
                toolbar
                if !error.isEmpty {
                    HStack(spacing: 8) {
                        Text(error).font(.type(.pageNote)).foregroundStyle(Palette.danger)
                        Button("Retry") { Task { await read() } }.buttonStyle(.pageLink)
                    }
                    .padding(.top, 12)
                }
                if let report {
                    panel(report)
                        .opacity(loading && stale ? 0.55 : 1)
                        .allowsHitTesting(!stale)
                } else if loading {
                    Text("Loading progress and time…").font(.type(.pageLabel)).foregroundStyle(Palette.muted)
                        .padding(.vertical, 24)
                }
            }
            .pageColumn(1200)
        }
        .background(Palette.surface)
        .task(id: "\(range.0)/\(range.1)/\(area)/\(app.returnRevision)") { await read() }
    }

    /// The period's dates with Previous, Next and Today; the week or month, and the area.
    private var toolbar: some View {
        HStack(spacing: 20) {
            HStack(spacing: 8) {
                Button { move(-1) } label: { Image(systemName: "chevron.left") }
                    .buttonStyle(.kitIcon(size: 29))
                    .help("Previous \(period)")
                    .accessibilityLabel("Previous \(period)")
                Text(GtdLogic.rangeLabel(range.0, range.1, month: month))
                    .font(.type(.pageLabel))
                    .monospacedDigit()
                    .lineLimit(1)
                    .fixedSize()
                Button { move(1) } label: { Image(systemName: "chevron.right") }
                    .buttonStyle(.kitIcon(size: 29))
                    .help("Next \(period)")
                    .accessibilityLabel("Next \(period)")
                if !thisPeriod {
                    Button("Today") { anchor = "" }.buttonStyle(.pageLink).font(.type(.pageCaption))
                }
            }
            Spacer(minLength: 8)
            HStack(spacing: 18) {
                PeriodSwitch(selection: $period)
                KitSelect(selection: $area, options: [
                    KitOption(value: "", title: "All areas"),
                    KitOption(value: "work", title: "Work"),
                    KitOption(value: "personal", title: "Personal"),
                ], width: 160, small: true)
                .frame(width: 96)
                .auditLabel("GTD area")
            }
        }
        .padding(.vertical, 16)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
    }

    private func move(_ direction: Int) {
        let date = anchor.isEmpty ? today : anchor
        anchor = month ? PlanningDates.monthStart(date, months: direction) : TaskDates.shift(date, days: direction * 7)
    }

    private func read() async {
        loading = true
        defer { if !Task.isCancelled { loading = false } }
        do {
            let current = try await app.api.getGtdReport(.with { $0.name = "gtdReport"; $0.startDay = range.0; $0.endDay = range.1; $0.area = area })
            guard !Task.isCancelled else { return }
            report = current
            error = ""
        } catch {
            if !Task.isCancelled { self.error = describeError(error) }
        }
    }

    @ViewBuilder
    private func panel(_ report: TasksApi.GtdReport) -> some View {
        switch tab {
        case "completion": completion(report)
        case "time": GtdTime(report: report, month: month, twoColumns: twoColumns)
        default: overview(report)
        }
    }

    // MARK: Overview

    @ViewBuilder
    private func overview(_ report: TasksApi.GtdReport) -> some View {
        let groups = GtdLogic.groups(report.tasks)
        GtdMetrics(view: "overview", report: report)
        GtdColumns(twoColumns: twoColumns) {
            VStack(alignment: .leading, spacing: 0) {
                GtdHeading(title: "Task progress") {
                    Button("View completion →") { picked = "completion" }.buttonStyle(.pageLink).font(.type(.pageNote))
                }
                if groups.isEmpty {
                    GtdEmpty(text: "No planned or completed work in this period.")
                } else {
                    VStack(spacing: 0) {
                        ForEach(groups.prefix(4)) { GtdTaskRow(group: $0, today: report.today, compact: true) }
                    }
                }
                if groups.count > 4 {
                    Button("See all \(groups.count) related Tasks") { picked = "completion" }
                        .buttonStyle(.pageLink).font(.type(.pageLabel)).padding(.top, 18)
                }
            }
        } side: {
            VStack(alignment: .leading, spacing: 30) {
                CompletionBars(report: report, month: month)
                allocation(report)
            }
        }
        if report.tasksTruncated { GtdNote(text: "Showing 100 related tasks. Summary totals include the full period.") }
        GtdRoutine(report: report)
    }

    /// Recorded time by area, each with its share of the period's total.
    private func allocation(_ report: TasksApi.GtdReport) -> some View {
        var rows: [(String, Int)] = [("Work", Int(report.workSeconds)), ("Personal", Int(report.personalSeconds))]
        if report.unassignedSeconds > 0 { rows.append(("No area", Int(report.unassignedSeconds))) }
        return VStack(alignment: .leading, spacing: 18) {
            GtdHeading(title: "Time allocation", bottom: 0) {
                Button("Explore time →") { picked = "time" }.buttonStyle(.pageLink).font(.type(.pageNote))
            }
            ForEach(rows, id: \.0) { title, seconds in
                HStack(spacing: 10) {
                    Text(title).font(.type(.pageNote)).foregroundStyle(Palette.fg).lineLimit(1).frame(width: 70, alignment: .leading)
                    Text(TaskDates.minutes(seconds / 60)).font(.type(.pageNote, weight: .medium)).monospacedDigit()
                        .foregroundStyle(Palette.fg).lineLimit(1).frame(width: 85, alignment: .leading)
                    PageBar(value: Double(seconds) / Double(max(Int(report.recordedSeconds), 1)))
                        .accessibilityLabel("\(title) recorded time")
                }
            }
        }
        .padding(.top, 20)
        .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
    }

    // MARK: Completion

    // ui: gtd/completion
    @ViewBuilder
    private func completion(_ report: TasksApi.GtdReport) -> some View {
        let groups = GtdLogic.groups(report.tasks)
        let steps = GtdLogic.steps(report.tasks)
        GtdMetrics(view: "completion", report: report)
        GtdColumns(twoColumns: twoColumns) {
            VStack(alignment: .leading, spacing: 0) {
                GtdHeading(title: "Task progress") {
                    KitSelect(selection: $kind, options: [
                        KitOption(value: "all", title: "Tasks & Steps"),
                        KitOption(value: "task", title: "Tasks"),
                        KitOption(value: "step", title: "Steps"),
                    ], width: 160, small: true)
                    .frame(width: 132)
                    .auditLabel("Completion item type")
                }
                GtdNote(text: "Step progress shows current children; completion dates refer to this period.")
                VStack(spacing: 0) {
                    if kind == "step" {
                        ForEach(steps, id: \.taskId) { GtdStepRow(step: $0, today: report.today) }
                    } else {
                        ForEach(groups) { GtdTaskRow(group: $0, today: report.today, compact: kind == "task") }
                    }
                }
                .padding(.top, 10)
                if kind == "step" ? steps.isEmpty : groups.isEmpty { GtdEmpty(text: "No matching work in this period.") }
                if report.tasksTruncated { GtdNote(text: "Showing 100 related tasks. Summary totals include the full period.") }
            }
        } side: {
            VStack(alignment: .leading, spacing: 0) {
                CompletionBars(report: report, month: month)
                GtdNote(text: "\(report.taskCompletionCount) Task completions · \(report.stepCompletionCount) Step completions")
                    .padding(.top, 8)
                Button("Open completion history →") { app.route = Route(page: .completed) }
                    .buttonStyle(.pageLink).font(.type(.pageLabel)).padding(.top, 18)
            }
        }
        GtdRoutine(report: report)
    }
}

// ui: gtd/metrics
/// A view's metric strip, its figures in the order both clients share (UiSpec.gtdMetrics), and under Overview and
/// Completion the completions that predate task properties.
struct GtdMetrics: View {
    let view: String
    let report: TasksApi.GtdReport

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            MetricStrip(metrics: UiSpec.gtdMetrics[view, default: []].map(metric))
            if view != "time" && report.unclassifiedCompletionCount > 0 {
                GtdNote(text: "\(report.unclassifiedCompletionCount) older completions have no task properties and are not assigned a type.")
            }
        }
        .padding(.top, 24)
    }

    private func metric(_ key: String) -> Metric {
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
        case "recorded": metric.value = TaskDates.minutes(Int(report.recordedSeconds) / 60)
        case "routine-time": metric.value = TaskDates.minutes(Int(report.routineRecordedSeconds) / 60)
        case "work": metric.value = TaskDates.minutes(Int(report.workSeconds) / 60)
        case "personal": metric.value = TaskDates.minutes(Int(report.personalSeconds) / 60)
        default: break
        }
        return metric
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

/// The report's figures in one paper card with hairlines between them; they wrap onto more rows in a narrow page.
struct MetricStrip: View {
    let metrics: [Metric]

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: 0) {
                ForEach(Array(metrics.enumerated()), id: \.element.id) { index, metric in
                    if index > 0 { Rectangle().fill(Palette.line).frame(width: 1) }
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
            Text(metric.title).font(.type(.pageNote)).foregroundStyle(Palette.muted).lineLimit(1)
            HStack(alignment: .firstTextBaseline, spacing: 5) {
                Text(metric.value).font(.type(.metricValue, weight: .bold)).monospacedDigit().foregroundStyle(Palette.fg).lineLimit(1)
                if let total = metric.total {
                    Text(total).font(.type(.pageNote)).foregroundStyle(Palette.muted).lineLimit(1)
                }
            }
            if let fraction = metric.fraction { PageBar(value: fraction).frame(maxWidth: 160) }
        }
        .padding(.horizontal, 16)
    }
}

/// The view's two columns, three parts to two with a 24 pt gap, the side one behind a hairline; in a narrow page the
/// side follows under a hairline (web .gtd-columns).
struct GtdColumns<Main: View, Side: View>: View {
    let twoColumns: Bool
    var vertical: CGFloat = 28
    @ViewBuilder var main: () -> Main
    @ViewBuilder var side: () -> Side

    var body: some View {
        Group {
            if twoColumns {
                RatioColumns {
                    main().frame(maxWidth: .infinity, alignment: .topLeading)
                    side()
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                        .padding(.leading, 24)
                        .overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 1) }
                }
            } else {
                VStack(alignment: .leading, spacing: 24) {
                    main().frame(maxWidth: .infinity, alignment: .leading)
                    side()
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 24)
                        .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
                }
            }
        }
        .padding(.vertical, vertical)
    }
}

/// Two columns sharing the width three to two with a gap, both as tall as the taller (a grid of 3fr and 2fr).
struct RatioColumns: Layout {
    var gap: CGFloat = 24
    /// The two columns' shares of the width left after the gap (web grid fr units).
    var weights: (CGFloat, CGFloat) = (3, 2)

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 900
        let heights = zip(subviews, widths(width)).map { $0.sizeThatFits(ProposedViewSize(width: $1, height: nil)).height }
        return CGSize(width: width, height: heights.max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        for (subview, width) in zip(subviews, widths(bounds.width)) {
            subview.place(at: CGPoint(x: x, y: bounds.minY), proposal: ProposedViewSize(width: width, height: bounds.height))
            x += width + gap
        }
    }

    private func widths(_ width: CGFloat) -> [CGFloat] {
        let free = max(0, width - gap)
        let total = max(weights.0 + weights.1, 0.01)
        return [free * weights.0 / total, free * weights.1 / total]
    }
}

/// A section's title with its link or control at the far end (web .gtd-section-heading).
struct GtdHeading<Trailing: View>: View {
    let title: String
    var bottom: CGFloat = 18
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 8) {
            Text(title).font(.type(.sectionTitle, weight: .semibold)).tracking(-0.3).foregroundStyle(Palette.fg).lineLimit(1)
            Spacer(minLength: 8)
            trailing()
        }
        .padding(.bottom, bottom)
    }
}

extension GtdHeading where Trailing == EmptyView {
    init(title: String, bottom: CGFloat = 18) {
        self.init(title: title, bottom: bottom) { EmptyView() }
    }
}

struct GtdNote: View {
    let text: String
    var body: some View {
        Text(text).font(.type(.pageNote)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
    }
}

struct GtdEmpty: View {
    let text: String
    var body: some View {
        Text(text).font(.type(.pageLabel)).foregroundStyle(Palette.muted).padding(.vertical, 24)
    }
}

/// A task's or step's state: an open ring, or a filled one with a check.
struct GtdStatus: View {
    let complete: Bool

    var body: some View {
        ZStack {
            Circle().strokeBorder(complete ? Palette.accent : Palette.muted, lineWidth: 1)
            if complete {
                Circle().fill(Palette.accent)
                Image(systemName: "checkmark").font(.system(size: 9, weight: .bold)).foregroundStyle(Palette.onAccent)
            }
        }
        .frame(width: 20, height: 20)
        .accessibilityElement()
        .accessibilityLabel(complete ? "Completed" : "Open")
    }
}

// ui: gtd/progress
/// A task of the report (web TaskRow): its state, title and area line, its steps' progress unless compact, and the day
/// it was last completed. Not compact, a task with steps of the period opens to list them under a rule.
struct GtdTaskRow: View {
    @Environment(AppModel.self) private var app
    let group: GtdLogic.Group
    let today: String
    var compact = false
    @State private var open = false

    private var expandable: Bool { !compact && !group.steps.isEmpty }
    private var progress: Bool { !compact && (group.task?.stepCount ?? 0) > 0 }
    private var note: String {
        guard let task = group.task else { return "Task" }
        var parts = [GtdLogic.areaLabel(task.area)]
        if !task.parentTitle.isEmpty { parts.append(task.parentTitle) }
        if compact && task.stepCount > 0 { parts.append("\(task.completedStepCount) / \(task.stepCount) Steps") }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            row
            if open && expandable {
                VStack(spacing: 0) {
                    ForEach(group.steps, id: \.taskId) { GtdStepRow(step: $0, today: today) }
                }
                .padding(.leading, 16)
                .overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 1) }
                .padding(.leading, 31)
            }
        }
    }

    private var row: some View {
        HStack(spacing: 12) {
            if let task = group.task {
                GtdStatus(complete: task.completed).frame(width: 21)
            } else {
                Image(systemName: "list.bullet.indent").font(.system(size: 16)).foregroundStyle(Palette.muted).frame(width: 21)
                    .accessibilityLabel("Parent Task context")
            }
            VStack(alignment: .leading, spacing: 5) {
                Button { Task { await app.openTask(group.id) } } label: {
                    Text(group.title).font(.type(.pageText)).multilineTextAlignment(.leading)
                }
                .buttonStyle(.pageTitleLink)
                Text(note).font(.type(.pageNote)).foregroundStyle(Palette.muted).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let task = group.task, progress {
                VStack(alignment: .leading, spacing: 7) {
                    Text("\(task.completedStepCount) / \(task.stepCount) Steps").font(.type(.pageCaption)).foregroundStyle(Palette.muted)
                    PageBar(value: Double(task.completedStepCount) / Double(max(task.stepCount, 1)))
                        .accessibilityLabel("Steps for \(group.title)")
                }
                .frame(width: 90)
            }
            if let task = group.task {
                Text(GtdLogic.completedDay(task.lastCompletedDay, today: today))
                    .font(.type(.pageCaption)).foregroundStyle(Palette.muted).lineLimit(1)
                    .frame(width: progress ? 108 : nil, alignment: .leading)
            }
        }
        .frame(minHeight: 45)
        .padding(.vertical, 16)
        .padding(.leading, expandable ? 21 : 0)
        .overlay(alignment: .leading) {
            if expandable {
                Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.muted)
                    .rotationEffect(.degrees(open ? 90 : 0))
            }
        }
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
        .contentShape(Rectangle())
        .onTapGesture { if expandable { withAnimation(.easeOut(duration: 0.12)) { open.toggle() } } }
    }
}

/// A step of the report: its state, title and parent, and the day it was last completed.
struct GtdStepRow: View {
    @Environment(AppModel.self) private var app
    let step: TasksApi.GtdTaskProgress
    let today: String

    var body: some View {
        HStack(spacing: 12) {
            GtdStatus(complete: step.completed)
            VStack(alignment: .leading, spacing: 5) {
                Button { Task { await app.openTask(step.taskId) } } label: {
                    Text(step.title).font(.type(.pageLabel)).multilineTextAlignment(.leading)
                }
                .buttonStyle(.pageTitleLink)
                Text(step.parentTitle.isEmpty ? "Step" : "Step · \(step.parentTitle)")
                    .font(.type(.pageNote)).foregroundStyle(Palette.muted).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Text(GtdLogic.completedDay(step.lastCompletedDay, today: today))
                .font(.type(.pageCaption)).foregroundStyle(Palette.muted).lineLimit(1)
        }
        .frame(minHeight: 40)
        .padding(.vertical, 12)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
    }
}

/// Completions by day of the week, or by planning week of the month: a Tasks and a Steps bar side by side with their
/// counts above (web CompletionBars; counts, not plan percentages).
struct CompletionBars: View {
    let report: TasksApi.GtdReport
    let month: Bool
    private let height: CGFloat = 135

    var body: some View {
        let buckets = GtdLogic.buckets(report.days, month: month)
        let peak = max(1, buckets.flatMap { [$0.tasks, $0.steps] }.max() ?? 1)
        VStack(alignment: .leading, spacing: 0) {
            GtdHeading(title: month ? "Completed by week" : "Completed by day", bottom: 0) {
                HStack(spacing: 14) {
                    ForEach([("Tasks", Palette.accent), ("Steps", Palette.accentBg)], id: \.0) { name, color in
                        HStack(spacing: 5) {
                            Circle().fill(color).frame(width: 9, height: 9)
                            Text(name).font(.type(.pageCaption)).foregroundStyle(Palette.muted)
                        }
                    }
                }
            }
            HStack(alignment: .bottom, spacing: 10) {
                ForEach(buckets) { bucket in
                    VStack(spacing: 10) {
                        HStack(alignment: .bottom, spacing: 5) {
                            bar(bucket.tasks, of: peak, Palette.accent)
                            bar(bucket.steps, of: peak, Palette.accentBg)
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: height, alignment: .bottom)
                        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
                        Text(bucket.label).font(.type(.chartLabel)).foregroundStyle(Palette.muted).lineLimit(1)
                    }
                    .frame(maxWidth: .infinity)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(bucket.label): \(bucket.tasks) Tasks and \(bucket.steps) Steps completed")
                }
            }
            .padding(.top, 35)
        }
    }

    private func bar(_ count: Int, of peak: Int, _ color: Color) -> some View {
        UnevenRoundedRectangle(topLeadingRadius: 2, topTrailingRadius: 2)
            .fill(color)
            .frame(maxWidth: 24)
            .frame(height: max(1, height * CGFloat(count) / CGFloat(peak)))
            .overlay(alignment: .top) {
                Text("\(count)").font(.type(.chartLabel)).foregroundStyle(Palette.muted).fixedSize().offset(y: -18)
            }
    }
}

/// Routine work folded away under one line with its completions and recorded time (web Routine).
struct GtdRoutine: View {
    let report: TasksApi.GtdReport
    @State private var open = false

    var body: some View {
        let groups = GtdLogic.groups(report.tasks, routine: true)
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeOut(duration: 0.12)) { open.toggle() }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "chevron.right").font(.system(size: 11, weight: .semibold)).rotationEffect(.degrees(open ? 90 : 0))
                    Text("Routine").font(.type(.pageText, weight: .bold))
                    Text("\(report.routineCompletionCount) completions · \(TaskDates.minutes(Int(report.routineRecordedSeconds) / 60)) recorded")
                        .font(.type(.pageNote)).foregroundStyle(Palette.muted)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Palette.fg)
                .contentShape(Rectangle())
            }
            .buttonStyle(.kitBare)
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            if open {
                if groups.isEmpty {
                    GtdNote(text: "No Routine completions in this period.").padding(.top, 10)
                } else {
                    ForEach(groups) { GtdTaskRow(group: $0, today: report.today) }
                }
            }
        }
        .padding(.vertical, 18)
        .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
    }
}

/// The GTD and Goals pages' own tabs (web .gtd-tabs, .goal-objective-tabs): the page's tab size, a 3 pt bar under the
/// chosen one, a hairline under all.
struct PageTabs<Value: Hashable>: View {
    @Binding var selection: Value
    let options: [(value: Value, title: String)]
    var spacing: CGFloat = 30
    var top: CGFloat = 10
    var bottom: CGFloat = 13

    var body: some View {
        HStack(spacing: spacing) {
            ForEach(options, id: \.value) { option in
                let on = option.value == selection
                Button {
                    selection = option.value
                } label: {
                    Text(option.title)
                        .font(.type(.pageTab, weight: on ? .semibold : .regular))
                        .foregroundStyle(on ? Palette.accent : Palette.muted)
                        .padding(.top, top)
                        .padding(.bottom, bottom)
                        .overlay(alignment: .bottom) { Rectangle().fill(on ? Palette.accent : .clear).frame(height: 3) }
                        .contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
            Spacer(minLength: 0)
        }
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
    }
}

/// Week or Month, two joined buttons in a hairline frame, the chosen one tinted (web .gtd-period).
struct PeriodSwitch: View {
    @Binding var selection: String

    var body: some View {
        HStack(spacing: 0) {
            ForEach([("week", "Week"), ("month", "Month")], id: \.0) { value, title in
                Button { selection = value } label: {
                    Text(title).font(.type(.pageNote)).foregroundStyle(Palette.fg)
                        .padding(.vertical, 7).padding(.horizontal, 17)
                        .background(selection == value ? Palette.accentBg : .clear)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                .accessibilityAddTraits(selection == value ? .isSelected : [])
                if value == "week" { Rectangle().fill(Palette.line).frame(width: 1) }
            }
        }
        .fixedSize()
        .clipShape(RoundedRectangle(cornerRadius: 5))
        .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(Palette.line))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("GTD period")
    }
}

/// A thin bar of the page's figures (web progress on these pages): 7 pt, the hover tint behind the accent.
struct PageBar: View {
    let value: Double
    var color: Color = Palette.accent
    var height: CGFloat = 7
    var radius: CGFloat = 4

    var body: some View {
        GeometryReader { proxy in
            ZStack(alignment: .leading) {
                RoundedRectangle(cornerRadius: radius).fill(Palette.hover)
                RoundedRectangle(cornerRadius: radius).fill(color).frame(width: max(0, min(1, value)) * proxy.size.width)
            }
        }
        .frame(height: height)
    }
}

/// A quiet text button of these pages (web .text-button): muted, the hover tint behind it; the text keeps the size its
/// caller gives.
struct PageLinkStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        PageLinkBody(configuration: configuration)
    }
}

private struct PageLinkBody: View {
    let configuration: ButtonStyle.Configuration
    @Environment(\.isEnabled) private var enabled
    @State private var hover = false

    var body: some View {
        configuration.label
            .foregroundStyle(enabled ? (hover ? Palette.fg : Palette.muted) : Palette.subtle)
            .background(RoundedRectangle(cornerRadius: 4).fill(hover ? Palette.hover : .clear).padding(-3))
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.7 : 1)
            .onHover { hover = $0 && enabled }
    }
}

/// A task's title that opens it (web .gtd-task-title): the accent and an underline while the pointer is on it.
struct PageTitleLinkStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        PageTitleLinkBody(configuration: configuration)
    }
}

private struct PageTitleLinkBody: View {
    let configuration: ButtonStyle.Configuration
    @State private var hover = false

    var body: some View {
        configuration.label
            .foregroundStyle(hover ? Palette.accent : Palette.fg)
            .underline(hover)
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.7 : 1)
            .onHover { hover = $0 }
    }
}

extension ButtonStyle where Self == PageLinkStyle {
    static var pageLink: PageLinkStyle { PageLinkStyle() }
}

extension ButtonStyle where Self == PageTitleLinkStyle {
    static var pageTitleLink: PageTitleLinkStyle { PageTitleLinkStyle() }
}

/// The planning week starts on Sunday (planningWeekStart).
enum PlanningDates {
    static func weekStart(_ day: String) -> String {
        GtdLogic.planningWeekStart(day)
    }

    static func monthStart(_ date: String, months: Int) -> String {
        let parts = date.split(separator: "-").compactMap { Int($0) }
        guard parts.count >= 2 else { return date }
        let total = parts[0] * 12 + (parts[1] - 1) + months
        return String(format: "%04d-%02d-01", total / 12, total % 12 + 1)
    }
}
