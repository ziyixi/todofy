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
                            KitLoading(text: "Loading tasks…").padding(.vertical, 14)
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
                            .buttonStyle(.kitBare)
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
                                .buttonStyle(.kit(.secondary, small: true))
                                .disabled(model.loading)
                                .padding(.vertical, 8)
                        }
                        if model.route.page == .project {
                            ForEach(model.catalog.sections.filter { $0.projectId == model.route.id && !$0.archived }, id: \.id) { section in
                                Button("Edit section: \(section.title)") { model.editCatalog(.section, id: section.id) }
                                    .buttonStyle(.kitLink)
                                    .padding(.vertical, 2)
                            }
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
                if model.route.page == .upcoming { weekSwitcher.fixedSize().padding(.top, 4) }
                actions.fixedSize().padding(.top, 4)
            }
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
        let project = model.catalog.projects.first { $0.id == model.route.id }
        return HStack(spacing: 2) {
            Button {
                openDisplay()
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "slider.horizontal.3").font(.system(size: 11.5))
                    // ui: lists/header.display
                    if !compactPage { Text("Display") }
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

    private var weekSwitcher: some View {
        @Bindable var model = model
        return HStack(spacing: 4) {
            KitSegmented(selection: Binding(get: { board ? "board" : "list" }, set: { layout = $0 }),
                         options: [("list", "List"), ("board", "Board")], small: true)
                .padding(.trailing, 6)
            Button {
                model.upcomingDate = TaskDates.shift(model.effectiveUpcomingDate, days: -7)
            } label: {
                Image(systemName: "chevron.left")
            }
            .buttonStyle(.kitIcon(size: 28))
            .help("Previous week")
            .accessibilityLabel("Previous week")
            Button("Today") { model.upcomingDate = model.today }
                .buttonStyle(.kit(.secondary, small: true))
            Button {
                model.upcomingDate = TaskDates.shift(model.effectiveUpcomingDate, days: 7)
            } label: {
                Image(systemName: "chevron.right")
            }
            .buttonStyle(.kitIcon(size: 28))
            .help("Next week")
            .accessibilityLabel("Next week")
        }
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
                // ui: lists/group.heading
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
            .buttonStyle(.kitBare)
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
            .buttonStyle(.kitBare)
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
        .buttonStyle(.kitBare)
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
/// The selection bar (TaskSelectionBar): count, Select all, and the batch actions, each list a glass popup.
struct SelectionBar: View {
    @Environment(AppModel.self) private var model
    let visibleIds: [String]

    var body: some View {
        let disabled = model.selected.isEmpty || !model.busyIds.isEmpty
        let today = model.today
        HStack(alignment: .center, spacing: 10) {
            Text("\(model.selected.count) selected").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.accentFg)
                .fixedSize()
            Button("Select all") { model.selected = Set(visibleIds) }.buttonStyle(.kitLink).fixedSize()
            Rectangle().fill(Palette.border).frame(width: 1, height: 18)
            FlowLayout(spacing: 2, lineSpacing: 2) {
                Button { Task { await model.batch(.complete) } } label: { barLabel("Complete", "checkmark.circle") }
                    .buttonStyle(.kit(.quiet, small: true))
                BarMenu(title: "Date", icon: "calendar", items: [
                    BarMenu.Item(title: "Today", icon: "sun.max", color: Palette.tasksGreen) { Task { await model.batch(.date, value: today) } },
                    BarMenu.Item(title: "Tomorrow", icon: "sunrise", color: Palette.tasksViolet) {
                        Task { await model.batch(.date, value: TaskDates.shift(today, days: 1)) }
                    },
                    BarMenu.Item(title: "Next week", icon: "calendar.badge.plus", color: Palette.tasksPurple) {
                        Task { await model.batch(.date, value: Vocabulary.nextWeek(today)) }
                    },
                    BarMenu.Item(title: "No date", icon: "nosign", color: Palette.subtle) { Task { await model.batch(.date, value: "") } },
                ])
                BarMenu(title: "Deadline", icon: "flag.checkered", items: [
                    BarMenu.Item(title: "Today", icon: "sun.max", color: Palette.tasksGreen) { Task { await model.batch(.deadline, value: today) } },
                    BarMenu.Item(title: "Next week", icon: "calendar.badge.plus", color: Palette.tasksPurple) {
                        Task { await model.batch(.deadline, value: Vocabulary.nextWeek(today)) }
                    },
                    BarMenu.Item(title: "No deadline", icon: "nosign", color: Palette.subtle) { Task { await model.batch(.deadline, value: "") } },
                ])
                BarMenu(title: "Priority", icon: "flag", items: (1...4).map { value in
                    BarMenu.Item(title: "Priority \(value)", icon: value == 4 ? "flag" : "flag.fill", color: Theme.priority(value)) {
                        Task { await model.batch(.priority, value: String(value)) }
                    }
                })
                BarMenu(title: "Label", icon: "tag", items: model.catalog.labels.map { label in
                    BarMenu.Item(title: label.title, icon: "tag", color: label.color.isEmpty ? nil : Theme.color(hex: label.color)) {
                        Task { await model.batch(.label, value: label.id) }
                    }
                })
                BarMenu(title: "Move", icon: "folder", items: [BarMenu.Item(title: "Inbox", icon: "tray") { Task { await model.batch(.move, value: "") } }]
                    + model.catalog.projects.filter { !$0.inbox && !$0.archived }.map { project in
                        BarMenu.Item(title: project.title, swatch: project.color.isEmpty ? "#a1a697" : project.color) {
                            Task { await model.batch(.move, value: project.id) }
                        }
                    })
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
            Button("Done") { model.stopSelecting() }.buttonStyle(.kit(.tint, small: true)).fixedSize()
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 12).fill(Palette.accentBg.opacity(0.55)))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.accent.opacity(0.18)))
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

/// A selection-bar button that opens a glass list of choices.
private struct BarMenu: View {
    struct Item: Identifiable {
        let id = UUID()
        var title: String
        var icon = ""
        var color: Color?
        var swatch = ""
        let action: () -> Void
    }

    let title: String
    let icon: String
    let items: [Item]
    @State private var anchor = KitAnchorBox()
    @State private var key = UUID().uuidString

    var body: some View {
        Button {
            let overlays = Overlays.shared
            let items = items
            // surface: selection.menu
            overlays.show(key, at: overlays.rect(of: anchor.view)) {
                KitMenuPanel(width: 220) {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(items) { item in
                                KitMenuRow(title: item.title, icon: item.icon, iconColor: item.color, swatch: item.swatch) {
                                    overlays.close()
                                    item.action()
                                }
                            }
                        }
                    }
                    .frame(height: min(CGFloat(max(items.count, 1)) * 30, 320))
                }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: icon).font(.system(size: 11))
                Text(title)
                Image(systemName: "chevron.down").font(.system(size: 7.5, weight: .bold)).foregroundStyle(Palette.tick)
            }
        }
        .buttonStyle(.kit(.quiet, small: true))
        .kitAnchor(anchor)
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
                        Text(time.formatted(date: .abbreviated, time: .shortened)).font(.caption).foregroundStyle(Palette.muted)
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
            items += value.completions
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
