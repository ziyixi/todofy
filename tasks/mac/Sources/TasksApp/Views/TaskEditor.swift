import SwiftUI
import TasksKit

/// The editable state of a task form: content fields, the clock of a timed date, and planning facts.
struct TaskForm {
    var draft: TaskItem
    var time: String
    var planning: PlanningDraft

    init(task: TaskItem?, defaults: TaskItem, timeZone: String) {
        draft = task ?? defaults
        if task == nil, draft.priority == 0 { draft.priority = 4 }
        let zone = draft.dueTimezone.isEmpty ? timeZone : draft.dueTimezone
        time = draft.dueDatetime.isEmpty ? "" : TaskDates.clock(draft.dueDatetime, zone)
        if draft.dueDate.isEmpty, !draft.dueDatetime.isEmpty { draft.dueDate = String(draft.dueDatetime.prefix(10)) }
        planning = PlanningDraft(task ?? (defaults.planningFlags.isEmpty && defaults.stage.isEmpty ? nil : defaults))
    }

    var isStep: Bool { draft.kind == "step" }
    var executable: Bool { isStep || planning.singleAction }

    /// The draft as saved: the date with its clock (PreviewDate "date at time" in the task's zone), only for an
    /// executable task.
    @MainActor func resolved(_ model: AppModel) async throws -> TaskItem {
        var value = draft
        value.title = draft.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let zone = draft.dueTimezone.isEmpty ? model.timeZone : draft.dueTimezone
        let schedule = try await model.scheduled(date: draft.dueDate, time: executable ? time : "", zone: zone)
        value.dueDate = schedule.date
        value.dueDatetime = schedule.datetime
        value.dueTimezone = schedule.datetime.isEmpty ? "" : (schedule.zone.isEmpty ? zone : schedule.zone)
        if value.dueDate.isEmpty { value.recurrence = "" }
        return value
    }
}

/// Task details (TaskDialog with TaskFields, TaskPlanningFields, TaskChildren and TaskDependencyFields): every field
/// a task has, Save changes / Add task, paste several lines as several tasks, Delete behind a confirmation, and the
/// parent link. A step shows its parent's goal.
struct TaskEditorSheet: View {
    @Environment(AppModel.self) private var model
    let request: EditorRequest
    @State private var current: TaskItem?
    @State private var form: TaskForm
    @State private var base: PlanningDraft
    @State private var busy = false
    @State private var saved = false
    @State private var error = ""
    @State private var requestId = TasksConnection.requestId()
    @State private var pasted: [(title: String, requestId: String)]?
    @State private var confirmDelete = false
    @AppStorage("tasks.details.planning-open") private var planningOpen = false

    init(request: EditorRequest, timeZone: String) {
        self.request = request
        _current = State(initialValue: request.task)
        let form = TaskForm(task: request.task, defaults: request.defaults, timeZone: timeZone)
        _form = State(initialValue: form)
        _base = State(initialValue: PlanningDraft(request.task))
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    if !error.isEmpty {
                        Text(error).foregroundStyle(Palette.danger).font(.system(size: 12))
                    }
                    titleFields
                    VStack(spacing: 0) { properties }
                    if !form.isStep {
                        planningSection
                    } else if let goal = current?.effectiveKeyResultId, !goal.isEmpty {
                        Text("Goal from parent: \(current?.keyResultTitle.isEmpty == false ? current!.keyResultTitle : "Linked goal")")
                            .font(.system(size: 12)).foregroundStyle(Palette.muted)
                    }
                    if let current {
                        if !form.isStep {
                            // feature: task.children
                            TaskChildrenSection(task: current)
                        }
                        // feature: task.dependencies
                        TaskDependenciesSection(task: current) { updated in
                            self.current = updated
                            form.draft.etag = updated.etag
                        }
                    }
                }
                .labeledContentStyle(PropertyRowStyle())
                .buttonStyle(ValueButtonStyle())
                .padding(.horizontal, 20)
                .padding(.top, 4)
                .padding(.bottom, 20)
            }
            footer
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Palette.surface2)
        .confirmationDialog("Delete", isPresented: $confirmDelete) {
            Button(form.isStep ? "Delete step" : "Delete task", role: .destructive) {
                guard let current else { return }
                Task {
                    do {
                        try await model.deleteTask(current)
                        closeDetails()
                    } catch {
                        self.error = describeError(error)
                    }
                }
            }
        } message: {
            Text("Delete this \(form.isStep ? "step" : "task and its children")?")
        }
        .sheet(isPresented: Binding(get: { pasted != nil }, set: { if !$0 { pasted = nil } })) { pasteChoice }
    }

    /// Closes the details beside the page (the web's dialog close).
    private func closeDetails() {
        model.editor = nil
    }

    /// Where the task sits (project and section, or its parent), Back, and Close.
    private var header: some View {
        HStack(spacing: 6) {
            if let parent = current?.parentId, !parent.isEmpty {
                Button {
                    Task { await model.openTask(parent, previous: request.previous + [current?.id ?? ""]) }
                } label: {
                    Label(current?.parentTitle.isEmpty == false ? current!.parentTitle : "Parent task", systemImage: "arrow.turn.left.up")
                        .lineLimit(1)
                }
                .help("Open parent task")
            } else if let previous = request.previous.last {
                Button {
                    Task { await model.openTask(previous, previous: Array(request.previous.dropLast())) }
                } label: {
                    Label("Back", systemImage: "chevron.left")
                }
            } else {
                let project = model.catalog.projects.first { $0.id == form.draft.projectId }
                let section = model.catalog.sections.first { $0.id == form.draft.sectionId }
                Swatch(hex: project?.color.isEmpty == false ? project!.color : "#a1a697", size: 8)
                Text(project?.title ?? "Inbox").lineLimit(1)
                if let section {
                    Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold)).foregroundStyle(Palette.subtle)
                    Text(section.title).lineLimit(1)
                }
                if current == nil { Text("· New task").foregroundStyle(Palette.subtle) }
            }
            Spacer()
            Button {
                closeDetails()
            } label: {
                Image(systemName: "xmark")
            }
            .keyboardShortcut(.cancelAction)
            .accessibilityLabel("Close")
        }
        .buttonStyle(PageActionStyle())
        .font(.system(size: 12))
        .foregroundStyle(Palette.muted)
        .padding(.leading, 20)
        .padding(.trailing, 10)
        .frame(height: 44)
    }

    private var titleFields: some View {
        HStack(alignment: .top, spacing: 12) {
            if let current {
                CompleteButton(task: current, busy: busy, size: 20) {
                    Task {
                        if let failure = await model.complete(current) { error = failure; return }
                        if let fresh = try? await model.api.getTask(.with { $0.name = current.name }) {
                            self.current = fresh
                            form.draft.etag = fresh.etag
                            form.draft.completed = fresh.completed
                        }
                    }
                }
                .padding(.top, 4)
            }
            VStack(alignment: .leading, spacing: 8) {
                PasteAwareTitleField(text: $form.draft.title, enabled: current == nil) { lines in
                    if lines.count > PastedTasks.max {
                        error = "Paste at most \(PastedTasks.max) lines at once."
                    } else {
                        pasted = lines.map { ($0, TasksConnection.requestId()) }
                    }
                }
                .font(.system(size: 20, weight: .semibold))
                TextField("Description", text: $form.draft.description, axis: .vertical)
                    .lineLimit(1...10)
                    .textFieldStyle(.plain)
                    .font(.system(size: 13))
                    .lineSpacing(4)
                    .foregroundStyle(Palette.fg2)
            }
        }
    }

    @ViewBuilder
    private var properties: some View {
        LabeledContent("Project") {
            ProjectSectionPicker(projectId: $form.draft.projectId, sectionId: $form.draft.sectionId, plain: true)
        }
        ScheduleField(label: "Date", date: $form.draft.dueDate, time: form.executable ? $form.time : nil,
                      recurrence: $form.draft.recurrence) { result in
            form.draft.dueDate = result.dueDate.isEmpty ? String(result.dueDatetime.prefix(10)) : result.dueDate
            if form.executable, !result.dueDatetime.isEmpty {
                form.draft.dueTimezone = result.dueTimezone
                form.time = TaskDates.clock(result.dueDatetime, result.dueTimezone.isEmpty ? model.timeZone : result.dueTimezone)
            }
            form.draft.recurrence = result.recurrence
        }
        ScheduleField(label: "Deadline", date: Binding(get: { form.draft.deadline }, set: { value in
            form.draft.deadline = value
            if value.isEmpty { form.planning.leadDays = 0 }
        }), deadline: true)
        if !form.draft.deadline.isEmpty {
            // feature: task.field.start-ahead
            StartAheadField(days: $form.planning.leadDays, deadline: form.draft.deadline, disabled: current?.completed == true)
        }
        LabeledContent("Priority") { PriorityChips(priority: $form.draft.priority) }
        LabelsField(labelIds: $form.draft.labelIds)
        if form.executable {
            LabeledContent("Estimate") {
                HStack(spacing: 4) {
                    TextField("Minutes", value: $form.draft.durationMinutes, format: .number)
                        .labelsHidden()
                        .textFieldStyle(.plain)
                        .font(.system(size: 13))
                        .multilineTextAlignment(.trailing)
                        .frame(width: 44)
                    Text("min").font(.system(size: 13)).foregroundStyle(Palette.muted)
                }
                .padding(.horizontal, 6)
            }
        }
    }

    /// The planning fields, folded to one summary line until opened (the web's TaskPlanningFields).
    private var planningSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeOut(duration: 0.15)) { planningOpen.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: planningOpen ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .frame(width: 10)
                    Text("Planning").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.muted)
                    Spacer()
                    if !planningOpen { Text(planningSummary).font(.system(size: 12)).foregroundStyle(Palette.subtle).lineLimit(1) }
                }
                .foregroundStyle(Palette.subtle)
                .frame(height: 30)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
            if planningOpen { planningFields }
        }
    }

    private var planningSummary: String {
        let stage = ["quarterly": "Quarter", "monthly": "Month", "weekly": "Week", "committed": "Committed"][form.planning.stage]
        let area = Vocabulary.areas.first { $0.0 == form.planning.area && $0.0 != "unassigned" }?.1
        let parts = [stage ?? "Not planned", area, form.planning.routine ? "Routine" : nil].compactMap { $0 }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private var planningFields: some View {
        // feature: task.planning
        LabeledContent("Stage") {
            ValueMenu(selection: Binding(get: { form.planning.stage }, set: { form.planning.set(\.stage, $0) }), options: [
                ("none", "Not planned"), ("quarterly", "Quarter"), ("monthly", "Month"), ("weekly", "Week"), ("committed", "Committed"),
            ])
        }
        LabeledContent("Context") {
            ValueMenu(selection: Binding(get: { form.planning.area }, set: { form.planning.set(\.area, $0) }),
                      options: Vocabulary.areas.map { ($0.0, $0.1) })
        }
        if form.planning.waiting || form.planning.onHold {
            LabeledContent("Status") {
                HStack {
                    if form.planning.waiting { chip("Waiting") { form.planning.set(\.waiting, false) } }
                    if form.planning.onHold { chip("On hold") { form.planning.set(\.onHold, false) } }
                }
                .padding(.horizontal, 6)
            }
        }
        // feature: task.field.goal
        GoalField(label: "Goal", keyResultId: $form.draft.keyResultId, title: current?.keyResultTitle ?? request.goalTitle)
        LabeledContent("Effort") {
            ValueMenu(selection: $form.draft.effort, options: Vocabulary.efforts.map { ($0.0, $0.1) })
        }
        LabeledContent("Execution") {
            Picker("Execution", selection: Binding(get: { form.planning.execution }, set: { form.planning.execution = $0 })) {
                ForEach(ExecutionMode.allCases, id: \.self) { mode in
                    Text(mode.title).tag(mode)
                }
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .controlSize(.small)
            .help(form.planning.execution.hint)
            .padding(.horizontal, 6)
        }
        LabeledContent("Routine") {
            Toggle("Routine", isOn: Binding(get: { form.planning.routine }, set: { form.planning.set(\.routine, $0) }))
                .labelsHidden()
                .toggleStyle(.switch)
                .controlSize(.mini)
                .padding(.horizontal, 6)
        }
    }

    private func chip(_ title: String, clear: @escaping () -> Void) -> some View {
        HStack(spacing: 4) {
            Text(title)
            Button(action: clear) { Image(systemName: "xmark").font(.system(size: 8, weight: .bold)) }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear \(title)")
        }
        .font(.system(size: 11))
        .padding(.horizontal, 6)
        .padding(.vertical, 3)
        .background(RoundedRectangle(cornerRadius: 4).fill(Palette.accentBg))
    }

    /// The web's dialog footer: Delete, then Cancel and the primary Save.
    private var footer: some View {
        HStack(spacing: 8) {
            if current != nil {
                Button("Delete", role: .destructive) { confirmDelete = true }
                    .buttonStyle(.plain)
                    .font(.system(size: 13))
                    .foregroundStyle(Palette.danger)
                    .disabled(busy)
            }
            Spacer()
            if saved { Label("Saved", systemImage: "checkmark").foregroundStyle(Palette.ok).font(.system(size: 12)) }
            Button("Cancel") { closeDetails() }
                .controlSize(.regular)
            Button(current == nil ? "Add task" : "Save") { Task { await save(close: true) } }
                .keyboardShortcut(.return, modifiers: .command)
                .buttonStyle(.borderedProminent)
                .tint(Palette.accent)
                .controlSize(.regular)
                .disabled(busy || form.draft.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
    }

    private func save(close: Bool) async {
        busy = true
        saved = false
        error = ""
        defer { busy = false }
        do {
            let value = try await form.resolved(model)
            let changes = form.planning.changes(from: base)
            let result = try await model.saveTask(value, original: current, requestId: requestId,
                                                  planning: changes.paths.isEmpty ? nil : changes)
            requestId = TasksConnection.requestId()
            if current == nil || close {
                closeDetails()
                return
            }
            current = result
            form = TaskForm(task: result, defaults: TaskItem(), timeZone: model.timeZone)
            base = form.planning
            saved = true
        } catch {
            self.error = describeError(error)
        }
    }

    private var pasteChoice: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("Add \(pasted?.count ?? 0) tasks, one for each pasted line? Each gets this form's project, date, labels and other values.")
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button("Paste as one") {
                    let lines = pasted?.map(\.title) ?? []
                    form.draft.title = String(([form.draft.title.trimmingCharacters(in: .whitespaces)] + lines)
                        .filter { !$0.isEmpty }.joined(separator: " ").prefix(500))
                    pasted = nil
                }
                Button("Add \(pasted?.count ?? 0) tasks") { Task { await saveMany() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(busy)
            }
        }
        .padding(20)
        .frame(width: 420)
    }

    private func saveMany() async {
        guard let lines = pasted else { return }
        busy = true
        defer { busy = false }
        do {
            let value = try await form.resolved(model)
            let changes = form.planning.changes(from: PlanningDraft())
            let drafts = lines.map { line -> (draft: TaskItem, requestId: String) in
                var draft = value
                draft.title = line.title
                return (draft, line.requestId)
            }
            try await model.addTasks(drafts, planning: changes.paths.isEmpty ? nil : changes)
            pasted = nil
            closeDetails()
        } catch {
            pasted = nil
            self.error = describeError(error)
        }
    }
}

/// A one-line title field that, on a new task, turns a multi-line paste into a choice (pasteTitles).
struct PasteAwareTitleField: View {
    @Binding var text: String
    let enabled: Bool
    let onLines: ([String]) -> Void

    var body: some View {
        TextField("Task name", text: Binding(get: { text }, set: { value in
            if enabled, value.contains(where: \.isNewline) {
                let lines = PastedTasks.titles(value)
                if lines.count >= 2 {
                    onLines(lines)
                    return
                }
                text = lines.first ?? ""
                return
            }
            text = value
        }), axis: .vertical)
            .textFieldStyle(.plain)
            .lineLimit(1...4)
    }
}

/// Start ahead (StartAheadPicker): days or weeks before the deadline that the task appears in Parked.
struct StartAheadField: View {
    @Binding var days: Int
    let deadline: String
    let disabled: Bool
    @State private var weeks = false

    var body: some View {
        LabeledContent("Start ahead") {
            HStack(spacing: 2) {
                TextField("0", value: Binding(get: { days == 0 ? 0 : days / (weeks ? 7 : 1) }, set: {
                    days = min(365, max(0, $0) * (weeks ? 7 : 1))
                }), format: .number)
                    .labelsHidden()
                    .textFieldStyle(.plain)
                    .font(.system(size: 13))
                    .multilineTextAlignment(.trailing)
                    .frame(width: 32)
                ValueMenu(selection: Binding(get: { weeks }, set: { value in
                    let amount = Double(days) / (weeks ? 7 : 1)
                    weeks = value
                    days = min(365, max(0, Int((amount * (value ? 7 : 1)).rounded())))
                }), options: [(false, "days"), (true, "weeks")])
            }
            .disabled(disabled)
            .help(deadline.isEmpty ? "Add a deadline to set its start window." : "Appears in Parked when the start window opens.")
        }
        .onAppear { weeks = days > 0 && days % 7 == 0 }
    }
}

/// Subtasks and steps of a task (TaskChildren): read on open, add (a step takes an estimate), complete, delete.
struct TaskChildrenSection: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    @State private var children: [TaskItem] = []
    @State private var nextPage = ""
    @State private var adding: String?
    @State private var title = ""
    @State private var minutes = 30
    @State private var requestId = TasksConnection.requestId()
    @State private var error = ""
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if !error.isEmpty { Text(error).font(.caption).foregroundStyle(Palette.danger) }
            ForEach(["task", "step"], id: \.self) { kind in
                let items = children.filter { ($0.kind == "step") == (kind == "step") }
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 6) {
                        Text(kind == "step" ? "Steps" : "Subtasks").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.muted)
                        Text("\(items.filter(\.completed).count)/\(items.count)").font(.system(size: 12)).foregroundStyle(Palette.subtle)
                        Spacer()
                        Button {
                            adding = kind
                            title = ""
                        } label: {
                            Label(kind == "step" ? "Add step" : "Add subtask", systemImage: "plus")
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 12))
                        .foregroundStyle(Palette.accent)
                    }
                    .frame(height: 30)
                    .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
                    ForEach(items, id: \.id) { child in
                        HStack(spacing: 8) {
                            CompleteButton(task: child, busy: busy, size: 15) { Task { await finish(child) } }
                            Button(child.title) { Task { await model.openTask(child.id, previous: [task.id]) } }
                                .buttonStyle(.plain)
                                .font(.system(size: 13))
                                .lineLimit(2)
                                .strikethrough(child.completed)
                                .foregroundStyle(child.completed ? Palette.muted : Palette.fg)
                            if child.durationMinutes > 0 {
                                Text(TaskDates.minutes(child.durationMinutes)).font(.system(size: 11)).foregroundStyle(Palette.subtle)
                            }
                            Spacer()
                            Button {
                                Task { await remove(child) }
                            } label: {
                                Image(systemName: "trash").font(.system(size: 11))
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(Palette.subtle)
                            .accessibilityLabel("Delete \(kind == "step" ? "step" : "subtask") \(child.title)")
                        }
                        .padding(.vertical, 7)
                        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
                    }
                    if adding == kind {
                        HStack {
                            TextField(kind == "step" ? "Add an executable step" : "Add subtask", text: $title)
                                .onSubmit { Task { await add() } }
                            if kind == "step" {
                                Picker("", selection: $minutes) {
                                    ForEach([15, 30, 60, 90], id: \.self) { Text(TaskDates.minutes($0)).tag($0) }
                                }
                                .labelsHidden()
                                .frame(width: 80)
                                .accessibilityLabel("Step estimate")
                            }
                            Button("Add") { Task { await add() } }.disabled(busy || title.trimmingCharacters(in: .whitespaces).isEmpty)
                            Button("Cancel") { adding = nil }
                        }
                        .controlSize(.small)
                        .padding(.vertical, 6)
                    }
                }
            }
            if !nextPage.isEmpty { Button("Load more") { Task { await load(page: nextPage) } }.buttonStyle(.link) }
        }
        .task(id: task.id) { await load(page: "") }
    }

    private func load(page: String) async {
        do {
            let value = try await model.api.listTasks(.with {
                $0.parentId = task.id
                $0.pageSize = 100
                $0.pageToken = page
                $0.includeCompleted = true
            })
            children = page.isEmpty ? value.tasks : children + value.tasks.filter { child in !children.contains { $0.id == child.id } }
            nextPage = value.nextPageToken
        } catch {
            self.error = describeError(error)
        }
    }

    private func add() async {
        guard let adding, !title.trimmingCharacters(in: .whitespaces).isEmpty, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let child = try await model.api.createTask(.with {
                $0.requestId = requestId
                $0.taskId = requestId
                $0.task = .with {
                    $0.title = title.trimmingCharacters(in: .whitespaces)
                    $0.parentId = task.id
                    $0.projectId = task.projectId
                    $0.sectionId = task.sectionId
                    $0.priority = 4
                    $0.kind = adding
                    $0.durationMinutes = adding == "step" ? minutes : 0
                }
            })
            children.append(child)
            title = ""
            requestId = TasksConnection.requestId()
            model.childAdded()
        } catch {
            self.error = describeError(error)
        }
    }

    private func finish(_ child: TaskItem) async {
        busy = true
        defer { busy = false }
        if let failure = await model.complete(child) {
            error = failure
            return
        }
        if let saved = try? await model.api.getTask(.with { $0.name = child.name }) {
            children = children.map { $0.id == saved.id ? saved : $0 }
        }
    }

    private func remove(_ child: TaskItem) async {
        busy = true
        defer { busy = false }
        do {
            try await model.deleteTask(child)
            children.removeAll { $0.id == child.id }
        } catch {
            self.error = describeError(error)
        }
    }
}

/// What a task waits for (TaskDependencyFields): each change writes the whole dependency list under the task's etag.
struct TaskDependenciesSection: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    let onSaved: (TaskItem) -> Void
    @State private var edges: [TasksApi.TaskDependency] = []
    @State private var etag = ""
    @State private var picking = false
    @State private var query = ""
    @State private var results: [TaskItem] = []
    @State private var error = ""
    @State private var busy = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text("Depends on").font(.system(size: 12, weight: .semibold)).foregroundStyle(Palette.muted)
                if edges.contains(where: { !$0.done }) {
                    Text("Blocked").font(.system(size: 11, weight: .semibold)).foregroundStyle(Palette.warn)
                }
                Spacer()
                Button {
                    picking.toggle()
                } label: {
                    if picking { Text("Done") } else { Label("Add", systemImage: "plus") }
                }
                .buttonStyle(.plain)
                .font(.system(size: 12))
                .foregroundStyle(Palette.accent)
            }
            .frame(height: 30)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
            if !error.isEmpty { Text(error).font(.caption).foregroundStyle(Palette.danger) }
            ForEach(edges, id: \.prerequisiteId) { edge in
                HStack {
                    Button(edge.title.isEmpty ? "Referenced task" : edge.title) {
                        Task { await model.openTask(edge.prerequisiteId, previous: [task.id]) }
                    }
                    .buttonStyle(.link)
                    if edge.done { Text("Done").font(.caption).foregroundStyle(Palette.muted) }
                    Spacer()
                    Button {
                        Task { await write(edges.map(\.prerequisiteId).filter { $0 != edge.prerequisiteId }) }
                    } label: {
                        Image(systemName: "xmark")
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Remove dependency \(edge.title)")
                }
            }
            if picking {
                TextField("Search tasks to wait for…", text: $query)
                ForEach(results, id: \.id) { result in
                    Button(result.title) { Task { await write(edges.map(\.prerequisiteId) + [result.id]) } }
                        .buttonStyle(.plain)
                }
                if !query.trimmingCharacters(in: .whitespaces).isEmpty, results.isEmpty {
                    Text("No matching tasks.").font(.caption).foregroundStyle(Palette.muted)
                }
            }
        }
        .font(.system(size: 13))
        .onAppear {
            edges = task.dependencies
            etag = task.etag
        }
        .task(id: query) {
            let text = query.trimmingCharacters(in: .whitespaces)
            guard picking, !text.isEmpty else { results = []; return }
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled else { return }
            let found = try? await model.api.listTasks(.with { $0.view = "all"; $0.query = text; $0.pageSize = 20 })
            results = (found?.tasks ?? []).filter { value in value.id != task.id && !edges.contains { $0.prerequisiteId == value.id } }
        }
    }

    private func write(_ ids: [String]) async {
        busy = true
        error = ""
        defer { busy = false }
        do {
            let saved = try await model.api.updateTask(.with {
                $0.requestId = TasksConnection.requestId()
                $0.etag = etag
                $0.task = .with {
                    $0.name = task.name
                    $0.dependencies = ids.map { id in .with { $0.prerequisiteId = id } }
                }
                $0.updateMask = ["dependencies"]
            })
            edges = saved.dependencies
            etag = saved.etag
            query = ""
            onSaved(saved)
            model.taskChanged()
        } catch let failure as RpcStatusError where failure.reason == "PRECONDITION_FAILED" {
            error = "Not added: this dependency cannot be added now. Refresh and try again."
        } catch let failure as RpcStatusError where failure.reason == "NOT_FOUND" {
            error = "Not added: one of these tasks is no longer active. Refresh and try again."
        } catch {
            self.error = describeError(error)
        }
    }
}
