import SwiftUI
import TasksKit

/// The web's look in native terms: the warm-paper palette (Generated/Tokens.swift), Todoist priority colours and the
/// named project/label colours.
enum Theme {
    static let rowFont = Font.system(size: 13)
    static let metaFont = Font.system(size: 11)
    static let titleFont = Font.system(size: 20, weight: .bold)

    /// The flag colour of a priority (1 is the highest; 4 and 0 are none), as TaskMetadata and PriorityPicker show it.
    static func priority(_ priority: Int) -> Color {
        switch priority {
        case 1: return Palette.tasksRed
        case 2: return Palette.tasksOrange
        case 3: return Palette.tasksBlue
        default: return Palette.tasksGrey
        }
    }

    static func color(hex: String) -> Color {
        let digits = hex.trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        guard digits.count == 6, let value = UInt32(digits, radix: 16) else { return Palette.tasksGrey }
        return Color(
            .sRGB,
            red: Double((value >> 16) & 0xff) / 255,
            green: Double((value >> 8) & 0xff) / 255,
            blue: Double(value & 0xff) / 255
        )
    }
}

/// The round completion button of a row (CompleteTaskButton): the ring takes the priority colour.
struct CompleteButton: View {
    let task: TaskItem
    var busy = false
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .strokeBorder(Theme.priority(task.priority), lineWidth: task.priority > 0 && task.priority < 4 ? 1.6 : 1)
                    .background(Circle().fill(task.priority > 0 && task.priority < 4
                        ? Theme.priority(task.priority).opacity(0.1) : Color.clear))
                if task.completed || hover {
                    Image(systemName: "checkmark")
                        .font(.system(size: 8, weight: .bold))
                        .foregroundStyle(task.completed ? Palette.onAccent : Theme.priority(task.priority))
                }
            }
            .frame(width: 17, height: 17)
            .background(task.completed ? Circle().fill(Theme.priority(task.priority)) : nil)
            .opacity(busy ? 0.4 : 1)
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .disabled(busy)
        .help(task.completed ? "Reopen task" : "Complete task")
        .accessibilityLabel(task.completed ? "Reopen \(task.title)" : "Complete \(task.title)")
    }
}

/// A small coloured dot, the web's project and label swatch.
struct Swatch: View {
    let hex: String
    var size: CGFloat = 8
    var body: some View {
        Circle().fill(Theme.color(hex: hex)).frame(width: size, height: size)
    }
}

/// The page title line (TaskWorkspace header).
struct PageTitle: View {
    let title: String
    var subtitle = ""
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(Theme.titleFont).foregroundStyle(Palette.fg)
            if !subtitle.isEmpty { Text(subtitle).font(.system(size: 12)).foregroundStyle(Palette.muted) }
        }
    }
}

/// The notice line with Undo (useTaskActions' notice and undo offer), shown at the bottom of the window.
struct NoticeBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if !model.notice.isEmpty {
            HStack(spacing: 12) {
                Text(model.notice).font(.system(size: 12)).foregroundStyle(Palette.surface)
                if model.canUndo {
                    Button("Undo") { Task { await model.undo() } }
                        .buttonStyle(.plain)
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Palette.accentBg)
                }
                Button {
                    model.notice = ""
                } label: {
                    Image(systemName: "xmark").font(.system(size: 9, weight: .bold))
                }
                .buttonStyle(.plain)
                .foregroundStyle(Palette.surface.opacity(0.7))
                .accessibilityLabel("Dismiss")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 8)
            .background(Capsule().fill(Palette.fg))
            .padding(.bottom, 14)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }
}

extension View {
    /// The card surface of dialogs and boards.
    func card() -> some View {
        background(RoundedRectangle(cornerRadius: Metrics.radiusM).fill(Palette.surface))
            .overlay(RoundedRectangle(cornerRadius: Metrics.radiusM).strokeBorder(Palette.border))
    }
}
