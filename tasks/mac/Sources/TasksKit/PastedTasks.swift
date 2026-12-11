import Foundation

// feature: task.paste-lines
/// Lines pasted into a new task's name, one title each (tasks/web/src/pasted-tasks.ts): list markers ("- ", "* ",
/// "• ", "1. ", "2) ") and checkboxes ("[ ] ", "[x] ") are dropped, blank lines skipped, each title cut at 500.
public enum PastedTasks {
    public static let max = 50

    public static func titles(_ text: String) -> [String] {
        text.components(separatedBy: CharacterSet(charactersIn: "\r\n"))
            .map { line -> String in
                var value = line.trimmingCharacters(in: .whitespaces)
                if let match = value.firstMatch(of: #/^(?:[-*•]\s+|\d{1,3}[.)]\s+)?(?:\[[ xX]\]\s+)?/#) {
                    value = String(value[match.range.upperBound...])
                }
                return String(value.trimmingCharacters(in: .whitespaces).prefix(500))
            }
            .filter { !$0.isEmpty }
    }
}
