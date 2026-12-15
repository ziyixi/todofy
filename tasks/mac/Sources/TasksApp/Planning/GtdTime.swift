import SwiftUI
import TasksKit

// ui: gtd/time
/// GTD's Time view (web GtdTime): the metric strip, then the daily recorded time (a week's bars stacked by area, a
/// month's shaded calendar) beside the time by task with its current estimate, the routine time, and the day's
/// records. Recorded time keeps the area it was saved with; tasks give only names and current estimates.
struct GtdTime: View {
    @Environment(AppModel.self) private var app
    let report: TasksApi.GtdReport
    let month: Bool
    let twoColumns: Bool

    /// The day whose records the link opens: today in this period, else the period's last day once it has passed.
    private var recordDay: String? {
        if report.today >= report.startDay && report.today <= report.endDay { return report.today }
        return report.endDay < report.today ? report.endDay : nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            GtdMetrics(view: "time", report: report)
            GtdColumns(twoColumns: twoColumns) {
                chart
            } side: {
                tasks
            }
        }
    }

    private var chart: some View {
        VStack(alignment: .leading, spacing: 0) {
            GtdHeading(title: "Daily recorded time", bottom: 20) {
                if month {
                    HStack(spacing: 5) {
                        Text("Less")
                        ForEach(0..<4, id: \.self) { level in
                            RoundedRectangle(cornerRadius: 3).fill(GtdTime.shade(level)).frame(width: 13, height: 13)
                        }
                        Text("More")
                    }
                    .font(.type(.chartLabel))
                    .foregroundStyle(Palette.muted)
                    .accessibilityHidden(true)
                }
            }
            if month { TimeMonth(report: report, open: openDay) } else { TimeWeek(report: report, open: openDay) }
            VStack(alignment: .leading, spacing: 8) {
                if report.recordedSeconds == 0 { GtdNote(text: "No recorded time this \(month ? "month" : "week").") }
                GtdNote(text: "Select a day to view its time records.")
            }
        }
    }

    private var tasks: some View {
        let groups = GtdLogic.timeGroups(report.tasks)
        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text("Time by task").font(.type(.sectionTitle, weight: .semibold)).foregroundStyle(Palette.fg)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("Recorded").frame(width: 70, alignment: .trailing)
                Text("Current estimate").multilineTextAlignment(.trailing).frame(width: 100, alignment: .trailing)
            }
            .font(.type(.pageNote))
            .foregroundStyle(Palette.muted)
            .padding(.bottom, 12)
            if groups.isEmpty { GtdNote(text: "No task time recorded.") }
            ForEach(groups) { group in
                VStack(alignment: .leading, spacing: 9) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Button { Task { await app.openTask(group.id) } } label: {
                            Text(group.title).font(.type(.pageText)).multilineTextAlignment(.leading)
                        }
                        .buttonStyle(.pageTitleLink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        Text(TaskDates.minutes(group.seconds / 60)).foregroundStyle(Palette.fg).frame(width: 70, alignment: .trailing)
                        Text(group.estimateMinutes > 0 ? TaskDates.minutes(group.estimateMinutes) : "Unknown")
                            .foregroundStyle(Palette.muted).frame(width: 100, alignment: .trailing)
                    }
                    .font(.type(.pageLabel))
                    .monospacedDigit()
                    if group.estimateMinutes > 0 {
                        PageBar(value: Double(group.seconds) / Double(group.estimateMinutes * 60), color: Palette.areaWork,
                                height: 8, radius: 2)
                            .help("\(TaskDates.minutes(group.seconds / 60)) recorded / \(TaskDates.minutes(group.estimateMinutes)) current estimate")
                            .accessibilityHidden(true)
                    }
                }
                .padding(.vertical, 14)
                .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
            }
            if report.tasksTruncated { GtdNote(text: "Task details are limited. Totals include all recorded time.").padding(.top, 10) }
            HStack(alignment: .firstTextBaseline, spacing: 24) {
                Text("Routine").font(.type(.pageCaption, weight: .bold)).foregroundStyle(Palette.fg)
                Text("\(TaskDates.minutes(Int(report.routineRecordedSeconds) / 60)) included above")
                    .font(.type(.pageNote)).foregroundStyle(Palette.muted)
            }
            .padding(.vertical, 22)
            if let day = recordDay {
                Button { openDay(day) } label: {
                    HStack(spacing: 8) {
                        Text("View time records")
                        Image(systemName: "arrow.right").font(.system(size: 12, weight: .medium))
                    }
                }
                .buttonStyle(.pageLink)
                .font(.type(.pageCaption))
            }
        }
    }

    private func openDay(_ day: String) {
        app.route = Route(page: .focus, id: day)
    }

    /// A day's shade on the month's calendar (GtdLogic.level): paper, then the accent ever stronger.
    static func shade(_ level: Int) -> Color {
        switch level {
        case 1: Palette.accentBg
        case 2: Palette.accent.opacity(0.25)
        case 3: Palette.accent.opacity(0.45)
        default: Palette.surface2
        }
    }

    /// "Fri, Dec 11: 1h 30m recorded, Work 1h, Personal 30m", what a day's bar or cell reads aloud.
    static func dayName(_ day: TasksApi.GtdReportDay, today: String) -> String {
        let areas = [("Work", day.workSeconds), ("Personal", day.personalSeconds), ("Unassigned", day.unassignedSeconds)]
            .filter { $0.1 > 0 }
            .map { "\($0.0) \(TaskDates.minutes(Int($0.1) / 60))" }
        let recorded = "\(TaskDates.shortDate(day.day, today: today)): \(TaskDates.minutes(Int(day.recordedSeconds) / 60)) recorded"
        return areas.isEmpty ? recorded : "\(recorded), \(areas.joined(separator: ", "))"
    }
}

/// A day of the time chart that opens in Focus; outlined in the accent while the pointer is on it.
private struct GtdDayCell<Content: View>: View {
    let enabled: Bool
    let label: String
    let open: () -> Void
    @ViewBuilder var content: () -> Content
    @State private var hover = false

    var body: some View {
        content()
            .overlay { RoundedRectangle(cornerRadius: 4).strokeBorder(Palette.accent, lineWidth: hover && enabled ? 1 : 0) }
            .contentShape(Rectangle())
            .onTapGesture { if enabled { open() } }
            .onHover { hover = $0 }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
            .accessibilityAddTraits(enabled ? .isButton : [])
    }
}

/// A week's days as bars of recorded time, each stacked Work, Personal and unassigned from the bottom, its time above
/// and its weekday and date below; days still to come take no click.
private struct TimeWeek: View {
    let report: TasksApi.GtdReport
    let open: (String) -> Void

    var body: some View {
        let busiest = report.days.map(\.recordedSeconds).max() ?? 0
        HStack(alignment: .bottom, spacing: 6) {
            ForEach(report.days, id: \.day) { day in
                let today = day.day == report.today
                GtdDayCell(enabled: day.day <= report.today, label: GtdTime.dayName(day, today: report.today), open: { open(day.day) }) {
                    VStack(spacing: 10) {
                        VStack(spacing: 5) {
                            Spacer(minLength: 0)
                            if day.recordedSeconds > 0 {
                                Text(TaskDates.minutes(Int(day.recordedSeconds) / 60)).font(.type(.pageCaption)).monospacedDigit()
                                    .foregroundStyle(Palette.fg).lineLimit(1).fixedSize()
                            }
                            bar(day, share: busiest > 0 ? Double(day.recordedSeconds) / Double(busiest) : 0)
                        }
                        .frame(height: 180)
                        VStack(spacing: 0) {
                            Text(TaskDates.shortWeekday(day.day))
                            Text(TaskDates.dayNumber(day.day))
                        }
                        .font(.type(.pageCaption, weight: today ? .semibold : .regular))
                        .foregroundStyle(today ? Palette.accent : Palette.muted)
                    }
                    .padding(.vertical, 8)
                    .padding(.horizontal, 4)
                    .frame(maxWidth: .infinity)
                    .opacity(day.day > report.today ? 0.48 : 1)
                }
            }
        }
        .padding(.bottom, 24)
    }

    private func bar(_ day: TasksApi.GtdReportDay, share: Double) -> some View {
        let total = max(1, Double(day.recordedSeconds))
        let height = 150 * share
        return VStack(spacing: 0) {
            ForEach([("unassigned", day.unassignedSeconds, Palette.borderStrong), ("personal", day.personalSeconds, Palette.areaPersonal),
                     ("work", day.workSeconds, Palette.areaWork)].filter { $0.1 > 0 }, id: \.0) { _, seconds, color in
                Rectangle().fill(color).frame(height: height * Double(seconds) / total)
            }
        }
        .frame(maxWidth: 36)
        .frame(height: height, alignment: .bottom)
        .clipShape(UnevenRoundedRectangle(topLeadingRadius: 3, topTrailingRadius: 3))
    }
}

/// A month as a calendar from its first planning week to its last, each past day shaded by its recorded time.
private struct TimeMonth: View {
    let report: TasksApi.GtdReport
    let open: (String) -> Void

    private var cells: [String] {
        let first = String(report.startDay.prefix(7)) + "-01"
        let last = TaskDates.shift(PlanningDates.monthStart(first, months: 1), days: -1)
        var days: [String] = []
        var date = GtdLogic.planningWeekStart(first)
        let end = TaskDates.shift(GtdLogic.planningWeekStart(last), days: 6)
        while date <= end {
            days.append(date)
            date = TaskDates.shift(date, days: 1)
        }
        return days
    }

    var body: some View {
        let days = cells
        let byDay = Dictionary(report.days.map { ($0.day, $0) }, uniquingKeysWith: { first, _ in first })
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 7), spacing: 4) {
            ForEach(days.prefix(7), id: \.self) { date in
                Text(TaskDates.shortWeekday(date)).font(.type(.pageNote)).foregroundStyle(Palette.muted)
                    .frame(maxWidth: .infinity).padding(.bottom, 5).accessibilityHidden(true)
            }
            ForEach(days, id: \.self) { date in
                cell(date, byDay[date])
            }
        }
        .padding(.bottom, 24)
    }

    @ViewBuilder
    private func cell(_ date: String, _ day: TasksApi.GtdReportDay?) -> some View {
        let quiet = date.prefix(7) != report.startDay.prefix(7) || date > report.today
        let seconds = Int(day?.recordedSeconds ?? 0)
        let today = date == report.today
        let face = VStack(alignment: .leading, spacing: 0) {
            Text(TaskDates.dayNumber(date)).font(.type(.pageLabel, weight: today ? .semibold : .regular))
            Spacer(minLength: 0)
            if !quiet && seconds > 0 { Text(TaskDates.minutes(seconds / 60)).font(.type(.pageLabel)).lineLimit(1) }
        }
        .monospacedDigit()
        .foregroundStyle(quiet ? Palette.muted : Palette.fg)
        .padding(8)
        .frame(maxWidth: .infinity, minHeight: 78, maxHeight: 78, alignment: .topLeading)
        .background {
            ZStack {
                RoundedRectangle(cornerRadius: 4).fill(Palette.surface)
                RoundedRectangle(cornerRadius: 4).fill(quiet ? Palette.surface2 : GtdTime.shade(GtdLogic.level(seconds)))
            }
        }
        .overlay { if today { RoundedRectangle(cornerRadius: 4).strokeBorder(Palette.accent, lineWidth: 1) } }
        if quiet {
            face.accessibilityHidden(true)
        } else {
            GtdDayCell(enabled: true, label: day.map { GtdTime.dayName($0, today: report.today) }
                ?? "\(TaskDates.shortDate(date, today: report.today)): 0m recorded", open: { open(date) }) { face }
        }
    }
}
