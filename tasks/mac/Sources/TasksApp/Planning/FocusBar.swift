import SwiftUI
import TasksKit

// feature: focus.timer
// ui: focus/mini-timer
/// The running session as a glass pill at the bottom of every page but Focus: a small ring, the step over its status
/// and task, the clock, Pause or Resume, Stop, Complete, and a button that opens Focus. Reads the timer the menu bar
/// keeps fresh.
struct FocusBar: View {
    @Environment(AppModel.self) private var app
    @State private var surfaces = NativeSurfaces.shared
    @State private var model = PlanningModel.shared

    /// Whether the bar shows: a session runs or is paused, and the page is not Focus.
    @MainActor
    static func shown(app: AppModel) -> Bool {
        guard let timer = NativeSurfaces.shared.timer else { return false }
        return (timer.state == .running || timer.state == .paused) && !timer.taskId.isEmpty && app.route.page != .focus
    }

    var body: some View {
        if Self.shown(app: app), let timer = surfaces.timer {
            let elapsed = surfaces.elapsed(now: surfaces.tick)
            let running = timer.state == .running
            let parent = model.parentTitle(timer.taskId)
            HStack(spacing: 12) {
                TimerRing(progress: TimerRing.progress(elapsed: elapsed, target: timer.targetSeconds ?? 0), running: running,
                          lineWidth: 3.5)
                    .frame(width: 30, height: 30)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title(timer)).font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg).lineLimit(1)
                    // The status, then the step's task (the web's "In focus · Draft the review").
                    (Text(running ? "In focus" : "Paused").foregroundStyle(running ? Palette.accent : Palette.muted)
                        + Text(parent.isEmpty ? "" : " · \(PlanLogic.displayedTitle(parent))").foregroundStyle(Palette.muted))
                        .font(.system(size: 11.5)).lineLimit(1)
                }
                .frame(maxWidth: 220, alignment: .leading)
                Text(Clock.duration(elapsed))
                    .font(.system(size: 22, weight: .bold)).monospacedDigit()
                    .foregroundStyle(running ? Palette.fg : Palette.muted)
                    .padding(.leading, 6)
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
                .disabled(model.busy.contains("timer"))
                .help(running ? "Pause" : "Resume")
                .accessibilityLabel(running ? "Pause" : "Resume")
                Button {
                    command(.stop, taskId: timer.taskId)
                } label: {
                    Image(systemName: "stop")
                }
                .buttonStyle(.kitIcon(size: 30))
                .disabled(model.busy.contains("timer"))
                .help("Stop and save the time")
                .accessibilityLabel("Stop")
                if let task = model.byId[timer.taskId] {
                    // Complete saves the session's time and completes the step, as the web bar's check.
                    Button {
                        if let fresh = surfaces.timer { model.timer = fresh }
                        Task {
                            await model.timerCommand(.stop, taskId: task.id)
                            _ = await app.finishTask(task, requestId: TasksConnection.requestId(), focusDay: timer.day)
                            await model.load(week: model.week)
                        }
                    } label: {
                        Image(systemName: "checkmark")
                    }
                    .buttonStyle(.kitIcon(size: 30))
                    .disabled(model.busy.contains("timer"))
                    .help("Complete")
                    .accessibilityLabel("Complete")
                }
                Button {
                    app.route = Route(page: .focus)
                } label: {
                    Image(systemName: "arrow.up.forward.app")
                }
                .buttonStyle(.kitIcon(size: 30))
                .help("Open Focus")
                .accessibilityLabel("Open Focus")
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

    private func title(_ timer: TasksApi.FocusTimer) -> String {
        let known = model.byId[timer.taskId]?.title ?? ""
        if !known.isEmpty { return known }
        return surfaces.timerTitle.isEmpty ? "Focus session" : surfaces.timerTitle
    }

    /// Runs a timer command from the latest confirmed timer, which the menu bar keeps fresh even before Focus or Plan
    /// loaded theirs.
    private func command(_ action: TasksApi.CommandFocusTimerRequest.Action, taskId: String) {
        if let fresh = surfaces.timer { model.timer = fresh }
        Task { await model.timerCommand(action, taskId: taskId) }
    }
}

/// A round progress ring: the paper track and the accent arc (a count-up fills over an hour). Paused greys the arc.
struct TimerRing: View {
    let progress: Double
    var running = true
    var lineWidth: CGFloat = 9
    /// The arc's colour instead of the accent (a break's green).
    var color: Color?

    /// Share of the target, or of an hour for a count-up (which then starts over).
    static func progress(elapsed: Int, target: Int) -> Double {
        if target > 0 { return min(1, Double(elapsed) / Double(target)) }
        return Double(elapsed % 3600) / 3600
    }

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
