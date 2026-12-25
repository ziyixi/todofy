import SwiftUI
import TasksKit

// feature: focus.still-going
// ui: focus/still-going
/// The time to log, chosen while the session asks "Still going?" (planning-ui TimeChoices): one choice for the whole
/// app, kept by NativeSurfaces. One choice alone is no question, so then nothing shows.
struct TimeToLog: View {
    let question: TimerAsk.Question

    var body: some View {
        if question.choices.count > 1 {
            KitSegmented(selection: Binding(get: { question.minutes }, set: { NativeSurfaces.shared.choose($0) }),
                         options: question.choices.map { (value: $0, title: TimerAsk.title($0)) }, small: true)
                .accessibilityElement(children: .contain)
                .accessibilityLabel("Time to log")
        }
    }
}

/// The question on the session's card, on Focus and in the menu bar window (`small`), in the buttons' place: its line,
/// the choices, then Done and Stop, which save the time chosen, and Still going. Pause when away's question goes first.
struct StillGoing: View {
    let question: TimerAsk.Question
    var small = false
    /// Whether the step can be completed here; without it Stop is the first button.
    var completes = true
    let busy: Bool
    let done: () -> Void
    let command: (TasksApi.CommandFocusTimerRequest.Action) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: small ? 6 : 8) {
            Text(question.words).font(.system(size: small ? 12 : 13)).foregroundStyle(Palette.muted)
                .fixedSize(horizontal: false, vertical: true)
            TimeToLog(question: question)
            HStack(spacing: small ? 6 : 8) {
                if completes {
                    Button(action: done) { Label("Done", systemImage: "checkmark") }
                        .buttonStyle(.kit(.primary, small: small))
                        .help(question.doneHelp)
                }
                Button { command(.stop) } label: { Label("Stop", systemImage: "stop") }
                    .buttonStyle(.kit(completes ? .secondary : .primary, small: small))
                    .help(question.stopHelp)
                if question.canKeep {
                    Button("Still going") { command(.keep) }
                        .buttonStyle(.kit(.quiet, small: small))
                }
            }
            .disabled(busy)
        }
    }
}

extension PlanningModel {
    /// What the session Focus shows asks; NativeSurfaces works it out from the same confirmed timer.
    var question: TimerAsk.Question? {
        let question = NativeSurfaces.shared.question
        return question?.etag == timer.etag ? question : nil
    }

    /// Done: Stop, which saves the session's time, then Complete, which settles `day`'s queue. While the session asks,
    /// a Stop that failed leaves the step open: completing it would save Tasks' suggestion instead of the time chosen.
    func finishSession(_ task: TaskItem, day: String, app: AppModel) async {
        let asked = question != nil
        let saved = await timerCommand(.stop, taskId: task.id)
        guard saved || !asked else {
            app.notice = error
            return
        }
        _ = await app.finishTask(task, requestId: TasksConnection.requestId(), focusDay: day)
        await load(week: week)
    }
}
