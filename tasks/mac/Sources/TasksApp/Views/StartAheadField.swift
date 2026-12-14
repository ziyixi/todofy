import SwiftUI
import TasksKit

// feature: task.field.start-ahead
/// Start ahead (StartAheadPicker): days or weeks before the deadline that the task appears in Parked, as `StartAhead`
/// reads and changes them. The unit is chosen as the view is made, from the days it opens on, not in onAppear: the
/// number box takes its first value before an onAppear runs and kept it, so saved whole weeks opened as their days
/// counted in weeks (7 days showed "7 weeks"). Days and unit are read in body so that any change redraws the box.
/// The view-level test is Tests/TasksViewTests/StartAheadFieldTests.swift.
struct StartAheadField: View {
    @Binding var days: Int
    let deadline: String
    let disabled: Bool
    @State private var weeks: Bool

    init(days: Binding<Int>, deadline: String, disabled: Bool) {
        _days = days
        self.deadline = deadline
        self.disabled = disabled
        _weeks = State(initialValue: StartAhead(days: days.wrappedValue).weeks)
    }

    var body: some View {
        let field = StartAhead(days: days, weeks: weeks)
        HStack(spacing: 6) {
            KitNumberField(value: Binding(get: { field.amount }, set: { amount in
                var next = StartAhead(days: days, weeks: weeks)
                next.type(amount)
                days = next.days
            }), width: 46, range: 0...StartAhead.maxDays)
            .accessibilityLabel("Start ahead amount")
            KitSegmented(selection: Binding(get: { field.weeks }, set: { value in
                var next = StartAhead(days: days, weeks: weeks)
                next.pick(weeks: value)
                weeks = next.weeks
                days = next.days
            }), options: [(false, "days"), (true, "weeks")], small: true)
        }
        .padding(.leading, 8)
        .disabled(disabled)
        .help(deadline.isEmpty ? "Add a deadline to set its start window." : "Appears in Parked when the start window opens.")
    }
}
