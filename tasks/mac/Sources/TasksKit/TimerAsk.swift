import Foundation

// feature: focus.still-going
/// "Still going?", the rules alone: the Swift twin of packages/planning-ui timer-ask.ts. A count-up session somebody may
/// have forgotten asks once it has counted the time Tasks says (FocusTimer.ask_after_seconds), and the owner says how
/// long it really was before it is saved. Tasks suggests the first choice (suggested_seconds); the last one, `all`,
/// keeps every whole minute counted.
///
/// Pure and clock-free: the counted seconds go in, so nothing here reads the server or the time.
/// tasks/parity/fixtures/timer-ask.json pins it for both clients.
public enum TimerAsk {
    /// A count-up's limit: its clock ends there, so nobody can still be going.
    public static let limitSeconds = 14_400
    /// The choice that keeps all of the clock's whole minutes.
    public static let all = 0
    /// What the choices add to the suggestion, in minutes.
    private static let longer = [0, 15, 30]

    /// Whether the session asks: it counted long enough, running or paused. A pomodoro, which ends by itself, never does.
    public static func asks(askAfter: Int?, counted: Int) -> Bool {
        guard let askAfter else { return false }
        return counted >= askAfter
    }

    /// Whether "Still going" can be the answer: not once the clock reached its limit and ended.
    public static func canKeep(askAfter: Int?, counted: Int) -> Bool {
        asks(askAfter: askAfter, counted: counted) && counted < limitSeconds
    }

    /// How long it may have been, in minutes: the suggestion, 15 and 30 more, as far as the clock got, then `all`. At its
    /// limit `all` says the same as a choice of 4 hours, so only `all` shows.
    public static func choices(suggested: Int, counted: Int) -> [Int] {
        let shorter = longer.map { suggested / 60 + $0 }.filter { $0 > 0 && $0 <= counted / 60 && $0 * 60 < limitSeconds }
        return shorter + [all]
    }

    /// The seconds a choice saves: whole minutes, never more than the clock's.
    public static func recorded(minutes: Int, counted: Int) -> Int {
        let most = counted / 60 * 60
        return minutes == all ? most : min(minutes * 60, most)
    }

    /// The session's part of a logged total (the day's, a card's): what the clock says until it asks, then what Tasks
    /// suggests, so a forgotten timer adds no hours to a day.
    public static func logged(askAfter: Int?, suggested: Int?, counted: Int) -> Int {
        guard asks(askAfter: askAfter, counted: counted), let suggested else { return counted }
        return min(counted, suggested)
    }

    /// The clock's whole minutes when a record is shorter than its clock ran; nil when there is nothing to say. One
    /// minute says nothing: All pressed as a minute passes is saved without it.
    public static func clockMinutes(seconds: Int, clockSeconds: Int?) -> Int? {
        guard let minutes = clockSeconds.map({ $0 / 60 }), minutes * 60 - seconds > 60 else { return nil }
        return minutes
    }

    /// The question: "Started 13:46. Still going?", with yesterday or the date when the session's day is not today.
    public static func words(start: Date, day: String, today: String, timeZone: String) -> String {
        let time = TaskDates.clock(start, timeZone)
        if day == today { return "Started \(time). Still going?" }
        let date = day == TaskDates.shift(today, days: -1) ? "yesterday" : TaskDates.monthDay(day)
        return "Started \(date) \(time). Still going?"
    }

    /// A choice as it is written: 45m, 1h 15m, All.
    public static func title(_ minutes: Int) -> String {
        minutes == all ? "All" : TaskDates.minutes(minutes)
    }

    /// The time the owner chose, under the timer's etag. Still going, Resume or another session changes the etag, and the
    /// next question starts from the suggestion again.
    public struct Choice: Equatable, Sendable {
        public let etag: String
        public let minutes: Int
        public init(etag: String, minutes: Int) {
            self.etag = etag
            self.minutes = minutes
        }
    }

    /// The question while the session asks, as every surface shows it.
    public struct Question: Equatable, Sendable {
        /// The timer it belongs to.
        public let etag: String
        /// "Started 13:46. Still going?"
        public let words: String
        /// How long it may have been, in minutes; the last one is `all`.
        public let choices: [Int]
        /// The chosen one, the first until the owner picks another.
        public let minutes: Int
        /// What a Stop saves now.
        public let seconds: Int
        public let canKeep: Bool

        /// What a Stop saves, as it is written: "45m", or the clock's whole minutes for `all`, "3h 12m".
        public var time: String { TaskDates.minutes(seconds / 60) }
        public var stopHelp: String { "Stop and save \(time)" }
        public var doneHelp: String { "Save \(time) and complete the step" }
    }

    /// What `timer` asks after `counted` seconds; nil while it does not ask.
    public static func question(
        _ timer: TasksApi.FocusTimer, counted: Int, choice: Choice?, today: String, timeZone: String
    ) -> Question? {
        guard asks(askAfter: timer.askAfterSeconds, counted: counted) else { return nil }
        let options = choices(suggested: timer.suggestedSeconds ?? counted, counted: counted)
        var minutes = options[0]
        if let choice, choice.etag == timer.etag, options.contains(choice.minutes) { minutes = choice.minutes }
        return Question(
            etag: timer.etag,
            words: timer.startTime.map { words(start: $0, day: timer.day, today: today, timeZone: timeZone) } ?? "Still going?",
            choices: options, minutes: minutes, seconds: recorded(minutes: minutes, counted: counted),
            canKeep: canKeep(askAfter: timer.askAfterSeconds, counted: counted))
    }
}

extension TasksApi.FocusTimer {
    /// Seconds counted so far, running or paused (planning-ui elapsed()): at most a pomodoro's length, or a count-up's 4
    /// hours.
    public func counted(now: Date) -> Int {
        guard state == .running || state == .paused else { return 0 }
        var seconds = savedSeconds
        if state == .running, let start = segmentStartTime { seconds += max(0, Int(now.timeIntervalSince(start))) }
        return min(seconds, targetSeconds ?? TimerAsk.limitSeconds)
    }

    /// The session's part of a logged total now (TimerAsk.logged).
    public func logged(now: Date) -> Int {
        TimerAsk.logged(askAfter: askAfterSeconds, suggested: suggestedSeconds, counted: counted(now: now))
    }
}
