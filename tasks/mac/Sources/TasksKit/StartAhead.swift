import Foundation

// feature: task.field.start-ahead
/// The start window of a task with a deadline (StartAheadPicker, tasks/web/src/start-ahead.ts): the task keeps whole
/// days (`lead_days`), the field shows them as a number in days or weeks. The details open in weeks when the days are
/// whole weeks; after that the unit changes only when picked, and picking it keeps the number (3 days → 3 weeks).
/// tasks/parity/fixtures/start-ahead.json pins it for both clients.
public struct StartAhead: Equatable, Sendable {
    /// The longest window, in days.
    public static let maxDays = 365

    public var days: Int
    public var weeks: Bool

    /// The field as the details open on saved days.
    public init(days: Int) {
        self.days = days
        weeks = days > 0 && days % 7 == 0
    }

    public init(days: Int, weeks: Bool) {
        self.days = days
        self.weeks = weeks
    }

    /// The number in the box, in the shown unit (0 shows an empty box).
    public var amount: Int { weeks ? days / 7 : days }

    /// A number typed in the box, in the shown unit.
    public mutating func type(_ amount: Int) {
        days = Swift.min(Self.maxDays, Swift.max(0, amount) * (weeks ? 7 : 1))
    }

    /// A unit picked: the number stays and the days follow it.
    public mutating func pick(weeks next: Bool) {
        let shown = amount
        weeks = next
        type(shown)
    }
}
