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
        model.route.page == .upcoming && (layout.isEmpty ? (NSScreen.main?.frame.width ?? 0) >= 1200 : layout == "board")
    }

    var body: some View {
        @Bindable var model = model
        VStack(alignment: .leading, spacing: 0) {
            header.padding(.horizontal, 28).padding(.top, 20).padding(.bottom, 10)
            if model.route.page == .search {
                HStack {
                    Image(systemName: "magnifyingglass").foregroundStyle(Palette.muted)
                    TextField("Search tasks", text: $model.search).textFieldStyle(.plain).focused($searchFocused)
                }
                .padding(8)
                .background(RoundedRectangle(cornerRadius: 8).fill(Palette.surface))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Palette.border))
                .padding(.horizontal, 28)
                .padding(.bottom, 8)
                .onAppear { searchFocused = true }
            }
            if model.route.page == .upcoming { weekSwitcher.padding(.horizontal, 28).padding(.bottom, 8) }
            if model.selecting { SelectionBar(visibleIds: visibleIds).padding(.horizontal, 28).padding(.bottom, 8) }
            if !model.listError.isEmpty {
                HStack {
                    Text(model.listError).foregroundStyle(Palette.danger)
                    Button("Retry") { Task { await model.read() } }.buttonStyle(.link)
                }
                .padding(.horizontal, 28)
            }
            if board {
                // feature: view.upcoming.board
                UpcomingBoard(start: model.effectiveUpcomingDate, context: context).padding(.horizontal, 20)
            } else {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0) {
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
                                Label("Add task", systemImage: "plus").foregroundStyle(Palette.accent)
                            }
                            .buttonStyle(.plain)
                            .padding(.vertical, 10)
                            .padding(.leading, 6)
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
                    .padding(.horizontal, 22)
                    .padding(.bottom, 40)
                    .frame(maxWidth: 900, alignment: .leading)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Palette.bg)
    }

    private var context: RowContext {
        RowContext(visibleIds: visibleIds, listedIds: Set(model.tasks.map(\.id)),
                   showCompleted: model.includeCompleted || model.route.page == .completed, orderBy: model.orderBy)
    }

    private var visibleIds: [String] { model.tasks.map(\.id) }

    private var header: some View {
        @Bindable var model = model
        let project = model.catalog.projects.first { $0.id == model.route.id }
        return HStack(alignment: .firstTextBaseline) {
            PageTitle(
                title: model.title,
                subtitle: model.route.page == .today ? TaskDates.longDate(model.today)
                    : (model.route.page == .project && project?.archived == true ? "Archived project" : "")
            )
            Spacer()
            if model.route.page != .completed {
                // feature: view.include-completed
                Toggle("Completed", isOn: $model.includeCompleted).toggleStyle(.checkbox)
                Button {
                    if model.selecting { model.stopSelecting() } else { model.selectMode = true }
                } label: {
                    Image(systemName: model.selecting ? "checkmark.square.fill" : "checkmark.square")
                }
                .help("Select tasks")
            }
            // feature: view.sort
            Picker("Sort tasks", selection: $model.orderBy) {
                Text("Custom order").tag("sort_order")
                Text("Name").tag("title")
                Text("Priority").tag("priority")
                Text("Date").tag("due_date")
            }
            .labelsHidden()
            .frame(width: 130)
            if model.route.page == .project {
                Button {
                    model.editCatalog(.project, id: model.route.id)
                } label: {
                    Image(systemName: "pencil")
                }
                .help("Edit project")
                .disabled(project == nil)
                Button {
                    var request = CatalogEditorRequest(kind: .section)
                    request.projectId = model.route.id
                    model.catalogEditor = request
                } label: {
                    Label("Section", systemImage: "plus")
                }
            }
            Button {
                Task { await model.read() }
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .help("Refresh tasks")
            .disabled(model.loading)
        }
    }

    private var weekSwitcher: some View {
        @Bindable var model = model
        return HStack {
            Label(TaskDates.monthYear(model.effectiveUpcomingDate), systemImage: "calendar").font(.headline)
            Spacer()
            Picker("Upcoming layout", selection: Binding(get: { board ? "board" : "list" }, set: { layout = $0 })) {
                Text("List").tag("list")
                Text("Board").tag("board")
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 120)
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
    }

    /// Rows grouped as TaskList does: by date on Upcoming ("Overdue · …", "… · Weekday", No date last), by section in
    /// a project, otherwise one group.
    @ViewBuilder
    private var groups: some View {
        let groupBy = model.route.page == .upcoming ? "date" : (model.route.page == .project ? "section" : "none")
        ForEach(TaskGrouping.groups(model.tasks, by: groupBy), id: \.key) { group in
            if groupBy != "none" {
                HStack {
                    Text(heading(group.key, by: groupBy)).font(.system(size: 13, weight: .semibold))
                    Text("\(group.tasks.count)").font(.system(size: 12)).foregroundStyle(Palette.muted)
                }
                .padding(.top, 18)
                .padding(.bottom, 4)
                .padding(.leading, 6)
                Divider()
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
        if key == TaskGrouping.noDate { return key }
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

    static func groups(_ tasks: [TaskItem], by groupBy: String) -> [(key: String, tasks: [TaskItem])] {
        var order: [String] = []
        var buckets: [String: [TaskItem]] = [:]
        for task in tasks {
            let key: String
            switch groupBy {
            case "date": key = TaskDates.due(task).isEmpty ? noDate : TaskDates.due(task)
            case "section": key = task.sectionId
            default: key = ""
            }
            if buckets[key] == nil { order.append(key) }
            buckets[key, default: []].append(task)
        }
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

/// Upcoming's week board (UpcomingBoard): one column per day from `start`, a day takes dropped tasks, Add task on it.
struct UpcomingBoard: View {
    @Environment(AppModel.self) private var model
    let start: String
    let context: RowContext

    var body: some View {
        let days = (0..<7).map { TaskDates.shift(start, days: $0) }
        let byDay = Dictionary(grouping: model.tasks) { TaskDates.due($0) }
        ScrollView(.horizontal) {
            HStack(alignment: .top, spacing: 10) {
                ForEach(days, id: \.self) { day in
                    let items = byDay[day] ?? []
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(day == model.today ? "Today" : TaskDates.shortWeekday(day)).font(.system(size: 12, weight: .semibold))
                            Text(TaskDates.dayNumber(day)).font(.system(size: 16, weight: .bold))
                            Spacer()
                            if !items.isEmpty { Text("\(items.count)").font(.caption).foregroundStyle(Palette.muted) }
                        }
                        .foregroundStyle(day == model.today ? Palette.accent : Palette.fg)
                        Divider()
                        ScrollView {
                            VStack(alignment: .leading, spacing: 0) {
                                var columnContext = context
                                let _ = columnContext.nested = true
                                ForEach(items, id: \.id) { task in
                                    TaskTreeRow(task: task, peers: items, context: columnContext)
                                }
                                Button {
                                    model.addTask(on: day)
                                } label: {
                                    Label("Add task", systemImage: "plus").foregroundStyle(Palette.accent)
                                }
                                .buttonStyle(.plain)
                                .padding(.vertical, 8)
                                .accessibilityLabel("Add task on \(TaskDates.longDate(day))")
                            }
                        }
                    }
                    .padding(10)
                    .frame(width: 240)
                    .frame(maxHeight: .infinity, alignment: .top)
                    .background(RoundedRectangle(cornerRadius: 10).fill(day == model.today ? Palette.accentBg.opacity(0.4) : Palette.surface))
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.border))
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
            .padding(.vertical, 6)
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
