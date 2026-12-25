import SwiftUI
import TasksKit

// feature: focus.timer
// ui: focus/mini-timer
/// The running session as a glass pill at the bottom of every page but Focus: a small ring, the step over its status
/// and task, the clock, Pause or Resume, Stop, Complete, and a button that opens Focus. Reads the timer the menu bar
/// keeps fresh. A question takes a line of its own above the row, and its answers take Pause's place: whether to count
/// the time away, then "Still going?" with the time to log, which also stands for the clock.
struct FocusBar: View {
    @Environment(AppModel.self) private var app
    @State private var surfaces = NativeSurfaces.shared
    @State private var model = PlanningModel.shared
    @State private var idle = IdleWatcher.shared

    /// Whether the bar shows: a session runs or is paused, and the page is not Focus.
    @MainActor
    static func shown(app: AppModel) -> Bool {
        guard let timer = NativeSurfaces.shared.timer else { return false }
        return (timer.state == .running || timer.state == .paused) && !timer.taskId.isEmpty && app.route.page != .focus
    }

    /// The room a page keeps at its end so that it scrolls clear of the bar, one line taller with a question.
    @MainActor
    static func room(app: AppModel) -> CGFloat {
        guard shown(app: app) else { return 0 }
        return NativeSurfaces.shared.question != nil || IdleWatcher.shared.question != nil ? 100 : 64
    }

    var body: some View {
        if Self.shown(app: app), let timer = surfaces.timer {
            VStack(alignment: .leading, spacing: 8) {
                if let away = idle.question {
                    Text("Away for \(away.minutes) min. Count it?").font(.system(size: 12)).foregroundStyle(Palette.fg)
                } else if let asked = surfaces.question {
                    question(asked)
                }
                HStack(spacing: 12) {
                    session(timer)
                    answers(timer)
                    ending(timer)
                    Button {
                        app.route = Route(page: .focus)
                    } label: {
                        Image(systemName: "arrow.up.forward.app")
                    }
                    .buttonStyle(.kitIcon(size: 30))
                    .help("Open Focus")
                    .accessibilityLabel("Open Focus")
                }
            }
            .padding(.leading, 12)
            .padding(.trailing, 8)
            .padding(.vertical, 8)
            .glass(radius: 18)
            .padding(.bottom, 18)
            .transition(.move(edge: .bottom).combined(with: .opacity))
            // On a page that has not read the plan, one read finds the step, its task and its Complete, as the web
            // bar's one Plan read does.
            .task(id: timer.taskId) {
                if model.byId[timer.taskId] == nil, !model.loading { await model.load(week: model.week) }
            }
        }
    }

    // feature: focus.still-going
    /// "Started 13:46. Still going?" and the times to choose from, which take the next line where the page is narrow.
    private func question(_ asked: TimerAsk.Question) -> some View {
        let words = Text(asked.words).font(.system(size: 12)).foregroundStyle(Palette.fg).lineLimit(1)
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 14) {
                words
                TimeToLog(question: asked)
            }
            VStack(alignment: .leading, spacing: 6) {
                words
                TimeToLog(question: asked)
            }
        }
    }

    /// The ring, the step over its status and task, and the clock. While the session asks, the status says the time to
    /// log and no clock shows, so nothing here ticks.
    @ViewBuilder
    private func session(_ timer: TasksApi.FocusTimer) -> some View {
        let asked = surfaces.question
        let elapsed = asked?.seconds ?? surfaces.elapsed(now: surfaces.tick)
        let running = timer.state == .running
        let status = asked.map { "\($0.time) to log" } ?? (running ? "In focus" : "Paused")
        let parent = model.parentTitle(timer.taskId)
        TimerRing(progress: UiSpec.ringProgress(elapsed: elapsed, target: timer.targetSeconds ?? 0,
                                                minutes: model.minutes(timer.taskId)),
                  running: running, lineWidth: 3.5)
            .frame(width: 30, height: 30)
        VStack(alignment: .leading, spacing: 1) {
            Text(title(timer)).font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg).lineLimit(1)
            // The status, then the step's task (the web's "In focus · Draft the review").
            (Text(status).foregroundStyle(running ? Palette.accent : Palette.muted)
                + Text(parent.isEmpty ? "" : " · \(PlanLogic.displayedTitle(parent))").foregroundStyle(Palette.muted))
                .font(.system(size: 11.5)).lineLimit(1)
        }
        .frame(maxWidth: 220, alignment: .leading)
        if asked == nil {
            Text(Clock.duration(elapsed))
                .font(.system(size: 22, weight: .bold)).monospacedDigit()
                .foregroundStyle(running ? Palette.fg : Palette.muted)
                .padding(.leading, 6)
        }
    }

    /// Pause or Resume, or the answers to the question above the row.
    @ViewBuilder
    private func answers(_ timer: TasksApi.FocusTimer) -> some View {
        let busy = model.busy.contains("timer")
        if let away = idle.question {
            HStack(spacing: 14) {
                Button("Keep") { idle.answer(keep: true) }
                Button("Discard") { idle.answer(keep: false) }
            }
            .buttonStyle(.kitLink)
            .disabled(away.answered || busy)
        } else if let asked = surfaces.question {
            if asked.canKeep {
                Button("Still going") { command(.keep, taskId: timer.taskId) }
                    .buttonStyle(.kitLink)
                    .disabled(busy)
            }
        } else {
            let running = timer.state == .running
            Button {
                command(running ? .pause : .resume, taskId: timer.taskId)
            } label: {
                Image(systemName: running ? "pause.fill" : "play.fill")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(Palette.onAccent)
                    .frame(width: 32, height: 32)
                    .background(Circle().fill(Palette.accent))
                    .contentShape(Circle())
            }
            .buttonStyle(.kitBare)
            .disabled(busy)
            .help(running ? "Pause" : "Resume")
            .accessibilityLabel(running ? "Pause" : "Resume")
        }
    }

    /// Stop and Complete, which end the session; while it asks they say the time they save.
    @ViewBuilder
    private func ending(_ timer: TasksApi.FocusTimer) -> some View {
        let asked = surfaces.question
        Button {
            command(.stop, taskId: timer.taskId)
        } label: {
            Image(systemName: "stop")
        }
        .buttonStyle(.kitIcon(size: 30))
        .disabled(model.busy.contains("timer"))
        .help(asked?.stopHelp ?? "Stop and save the time")
        .accessibilityLabel("Stop")
        if let task = model.byId[timer.taskId] {
            // Complete saves the session's time and completes the step, as the web bar's check.
            Button {
                if let fresh = surfaces.timer { model.timer = fresh }
                Task { await model.finishSession(task, day: timer.day, app: app) }
            } label: {
                Image(systemName: "checkmark")
            }
            .buttonStyle(.kitIcon(size: 30))
            .disabled(model.busy.contains("timer"))
            .help(asked?.doneHelp ?? "Complete")
            .accessibilityLabel("Complete")
        }
    }

    private func title(_ timer: TasksApi.FocusTimer) -> String {
        let known = model.byId[timer.taskId]?.title ?? ""
        if !known.isEmpty { return known }
        return surfaces.timerTitle.isEmpty ? "Focus session" : surfaces.timerTitle
    }

    /// Runs a timer command from the latest confirmed timer, which the menu bar keeps fresh even before Focus or Plan
    /// loaded theirs. Focus' own error line is out of sight here, so the notice says why one failed.
    private func command(_ action: TasksApi.CommandFocusTimerRequest.Action, taskId: String) {
        if let fresh = surfaces.timer { model.timer = fresh }
        Task {
            let taken = await model.timerCommand(action, taskId: taskId)
            if !taken { app.notice = model.error }
        }
    }
}

/// A round progress ring: the paper track and the accent arc (a session's is UiSpec.ringProgress). Paused greys the arc.
struct TimerRing: View {
    let progress: Double
    var running = true
    var lineWidth: CGFloat = 9
    /// The arc's colour instead of the accent (a break's green).
    var color: Color?

    var body: some View {
        ZStack {
            Circle().stroke(Palette.track, lineWidth: lineWidth)
            Circle()
                .trim(from: 0, to: max(0.002, progress))
                .stroke(color ?? (running ? Palette.accent : Palette.tick), style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .animation(.linear(duration: 0.3), value: progress)
        }
        .padding(lineWidth / 2)
        .accessibilityHidden(true)
    }
}
