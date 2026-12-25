import AppKit
import CoreGraphics
import Foundation
import TasksKit

// feature: focus.idle-pause
/// Pause when away on the Mac (planning-ui useIdlePause.ts): the system's idle time, the screen lock and a heartbeat
/// (a gap means the Mac slept) feed TasksKit's IdlePause; its Pause and Resume go to Tasks with the moment they take
/// effect. The setting is per Mac, off until turned on in Focus or Settings.
@MainActor @Observable
final class IdleWatcher {
    static let shared = IdleWatcher()
    static let settingKey = "focus.pauseWhenAway"

    /// The question's state, which Focus and the menu bar show.
    private(set) var phase: IdlePause.Phase = .off
    private(set) var sending = false
    var enabled: Bool {
        didSet {
            UserDefaults.standard.set(enabled, forKey: Self.settingKey)
            update()
        }
    }

    private var state = IdlePause.start
    private var locked = false
    private var held = false
    private var lastReading: IdlePause.Reading?
    private var heartbeat: Timer?
    private var started = false

    private init() {
        enabled = UserDefaults.standard.bool(forKey: Self.settingKey)
    }

    /// The question while it waits: minutes away, Keep and Discard.
    var question: (minutes: Int, answered: Bool)? {
        guard case let .asking(_, pausedAt, returnedAt, answered) = phase else { return nil }
        return (IdlePause.awayMinutes(pausedAt: pausedAt, returnedAt: returnedAt), answered)
    }

    /// Observes the screen lock and starts the heartbeat; called once at launch.
    func start() {
        guard !started else { return }
        started = true
        let distributed = DistributedNotificationCenter.default()
        distributed.addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { _ in
            Task { @MainActor in IdleWatcher.shared.lockChanged(true) }
        }
        distributed.addObserver(forName: .init("com.apple.screenIsUnlocked"), object: nil, queue: .main) { _ in
            Task { @MainActor in IdleWatcher.shared.lockChanged(false) }
        }
        // Switching to another user counts as locked.
        let workspace = NSWorkspace.shared.notificationCenter
        workspace.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in IdleWatcher.shared.lockChanged(true) }
        }
        workspace.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { _ in
            Task { @MainActor in IdleWatcher.shared.lockChanged(false) }
        }
        let timer = Timer(timeInterval: IdlePause.beat, repeats: true) { _ in
            Task { @MainActor in IdleWatcher.shared.tick() }
        }
        timer.tolerance = 2
        RunLoop.main.add(timer, forMode: .common)
        heartbeat = timer
        update()
    }

    /// Each confirmed change of the timer (NativeSurfaces.timer).
    func timerChanged(_ timer: TasksApi.FocusTimer?) {
        let watched = timer.flatMap { value -> IdlePause.WatchedTimer? in
            guard !value.taskId.isEmpty, value.state == .running || value.state == .paused else { return nil }
            return IdlePause.WatchedTimer(
                taskId: value.taskId, etag: value.etag,
                // One started away from a computer (the phone's widget) is not watched: this Mac being idle says
                // nothing about it.
                countingUp: value.state == .running && (value.targetSeconds ?? 0) == 0 && !value.offComputer,
                pausedAt: value.state == .paused ? value.pauseTime : nil)
        }
        guard watched != state.timer else { return }
        dispatch(.timer(watched, at: Date()))
        update()
    }

    func answer(keep: Bool) {
        dispatch(.answer(keep: keep))
    }

    // MARK: Readings

    private func lockChanged(_ value: Bool) {
        locked = value
        read()
    }

    private func reading() -> IdlePause.Reading {
        // kCGAnyInputEventType: seconds since any keyboard, mouse or trackpad input.
        let idleSeconds = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
        return IdlePause.Reading(idle: idleSeconds >= IdlePause.awayAfter, locked: locked)
    }

    /// Sends the reading when it changed, as the browser's detector reports changes.
    private func read() {
        guard held else { return }
        let value = reading()
        guard value != lastReading else { return }
        lastReading = value
        dispatch(.reading(value, at: Date()))
    }

    private func tick() {
        read()
        switch state.phase {
        case .arming, .watching, .pausing: dispatch(.beat(at: Date()))
        default: break
        }
    }

    /// The watch runs while the setting is on and a count-up runs, or while its own pause waits.
    private func update() {
        let wanted = enabled && (state.timer?.countingUp == true || isOwnPause(state.phase))
        guard wanted != held else { return }
        held = wanted
        dispatch(.allow(wanted, at: Date()))
        if wanted {
            lastReading = nil
            read()
        } else {
            // The next watch's first reading is a new baseline.
            lastReading = nil
            dispatch(.reading(nil, at: Date()))
        }
    }

    private func isOwnPause(_ phase: IdlePause.Phase) -> Bool {
        switch phase {
        case .pausing, .away, .asking: return true
        default: return false
        }
    }

    // MARK: Decisions and commands

    private func dispatch(_ event: IdlePause.Event) {
        let (next, command) = IdlePause.step(state, event)
        state = next
        phase = next.phase
        if let command { Task { await execute(command) } }
    }

    private func execute(_ command: IdlePause.Command) async {
        let model = PlanningModel.shared
        sending = true
        defer { sending = false }
        switch command {
        case let .pause(at, retry):
            guard let timer = await model.idleCommand(.pause, at: at, quiet: retry) else {
                return dispatch(.failed(at: Date()))
            }
            if timer.state == .paused, let pausedAt = timer.pauseTime {
                dispatch(.paused(etag: timer.etag, pausedAt: pausedAt))
            } else {
                dispatch(.failed(at: Date()))
            }
            timerChanged(timer)
        case let .resume(at):
            guard let timer = await model.idleCommand(.resume, at: at, quiet: false) else {
                return dispatch(.failed(at: Date()))
            }
            timerChanged(timer)
        }
        update()
    }
}
