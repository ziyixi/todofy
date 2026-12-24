import SwiftUI
import TasksKit

// feature: view.lists
/// A ListTasks page (TaskWorkspace): Inbox, Today, Upcoming, a project, label, saved filter, Search and Completed.
struct TaskListPage: View {
    @Environment(AppModel.self) private var model
    @Environment(\.compactPage) private var compactPage
    @AppStorage("tasks.upcoming-layout") private var layout = ""
    @State private var historyVisible = false
    @State private var displayAnchor = KitAnchorBox()

    private var board: Bool {
        model.route.page == .upcoming && layout == "board"
    }

    var body: some View {
        Group {
            if board {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        top
                        // feature: view.upcoming.board
                        UpcomingBoard(start: model.effectiveUpcomingDate, context: context)
                    }
                    .pageColumn(Theme.boardWidth)
                }
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        top
                        if model.catalogLoading || (model.loading && model.tasks.isEmpty) {
                            KitLoading(text: "Loading tasks…").padding(.vertical, 14)
                        }
                        groups
                        if !model.loading, model.listError.isEmpty, !model.catalogLoading, model.tasks.isEmpty, sections.isEmpty { empty }
                        if model.route.page != .completed, archived == nil {
                            // feature: task.add
                            Button {
                                model.addTask()
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "plus").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.accent)
                                        .frame(width: 18)
                                    Text("Add task").foregroundStyle(Palette.muted)
                                }
                                .font(Theme.rowFont)
                                .frame(maxWidth: .infinity, minHeight: 42, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.kitBare)
                            .padding(.leading, 24)
                            .padding(.top, 4)
                            .dropDestination(for: String.self) { ids, _ in
                                // feature: task.drag.detach
                                guard let id = ids.first else { return false }
                                Task { if let task = await model.dragged(id) { await model.detach(task) } }
                                return true
                            }
                        }
                        if !model.nextPage.isEmpty {
                            Button(model.loading ? "Loading…" : "Load more tasks") { Task { await model.read(pageToken: model.nextPage) } }
                                .buttonStyle(.kit(.secondary, small: true))
                                .disabled(model.loading)
                                .padding(.vertical, 8)
                        }
                        if model.route.page == .completed {
                            // feature: view.completed.history
                            Button("\(historyVisible ? "Hide" : "Show") completion history") { historyVisible.toggle() }
                                .buttonStyle(.kitLink)
                                .padding(.vertical, 8)
                            if historyVisible { CompletedHistory() }
                        }
                    }
                    .pageColumn()
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(Palette.surface)
    }

    /// The page title and what sits under it: the search field, the week switcher, the selection bar and errors.
    private var top: some View {
        @Bindable var model = model
        return VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                // ui: lists/header.subtitle
                PageTitle(title: model.title, subtitle: subtitle)
                Spacer()
                actions.fixedSize().padding(.top, 4)
            }
            // ui: lists/upcoming.switcher
            if model.route.page == .upcoming { weekSwitcher.padding(.top, 11) }
            if model.route.page == .search {
                KitTextField(prompt: "Search tasks", text: $model.search, icon: "magnifyingglass", font: .system(size: 14), height: 36,
                             autofocus: true)
            }
            if model.selecting { SelectionBar(visibleIds: visibleIds) }
            if !model.listError.isEmpty {
                HStack {
                    Text(model.listError).foregroundStyle(Palette.danger)
                    Button("Retry") { Task { await model.read() } }.buttonStyle(.kitLink)
                }
            }
        }
        // The web's space under the header (view-header's 23 px margin), or under Upcoming's switcher row, which
        // carries its own hairline; measured against the web pages at 1440 × 900.
        .padding(.bottom, model.route.page == .upcoming ? 1 : 25)
    }

    /// The archived project that keeps the shown one out of sight: itself, or one above it.
    private var archived: Project? {
        model.route.page == .project ? ArchivedProjects.keeping(model.route.id, in: model.catalog.projects) : nil
    }

    /// Today's date and how many tasks are open ("100+ tasks" while more can be loaded, nothing when none could be
    /// read), an archived project's note, or a plain count.
    private var subtitle: String {
        if let archived { return archived.id == model.route.id ? "Archived project" : "Archived with \(archived.title)" }
        let open = model.tasks.filter { !$0.completed }.count
        let more = !model.nextPage.isEmpty
        let read = model.listError.isEmpty || !model.tasks.isEmpty
        let count = !read ? "" : (open == 1 && !more ? "1 task" : "\(open)\(more ? "+" : "") tasks")
        let tail = count.isEmpty ? "" : " · \(count)"
        switch model.route.page {
        case .today: return TaskDates.longDate(model.today) + tail
        case .upcoming: return TaskDates.weekRange(model.effectiveUpcomingDate) + tail
        case .search, .completed: return ""
        default: return model.loading && model.tasks.isEmpty ? "" : count
        }
    }

    private var context: RowContext {
        RowContext(place: model.route, visibleIds: visibleIds, listedIds: Set(model.tasks.map(\.id)),
                   showCompleted: model.includeCompleted || model.route.page == .completed, orderBy: model.orderBy)
    }

    private var visibleIds: [String] { model.tasks.map(\.id) }

    /// The page's controls beside its title: Display (completed tasks, sort), Select, project edits, Refresh.
    private var actions: some View {
        let project = model.catalog.projects.first { $0.id == model.route.id }
        return HStack(spacing: 2) {
            Button {
                openDisplay()
            } label: {
                HStack(spacing: 5) {
                    // ui: lists/header.display
                    if compactPage {
                        Image(systemName: "slider.horizontal.3").font(.system(size: 11.5))
                    } else {
                        Text("Display")
                        Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
                    }
                }
            }
            .buttonStyle(.kit(.quiet, small: true))
            .kitAnchor(displayAnchor)
            .opensSurface("view.display", openDisplay)
            .help("Display options")
            if model.route.page != .completed {
                Button {
                    if model.selecting { model.stopSelecting() } else { model.selectMode = true }
                } label: {
                    Image(systemName: model.selecting ? "checkmark.square.fill" : "checkmark.square")
                }
                .buttonStyle(.kitIcon(size: 30, on: model.selecting))
                .help("Select tasks")
                .accessibilityLabel("Select tasks")
            }
            if model.route.page == .project {
                Button {
                    model.editCatalog(.project, id: model.route.id)
                } label: {
                    Image(systemName: "pencil")
                }
                .buttonStyle(.kitIcon(size: 30))
                .help("Edit project")
                .accessibilityLabel("Edit project")
                .disabled(project == nil)
                // An archived project takes no tasks or sections: Unarchive stands in their place.
                if let archived {
                    let label = archived.id == model.route.id ? "Unarchive" : "Unarchive \(archived.title)"
                    Button {
                        Task { await model.toggleArchived(projectId: archived.id) }
                    } label: {
                        Image(systemName: "tray.and.arrow.up")
                    }
                    .buttonStyle(.kitIcon(size: 30))
                    .help(label)
                    .accessibilityLabel(label)
                } else {
                    Button {
                        var request = CatalogEditorRequest(kind: .section)
                        request.projectId = model.route.id
                        model.catalogEditor = request
                    } label: {
                        Image(systemName: "rectangle.stack.badge.plus")
                    }
                    .buttonStyle(.kitIcon(size: 30))
                    .help("Add section")
                    .accessibilityLabel("Add section")
                }
            }
            Button {
                Task { await model.read() }
            } label: {
                // ui: lists/header.refresh
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(.kitIcon(size: 30))
            .help("Refresh tasks")
            .accessibilityLabel("Refresh tasks")
            .disabled(model.loading)
        }
    }

    /// Display options in a glass popup: show completed tasks, and the sort order.
    private func openDisplay() {
        let overlays = Overlays.shared
        let model = model
        // surface: view.display
        overlays.show("display", at: overlays.rect(of: displayAnchor.view)) {
            DisplayPanel(model: model).auditSurface("view.display")
        }
    }

    /// Upcoming's month, its List or Board layout and the previous, current and next week, on a row of their own under
    /// the title with a hairline below (the web's WeekSwitcher).
    private var weekSwitcher: some View {
        @Bindable var model = model
        return HStack(spacing: 4) {
            HStack(spacing: 7) {
                Image(systemName: "calendar")
                Text(TaskDates.monthYear(model.effectiveUpcomingDate))
            }
            .font(.system(size: 13))
            .foregroundStyle(Palette.muted)
            Spacer(minLength: 8)
            LayoutSwitch(selection: Binding(get: { board ? "board" : "list" }, set: { layout = $0 }))
            Spacer(minLength: 8)
            Button {
                model.upcomingDate = TaskDates.shift(model.effectiveUpcomingDate, days: -7)
            } label: {
                Image(systemName: "chevron.left")
            }
            .buttonStyle(.kitIcon(size: 29))
            .help("Previous week")
            .accessibilityLabel("Previous week")
            Button { model.upcomingDate = model.today } label: {
                Text("Today").font(.system(size: 12)).padding(.vertical, 5).padding(.horizontal, 7)
            }
            .buttonStyle(.pageLink)
            Button {
                model.upcomingDate = TaskDates.shift(model.effectiveUpcomingDate, days: 7)
            } label: {
                Image(systemName: "chevron.right")
            }
            .buttonStyle(.kitIcon(size: 29))
            .help("Next week")
            .accessibilityLabel("Next week")
        }
        .padding(.bottom, 12)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
    }

    /// The project's sections, in order: each has a heading, with its tools, even while it is empty.
    private var sections: [TaskSection] {
        model.route.page == .project ? model.catalog.sections.filter { $0.projectId == model.route.id && !$0.archived } : []
    }

    /// Rows grouped as TaskList does: by date on Upcoming ("Overdue · …", "… · Weekday", No date last), by section in
    /// a project, otherwise one group.
    @ViewBuilder
    private var groups: some View {
        let groupBy = switch model.route.page {
        case .upcoming: "date"
        case .project: "section"
        case .today: "today"
        default: "none"
        }
        ForEach(TaskGrouping.groups(model.tasks, by: groupBy, today: model.today, sections: sections), id: \.key) { group in
            if let section = sections.first(where: { $0.id == group.key }) {
                SectionGroupHeading(section: section, count: group.tasks.count, movable: sections.count > 1,
                                    archived: archived != nil)
            } else if groupBy != "none", !group.key.isEmpty {
                // ui: lists/group.heading
                let overdue = TaskGrouping.isOverdue(group.key, by: groupBy, today: model.today)
                SectionHeading(title: heading(group.key, by: groupBy), count: group.tasks.count,
                               color: overdue ? Palette.tasksOverdue : Palette.fg) {
                    if overdue { RescheduleOverdue(tasks: group.tasks) }
                }
                .padding(.bottom, 2)
            }
            ForEach(group.tasks, id: \.id) { task in
                TaskTreeRow(task: task, peers: group.tasks, context: context,
                            parentTitle: task.parentTitle.isEmpty ? (model.tasks.first { $0.id == task.parentId }?.title ?? "") : task.parentTitle)
            }
        }
    }

    private func heading(_ key: String, by groupBy: String) -> String {
        if groupBy == "section" {
            return model.catalog.sections.first { $0.id == key }?.title ?? "Tasks"
        }
        if groupBy == "today" || key == TaskGrouping.noDate { return key }
        let today = model.today
        return key < today ? "Overdue · \(TaskDates.label(key, today: today))"
            : "\(TaskDates.label(key, today: today)) · \(TaskDates.weekdayName(key))"
    }

    /// What an empty view says (web EmptyState): Search about its query, Completed about its history, and most views
    /// invite a new task.
    private var emptyWords: (heading: String, hint: String) {
        switch model.route.page {
        case .search:
            if model.search.trimmingCharacters(in: .whitespaces).isEmpty {
                return ("Find a task", "Search the title, description, project and labels.")
            }
            return (model.completedMatches > 0 ? "No open task matches" : "No matching tasks",
                    "Try other words from the task, its project or its labels.")
        case .completed:
            return ("No completed tasks", "What you completed of repeating tasks is in the completion history below.")
        default:
            return (model.route.page == .today ? "Nothing scheduled for today" : "No tasks here",
                    archived == nil ? "Add a task when you have something to capture." : "Unarchive the project to add tasks.")
        }
    }

    private var empty: some View {
        let words = emptyWords
        let matches = model.completedMatches
        return VStack(spacing: 6) {
            Image(systemName: "checkmark.circle").font(.system(size: 26)).foregroundStyle(Palette.muted)
            Text(words.heading).font(.headline)
            if matches > 0 {
                // ui: lists/empty.completed
                Button(ListRows.completedMatches(matches)) { model.showCompletedMatches() }.buttonStyle(.kitLink)
            } else {
                Text(words.hint).foregroundStyle(Palette.muted)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }
}

// ui: lists/group.reschedule
/// An overdue group's Reschedule: one date for all of its open tasks, at once and with one Undo.
private struct RescheduleOverdue: View {
    @Environment(AppModel.self) private var model
    let tasks: [TaskItem]
    @State private var anchor = KitAnchorBox()

    var body: some View {
        let ids = tasks.filter { !$0.completed }.map(\.id)
        if !ids.isEmpty {
            Button("Reschedule") { openDate(ids) }
                .buttonStyle(.kitLink)
                .kitAnchor(anchor)
                .disabled(ids.contains(where: model.busyIds.contains))
                .accessibilityLabel("Reschedule \(ids.count) overdue \(ids.count == 1 ? "task" : "tasks")")
        }
    }

    private func openDate(_ ids: [String]) {
        let model = model
        let overlays = Overlays.shared
        // surface: date.panel
        overlays.show("reschedule-overdue", at: overlays.rect(of: anchor.view)) {
            DatePanel(value: DateChoice(), typedTime: TypedTimeRule(kept: false, asks: true)) { choice, done in
                guard done else { return }
                overlays.close()
                Task { await model.rescheduleOverdue(ids, date: choice.date) }
            }
        }
    }
}

// ui: lists/group.reorder
/// A section's heading: it drags among the project's other sections, and a section dropped on it takes its place. A
/// section without rows takes a dropped task here.
private struct SectionGroupHeading: View {
    @Environment(AppModel.self) private var model
    let section: TaskSection
    let count: Int
    let movable: Bool
    /// The project is out of sight, so the section takes no tasks.
    let archived: Bool

    var body: some View {
        SectionHeading(title: section.title, count: count) { if !archived { SectionTools(section: section) } }
            .contentShape(Rectangle())
            .kitDraggableRow(CatalogDrag.payload("section", section.id), enabled: movable) {
                Text(section.title).font(Theme.sectionFont).foregroundStyle(Palette.fg).padding(.horizontal, 10)
            }
            .kitPlaceDrop(after: { model.landsAfter(.section, $0, at: section.id) }, onto: count > 0 ? nil : { dropped in
                Task { await model.dropInSection(dropped, section) }
            }) { dragged in
                Task { await model.placeCatalog(.section, dragged, at: section.id) }
            }
            .padding(.bottom, 2)
    }
}

// ui: lists/group.section-tools
/// A section's own Add task and Edit, beside its heading.
private struct SectionTools: View {
    @Environment(AppModel.self) private var model
    let section: TaskSection

    var body: some View {
        HStack(spacing: 2) {
            Button { model.editCatalog(.section, id: section.id) } label: { Image(systemName: "pencil") }
                .buttonStyle(.kitIcon(size: 26))
                .help("Edit section")
                .accessibilityLabel("Edit section \(section.title)")
            Button { model.addTask(in: section) } label: { Image(systemName: "plus") }
                .buttonStyle(.kitIcon(size: 26))
                .help("Add task to this section")
                .accessibilityLabel("Add task to \(section.title)")
        }
        // The heading stays as tall as one without tools.
        .padding(.vertical, -5)
    }
}

/// Upcoming's List or Board: two joined buttons in a hairline frame, the chosen one tinted (the web's .upcoming-layout).
private struct LayoutSwitch: View {
    @Binding var selection: String

    var body: some View {
        HStack(spacing: 0) {
            ForEach([("list", "List"), ("board", "Board")], id: \.0) { value, title in
                Button { selection = value } label: {
                    Text(title).font(.system(size: 12)).foregroundStyle(selection == value ? Palette.fg : Palette.muted)
                        .padding(.vertical, 3).padding(.horizontal, 9)
                        .background(selection == value ? Palette.accentBg : .clear)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                .accessibilityAddTraits(selection == value ? .isSelected : [])
            }
        }
        .fixedSize()
        .clipShape(RoundedRectangle(cornerRadius: 6))
        .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Palette.line))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Upcoming layout")
    }
}

// ui: lists/upcoming.board
/// Upcoming's week board (UpcomingBoard): one column per day from `start`, a day takes dropped tasks, Add task on it.
struct UpcomingBoard: View {
    @Environment(AppModel.self) private var model
    let start: String
    let context: RowContext

    /// Seven columns sharing the width, each at least 132 points; narrower windows scroll sideways (the web's
    /// .upcoming-board grid). Columns are as tall as their cards, at least 220 points.
    var body: some View {
        let days = (0..<7).map { TaskDates.shift(start, days: $0) }
        let byDay = Dictionary(grouping: model.tasks) { TaskDates.due($0) }
        ScrollView(.horizontal) {
            HStack(alignment: .top, spacing: 8) {
                ForEach(days, id: \.self) { day in
                    column(day, items: byDay[day] ?? [])
                        .containerRelativeFrame(.horizontal) { length, _ in max(132, (length - 6 * 8) / 7) }
                }
            }
            .padding(.top, 12)
            .padding(.bottom, 6)
        }
        .scrollIndicators(.automatic)
    }

    private func column(_ day: String, items: [TaskItem]) -> some View {
        let today = day == model.today
        var columnContext = context
        columnContext.nested = true
        columnContext.board = true
        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(today ? "Today" : TaskDates.shortWeekday(day))
                    .fontWeight(.medium)
                    .foregroundStyle(today ? Palette.accent : Palette.muted)
                Text(TaskDates.dayNumber(day)).fontWeight(.semibold).foregroundStyle(Palette.fg)
                Spacer(minLength: 0)
                if !items.isEmpty { Text("\(items.count)").font(.system(size: 11)).foregroundStyle(Palette.subtle) }
            }
            .font(.system(size: 13))
            .padding(.horizontal, 2)
            .padding(.top, 10)
            .padding(.bottom, 8)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
            ForEach(items, id: \.id) { task in
                TaskTreeRow(task: task, peers: items, context: columnContext)
            }
            Button {
                model.addTask(on: day)
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "plus").font(.system(size: 11, weight: .semibold))
                    Text("Add task")
                }
                .font(.system(size: 12))
                .foregroundStyle(Palette.subtle)
                .padding(.vertical, 6)
                .padding(.horizontal, 2)
                .contentShape(Rectangle())
            }
            .buttonStyle(.kitBare)
            .padding(.top, 4)
            .accessibilityLabel("Add task on \(TaskDates.longDate(day))")
        }
        .padding(.horizontal, 6)
        .padding(.bottom, 6)
        .frame(maxWidth: .infinity, minHeight: 220, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 8).fill(Palette.surface2))
        .dropDestination(for: String.self) { ids, _ in
            Task {
                for id in ids {
                    if let task = model.tasks.first(where: { $0.id == id }) { await model.dropOnDay(task, date: day) }
                }
            }
            return !ids.isEmpty
        }
    }
}

// feature: task.bulk
// ui: lists/selection.bar
/// The selection bar (TaskSelectionBar): the count, Select all, then Complete, Date and Deadline (each opens the date
/// panel at its button), Priority, label and project as selects that apply their choice once to the whole selection,
/// Duplicate and Delete; ✕ leaves selection mode.
struct SelectionBar: View {
    @Environment(AppModel.self) private var model
    let visibleIds: [String]
    @State private var dateAnchor = KitAnchorBox()
    @State private var deadlineAnchor = KitAnchorBox()

    var body: some View {
        let none = model.selected.isEmpty
        let disabled = none || !model.busyIds.isEmpty
        HStack(alignment: .center, spacing: 10) {
            Text(none ? "Select tasks" : "\(model.selected.count) selected")
                .font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.accentFg)
                .fixedSize()
            Button { model.selected = Set(visibleIds) } label: { barLabel("Select all", "checklist.checked") }
                .buttonStyle(.kit(.quiet, small: true))
                .disabled(!model.busyIds.isEmpty)
            Rectangle().fill(Palette.border).frame(width: 1, height: 18)
            FlowLayout(spacing: 2, lineSpacing: 2) {
                Button { Task { await model.batch(.complete) } } label: { barLabel("Complete", "checkmark") }
                    .buttonStyle(.kit(.quiet, small: true))
                Button { openDate(deadline: false) } label: { barLabel("Date", "calendar") }
                    .buttonStyle(.kit(.quiet, small: true))
                    .kitAnchor(dateAnchor)
                Button { openDate(deadline: true) } label: { barLabel("Deadline", "calendar.badge.clock") }
                    .buttonStyle(.kit(.quiet, small: true))
                    .kitAnchor(deadlineAnchor)
                selects
                Button { Task { await model.batch(.duplicate) } } label: { barLabel("Duplicate", "plus.square.on.square") }
                    .buttonStyle(.kit(.quiet, small: true))
                Button {
                    confirmDelete()
                } label: {
                    barLabel("Delete", "trash")
                }
                .buttonStyle(.kit(.dangerQuiet, small: true))
                .opensSurface("confirm.delete-tasks", confirmDelete)
            }
            .disabled(disabled)
            Spacer(minLength: 4)
            Button { model.stopSelecting() } label: { Image(systemName: "xmark") }
                .buttonStyle(.kitIcon(size: 28))
                .help("Done (Esc)")
                .accessibilityLabel("Done selecting")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 12).fill(Palette.accentBg.opacity(0.55)))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.accent.opacity(0.18)))
    }

    /// Priority, label and project (the web's BatchSelects): each shows its prompt again after applying its choice.
    @ViewBuilder private var selects: some View {
        let model = model
        KitSelect(selection: Binding(get: { 0 }, set: { value in Task { await model.batch(.priority, value: String(value)) } }),
                  options: (1...4).map { value in
                      KitOption(value: value, title: "Priority \(value)", icon: value == 4 ? "flag" : "flag.fill",
                                iconColor: Theme.priority(value))
                  }, placeholder: "Priority…", width: 200)
            .fixedSize()
            .auditLabel("Set priority of selected tasks")
        if !model.catalog.labels.isEmpty {
            KitSelect(selection: Binding(get: { "-" }, set: { value in Task { await model.batch(.label, value: value) } }),
                      options: model.catalog.labels.map { KitOption(value: $0.id, title: $0.title) },
                      placeholder: "Add label…", width: 220)
                .fixedSize()
                .auditLabel("Add a label to selected tasks")
        }
        KitSelect(selection: Binding(get: { "-" }, set: { value in Task { await model.batch(.move, value: value) } }),
                  // A single task's places; none is checked, since the selected tasks may stand in several.
                  options: ProjectChoices.list(model.catalog).map(\.option), placeholder: "Move to…", width: 260)
            .fixedSize()
            .auditLabel("Move selected tasks")
    }

    /// The date panel at Date or Deadline: a day, a quick date or a typed date applies its day to every selected task.
    private func openDate(deadline: Bool) {
        let model = model
        let overlays = Overlays.shared
        let anchor = deadline ? deadlineAnchor : dateAnchor
        // surface: date.panel
        overlays.show(deadline ? "selection-deadline" : "selection-date", at: overlays.rect(of: anchor.view)) {
            DatePanel(value: DateChoice(), deadline: deadline, typedTime: TypedTimeRule(kept: false, asks: true)) { choice, done in
                guard done else { return }
                overlays.close()
                Task { await model.batch(deadline ? .deadline : .date, value: choice.date) }
            }
        }
    }

    /// Asks before deleting the selection, in the web's words (TaskSelectionBar).
    private func confirmDelete() {
        let count = model.selected.count
        let model = model
        // surface: confirm.delete-tasks
        Overlays.shared.confirm("Delete \(count) \(count == 1 ? "task" : "tasks")?",
                                message: "The selected \(count == 1 ? "task and its subtasks" : "tasks and their subtasks") will be deleted.",
                                action: count == 1 ? "Delete task" : "Delete tasks") { Task { await model.batch(.delete) } }
    }

    private func barLabel(_ title: String, _ icon: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon).font(.system(size: 11))
            Text(title)
        }
    }
}

// ui: lists/completed.history
/// Completion history (CompletedHistory): every completion, newest first, paged.
struct CompletedHistory: View {
    @Environment(AppModel.self) private var model
    @State private var items: [TasksApi.Completion] = []
    @State private var nextPage = ""
    @State private var loading = false
    @State private var error = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text("Completion history").font(.headline)
            if !error.isEmpty { Text(error).foregroundStyle(Palette.danger) }
            ForEach(items, id: \.id) { item in
                HStack {
                    Button(item.title) { Task { await model.openTask(item.taskId) } }.buttonStyle(.kitBare)
                    Spacer()
                    if let time = item.completeTime {
                        Text(time.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened, locale: TaskDates.english)))
                            .font(.caption).foregroundStyle(Palette.muted)
                    }
                }
                .padding(.vertical, 3)
            }
            if loading { Text("Loading history…").foregroundStyle(Palette.muted) }
            if !nextPage.isEmpty {
                Button("Load more history") { Task { await load(nextPage) } }.buttonStyle(.kitLink).disabled(loading)
            }
        }
        .task { await load("") }
    }

    private func load(_ page: String) async {
        loading = true
        defer { loading = false }
        do {
            let value = try await model.api.listCompletions(.with { $0.pageSize = 50; $0.pageToken = page })
            // The first page is read again whenever the history scrolls back into view.
            items = page.isEmpty ? value.completions : items + value.completions
            nextPage = value.nextPageToken
        } catch {
            self.error = describeError(error)
        }
    }
}

/// The Display popup of a list page.
private struct DisplayPanel: View {
    let model: AppModel

    var body: some View {
        // As the web's Display menu: Show completed tasks as a checked row, then Sort by; 214 wide, no icons.
        KitMenuPanel(width: 214) {
            if model.route.page != .completed {
                // feature: view.include-completed
                KitMenuRow(title: "Show completed tasks", checked: model.includeCompleted) {
                    model.includeCompleted.toggle()
                }
                KitMenuDivider()
            }
            // feature: view.sort
            KitMenuCaption(title: "Sort by")
            ForEach(Vocabulary.orders, id: \.0) { order in
                KitMenuRow(title: order.1, checked: model.orderBy == order.0) {
                    model.orderBy = order.0
                    Overlays.shared.close()
                }
            }
        }
    }
}
