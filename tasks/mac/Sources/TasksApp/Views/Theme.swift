import SwiftUI
import TasksKit

/// The web's look in native terms: the warm-paper palette (Generated/Tokens.swift), Todoist priority colours and the
/// named project/label colours.
enum Theme {
    // The shared text roles (TypeRole, the web's --type-* in styles.css), one CSS pixel to a point.
    static let rowFont = Font.type(.rowTitle)
    static let metaFont = Font.type(.rowMeta)
    static let titleFont = Font.type(.pageTitle, weight: .bold)
    static let sectionFont = Font.type(.groupHeading, weight: .semibold)
    /// The reading width of a list page (the web's .list-view) and of a board page, in points.
    static let listWidth: CGFloat = 880
    static let boardWidth: CGFloat = 1500

    /// The flag colour of a priority (1 is the highest; 4 and 0 are none), as TaskMetadata and PriorityPicker show it.
    /// A date's colour by its tone (UiSpec.dateTone; the web's TONE_COLOR).
    static func tone(_ tone: UiSpec.DateTone) -> Color {
        switch tone {
        case .overdue: Palette.tasksOverdue
        case .today: Palette.tasksGreen
        case .tomorrow: Palette.tasksViolet
        case .later: Palette.tasksPurple
        case .quiet: Palette.muted
        }
    }

    static func priority(_ priority: Int) -> Color {
        switch priority {
        case 1: return Palette.tasksRed
        case 2: return Palette.tasksOrange
        case 3: return Palette.tasksBlue
        default: return Palette.tasksGrey
        }
    }

    static func color(hex: String) -> Color { KitSwatch.color(hex) }
}

/// The round completion button of a row (CompleteTaskButton): the ring takes the priority colour.
struct CompleteButton: View {
    let task: TaskItem
    var busy = false
    var size: CGFloat = 18
    /// What completing it also does, instead of "Complete task".
    var hint = ""
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            ZStack {
                // A done task shows only its check, muted, as the web's `.is-completed .complete-button`.
                if task.completed {
                    Image(systemName: "checkmark")
                        .font(.system(size: size * 0.62, weight: .medium))
                        .foregroundStyle(Palette.muted)
                } else {
                    Circle()
                        .strokeBorder(Theme.priority(task.priority), lineWidth: 1.5)
                        .background(Circle().fill(task.priority > 0 && task.priority < 4
                            ? Theme.priority(task.priority).opacity(0.1) : Color.clear))
                    if hover {
                        Image(systemName: "checkmark")
                            .font(.system(size: size * 0.5, weight: .bold))
                            .foregroundStyle(Theme.priority(task.priority))
                    }
                }
            }
            .frame(width: size, height: size)
            .background(task.completed && hover ? Circle().fill(Palette.hover).padding(-3) : nil)
            .opacity(busy ? 0.4 : 1)
        }
        .buttonStyle(.kitBare)
        .onHover { hover = $0 }
        .disabled(busy)
        .help(hint.isEmpty ? (task.completed ? "Reopen task" : "Complete task") : hint)
        .accessibilityLabel(task.completed ? "Reopen \(task.title)" : "Complete \(task.title)")
        .auditControl("button.icon")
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
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(Theme.titleFont).tracking(-0.65).foregroundStyle(Palette.fg).lineLimit(1)
            if !subtitle.isEmpty { Text(subtitle).font(.type(.pageSubtitle)).foregroundStyle(Palette.muted).lineLimit(1) }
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
        VStack(spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 9) {
                Text(title).font(Theme.sectionFont).foregroundStyle(color)
                if let count { Text("\(count)").font(.system(size: 11)).foregroundStyle(Palette.subtle).monospacedDigit() }
                Spacer()
                trailing()
            }
            Rectangle().fill(Palette.border).frame(height: 1)
        }
        .padding(.top, 14)
    }
}

extension SectionHeading where Trailing == EmptyView {
    init(title: String, count: Int? = nil, color: Color = Palette.fg) {
        self.init(title: title, count: count, color: color) { EmptyView() }
    }
}

/// The notice with Undo (useTaskActions' notice and undo offer): a frosted-glass toast at the bottom of the window.
struct NoticeBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        if !model.notice.isEmpty {
            HStack(spacing: 10) {
                Image(systemName: model.canUndo ? "checkmark.circle.fill" : "info.circle.fill")
                    .font(.system(size: 13))
                    .foregroundStyle(model.canUndo ? Palette.okMark : Palette.accent)
                Text(model.notice).font(.type(.notice)).foregroundStyle(Palette.fg).lineLimit(2)
                if model.canUndo {
                    Button("Undo") { Task { await model.undo() } }
                        .buttonStyle(.kit(.tint, small: true))
                }
                // ui: shell/notice.open
                if !model.noticeTask.isEmpty {
                    Button("Open") {
                        let id = model.noticeTask
                        model.notice = ""
                        Task { await model.openTask(id) }
                    }
                    .buttonStyle(.kit(.tint, small: true))
                }
                Button {
                    model.notice = ""
                } label: {
                    Image(systemName: "xmark")
                }
                .buttonStyle(.kitIcon(size: 24))
                .accessibilityLabel("Dismiss")
            }
            .padding(.leading, 14)
            .padding(.trailing, 6)
            .frame(minHeight: 42)
            .glass(radius: 12)
            // It goes by itself after a few seconds (AppModel.notice); the pointer on it keeps it.
            // hit-area: the hover lights nothing up; it only holds the notice while the pointer is on it
            .onHover { model.holdNotice($0) }
            .padding(.bottom, 22)
            .padding(.horizontal, 20)
            .transition(.move(edge: .bottom).combined(with: .opacity))
        }
    }
}

private struct CompactPageKey: EnvironmentKey {
    static let defaultValue = false
}

private struct PageWidthKey: EnvironmentKey {
    static let defaultValue: CGFloat = 1000
}

extension EnvironmentValues {
    /// The page area's width, for layouts that need a finer cut than `compactPage`.
    var pageWidth: CGFloat {
        get { self[PageWidthKey.self] }
        set { self[PageWidthKey.self] = newValue }
    }

    /// The page area is narrow (a portrait screen or a small window): pages use tighter margins.
    var compactPage: Bool {
        get { self[CompactPageKey.self] }
        set { self[CompactPageKey.self] = newValue }
    }
}

/// A page's content in a centred column at most `width` wide, with margins that shrink in a narrow window.
private struct PageColumn: ViewModifier {
    let width: CGFloat
    @Environment(\.compactPage) private var compact

    func body(content: Content) -> some View {
        content
            .frame(maxWidth: width, alignment: .topLeading)
            .padding(.horizontal, compact ? 24 : 44)
            .padding(.top, 34)
            .padding(.bottom, 34)
            .frame(maxWidth: .infinity, alignment: .top)
    }
}

extension View {
    /// A page's content in a centred column at most `width` wide, with the page margins, so a wide window never
    /// leaves everything against the sidebar.
    func pageColumn(_ width: CGFloat = Theme.listWidth) -> some View {
        modifier(PageColumn(width: width))
    }

    /// What failed, in a page's flow under its header. While the page scrolls it stays at the top of the window, as
    /// the web's: the change it answers may be far below.
    func pageError(bottom: CGFloat = 0) -> some View {
        padding(.vertical, 8)
            .padding(.horizontal, 12)
            .background(RoundedRectangle(cornerRadius: 6).fill(Palette.dangerBg))
            .padding(.bottom, bottom)
            .visualEffect { content, proxy in
                content.offset(y: max(0, 8 - proxy.frame(in: .scrollView).minY))
            }
            .zIndex(6)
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
            .font(.system(size: 12))
            .foregroundStyle(enabled ? (hovering ? Palette.fg2 : Palette.muted) : Palette.subtle)
            .padding(.horizontal, 7)
            .frame(minWidth: 29, minHeight: 29)
            .background(RoundedRectangle(cornerRadius: 5).fill(hovering || configuration.isPressed ? Palette.hover : .clear))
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
