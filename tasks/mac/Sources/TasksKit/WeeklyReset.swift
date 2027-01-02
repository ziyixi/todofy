/// The weekly reset of Committed, whose next one the owner may move to another day: its words (planning-ui's
/// resetWords), and what the weekly review's fifth line offers on a day (planning-ui's goalsLine).
/// tasks/parity/fixtures/weekly-reset.json pins both for the two clients.
public enum WeeklyReset {
    /// How far ahead Tasks takes a moved reset (its MAX_RESET_DAYS).
    public static let maxDays = 28

    public static func label(_ date: String, today: String) -> String { "Resets \(TaskDates.shortDate(date, today: today))" }

    public static func what(_ date: String, today: String) -> String {
        let before = TaskDates.shift(date, days: -1)
        // On that day itself: what was chosen before the reset was moved to tonight is not marked.
        let stay = before == today ? "Those marked “Kept for next week” in the weekly review"
            : "Those chosen on \(TaskDates.shortDate(before, today: today))"
        return "As \(TaskDates.shortDate(date, today: today)) begins, unfinished commitments go back to Week. "
            + "\(stay) stay. Later resets are on Sundays."
    }

    public static func back(_ usual: String, today: String) -> String { "Back to \(TaskDates.shortDate(usual, today: today))" }

    public struct ReviewLine: Equatable {
        /// The commitments to keep: on the last day before the reset, and only then.
        public let keep: Bool
        /// Next week's bets on Saturday ("next"); on Sunday this week's ("this"), which Saturday may have left unwritten.
        public let bets: String
        /// Where the choices will be, or that every commitment stays; empty when there is nothing to say.
        public let note: String
    }

    /// `week` is the Monday that names the account's week; `reset` is empty for a Worker that cannot move it yet.
    public static func reviewLine(week: String, today: String, reset: String) -> ReviewLine {
        let next = reset.isEmpty ? TaskDates.shift(week, days: 6) : reset
        let lastDay = TaskDates.shift(next, days: -1)
        let saturday = TaskDates.shift(week, days: 5)
        let keep = today == lastDay
        if today == saturday {
            let stay = "Commitments stay until \(TaskDates.shortDate(next, today: today))"
            return ReviewLine(keep: keep, bets: "next", note: keep ? "" : stay)
        }
        if today == TaskDates.shift(week, days: -1) { return ReviewLine(keep: keep, bets: "this", note: "") }
        if keep { return ReviewLine(keep: true, bets: "", note: "") }
        if lastDay == saturday {
            return ReviewLine(keep: false, bets: "",
                              note: "On Saturday, choose commitments to keep and write next week's goals here")
        }
        let day = TaskDates.shortDate(lastDay, today: today)
        return ReviewLine(keep: false, bets: "",
                          note: "On Saturday, write next week's goals here; choose commitments to keep on \(day)")
    }
}
