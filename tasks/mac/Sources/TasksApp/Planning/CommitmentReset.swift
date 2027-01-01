import SwiftUI
import TasksKit

// feature: plan.reset
// ui: plan/lanes.reset
/// When unfinished commitments next return to Week, on Committed's title row (planning-ui CommitmentReset): a quiet
/// date that opens a month to move that one reset. The ones after it stay on Sundays.
struct CommitmentReset: View {
    @Environment(\.overlayLevel) private var level
    @State private var model = PlanningModel.shared
    @State private var anchor = KitAnchorBox()
    @State private var key = UUID().uuidString

    var body: some View {
        // A Worker from before the reset could move says nothing about it.
        if let reset = model.plan.commitmentReset, !reset.resetDate.isEmpty {
            Button(action: open) {
                HStack(spacing: 5) {
                    Image(systemName: "arrow.counterclockwise").font(.system(size: 10.5))
                    Text(WeeklyReset.label(reset.resetDate, today: model.today)).lineLimit(1)
                }
                .font(.system(size: 12))
                // Moved off its Sunday, it says so in the accent.
                .foregroundStyle(reset.resetDate == reset.usualDate ? Palette.muted : Palette.accent)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .contentShape(Rectangle())
            }
            .buttonStyle(KitHoverFill(radius: 6))
            .fixedSize()
            .padding(.vertical, -3)
            .kitAnchor(anchor)
            .help("Change the day of this reset")
            .opensSurface("plan.reset", open)
        }
    }

    private func open() {
        let overlays = Overlays.shared
        let level = level
        // surface: plan.reset
        overlays.open(key, from: level, at: overlays.rect(of: anchor.view)) {
            CommitmentResetPanel { day in
                overlays.dismiss(from: level)
                Task { await PlanningModel.shared.moveReset(to: day) }
            }
        }
    }
}

/// What the reset does and a month to choose its day from: tomorrow to four weeks ahead.
private struct CommitmentResetPanel: View {
    @State private var model = PlanningModel.shared
    @State private var month = ""
    let pick: (String) -> Void

    var body: some View {
        let today = model.today
        let date = model.plan.commitmentReset?.resetDate ?? ""
        let usual = model.plan.commitmentReset?.usualDate ?? ""
        let shown = month.isEmpty ? String(date.prefix(7)) + "-01" : month
        VStack(alignment: .leading, spacing: 8) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Next weekly reset").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
                Text(WeeklyReset.what(date, today: today))
                    .font(.system(size: 12)).foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, 6)
            .padding(.top, 4)
            VStack(spacing: 0) {
                MonthHeader(month: shown) { month = $0 }
                MonthGrid(month: shown, today: today, selected: date,
                          allowed: TaskDates.shift(today, days: 1)...TaskDates.shift(today, days: WeeklyReset.maxDays), pick: pick)
            }
            Rectangle().fill(Palette.line).frame(height: 1)
            HStack(spacing: 8) {
                Text("After that, every Sunday.").font(.system(size: 12)).foregroundStyle(Palette.muted)
                Spacer(minLength: 0)
                if date != usual {
                    Button(WeeklyReset.back(usual, today: today)) { pick(usual) }.buttonStyle(.kitLink)
                }
            }
            .padding(.horizontal, 6)
            .padding(.bottom, 2)
        }
        .padding(10)
        .frame(width: 284)
        .glass()
        .auditSurface("plan.reset")
    }
}
