import SwiftUI
import TasksKit

// feature: view.lists
/// A ListTasks page (TaskWorkspace): Inbox, Today, Upcoming, a project, label, saved filter, Search and Completed.
struct TaskListPage: View {
    @Environment(AppModel.self) private var model
    @AppStorage("tasks.upcoming-layout") private var layout = ""
    @State private var historyVisible = false
    @FocusState private var searchFocused: Bool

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
            } else if model.route.page == .upcoming {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        top
                        UpcomingAgenda(start: model.effectiveUpcomingDate, context: context)
                    }
                    .pageColumn()
                }
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
                        top
                        if model.catalogLoading || (model.loading && model.tasks.isEmpty) {
                            Label("Loading tasks…", systemImage: "hourglass").foregroundStyle(Palette.muted).padding(.vertical, 12)
                        }
                        groups
                        if !model.loading, model.listError.isEmpty, !model.catalogLoading, model.tasks.isEmpty { empty }
                        if model.route.page != .completed {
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
                            .buttonStyle(.plain)
                            .padding(.leading, 24)
                            .padding(.top, 4)
                            .dropDestination(for: String.self) { ids, _ in
                                // feature: task.drag.detach
                                guard let id = ids.first, let task = model.tasks.first(where: { $0.id == id }) else { return false }
                                Task { await model.detach(task) }
                                return true
                            }
                        }
                        if !model.nextPage.isEmpty {
                            Button(model.loading ? "Loading…" : "Load more tasks") { Task { await model.read(pageToken: model.nextPage) } }
                                .disabled(model.loading)
                                .padding(.vertical, 8)
                        }
                        if model.route.page == .project {
                            ForEach(model.catalog.sections.filter { $0.projectId == model.route.id && !$0.archived }, id: \.id) { section in
                                Button("Edit section: \(section.title)") { model.editCatalog(.section, id: section.id) }
                                    .buttonStyle(.link)
                                    .padding(.vertical, 2)
                            }
                        }
                        if model.route.page == .completed {
                            // feature: view.completed.history
                            Button("\(historyVisible ? "Hide" : "Show") completion history") { historyVisible.toggle() }
                                .buttonStyle(.link)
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
                PageTitle(title: model.title, subtitle: subtitle)
                Spacer()
                if model.route.page == .upcoming { weekSwitcher.padding(.top, 4) }
                actions.padding(.top, 4)
            }
            if model.route.page == .search {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(Palette.muted)
                    TextField("Search tasks", text: $model.search).textFieldStyle(.plain).focused($searchFocused)
                }
                .font(.system(size: 14))
                .padding(.horizontal, 12)
                .frame(height: 36)
                .background(RoundedRectangle(cornerRadius: 9).fill(Palette.surface2))
                .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(Palette.border))
                .onAppear { searchFocused = true }
            }
            if model.selecting { SelectionBar(visibleIds: visibleIds) }
            if !model.listError.isEmpty {
                HStack {
                    Text(model.listError).foregroundStyle(Palette.danger)
                    Button("Retry") { Task { await model.read() } }.buttonStyle(.link)
                }
            }
        }
        .padding(.bottom, 10)
    }

    /// Today's date and how many tasks are open, an archived project's note, or a plain count.
    private var subtitle: String {
        let open = model.tasks.filter { !$0.completed }.count
        let count = open == 1 ? "1 task" : "\(open) tasks"
        switch model.route.page {
        case .today: return "\(TaskDates.longDate(model.today)) · \(count)"
        case .upcoming: return "\(TaskDates.weekRange(model.effectiveUpcomingDate)) · \(count)"
        case .project where model.catalog.projects.first(where: { $0.id == model.route.id })?.archived == true:
            return "Archived project"
        case .search, .completed: return ""
        default: return model.loading && model.tasks.isEmpty ? "" : count
        }
    }

    private var context: RowContext {
        RowContext(visibleIds: visibleIds, listedIds: Set(model.tasks.map(\.id)),
                   showCompleted: model.includeCompleted || model.route.page == .completed, orderBy: model.orderBy)
    }

    private var visibleIds: [String] { model.tasks.map(\.id) }

    /// The page's controls beside its title: Display (completed tasks, sort), Select, project edits, Refresh.
    private var actions: some View {
        @Bindable var model = model
        let project = model.catalog.projects.first { $0.id == model.route.id }
        return HStack(spacing: 2) {
            Menu {
                if model.route.page != .completed {
                    // feature: view.include-completed
                    Toggle("Show completed tasks", isOn: $model.includeCompleted)
                }
                // feature: view.sort
                Picker("Sort by", selection: $model.orderBy) {
                    Text("Custom order").tag("sort_order")
                    Text("Name").tag("title")
                    Text("Priority").tag("priority")
                    Text("Date").tag("due_date")
                }
                .pickerStyle(.inline)
            } label: {
                Label("Display", systemImage: "slider.horizontal.3").labelStyle(.titleAndIcon)
            }
            .menuStyle(.button)
            .menuIndicator(.hidden)
            .fixedSize()
            .help("Display options")
            if model.route.page != .completed {
                Button {
                    if model.selecting { model.stopSelecting() } else { model.selectMode = true }
                } label: {
                    Label("Select tasks", systemImage: model.selecting ? "checkmark.square.fill" : "checkmark.square")
                }
                .help("Select tasks")
            }
            if model.route.page == .project {
                Button {
                    model.editCatalog(.project, id: model.route.id)
                } label: {
                    Label("Edit project", systemImage: "pencil")
                }
                .help("Edit project")
                .disabled(project == nil)
                Button {
                    var request = CatalogEditorRequest(kind: .section)
                    request.projectId = model.route.id
                    model.catalogEditor = request
                } label: {
                    Label("Add section", systemImage: "rectangle.stack.badge.plus")
                }
                .help("Add section")
            }
            Button {
                Task { await model.read() }
            } label: {
                Label("Refresh", systemImage: "arrow.clockwise")
            }
            .help("Refresh tasks")
            .disabled(model.loading)
        }
        .buttonStyle(PageActionStyle())
        .labelStyle(.iconOnly)
    }

    private var weekSwitcher: some View {
        @Bindable var model = model
        return HStack(spacing: 4) {
            Picker("Upcoming layout", selection: Binding(get: { board ? "board" : "list" }, set: { layout = $0 })) {
                Text("List").tag("list")
                Text("Board").tag("board")
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .controlSize(.small)
            .frame(width: 120)
            .padding(.trailing, 6)
            Button {
                model.upcomingDate = TaskDates.shift(model.effectiveUpcomingDate, days: -7)
            } label: {
                Image(systemName: "chevron.left")
            }
            .help("Previous week")
            Button("Today") { model.upcomingDate = model.today }
            Button {
                model.upcomingDate = TaskDates.shift(model.effectiveUpcomingDate, days: 7)
            } label: {
                Image(systemName: "chevron.right")
            }
            .help("Next week")
        }
        .controlSize(.small)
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
        ForEach(TaskGrouping.groups(model.tasks, by: groupBy, today: model.today), id: \.key) { group in
            if groupBy != "none", !group.key.isEmpty {
                SectionHeading(title: heading(group.key, by: groupBy), count: group.tasks.count,
                               color: (groupBy == "date" && group.key < model.today && group.key != TaskGrouping.noDate)
                                   || group.key == TaskGrouping.overdue ? Palette.tasksOverdue : Palette.fg)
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

    private var empty: some View {
        let search = model.route.page == .search
        let query = !model.search.trimmingCharacters(in: .whitespaces).isEmpty
        return VStack(spacing: 6) {
            Image(systemName: "checkmark.circle").font(.system(size: 26)).foregroundStyle(Palette.muted)
            Text(search ? (query ? "No matching tasks" : "Find a task")
                : (model.route.page == .today ? "Nothing scheduled for today" : "No tasks here")).font(.headline)
            Text(search ? (query ? "Try a different title or description." : "Search by title or description.")
                : "Add a task when you have something to capture.").foregroundStyle(Palette.muted)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }
}

/// TaskList's grouping, kept apart from the view so it is unit-tested against the same rules.
enum TaskGrouping {
    static let noDate = "No date"
    static let overdue = "Overdue"

    /// `today`: Today's overdue tasks apart from today's, only while something is overdue (the key is empty otherwise).
    static func groups(_ tasks: [TaskItem], by groupBy: String, today: String = "") -> [(key: String, tasks: [TaskItem])] {
        var order: [String] = []
        var buckets: [String: [TaskItem]] = [:]
        let late = { (task: TaskItem) in !TaskDates.due(task).isEmpty && TaskDates.due(task) < today }
        // feature: view.today.overdue
        let split = groupBy == "today" && tasks.contains(where: late)
        for task in tasks {
            let key: String
            switch groupBy {
            case "date": key = TaskDates.due(task).isEmpty ? noDate : TaskDates.due(task)
            case "section": key = task.sectionId
            case "today" where split: key = late(task) ? overdue : "Today"
            default: key = ""
            }
            if buckets[key] == nil { order.append(key) }
            buckets[key, default: []].append(task)
        }
        if split { order.sort { left, right in left == overdue && right != overdue } }
        if groupBy == "date" {
            order.sort { left, right in
                if left == noDate { return false }
                if right == noDate { return true }
                return left < right
            }
        }
        return order.map { ($0, buckets[$0] ?? []) }
    }
}

/// Upcoming's list layout on the Mac: a row of seven day cards (each with its first task and a count); the chosen day,
/// today at first, opens below in full rows; the rest of the week follows as one line per task. A card or the open
/// day takes dropped tasks.
struct UpcomingAgenda: View {
    @Environment(AppModel.self) private var model
    let start: String
    let context: RowContext
    @State private var chosen = ""

    var body: some View {
        let days = (0..<7).map { TaskDates.shift(start, days: $0) }
        let byDay = Dictionary(grouping: model.tasks) { TaskDates.due($0) }
        let open = days.contains(chosen) ? chosen : (days.contains(model.today) ? model.today : start)
        let openItems = byDay[open] ?? []
        let rest = days.filter { $0 != open }.flatMap { byDay[$0] ?? [] }
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                ForEach(days, id: \.self) { day in
                    WeekDayCard(day: day, items: byDay[day] ?? [], selected: day == open) { chosen = day }
                }
            }
            .padding(.top, 4)
            if model.catalogLoading || (model.loading && model.tasks.isEmpty) {
                Label("Loading tasks…", systemImage: "hourglass").foregroundStyle(Palette.muted).padding(.vertical, 12)
            }
            heading(TaskDates.longDate(open),
                    note: open == model.today ? "Today" : "", count: openItems.count)
                .padding(.top, 22)
            ForEach(openItems, id: \.id) { task in
                TaskTreeRow(task: task, peers: openItems, context: dayContext)
            }
            if openItems.isEmpty, !model.loading {
                Text("Nothing planned").font(.system(size: 13)).foregroundStyle(Palette.subtle).padding(.vertical, 10).padding(.leading, 24)
            }
            Button { model.addTask(on: open) } label: {
                HStack(spacing: 10) {
                    Image(systemName: "plus").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.accent)
                        .frame(width: 18)
                    Text("Add task").foregroundStyle(Palette.muted)
                }
                .font(.system(size: 13))
                .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.leading, 24)
            .accessibilityLabel("Add task on \(TaskDates.longDate(open))")
            .dropDestination(for: String.self) { ids, _ in drop(ids, on: open) }
            if !rest.isEmpty {
                heading("Rest of the week", note: "", count: rest.count).padding(.top, 18)
                ForEach(rest, id: \.id) { task in
                    LaterRow(task: task, peers: rest, context: laterContext)
                }
            }
            Button {
                model.upcomingDate = TaskDates.shift(start, days: 7)
            } label: {
                HStack(spacing: 4) {
                    Text("Next week")
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                }
                .font(.system(size: 12))
                .foregroundStyle(Palette.muted)
                .padding(.vertical, 14)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
    }

    private var dayContext: RowContext {
        var rows = context
        rows.dayKnown = true
        return rows
    }

    private var laterContext: RowContext {
        var rows = context
        rows.compact = true
        rows.hairline = false
        return rows
    }

    private func heading(_ title: String, note: String, count: Int) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(title).font(.system(size: 14, weight: .semibold))
            if !note.isEmpty { Text(note).font(.system(size: 11.5, weight: .semibold)).foregroundStyle(Palette.accent) }
            if count > 0 { Text("\(count)").font(.system(size: 11.5)).foregroundStyle(Palette.subtle) }
            Spacer()
        }
        .padding(.bottom, 7)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.border).frame(height: 1) }
    }

    private func drop(_ ids: [String], on day: String) -> Bool {
        Task {
            for id in ids {
                if let task = model.tasks.first(where: { $0.id == id }) { await model.dropOnDay(task, date: day) }
            }
        }
        return !ids.isEmpty
    }
}

/// A day card in Upcoming's week row: weekday and date, the first task, how many; the chosen day is filled.
private struct WeekDayCard: View {
    @Environment(AppModel.self) private var model
    let day: String
    let items: [TaskItem]
    let selected: Bool
    let choose: () -> Void
    @State private var hover = false
    @State private var dropping = false

    var body: some View {
        let today = day == model.today
        Button(action: choose) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline) {
                    Text(today ? "Today" : TaskDates.shortWeekday(day))
                        .font(.system(size: 11.5, weight: today || selected ? .semibold : .regular))
                        .foregroundStyle(selected || today ? Palette.accent : Palette.muted)
                    Spacer(minLength: 2)
                    Text(TaskDates.dayNumber(day)).font(.system(size: 18, weight: .semibold)).monospacedDigit()
                        .foregroundStyle(selected ? Palette.accent : Palette.fg)
                }
                Text(items.first?.title ?? "—")
                    .font(.system(size: 11.5))
                    .foregroundStyle(items.isEmpty ? Palette.subtle : (selected ? Palette.accentFg : Palette.fg2))
                    .lineLimit(1)
                    .padding(.top, 6)
                Text(items.isEmpty ? "Free" : (items.count == 1 ? "1 task" : "\(items.count) tasks"))
                    .font(.system(size: 11))
                    .foregroundStyle(Palette.subtle)
                    .padding(.top, 2)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 9)
                    .fill(selected || dropping ? Palette.accentBg : (hover ? Palette.surface2 : Color.clear))
            )
            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(selected ? Color.clear : Palette.line))
            .contentShape(RoundedRectangle(cornerRadius: 9))
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .help(TaskDates.longDate(day))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .dropDestination(for: String.self) { ids, _ in
            Task {
                for id in ids {
                    if let task = model.tasks.first(where: { $0.id == id }) { await model.dropOnDay(task, date: day) }
                }
            }
            return !ids.isEmpty
        } isTargeted: { dropping = $0 }
    }
}

/// One line in "Rest of the week": its day (and time) on the left, then the compact row.
private struct LaterRow: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    let peers: [TaskItem]
    let context: RowContext

    var body: some View {
        let due = TaskDates.due(task)
        let zone = task.dueTimezone.isEmpty ? model.timeZone : task.dueTimezone
        let time = task.dueDatetime.isEmpty ? "" : " · " + TaskDates.clock(task.dueDatetime, zone)
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text("\(TaskDates.shortWeekday(due)) \(TaskDates.dayNumber(due))\(time)")
                .font(.system(size: 12)).monospacedDigit()
                .foregroundStyle(Palette.muted)
                .frame(width: 96, alignment: .leading)
            TaskTreeRow(task: task, peers: peers, context: context)
        }
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
    }
}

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
            .buttonStyle(.plain)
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
/// The selection bar (TaskSelectionBar): count, Select all, and the batch actions.
struct SelectionBar: View {
    @Environment(AppModel.self) private var model
    let visibleIds: [String]
    @State private var date = ""
    @State private var deadline = ""
    @State private var confirmDelete = false

    var body: some View {
        let disabled = model.selected.isEmpty || !model.busyIds.isEmpty
        HStack(spacing: 10) {
            Text("\(model.selected.count) selected").font(.callout.bold())
            Button("Select all") { model.selected = Set(visibleIds) }.buttonStyle(.link)
            Divider().frame(height: 16)
            Button("Complete") { Task { await model.batch(.complete) } }.disabled(disabled)
            Menu("Date") {
                Button("Today") { Task { await model.batch(.date, value: model.today) } }
                Button("Tomorrow") { Task { await model.batch(.date, value: TaskDates.shift(model.today, days: 1)) } }
                Button("Next week") { Task { await model.batch(.date, value: Vocabulary.nextWeek(model.today)) } }
                Button("No date") { Task { await model.batch(.date, value: "") } }
            }
            .disabled(disabled)
            .fixedSize()
            Menu("Deadline") {
                Button("Today") { Task { await model.batch(.deadline, value: model.today) } }
                Button("Next week") { Task { await model.batch(.deadline, value: Vocabulary.nextWeek(model.today)) } }
                Button("No deadline") { Task { await model.batch(.deadline, value: "") } }
            }
            .disabled(disabled)
            .fixedSize()
            Menu("Priority") {
                ForEach(1...4, id: \.self) { value in
                    Button("Priority \(value)") { Task { await model.batch(.priority, value: String(value)) } }
                }
            }
            .disabled(disabled)
            .fixedSize()
            Menu("Add label") {
                ForEach(model.catalog.labels, id: \.id) { label in
                    Button(label.title) { Task { await model.batch(.label, value: label.id) } }
                }
            }
            .disabled(disabled)
            .fixedSize()
            Menu("Move") {
                Button("Inbox") { Task { await model.batch(.move, value: "") } }
                ForEach(model.catalog.projects.filter { !$0.inbox && !$0.archived }, id: \.id) { project in
                    Button(project.title) { Task { await model.batch(.move, value: project.id) } }
                }
            }
            .disabled(disabled)
            .fixedSize()
            Button("Duplicate") { Task { await model.batch(.duplicate) } }.disabled(disabled)
            Button("Delete", role: .destructive) { confirmDelete = true }.disabled(disabled)
            Spacer()
            Button("Done") { model.stopSelecting() }
        }
        .controlSize(.small)
        .padding(8)
        .background(RoundedRectangle(cornerRadius: 8).fill(Palette.accentBg.opacity(0.5)))
        .confirmationDialog("Delete selected tasks", isPresented: $confirmDelete) {
            Button("Delete \(model.selected.count) tasks", role: .destructive) { Task { await model.batch(.delete) } }
        } message: {
            Text("Delete the selected tasks and their subtasks?")
        }
    }
}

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
                    Button(item.title) { Task { await model.openTask(item.taskId) } }.buttonStyle(.plain)
                    Spacer()
                    if let time = item.completeTime {
                        Text(time.formatted(date: .abbreviated, time: .shortened)).font(.caption).foregroundStyle(Palette.muted)
                    }
                }
                .padding(.vertical, 3)
            }
            if loading { Text("Loading history…").foregroundStyle(Palette.muted) }
            if !nextPage.isEmpty {
                Button("Load more history") { Task { await load(nextPage) } }.buttonStyle(.link).disabled(loading)
            }
        }
        .task { await load("") }
    }

    private func load(_ page: String) async {
        loading = true
        defer { loading = false }
        do {
            let value = try await model.api.listCompletions(.with { $0.pageSize = 50; $0.pageToken = page })
            items += value.completions
            nextPage = value.nextPageToken
        } catch {
            self.error = describeError(error)
        }
    }
}
