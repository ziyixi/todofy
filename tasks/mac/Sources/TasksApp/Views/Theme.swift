import SwiftUI
import TasksKit

/// The web's look in native terms: the warm-paper palette (Generated/Tokens.swift), Todoist priority colours and the
/// named project/label colours.
enum Theme {
    static let rowFont = Font.system(size: 14)
    static let metaFont = Font.system(size: 12)
    static let titleFont = Font.system(size: 28, weight: .bold)
    static let sectionFont = Font.system(size: 13, weight: .semibold)
    /// The reading width of a list page (the web's task column) and of a board page, in points.
    static let listWidth: CGFloat = 720
    static let boardWidth: CGFloat = 1240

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
    var size: CGFloat = 18
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .strokeBorder(Theme.priority(task.priority), lineWidth: task.priority > 0 && task.priority < 4 ? 2 : 1.5)
                    .background(Circle().fill(task.priority > 0 && task.priority < 4
                        ? Theme.priority(task.priority).opacity(0.12) : Color.clear))
                if task.completed || hover {
                    Image(systemName: "checkmark")
                        .font(.system(size: size * 0.5, weight: .bold))
                        .foregroundStyle(task.completed ? Palette.onAccent : Theme.priority(task.priority))
                }
            }
            .frame(width: size, height: size)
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
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(Theme.titleFont).tracking(-0.3).foregroundStyle(Palette.fg).lineLimit(1)
            if !subtitle.isEmpty { Text(subtitle).font(.system(size: 13)).foregroundStyle(Palette.subtle).lineLimit(1) }
        }
    }
}

/// A group heading inside a page (TaskList's section header): the name, its count and an optional action.
struct SectionHeading<Trailing: View>: View {
    let title: String
    var count: Int?
    var color: Color = Palette.fg
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        VStack(spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(title).font(Theme.sectionFont).foregroundStyle(color)
                if let count { Text("\(count)").font(.system(size: 12)).foregroundStyle(Palette.subtle).monospacedDigit() }
                Spacer()
                trailing()
            }
            Rectangle().fill(Palette.border).frame(height: 1)
        }
        .padding(.horizontal, 10)
        .padding(.top, 22)
    }
}

extension SectionHeading where Trailing == EmptyView {
    init(title: String, count: Int? = nil, color: Color = Palette.fg) {
        self.init(title: title, count: count, color: color) { EmptyView() }
    }
}

/// The notice line with Undo (useTaskActions' notice and undo offer), shown at the bottom of the window.
struct NoticeBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if !model.notice.isEmpty {
            HStack(spacing: 12) {
                Text(model.notice).font(.system(size: 13)).foregroundStyle(Palette.surface).lineLimit(2)
                if model.canUndo {
                    Button("Undo") { Task { await model.undo() } }
                        .buttonStyle(.plain)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(Palette.surface)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(RoundedRectangle(cornerRadius: 6).fill(Palette.fg2))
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
            .padding(.leading, 16)
            .padding(.trailing, 12)
            .padding(.vertical, 9)
            .background(RoundedRectangle(cornerRadius: 10).fill(Palette.fg).shadow(color: .black.opacity(0.18), radius: 12, y: 4))
            .padding(.bottom, 24)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }
}

extension View {
    /// A page's content in a centred column at most `width` wide, with the page margins, so a wide window never
    /// leaves everything against the sidebar.
    func pageColumn(_ width: CGFloat = Theme.listWidth) -> some View {
        frame(maxWidth: width, alignment: .topLeading)
            .padding(.horizontal, 32)
            .padding(.top, 18)
            .padding(.bottom, 32)
            .frame(maxWidth: .infinity, alignment: .top)
    }

    /// The card surface of dialogs and boards.
    func card() -> some View {
        background(RoundedRectangle(cornerRadius: Metrics.radiusM).fill(Palette.surface))
            .overlay(RoundedRectangle(cornerRadius: Metrics.radiusM).strokeBorder(Palette.border))
    }
}

/// A quiet button for a page's header row (Display, Select, Refresh): no bezel, a soft fill on hover.
struct PageActionStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        PageActionBody(configuration: configuration)
    }
}

private struct PageActionBody: View {
    let configuration: ButtonStyle.Configuration
    @Environment(\.isEnabled) private var enabled
    @State private var hovering = false

    var body: some View {
        configuration.label
            .font(.system(size: 13))
            .foregroundStyle(enabled ? Palette.fg2 : Palette.subtle)
            .padding(.horizontal, 7)
            .frame(minWidth: 28, minHeight: 28)
            .background(RoundedRectangle(cornerRadius: 7).fill(hovering || configuration.isPressed ? Palette.hover : .clear))
            .contentShape(Rectangle())
            .onHover { hovering = $0 }
    }
}

/// Lays its children out left to right and wraps them onto the next line when the line is full (the web's
/// flex-wrap), so a narrow column keeps every item instead of cutting them to "…".
struct FlowLayout: Layout {
    var spacing: CGFloat = 12
    var lineSpacing: CGFloat = 3

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let lines = arrange(width: proposal.width ?? .infinity, subviews: subviews)
        return CGSize(width: lines.width, height: lines.height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let lines = arrange(width: bounds.width, subviews: subviews)
        for (subview, frame) in zip(subviews, lines.frames) {
            subview.place(at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY),
                          proposal: ProposedViewSize(frame.size))
        }
    }

    private func arrange(width: CGFloat, subviews: Subviews) -> (frames: [CGRect], width: CGFloat, height: CGFloat) {
        var frames: [CGRect] = []
        var x: CGFloat = 0
        var y: CGFloat = 0
        var line: CGFloat = 0
        var widest: CGFloat = 0
        for subview in subviews {
            var size = subview.sizeThatFits(.unspecified)
            size.width = min(size.width, width)
            if x > 0, x + size.width > width {
                x = 0
                y += line + lineSpacing
                line = 0
            }
            frames.append(CGRect(origin: CGPoint(x: x, y: y), size: size))
            widest = max(widest, x + size.width)
            x += size.width + spacing
            line = max(line, size.height)
        }
        return (frames, widest, y + line)
    }
}
