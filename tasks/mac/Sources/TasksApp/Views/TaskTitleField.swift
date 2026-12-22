import SwiftUI
import TasksKit

/// The task dialog's name (the web's title field): it grows to a few lines but holds no line break. Enter saves
/// (`onEnter`), except while an input method is composing, which takes that Enter itself. On a new task a paste of
/// several lines asks what to do with them (`onLines`).
struct TaskTitleField: View {
    @Binding var text: String
    let isNew: Bool
    var font: Font = .system(size: 20, weight: .bold)
    let onEnter: () -> Void
    let onLines: ([String]) -> Void

    var body: some View {
        KitTextField(prompt: "Task name", text: Binding(get: { text }, set: edited), axis: .vertical, lines: 1...4, font: font,
                     bare: true, autofocus: isNew, onSubmit: onEnter)
    }

    private func edited(_ value: String) {
        guard value.contains(where: \.isNewline) else {
            text = value
            return
        }
        // Enter that the text system typed instead of submitting.
        if value.count == text.count + 1, value.filter({ !$0.isNewline }) == text {
            onEnter()
            return
        }
        let lines = isNew ? PastedTasks.titles(value) : value.split(whereSeparator: \.isNewline).map(String.init)
        if isNew, lines.count >= 2 { onLines(lines) } else { text = lines.joined(separator: " ") }
    }
}
