import Foundation

/// Pause when away, the decision alone: the Swift twin of packages/planning-ui idle-pause.ts. When the owner leaves a
/// running count-up (the screen locks, no input for `awayAfter`, or the Mac sleeps), Focus pauses it in Tasks at the
/// moment they left; only when they are back does it ask whether to count that time (gone again before answering,
/// it waits for the next return). Keep resumes at the pause time, as if the session never paused; Discard resumes
/// now.
///
/// Pure and clock-free: the app's IdleWatcher feeds it the system's readings, a heartbeat and the confirmed timer,
/// with the time of each, and sends the commands it answers.
public enum IdlePause {
    /// No input for this long is away.
    public static let awayAfter: TimeInterval = 600
    /// The heartbeat. A gap of `awayAfter` between beats means the Mac slept since the last one.
    public static let beat: TimeInterval = 15

    /// What the system last reported.
    public struct Reading: Equatable, Sendable {
        /// No input for `awayAfter`.
        public var idle: Bool
        public var locked: Bool
        public init(idle: Bool, locked: Bool) {
            self.idle = idle
            self.locked = locked
        }
    }

    /// The confirmed timer, as far as pausing is concerned.
    public struct WatchedTimer: Equatable, Sendable {
        public var taskId: String
        public var etag: String
        /// A running count-up: the only session paused when away.
        public var countingUp: Bool
        /// When a paused session paused.
        public var pausedAt: Date?
        public init(taskId: String, etag: String, countingUp: Bool, pausedAt: Date? = nil) {
            self.taskId = taskId
            self.etag = etag
            self.countingUp = countingUp
            self.pausedAt = pausedAt
        }
    }

    public enum Phase: Equatable, Sendable {
        /// Not watching: the setting is off or no count-up runs.
        case off
        /// A count-up runs; the owner has not been seen active and unlocked since, so nothing pauses yet.
        case arming
        case watching
        /// The owner left at `since`: its Pause is in flight (`sending`) or waits for the next beat.
        case pausing(taskId: String, since: Date, sending: Bool, returnedAt: Date?)
        /// Paused by this app, the owner still away.
        case away(etag: String, pausedAt: Date)
        /// The owner is back and the question shows; `answered` while its Resume is in flight.
        case asking(etag: String, pausedAt: Date, returnedAt: Date, answered: Bool)

        var watches: Bool {
            switch self {
            case .off, .arming, .watching: return false
            default: return true
            }
        }
    }

    public struct State: Equatable, Sendable {
        public var phase: Phase
        /// Watching is allowed: the setting is on.
        public var allowed: Bool
        public var timer: WatchedTimer?
        /// Nil until the system reports.
        public var reading: Reading?
        public var lastBeat: Date
    }

    public enum Event: Equatable, Sendable {
        case allow(Bool, at: Date)
        case timer(WatchedTimer?, at: Date)
        case reading(Reading?, at: Date)
        case beat(at: Date)
        /// This app's Pause was confirmed.
        case paused(etag: String, pausedAt: Date)
        /// This app's Pause or Resume failed.
        case failed(at: Date)
        case answer(keep: Bool)
    }

    /// Pause at `at` (`retry` when an earlier one failed, which stays silent), or Resume at `at`, or now without it.
    public enum Command: Equatable, Sendable {
        case pause(at: Date, retry: Bool)
        case resume(at: Date?)
    }

    public static let start = State(phase: .off, allowed: false, timer: nil, reading: nil, lastBeat: Date(timeIntervalSince1970: 0))

    /// The question's minutes: from the pause to the return, at least one.
    public static func awayMinutes(pausedAt: Date, returnedAt: Date) -> Int {
        max(1, Int((returnedAt.timeIntervalSince(pausedAt) / 60).rounded()))
    }

    private static func back(_ reading: Reading?) -> Bool {
        guard let reading else { return false }
        return !reading.idle && !reading.locked
    }

    /// A reading says the owner is not here: a stopped watch's silence says nothing.
    private static func gone(_ reading: Reading?) -> Bool {
        guard let reading else { return false }
        return reading.idle || reading.locked
    }

    /// The owner left again before answering: the question waits for the next return.
    private static func leftAgain(_ phase: Phase) -> Phase? {
        switch phase {
        case let .asking(etag, pausedAt, _, answered) where !answered:
            return .away(etag: etag, pausedAt: pausedAt)
        case let .pausing(taskId, since, sending, returnedAt) where returnedAt != nil:
            return .pausing(taskId: taskId, since: since, sending: sending, returnedAt: nil)
        default:
            return nil
        }
    }

    /// A confirmed Pause: the question at once when the owner is already back.
    private static func paused(returnedAt: Date?, etag: String, pausedAt: Date) -> Phase {
        guard let returnedAt else { return .away(etag: etag, pausedAt: pausedAt) }
        return .asking(etag: etag, pausedAt: pausedAt, returnedAt: returnedAt, answered: false)
    }

    /// Off, arming and watching follow the setting, the timer and the last reading.
    private static func settle(_ state: State, _ at: Date) -> State {
        var next = state
        if state.phase.watches { return state }
        guard state.allowed, state.timer?.countingUp == true else {
            next.phase = .off
            return next
        }
        // What is seen when watching begins is a baseline: idle or locked then is not a departure.
        if state.phase == .off {
            next.lastBeat = at
            next.phase = back(state.reading) ? .watching : .arming
        } else if state.phase == .arming, back(state.reading) {
            next.phase = .watching
        }
        return next
    }

    /// While watching: the earliest moment any sign says the owner left, and the Pause at it.
    private static func detect(_ state: State, _ at: Date) -> (State, Command?) {
        var since: [Date] = []
        if at.timeIntervalSince(state.lastBeat) >= awayAfter { since.append(state.lastBeat) }
        if state.reading?.idle == true { since.append(at.addingTimeInterval(-awayAfter)) }
        if state.reading?.locked == true { since.append(at) }
        guard let earliest = since.min(), let timer = state.timer else { return (state, nil) }
        var next = state
        // Only a heartbeat gap can find the owner already back: the Mac slept and woke with them.
        next.phase = .pausing(taskId: timer.taskId, since: earliest, sending: true, returnedAt: back(state.reading) ? at : nil)
        return (next, .pause(at: earliest, retry: false))
    }

    /// A Pause not in flight, once the timer changed or the Pause failed.
    private static func waitingPause(_ state: State, taskId: String, since: Date, returnedAt: Date?, _ at: Date) -> State {
        var next = state
        if let timer = state.timer, timer.taskId == taskId {
            // It landed though its answer was lost: the session paused at that moment.
            if let pausedAt = timer.pausedAt, abs(pausedAt.timeIntervalSince(since)) < 1 {
                next.phase = paused(returnedAt: returnedAt, etag: timer.etag, pausedAt: since)
                return next
            }
            // The next beat tries again, at the same moment.
            if timer.countingUp {
                next.phase = .pausing(taskId: taskId, since: since, sending: false, returnedAt: returnedAt)
                return next
            }
        }
        // Paused, stopped or completed elsewhere.
        next.phase = .off
        return settle(next, at)
    }

    public static func step(_ state: State, _ event: Event) -> (State, Command?) {
        let phase = state.phase
        var next = state
        switch event {
        case let .allow(allowed, at):
            next.allowed = allowed
            // No longer watched (the setting was turned off): a pause made stays, and the owner is here to answer.
            if !allowed, case let .away(etag, pausedAt) = phase {
                next.phase = .asking(etag: etag, pausedAt: pausedAt, returnedAt: at, answered: false)
                return (next, nil)
            }
            if !allowed, case let .pausing(taskId, since, sending, _) = phase {
                next.phase = .pausing(taskId: taskId, since: since, sending: sending, returnedAt: at)
                return (next, nil)
            }
            return (settle(next, at), nil)

        case let .timer(timer, at):
            next.timer = timer
            switch phase {
            case let .pausing(taskId, since, sending, returnedAt):
                // A Pause in flight is decided by its own answer.
                return (sending ? next : waitingPause(next, taskId: taskId, since: since, returnedAt: returnedAt, at), nil)
            case let .away(etag, _), let .asking(etag, _, _, _):
                // The question belongs to its pause: any other change of the timer drops it.
                if timer?.etag == etag { return (next, nil) }
                next.phase = .off
                return (settle(next, at), nil)
            default:
                return (settle(next, at), nil)
            }

        case let .reading(reading, at):
            next.reading = reading
            if phase == .watching, reading != nil { return detect(next, at) }
            if gone(reading) {
                if let left = leftAgain(phase) {
                    next.phase = left
                    return (next, nil)
                }
                return (settle(next, at), nil)
            }
            if !back(reading) { return (settle(next, at), nil) }
            // Back: the latest return is the one the question counts to.
            switch phase {
            case let .pausing(taskId, since, sending, _):
                next.phase = .pausing(taskId: taskId, since: since, sending: sending, returnedAt: at)
            case let .asking(etag, pausedAt, _, answered):
                next.phase = .asking(etag: etag, pausedAt: pausedAt, returnedAt: at, answered: answered)
            case let .away(etag, pausedAt):
                next.phase = .asking(etag: etag, pausedAt: pausedAt, returnedAt: at, answered: false)
            default:
                return (settle(next, at), nil)
            }
            return (next, nil)

        case let .beat(at):
            if phase == .watching {
                var (detected, command) = detect(state, at)
                detected.lastBeat = at
                return (detected, command)
            }
            next.lastBeat = at
            if case let .pausing(taskId, since, false, returnedAt) = phase, state.timer?.countingUp == true {
                next.phase = .pausing(taskId: taskId, since: since, sending: true, returnedAt: returnedAt)
                return (next, .pause(at: since, retry: true))
            }
            return (next, nil)

        case let .paused(etag, pausedAt):
            guard case let .pausing(_, _, _, returnedAt) = phase else { return (state, nil) }
            next.phase = paused(returnedAt: returnedAt, etag: etag, pausedAt: pausedAt)
            return (next, nil)

        case let .failed(at):
            switch phase {
            case let .pausing(taskId, since, _, returnedAt):
                return (waitingPause(state, taskId: taskId, since: since, returnedAt: returnedAt, at), nil)
            case let .asking(etag, pausedAt, returnedAt, _):
                // The answer failed: the question takes one again, or on the next return when the owner left meanwhile.
                next.phase = gone(state.reading)
                    ? .away(etag: etag, pausedAt: pausedAt)
                    : .asking(etag: etag, pausedAt: pausedAt, returnedAt: returnedAt, answered: false)
                return (next, nil)
            default:
                return (state, nil)
            }

        case let .answer(keep):
            guard case let .asking(etag, pausedAt, returnedAt, false) = phase else { return (state, nil) }
            next.phase = .asking(etag: etag, pausedAt: pausedAt, returnedAt: returnedAt, answered: true)
            return (next, keep ? .resume(at: pausedAt) : .resume(at: nil))
        }
    }
}
