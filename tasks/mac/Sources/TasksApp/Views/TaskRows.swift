import SwiftUI
import TasksKit

/// What every row of a list shares (TaskList's RowContext): the visible ids for Shift-click ranges and the peers a
/// drop is ordered among.
struct RowContext {
    var visibleIds: [String]
    var listedIds: Set<String>
    var showCompleted: Bool
    var orderBy: String
    var nested = false
    var compact = false
    /// A card in an Upcoming board column: smaller title; no description, project or date-only due (the column names
    /// the day), as the web's .board-day rows.
    var board = false
    /// Rows under a day heading (the Upcoming agenda): a date-only due is the day's, so only a clock time shows.
    var dayKnown = false
    /// The row's bottom hairline; the agenda's last row of a day leaves it to the day's own.
    var hairline = true
}

/// A task row with its expandable branch (TaskTreeRow): children are read when the row opens, Subtasks first, then
/// its Steps as compact rows; the open state is remembered (expanded-tasks.ts).
struct TaskTreeRow: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    let peers: [TaskItem]
    let context: RowContext
    var parentTitle = ""
    var ancestors: [String] = []
    @State private var expanded = false
    @State private var children: [TaskItem] = []
    @State private var nextPage = ""
    @State private var loaded = false
    @State private var pending = false
    @State private var error = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            TaskRowView(task: task, peers: peers, context: context, parentTitle: parentTitle,
                        expanded: task.childCount > 0 ? expanded : nil) {
                // feature: task.expand
                expanded.toggle()
                ExpandedTasks.remember(task.id, open: expanded)
            }
            if expanded { branch.padding(.leading, 26) }
        }
        .onAppear { expanded = task.childCount > 0 && ExpandedTasks.was(task.id) }
        .task(id: TreeKey(expanded: expanded, etag: task.etag, order: context.orderBy, revision: model.mutationRevision)) {
            guard expanded else { return }
            await load(page: "")
        }
    }

    private struct TreeKey: Hashable {
        var expanded: Bool
        var etag: String
        var order: String
        var revision: Int
    }

    @ViewBuilder
    private var branch: some View {
        let path = ancestors + [task.id]
        let subtasks = children.filter { $0.kind != "step" }
        let steps = children.filter { $0.kind == "step" && (context.showCompleted || !$0.completed) }
        let eligible = subtasks.filter { (context.showCompleted || !$0.completed) && !path.contains($0.id) }
        let visible = eligible.filter { !context.listedIds.contains($0.id) }
        var childContext = context
        let _ = childContext.nested = true
        ForEach(visible, id: \.id) { child in
            TaskTreeRow(task: child, peers: children, context: childContext, parentTitle: task.title, ancestors: path)
        }
        ForEach(steps, id: \.id) { step in
            var stepContext = childContext
            let _ = stepContext.compact = true
            TaskRowView(task: step, peers: children, context: stepContext, parentTitle: task.title, expanded: nil) {}
        }
        if pending && !loaded {
            Text("Reading subtasks…").font(Theme.metaFont).foregroundStyle(Palette.muted).padding(.vertical, 6)
        }
        if !error.isEmpty {
            HStack {
                Text(error).foregroundStyle(Palette.danger)
                Button("Retry") { Task { await load(page: "") } }.buttonStyle(.link)
            }
            .font(Theme.metaFont)
        }
        if loaded, !pending, error.isEmpty, visible.isEmpty, steps.isEmpty, nextPage.isEmpty {
            Text(eligible.isEmpty ? (children.isEmpty ? "No subtasks or steps yet." : "All subtasks and steps are completed.")
                : "Subtasks are already listed in this view.")
                .font(Theme.metaFont).foregroundStyle(Palette.muted).padding(.vertical, 6)
        }
        if !nextPage.isEmpty {
            Button("Load more subtasks") { Task { await load(page: nextPage) } }.buttonStyle(.link).disabled(pending)
        }
    }

    private func load(page: String) async {
        pending = true
        error = ""
        defer { pending = false }
        do {
            let value = try await model.api.listTasks(.with {
                $0.parentId = task.id
                $0.pageSize = 100
                $0.pageToken = page
                $0.orderBy = context.orderBy
                $0.includeCompleted = true
            })
            if page.isEmpty {
                children = value.tasks
            } else {
                let known = Set(children.map(\.id))
                children += value.tasks.filter { !known.contains($0.id) }
            }
            nextPage = value.nextPageToken
            loaded = true
        } catch {
            self.error = describeError(error)
        }
    }
}

/// The open branches the owner left expanded, newest last, at most 100 (expanded-tasks.ts).
enum ExpandedTasks {
    private static let key = "tasks.expanded-tasks"

    static func was(_ id: String) -> Bool {
        (UserDefaults.standard.stringArray(forKey: key) ?? []).contains(id)
    }

    static func remember(_ id: String, open: Bool) {
        var ids = (UserDefaults.standard.stringArray(forKey: key) ?? []).filter { $0 != id }
        if open { ids.append(id) }
        UserDefaults.standard.set(Array(ids.suffix(100)), forKey: key)
    }
}

/// One task row (TaskRow): disclosure, selection box, completion ring, title, description preview, metadata line,
/// parent and project, the More menu; a right-click opens the same menu (TaskMenu). Rows drag onto other rows
/// (before, after, inside) and onto the sidebar.
struct TaskRowView: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    let peers: [TaskItem]
    let context: RowContext
    var parentTitle = ""
    let expanded: Bool?
    let toggle: () -> Void
    @State private var hover = false
    @State private var size = CGSize.zero
    @State private var dropTarget: DropPosition?
    @State private var quickEdit = false
    @State private var confirmDelete = false

    var body: some View {
        if quickEdit {
            QuickEditCard(task: task) { quickEdit = false }
                .padding(.vertical, 4)
        } else {
            row
        }
    }

    private var moreMenu: some View {
        Menu {
            TaskMenuItems(task: task, quickEdit: { quickEdit = true }, delete: { confirmDelete = true })
        } label: {
            Image(systemName: "ellipsis")
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .opacity(hover ? 1 : 0)
        .accessibilityLabel("More actions for \(task.title)")
    }

    private var row: some View {
        HStack(alignment: .top, spacing: context.board ? 6 : 8) {
            if let expanded, !context.board {
                Button(action: toggle) {
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .frame(width: 12, height: 20)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(Palette.subtle)
                .opacity(hover || expanded ? 1 : 0.6)
                .accessibilityLabel("\(expanded ? "Collapse" : "Expand") subtasks for \(task.title)")
            } else if !context.nested {
                Spacer().frame(width: 12)
            }
            if model.selecting {
                // feature: task.select
                Toggle("", isOn: Binding(
                    get: { model.selected.contains(task.id) },
                    set: { _ in model.select(task.id, range: NSEvent.modifierFlags.contains(.shift), visible: context.visibleIds) }
                ))
                .toggleStyle(.checkbox)
                .labelsHidden()
                .accessibilityLabel("Select \(task.title)")
            }
            CompleteButton(task: task, busy: model.busyIds.contains(task.id), size: context.compact ? 15 : 18) {
                Task { await model.complete(task) }
            }
            .padding(.top, 2)
            VStack(alignment: .leading, spacing: 3) {
                Text(task.title)
                    .font(context.compact || context.board ? .system(size: 13) : Theme.rowFont)
                    .foregroundStyle(task.completed ? Palette.muted : Palette.fg)
                    .strikethrough(task.completed, color: Palette.muted)
                    .lineLimit(context.board ? 4 : 3)
                    .lineSpacing(context.board ? 2 : 3)
                if !task.descriptionPreview.isEmpty, !context.nested {
                    Text(task.descriptionPreview).font(.system(size: 12)).foregroundStyle(Palette.subtle).lineLimit(1)
                }
                if !context.compact { TaskMetadataView(task: task, today: model.today, board: context.board || context.dayKnown) }
            }
            .frame(maxWidth: context.board ? .infinity : nil, alignment: .leading)
            Spacer(minLength: context.board ? 0 : 12)
            if !context.nested {
                HStack(spacing: 6) {
                    if !parentTitle.isEmpty {
                        Text(parentTitle).lineLimit(1).help("Parent: \(parentTitle)")
                        Text("/")
                    }
                    let project = model.catalog.projects.first { $0.id == task.projectId }
                    Text(project?.title ?? "Inbox").lineLimit(1)
                    Swatch(hex: project?.color.isEmpty == false ? project!.color : "#a1a697", size: 8)
                }
                .font(Theme.metaFont)
                .foregroundStyle(Palette.subtle)
                .frame(maxWidth: 180, alignment: .trailing)
                .padding(.top, 2)
            }
            if !context.board { moreMenu }
        }
        // A board card is narrow: its menu floats over the corner instead of taking a column.
        .overlay(alignment: .topTrailing) {
            if context.board { moreMenu.background(Palette.surface, in: RoundedRectangle(cornerRadius: 4)).opacity(hover ? 1 : 0) }
        }
        .frame(minHeight: context.compact || context.nested || context.dayKnown ? 0 : 35, alignment: .topLeading)
        .padding(.top, context.compact ? 5 : (context.board ? 8 : 10))
        .padding(.bottom, context.compact ? 5 : (context.board ? 7 : 9))
        .padding(.horizontal, context.board ? 2 : 4)
        .background(
            Rectangle()
                .fill(model.selected.contains(task.id) || open ? Palette.accentBg
                    : (hover ? (context.board ? Palette.surface : Palette.surface2) : Color.clear))
        )
        .overlay(alignment: dropTarget == .after ? .bottom : .top) {
            if let dropTarget, dropTarget != .inside {
                Rectangle().fill(Palette.accent).frame(height: 2)
            }
        }
        .overlay {
            if dropTarget == .inside { Rectangle().strokeBorder(Palette.accent, lineWidth: 1.5) }
        }
        .overlay(alignment: .bottom) {
            Rectangle().fill(Palette.line).frame(height: 1).opacity((context.nested && !context.board) || !context.hairline ? 0 : 1)
        }
        .contentShape(Rectangle())
        .onHover { hover = $0 }
        .onTapGesture {
            if model.selecting {
                model.select(task.id, range: NSEvent.modifierFlags.contains(.shift), visible: context.visibleIds)
            } else if NSEvent.modifierFlags.contains(.shift) {
                model.select(task.id, range: false, visible: context.visibleIds)
            } else {
                // feature: task.details
                Task { await model.openTask(task.id) }
            }
        }
        .contextMenu { TaskMenuItems(task: task, quickEdit: { quickEdit = true }, delete: { confirmDelete = true }) }
        .onGeometryChange(for: CGSize.self) { $0.size } action: { size = $0 }
        // feature: task.drag.reorder
        .draggable(task.id)
        .dropDestination(for: String.self) { ids, location in
            let position = position(at: location)
            dropTarget = nil
            guard let id = ids.first, id != task.id else { return false }
            Task {
                guard let moving = peers.first(where: { $0.id == id }) ?? model.tasks.first(where: { $0.id == id }) else {
                    return
                }
                await model.dropInList(moving, target: task, position: position, peers: peers)
            }
            return true
        } isTargeted: { targeted in
            if !targeted { dropTarget = nil }
        }
        .onContinuousHover { phase in
            if case .ended = phase { dropTarget = nil }
        }
        .confirmationDialog("Delete task", isPresented: $confirmDelete) {
            Button("Delete task", role: .destructive) {
                Task {
                    do { try await model.deleteTask(task) } catch { model.notice = describeError(error) }
                }
            }
        } message: {
            Text("Delete \(task.title) and its subtasks?")
        }
    }

    /// The row whose details are open beside the list.
    private var open: Bool { model.editor?.task?.id == task.id }

    private func position(at point: CGPoint) -> DropPosition {
        guard size.height > 0 else { return .after }
        if point.x > size.width * 0.55, point.y > size.height * 0.25, point.y < size.height * 0.75, task.kind != "step" {
            return .inside
        }
        return point.y < size.height / 2 ? .before : .after
    }
}

/// The metadata line (TaskMetadata): due date and time, repeat, child count, duration, planning tags and labels.
struct TaskMetadataView: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    let today: String
    /// In a board column the day is the column's: show the due only when it has a clock time.
    var board = false

    var body: some View {
        let due = board && task.dueDatetime.isEmpty ? "" : TaskDates.due(task)
        let tags = Vocabulary.properties(task, today: today)
        let labels = task.labelIds.compactMap { id in model.catalog.labels.first { $0.id == id } }
        if !due.isEmpty || !task.recurrence.isEmpty || task.childCount > 0 || task.durationMinutes > 0 || !tags.isEmpty
            || !labels.isEmpty
        {
            FlowLayout(spacing: 10) {
                if !due.isEmpty {
                    let zone = task.dueTimezone.isEmpty ? model.timeZone : task.dueTimezone
                    let time = task.dueDatetime.isEmpty ? "" : " " + TaskDates.clock(task.dueDatetime, zone)
                    // A board column already names the day, so its cards show only the time.
                    Label(board ? String(time.dropFirst()) : TaskDates.label(due, today: today) + time, systemImage: board ? "clock" : "calendar")
                        .foregroundStyle(dueColor(due))
                }
                if !task.recurrence.isEmpty {
                    Label(Recurrence.label(task.recurrence), systemImage: "repeat").help(task.recurrence)
                }
                if task.childCount > 0 {
                    Label("\(task.completedChildCount)/\(task.childCount)", systemImage: "chevron.right")
                }
                if task.durationMinutes > 0 { Label("\(task.durationMinutes)m", systemImage: "timer") }
                if !tags.isEmpty {
                    Text(tags.joined(separator: " · ")).lineLimit(1).help("Task properties: \(tags.joined(separator: " · "))")
                }
                ForEach(labels, id: \.id) { label in
                    Label(label.title.hasPrefix("#") ? label.title : "#\(label.title)", systemImage: "tag")
                        .foregroundStyle(label.color.isEmpty ? Palette.muted : Theme.color(hex: label.color))
                }
            }
            .labelStyle(CompactLabel())
            .font(Theme.metaFont)
            .foregroundStyle(Palette.subtle)
            .lineLimit(1)
        }
    }

    private func dueColor(_ due: String) -> Color {
        if task.completed { return Palette.muted }
        if due < today { return Palette.tasksOverdue }
        if due == today { return Palette.tasksGreen }
        if due == TaskDates.shift(today, days: 1) { return Palette.tasksAmber }
        return Palette.muted
    }
}

/// An icon and its text, tight, as the web's metadata spans.
struct CompactLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 4) {
            configuration.icon.font(.system(size: 10))
            configuration.title
        }
    }
}
