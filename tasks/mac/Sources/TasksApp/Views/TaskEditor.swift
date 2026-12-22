import SwiftUI
import TasksKit

/// Task details (TaskDialog with TaskFields, TaskPlanningFields, TaskChildren and TaskDependencyFields), drawn as the
/// web's centred dialog: where the task sits; on the left the title with its rendered Markdown description, folded
/// planning, steps and subtasks with progress and dependencies; on the right a tinted column of properties (project,
/// dates, priority, labels, estimate) with kit controls; Delete / Close / Save at the foot. Save closes it, Enter in the
/// name saves and stays, and every other way out but Cancel saves or keeps what it holds first (TaskEditing). A narrow dialog stacks the
/// properties under the title. A paste of several lines into a new task's title offers one task per line. A step is
/// a small one-column dialog: its title and description, its date with a time and its estimate, the goal it takes
/// from its parent and what it depends on; it keeps its parent's project, deadline, priority and labels, so it shows
/// none of them.
struct TaskEditorSheet: View {
    @Environment(AppModel.self) private var model
    let request: EditorRequest
    /// The task on the left and its properties in a column on the right (.task-edit-body); otherwise one column.
    var twoColumns = true
    /// What the dialog holds and how it is saved; it belongs to the request, so a click outside can save it too.
    @Bindable private var edit: TaskEditing
    @State private var addingPasted = false
    @State private var pasted: [(title: String, requestId: String)]?
    @State private var editingDescription = false
    @State private var moreAnchor = KitAnchorBox()
    @State private var childAdded = false
    /// The one-column body's height: a step's dialog is only as tall as what it shows (fixtures/ui.json dialog.step).
    @State private var contentHeight: CGFloat = 0
    /// Planning shows open in every task (the owner's choice); folding it is remembered until opened again.
    @AppStorage("tasks.details.planning-folded") private var planningFolded = false
    private var planningOpen: Bool { !planningFolded }

    init(request: EditorRequest, twoColumns: Bool = true) {
        self.request = request
        self.twoColumns = twoColumns
        edit = request.edit
        _editingDescription = State(initialValue: request.task == nil)
    }

    private var form: TaskForm {
        get { edit.form }
        nonmutating set { edit.form = newValue }
    }
    private var current: TaskItem? { edit.current }
    private var busy: Bool { edit.busy || addingPasted }

    var body: some View {
        VStack(spacing: 0) {
            header
            Rectangle().fill(Palette.line).frame(height: 1)
            if twoColumns, !form.isStep {
                HStack(alignment: .top, spacing: 0) {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 0) {
                            lead
                            planning.padding(.top, 18)
                            related
                        }
                        .padding(.horizontal, 28)
                        .padding(.top, 24)
                        .padding(.bottom, 28)
                    }
                    .frame(maxWidth: .infinity)
                    ScrollView {
                        sideProperties.padding(.horizontal, 20).padding(.vertical, 22)
                    }
                    .frame(width: 272)
                    .frame(maxHeight: .infinity)
                    .background(Palette.surface2)
                    .overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 1) }
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        lead
                        Rectangle().fill(Palette.line).frame(height: 1).padding(.top, 16).padding(.bottom, 6)
                        if form.isStep { stepProperties } else { properties }
                        planning
                        related
                    }
                    .padding(.horizontal, form.isStep ? 26 : 20)
                    .padding(.top, form.isStep ? 25 : 16)
                    .padding(.bottom, form.isStep ? 33 : 22)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { contentHeight = $0 }
                }
                .frame(maxHeight: form.isStep && contentHeight > 0 ? contentHeight : .infinity)
            }
            footer
        }
        .frame(maxWidth: .infinity, maxHeight: form.isStep ? nil : .infinity)
        .background(Palette.surface)
    }

    /// Errors, the paste choice, then the title with its description.
    @ViewBuilder
    private var lead: some View {
        if !edit.error.isEmpty {
            Text(edit.error).foregroundStyle(Palette.danger).font(.system(size: 12))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 10)
        }
        if pasted != nil { pasteChoice.padding(.bottom, 12) }
        titleFields
    }

    /// Planning (TaskPlanningFields), or a step's inherited goal.
    @ViewBuilder
    private var planning: some View {
        if !form.isStep {
            planningSection
        } else if let goal = current?.effectiveKeyResultId, !goal.isEmpty {
            PropertyRow(icon: "target", label: "Goal") {
                Text(current?.keyResultTitle.isEmpty == false ? current!.keyResultTitle : "Linked goal")
                    .font(.system(size: 13)).foregroundStyle(Palette.muted).padding(.leading, 8)
            }
        }
    }

    /// Steps and subtasks, then dependencies.
    @ViewBuilder
    private var related: some View {
        if let current {
            // No rule above them: the web's details run planning (or a step's rows) straight into Steps.
            VStack(alignment: .leading, spacing: 16) {
                if !form.isStep {
                    // feature: task.children
                    TaskChildrenSection(task: current) { childAdded = true }
                }
                // feature: task.dependencies
                TaskDependenciesSection(task: current) { edit.adopt($0) }
            }
            .padding(.top, 16)
        }
    }

    /// The right column (.task-properties): project; dates; priority, labels and estimate, each under its heading.
    private var sideProperties: some View {
        VStack(alignment: .leading, spacing: 0) {
            SideProperty(label: "Project") {
                ProjectSectionPicker(projectId: $edit.form.draft.projectId, sectionId: $edit.form.draft.sectionId, plain: true)
            }
            SideDivider()
            VStack(alignment: .leading, spacing: 16) {
                SideProperty(label: "Date") { dateField }
                SideProperty(label: "Deadline") { deadlineField }
                if !form.draft.deadline.isEmpty {
                    // ui: task.details/start-ahead
                    // feature: task.field.start-ahead
                    SideProperty(label: "Start ahead") {
                        StartAheadField(days: $edit.form.planning.leadDays, deadline: form.draft.deadline,
                                        disabled: current?.completed == true)
                    }
                }
            }
            SideDivider()
            VStack(alignment: .leading, spacing: 16) {
                SideProperty(label: "Priority") { PriorityChips(priority: $edit.form.draft.priority) }
                SideProperty(label: "Labels") { LabelsField(labelIds: $edit.form.draft.labelIds) }
                if form.executable {
                    SideProperty(label: "Estimate") {
                        EstimateField(minutes: $edit.form.draft.durationMinutes)
                    }
                }
            }
        }
    }

    /// Where the task sits (project › section, or its parent, or Back), More and Close.
    private var header: some View {
        HStack(spacing: 7) {
            // ui: task.details/step.parent
            if let parent = current?.parentId, !parent.isEmpty {
                Button {
                    Task { await model.openTask(parent, previous: request.previous + [current?.id ?? ""]) }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "arrow.turn.left.up").font(.system(size: 10.5))
                        Text(current?.parentTitle.isEmpty == false ? current!.parentTitle : "Parent task").lineLimit(1)
                    }
                }
                .buttonStyle(KitHoverFill())
                .help("Open parent task")
            } else if let previous = request.previous.last {
                Button {
                    Task { await model.openTask(previous, previous: Array(request.previous.dropLast())) }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.left").font(.system(size: 10, weight: .semibold))
                        Text("Back")
                    }
                }
                .buttonStyle(KitHoverFill())
            } else {
                let project = model.catalog.projects.first { $0.id == form.draft.projectId }
                let section = model.catalog.sections.first { $0.id == form.draft.sectionId }
                // ui: task.details/header
                Swatch(hex: project?.color.isEmpty == false ? project!.color : "#a1a697", size: 8)
                Text(project?.title ?? "Inbox").lineLimit(1)
                if let section {
                    Image(systemName: "chevron.right").font(.system(size: 8, weight: .semibold)).foregroundStyle(Palette.tick)
                    Text(section.title).lineLimit(1)
                }
                // ui: task.details/new-task
                if current == nil { Text("· New task").foregroundStyle(Palette.tick) }
            }
            Spacer(minLength: 6)
            if let current {
                Button {
                    openMore(current)
                } label: {
                    Image(systemName: "ellipsis")
                }
                .buttonStyle(.kitIcon(size: 30))
                .kitAnchor(moreAnchor)
                .auditControl("menu", label: "More actions")
                .opensSurface("details.more") { openMore(current) }
                .accessibilityLabel("More actions")
            }
            Button {
                model.closeEditor()
            } label: {
                Image(systemName: "xmark")
            }
            .buttonStyle(.kitIcon(size: 30))
            .keyboardShortcut(.cancelAction)
            .accessibilityLabel("Close")
        }
        .font(.system(size: 12.5))
        .foregroundStyle(Palette.subtle)
        .padding(.leading, 18)
        .padding(.trailing, 10)
        .frame(height: 46)
    }

    private func openMore(_ task: TaskItem) {
        let overlays = Overlays.shared
        let model = model
        // surface: details.more
        overlays.show("details-more", at: overlays.rect(of: moreAnchor.view)) {
            // The web's kit menu: 200 inside its 6 pt frame.
            KitMenuPanel(width: 214) {
                KitMenuRow(title: "Duplicate", icon: "plus.square.on.square") {
                    overlays.close()
                    Task { await model.duplicateTask(task) }
                }
                KitMenuRow(title: "Copy link to task", icon: "link") {
                    overlays.close()
                    model.copyTaskLink(task)
                }
                KitMenuDivider()
                KitMenuRow(title: task.kind == "step" ? "Delete step" : "Delete task", icon: "trash", destructive: true) {
                    overlays.close()
                    delete()
                }
            }
            .auditSurface("details.more")
        }
    }

    private var titleFields: some View {
        HStack(alignment: .top, spacing: 12) {
            if let current {
                CompleteButton(task: current, busy: busy, size: twoColumns ? 24 : 20) { Task { await complete() } }
                .padding(.top, 3)
            }
            VStack(alignment: .leading, spacing: form.isStep ? 10 : 8) {
                TaskTitleField(text: titleText, isNew: edit.isNew,
                               font: .type(form.isStep ? .stepTitle : (twoColumns ? .detailsTitle : .detailsTitleNarrow), weight: .bold),
                               onEnter: { Task { await edit.save() } }) { lines in
                    if lines.count > PastedTasks.max {
                        edit.error = "Paste at most \(PastedTasks.max) lines at once."
                    } else {
                        pasted = lines.map { ($0, TasksConnection.requestId()) }
                    }
                }
                description
            }
        }
    }

    /// The name and description take nothing while a save is on its way (the web's read-only fields): a new task's are
    /// cleared by it.
    private var titleText: Binding<String> { heldWhileBusy(\.title) }

    private func heldWhileBusy(_ field: WritableKeyPath<TaskItem, String>) -> Binding<String> {
        Binding(get: { edit.form.draft[keyPath: field] }, set: { if !edit.busy { edit.form.draft[keyPath: field] = $0 } })
    }

    /// Completes (or reopens) the task, its changes saved first; the dialog then shows what the Worker answers.
    private func complete() async {
        await edit.after {
            guard let current = edit.current else { return nil }
            if let failure = await model.complete(current) {
                edit.error = failure
                return nil
            }
            return try? await model.api.getTask(.with { $0.name = current.name })
        }
    }

    /// The description: rendered Markdown with "Edit description" (TaskDescription), or the editor. A double-click on
    /// the rendered text opens the editor too.
    @ViewBuilder
    private var description: some View {
        if editingDescription {
            VStack(alignment: .leading, spacing: 6) {
                KitTextField(prompt: "Description (Markdown)", text: heldWhileBusy(\.description), axis: .vertical, lines: 3...14,
                             font: .type(.detailsText), autofocus: current != nil)
                if current != nil {
                    // Done saves and stays, as on the web.
                    Button("Done") {
                        editingDescription = false
                        Task { await edit.save() }
                    }
                    .buttonStyle(.kitLink)
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 6) {
                if !form.draft.description.isEmpty {
                    // A double-click on the text opens the editor, as Edit description does; a click still follows a
                    // link or selects.
                    // ui: task.details/description
                    MarkdownText(text: form.draft.description, size: CGFloat(TypeRole.detailsText.size))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .onDoubleClick { editingDescription = true }
                        .help("Double-click to edit")
                }
                Button {
                    editingDescription = true
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: form.draft.description.isEmpty ? "text.alignleft" : "pencil").font(.system(size: 11))
                        Text(form.draft.description.isEmpty ? "Add description" : "Edit description")
                    }
                }
                .buttonStyle(.kitLink)
            }
        }
    }

    // ui: task.details/step
    /// A step's only properties: when to do it and how long it takes.
    @ViewBuilder
    private var stepProperties: some View {
        PropertyRow(icon: "calendar", label: "Date") { dateField }
        PropertyRow(icon: "timer", label: "Estimate") {
            EstimateField(minutes: $edit.form.draft.durationMinutes)
        }
    }

    // ui: task.details/properties
    @ViewBuilder
    private var properties: some View {
        PropertyRow(icon: "number", label: "Project") {
            ProjectSectionPicker(projectId: $edit.form.draft.projectId, sectionId: $edit.form.draft.sectionId, plain: true)
        }
        PropertyRow(icon: "calendar", label: "Date") { dateField }
        PropertyRow(icon: "flag.checkered", label: "Deadline") { deadlineField }
        if !form.draft.deadline.isEmpty {
            // feature: task.field.start-ahead
            PropertyRow(icon: "hourglass", label: "Start ahead") {
                StartAheadField(days: $edit.form.planning.leadDays, deadline: form.draft.deadline, disabled: current?.completed == true)
            }
        }
        // ui: task.details/priority
        PropertyRow(icon: "flag", label: "Priority") { PriorityChips(priority: $edit.form.draft.priority) }
        PropertyRow(icon: "tag", label: "Labels") { LabelsField(labelIds: $edit.form.draft.labelIds) }
        if form.executable {
            PropertyRow(icon: "timer", label: "Estimate") {
                EstimateField(minutes: $edit.form.draft.durationMinutes)
            }
        }
    }

    private var dateField: some View {
        DateField(date: $edit.form.draft.dueDate, time: form.executable ? $edit.form.time : nil,
                  recurrence: $edit.form.draft.recurrence,
                  typedTime: TypedTimeRule(kept: form.executable, keep: { typed in
                      form.apply(typed, timeZone: model.timeZone, standalone: edit.base)
                  })) { form.apply($0, timeZone: model.timeZone) }
    }

    private var deadlineField: some View {
        DateField(date: Binding(get: { form.draft.deadline }, set: { value in
            form.draft.deadline = value
            if value.isEmpty { form.planning.leadDays = 0 }
        }), deadline: true)
    }

    // ui: task.details/planning
    /// The planning fields (the web's TaskPlanningFields), open by default; the summary line folds them.
    private var planningSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeOut(duration: 0.15)) { planningFolded.toggle() }
            } label: {
                HStack(spacing: 0) {
                    HStack(spacing: 9) {
                        Image(systemName: "square.grid.3x2").font(.system(size: 12)).frame(width: 15)
                        Text("Planning").font(.system(size: 13))
                    }
                    .frame(width: 112, alignment: .leading)
                    Text(planningSummary).font(.system(size: 13)).foregroundStyle(Palette.fg).lineLimit(1).padding(.trailing, 6)
                    Image(systemName: planningOpen ? "chevron.up" : "chevron.down").font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(Palette.tick)
                    Spacer(minLength: 0)
                }
                .foregroundStyle(Palette.subtle)
                .frame(height: 34)
                .contentShape(Rectangle())
            }
            .buttonStyle(.kitBare)
            if planningOpen {
                VStack(alignment: .leading, spacing: 0) { planningFields }
                    .padding(.leading, 14)
                    .overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 2).padding(.vertical, 4) }
                    .transition(.opacity)
            }
        }
    }

    private var planningSummary: String {
        let stage = [
            "parked": "Parked", "quarterly": "This quarter", "monthly": "This month",
            "weekly": "This week", "committed": "Committed",
        ][form.planning.stageChoice]
        let area = Vocabulary.areas.first { $0.0 == form.planning.area && $0.0 != "unassigned" }?.1
        let parts = [stage ?? "Not planned", area, form.planning.routine ? "Routine" : nil].compactMap { $0 }
        return parts.joined(separator: " · ")
    }

    @ViewBuilder
    private var planningFields: some View {
        // feature: task.planning
        // A Quick action goes straight to a day and is never planned by stage: its stage is cleared and greyed out.
        PropertyRow(icon: "calendar.day.timeline.left", label: "Stage", off: form.planning.quick) {
            KitSelect(selection: Binding(get: { form.planning.stageChoice }, set: { form.planning.chooseStage($0) }),
                      options: Vocabulary.stages.map { KitOption(value: $0.0, title: $0.1) }, plain: true, width: 200)
                .disabled(form.planning.quick)
        }
        .help(form.planning.quick ? "A Quick action has no planning stage." : "")
        PropertyRow(icon: "briefcase", label: "Context") {
            KitSelect(selection: Binding(get: { form.planning.area }, set: { form.planning.set(\.area, $0) }),
                      options: Vocabulary.areas.map { KitOption(value: $0.0, title: $0.1) }, plain: true, width: 200)
        }
        if form.planning.waiting || form.planning.onHold {
            PropertyRow(icon: "pause.circle", label: "Status") {
                HStack(spacing: 5) {
                    if form.planning.waiting { KitChip(title: "Waiting", tone: .warn) { form.planning.set(\.waiting, false) } }
                    if form.planning.onHold { KitChip(title: "On hold", tone: .neutral) { form.planning.set(\.onHold, false) } }
                }
                .padding(.leading, 8)
            }
        }
        // feature: task.field.goal
        PropertyRow(icon: "target", label: "Goal") {
            GoalField(keyResultId: $edit.form.draft.keyResultId, title: edit.goalTitle)
        }
        PropertyRow(icon: "bolt", label: "Effort") {
            KitSelect(selection: $edit.form.draft.effort, options: Vocabulary.efforts.map { KitOption(value: $0.0, title: $0.1) },
                      plain: true, width: 200)
        }
        PropertyRow(icon: "play.circle", label: "Execution") {
            KitSegmented(selection: Binding(get: { form.planning.execution }, set: { form.planning.choose($0, base: edit.base) }),
                         options: ExecutionMode.allCases.map { ($0, $0.title) }, small: true)
                .help(form.planning.execution.hint)
                .padding(.leading, 8)
        }
        PropertyRow(icon: "arrow.triangle.2.circlepath", label: "Routine") {
            KitSwitch(isOn: Binding(get: { form.planning.routine }, set: { form.planning.set(\.routine, $0) }),
                      label: "Routine", showLabel: false)
                .padding(.leading, 8)
        }
    }

    /// The footer: Delete, then how many tasks were added, the way out that gives up the form (Cancel for a new task,
    /// Discard changes for a changed one) and the primary Save changes, which reads Saved until the form changes.
    private var footer: some View {
        HStack(spacing: 8) {
            if current != nil {
                Button {
                    delete()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "trash").font(.system(size: 11.5))
                        Text("Delete")
                    }
                }
                .buttonStyle(.kit(.dangerQuiet))
                .disabled(busy)
            }
            Spacer()
            if edit.added > 0 { Text("\(edit.added) added").font(.system(size: 12)).foregroundStyle(Palette.muted) }
            Button(edit.isNew ? "Cancel" : (edit.changed ? "Discard changes" : "Close")) { model.editor = nil }
                .buttonStyle(.kit(.secondary))
            Button { Task { await saveAndClose() } } label: { saveLabel }
                .keyboardShortcut(.return, modifiers: .command)
                .buttonStyle(.kit(.primary))
                .disabled(busy || !form.hasTitle)
                .accessibilityLabel(edit.isNew ? "Add task" : "Save changes")
        }
        .padding(.leading, 10)
        .padding(.trailing, 14)
        .frame(height: 54)
        .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
    }

    @ViewBuilder
    private var saveLabel: some View {
        if busy {
            Text("Saving…")
        } else if edit.saved {
            HStack(spacing: 4) {
                Image(systemName: "checkmark").font(.system(size: 10, weight: .bold))
                Text("Saved")
            }
        } else {
            Text(edit.isNew ? "Add task" : "Save changes")
        }
    }

    /// Asks first when children or unsaved changes would go too; anything else the notice's Undo brings back.
    private func delete() {
        guard let current else { return }
        let step = form.isStep
        let branch = childAdded || current.childCount > 0
        guard branch || edit.changed else { return remove(current) }
        // surface: confirm.delete-task
        Overlays.shared.confirm(step ? "Delete step?" : "Delete task?",
                                message: "“\(current.title)”"
                                    + (branch ? " and its subtasks will be deleted." : " will be deleted, with the changes you have not saved."),
                                action: step ? "Delete step" : "Delete task") { remove(current) }
    }

    private func remove(_ task: TaskItem) {
        Task {
            do {
                try await model.deleteTask(task)
                model.editor = nil
            } catch {
                edit.error = describeError(error)
            }
        }
    }

    /// Save changes, or Add task: back to the task the dialog came from, or closed.
    private func saveAndClose() async {
        guard await edit.saveToClose() else { return }
        await model.returnAfterSave(request)
    }

    /// Several pasted lines: one task per line, or the lines joined as one title.
    private var pasteChoice: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Add \(pasted?.count ?? 0) tasks, one for each pasted line? Each gets this form's project, date, labels and other values.")
                .font(.system(size: 13))
                .foregroundStyle(Palette.accentFg)
                .fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Spacer()
                Button("Paste as one") {
                    let lines = pasted?.map(\.title) ?? []
                    form.draft.title = String(([form.draft.title.trimmingCharacters(in: .whitespaces)] + lines)
                        .filter { !$0.isEmpty }.joined(separator: " ").prefix(500))
                    pasted = nil
                }
                .buttonStyle(.kit(.secondary, small: true))
                Button("Add \(pasted?.count ?? 0) tasks") { Task { await saveMany() } }
                    .buttonStyle(.kit(.primary, small: true))
                    .disabled(busy)
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 10).fill(Palette.accentBg))
    }

    private func saveMany() async {
        guard let lines = pasted else { return }
        addingPasted = true
        defer { addingPasted = false }
        do {
            let value = try await form.resolved(model)
            let changes = form.planning.changes(from: PlanningDraft())
            let drafts = lines.map { line -> (draft: TaskItem, requestId: String) in
                var draft = value
                draft.title = line.title
                return (draft, line.requestId)
            }
            try await model.addTasks(drafts, planning: changes.paths.isEmpty ? nil : changes)
            model.editor = nil
        } catch {
            pasted = nil
            edit.error = describeError(error)
        }
    }
}

/// Subtasks and steps of a task (TaskChildren): read on open, add (a step takes an estimate), complete, delete.
struct TaskChildrenSection: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    /// A subtask or step was added here, which `task`'s count does not have yet.
    let added: () -> Void
    @State private var children: [TaskItem] = []
    @State private var nextPage = ""
    @State private var adding: String?
    @State private var title = ""
    @State private var minutes = 30
    @State private var requestId = TasksConnection.requestId()
    @State private var error = ""
    @State private var busy = false
    /// The step or subtask whose Delete asks to confirm under its row (the web's child-delete-confirm).
    @State private var deleting = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if !error.isEmpty { Text(error).font(.system(size: 12)).foregroundStyle(Palette.danger) }
            ForEach(["step", "task"], id: \.self) { kind in
                let items = children.filter { ($0.kind == "step") == (kind == "step") }
                let done = items.filter(\.completed).count
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 10) {
                        Text(kind == "step" ? "Steps" : "Subtasks").font(.type(.detailsText, weight: .semibold)).foregroundStyle(Palette.fg)
                        if items.isEmpty {
                            Text("None").font(.system(size: 12)).foregroundStyle(Palette.subtle)
                        } else {
                            // ui: task.details/children
                            Text("\(done) of \(items.count)").font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.subtle)
                            KitProgressBar(value: Double(done) / Double(items.count)).frame(width: 72)
                        }
                        Spacer()
                        // ui: task.details/children.add
                        // A Standalone or Quick task is one action of its own: it takes no new steps (subtasks stay).
                        if kind == "task" || PlanLogic.takesSteps(task) {
                            Button {
                                adding = kind
                                title = ""
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: "plus").font(.system(size: 11, weight: .semibold))
                                    Text(kind == "step" ? "Add step" : "Add subtask")
                                }
                                .font(.system(size: 14))
                            }
                            .buttonStyle(.kitLink)
                        }
                    }
                    .frame(height: 30)
                    ForEach(items, id: \.id) { child in
                        VStack(alignment: .leading, spacing: 0) {
                            ChildRow(child: child, kind: kind, busy: busy) {
                                Task { await finish(child) }
                            } open: {
                                Task { await model.openTask(child.id, previous: [task.id]) }
                            } today: {
                                Task { await model.doToday(child) }
                            } remove: {
                                deleting = child.id
                            }
                            if deleting == child.id { deleteConfirm(child, kind: kind) }
                        }
                        // feature: task.children.reorder
                        // A step goes among the steps and a subtask among the subtasks; a line shows where it lands.
                        .kitReorderDrop(child.id) { dragged in
                            items.contains { $0.id == dragged }
                        } perform: { dragged, after in
                            Task { await reorder(dragged, onto: child, after: after) }
                        }
                    }
                    if adding == kind {
                        HStack(spacing: 6) {
                            KitTextField(prompt: kind == "step" ? "Add an executable step" : "Add subtask", text: $title, height: 30,
                                         autofocus: true) { Task { await add() } }
                            if kind == "step" {
                                KitSelect(selection: $minutes, options: [15, 30, 60, 90].map { KitOption(value: $0, title: TaskDates.minutes($0)) },
                                          width: 120)
                                    .frame(width: 82)
                                    .accessibilityLabel("Step estimate")
                            }
                            Button("Add") { Task { await add() } }
                                .buttonStyle(.kit(.primary, small: true))
                                .disabled(busy || title.trimmingCharacters(in: .whitespaces).isEmpty)
                            Button("Cancel") { adding = nil }.buttonStyle(.kit(.quiet, small: true))
                        }
                        .padding(.vertical, 6)
                    }
                }
            }
            if !nextPage.isEmpty { Button("Load more") { Task { await load(page: nextPage) } }.buttonStyle(.kitLink) }
        }
        .task(id: task.id) { await load(page: "") }
    }

    /// Delete this step? under the row, with Keep and Delete step (the web's child-delete-confirm).
    private func deleteConfirm(_ child: TaskItem, kind: String) -> some View {
        let noun = kind == "step" ? "step" : "subtask"
        return HStack(spacing: 8) {
            Text("Delete this \(noun)\(child.childCount > 0 ? " and its children" : "")?")
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("Keep") { deleting = "" }.buttonStyle(.kit(.quiet, small: true))
            Button("Delete \(noun)") {
                deleting = ""
                Task { await remove(child) }
            }
            .buttonStyle(.kit(.dangerQuiet, small: true))
            .disabled(busy)
        }
        .font(.system(size: 11.5))
        .foregroundStyle(Palette.fg2)
        .padding(7)
        .background(Palette.dangerBg)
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
            added()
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

    /// Puts a dragged step or subtask before or after a sibling of its own kind (TaskChildren's reorder): one
    /// UpdateTask of its sort order, between its new neighbours (TaskOrder.dropOrder).
    private func reorder(_ id: String, onto target: TaskItem, after: Bool) async {
        guard !busy, let moving = children.first(where: { $0.id == id }), (moving.kind == "step") == (target.kind == "step")
        else { return }
        let siblings = children.filter { ($0.kind == "step") == (moving.kind == "step") }
            .sorted { ($0.sortOrder ?? 0) < ($1.sortOrder ?? 0) }
        guard let sortOrder = TaskOrder.dropOrder(siblings, moving: id, target: target.id, after: after),
              sortOrder != moving.sortOrder else { return }
        busy = true
        defer { busy = false }
        do {
            let saved = try await model.api.updateTask(.with {
                $0.requestId = TasksConnection.requestId()
                $0.etag = moving.etag
                $0.task = .with { $0.name = moving.name; $0.etag = moving.etag; $0.sortOrder = sortOrder }
                $0.updateMask = ["sort_order"]
            })
            children = children.map { $0.id == saved.id ? saved : $0 }.sorted { ($0.sortOrder ?? 0) < ($1.sortOrder ?? 0) }
            model.taskChanged()
        } catch {
            self.error = describeError(error)
        }
    }
}

/// One step or subtask in the details (the web's TaskChildRow): its grip on hover, a round check, the title in 15 pt
/// (opens it), its estimate and Delete, which asks under the row.
/// It drags as a lifted copy of the whole row onto another of its kind to take that place (TaskChildRow).
private struct ChildRow: View {
    let child: TaskItem
    let kind: String
    let busy: Bool
    let complete: () -> Void
    let open: () -> Void
    let today: () -> Void
    let remove: () -> Void
    @State private var hover = false

    var body: some View {
        HStack(spacing: 8) {
            // As the web's child-drag: the grip shows on hover only.
            Image(systemName: "line.3.horizontal").font(.system(size: 11)).foregroundStyle(Palette.tick)
                .frame(width: 16)
                .opacity(hover ? 1 : 0)
                .help("Drag to reorder")
            CompleteButton(task: child, busy: busy, size: 18, action: complete)
            Button(action: open) {
                Text(child.title)
                    .font(.type(.detailsText))
                    .lineLimit(2)
                    .strikethrough(child.completed, color: Palette.tick)
                    .foregroundStyle(child.completed ? Palette.tick : Palette.fg)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.kitBare)
            if child.durationMinutes > 0 {
                Text(TaskDates.minutes(child.durationMinutes)).font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.muted)
            }
            // ui: task.details/children.today
            // As the web's child-today: on the row under the pointer only.
            if kind == "step", !child.completed {
                Button(action: today) {
                    Image(systemName: "text.badge.plus")
                }
                .buttonStyle(.kitIcon(size: 24))
                .opacity(hover ? 1 : 0)
                .auditShown(hover)
                .help("Plan for today")
                .accessibilityLabel("Plan \(child.title) for today")
                .disabled(busy)
            }
            // As the web's child-delete: always there, quieter until the row is hovered.
            Button(action: remove) {
                Image(systemName: "trash")
            }
            .buttonStyle(.kitIcon(size: 24))
            .opacity(hover ? 1 : 0.6)
            .accessibilityLabel("Delete \(kind == "step" ? "step" : "subtask") \(child.title)")
        }
        .frame(minHeight: 42)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
        .contentShape(Rectangle())
        .onTapGesture(perform: open)
        .onHover { hover = $0 }
        .kitDraggableRow(child.id, radius: 6, enabled: !busy) {
            HStack(spacing: 10) {
                Image(systemName: "line.3.horizontal").font(.system(size: 11)).foregroundStyle(Palette.tick)
                Text(child.title).font(.type(.detailsText)).foregroundStyle(Palette.fg).lineLimit(1)
                Spacer(minLength: 6)
                if child.durationMinutes > 0 {
                    Text(TaskDates.minutes(child.durationMinutes)).font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.muted)
                }
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 42)
        }
    }
}

/// What a task waits for (TaskDependencyFields): each change writes the whole dependency list under the task's etag.
struct TaskDependenciesSection: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    let onSaved: (TaskItem) -> Void
    @State private var edges: [TasksApi.TaskDependency]
    @State private var etag: String
    @State private var picking = false
    @State private var query = ""
    @State private var results: [TaskItem] = []
    @State private var error = ""
    @State private var busy = false

    init(task: TaskItem, onSaved: @escaping (TaskItem) -> Void) {
        self.task = task
        self.onSaved = onSaved
        // Set as the view is made, not in onAppear, so the first draw already lists them (rule MAC-APPEAR-STATE).
        _edges = State(initialValue: task.dependencies)
        _etag = State(initialValue: task.etag)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                // ui: task.details/dependencies
                Text("Depends on").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
                if edges.contains(where: { !$0.done }) {
                    KitChip(title: "Blocked", icon: "lock", tone: .warn)
                } else if edges.isEmpty {
                    Text("Nothing").font(.system(size: 12)).foregroundStyle(Palette.subtle)
                }
                Spacer()
                Button {
                    picking.toggle()
                    query = ""
                } label: {
                    if picking {
                        Text("Done")
                    } else {
                        HStack(spacing: 4) {
                            Image(systemName: "plus").font(.system(size: 10, weight: .semibold))
                            Text("Add")
                        }
                    }
                }
                .buttonStyle(.kit(.quiet, small: true))
            }
            .frame(height: 28)
            if !error.isEmpty {
                Text(error).font(.system(size: 12)).foregroundStyle(Palette.danger).fixedSize(horizontal: false, vertical: true)
            }
            ForEach(edges, id: \.prerequisiteId) { edge in
                HStack(spacing: 8) {
                    Image(systemName: edge.done ? "checkmark.circle.fill" : "circle.dashed").font(.system(size: 12))
                        .foregroundStyle(edge.done ? Palette.ok : Palette.tick)
                    Button(edge.title.isEmpty ? "Referenced task" : edge.title) {
                        Task { await model.openTask(edge.prerequisiteId, previous: [task.id]) }
                    }
                    .buttonStyle(.kitLink)
                    .lineLimit(1)
                    if edge.done { Text("Done").font(.system(size: 11.5)).foregroundStyle(Palette.subtle) }
                    Spacer()
                    Button {
                        Task { await write(edges.map(\.prerequisiteId).filter { $0 != edge.prerequisiteId }) }
                    } label: {
                        Image(systemName: "xmark")
                    }
                    .buttonStyle(.kitIcon(size: 24))
                    .accessibilityLabel("Remove dependency \(edge.title)")
                }
                .frame(minHeight: 30)
            }
            if picking {
                KitTextField(prompt: "Search tasks to wait for…", text: $query, icon: "magnifyingglass", height: 30, autofocus: true)
                    .padding(.top, 4)
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(results, id: \.id) { result in
                        KitMenuRow(title: result.title, icon: "plus.circle") {
                            Task { await write(edges.map(\.prerequisiteId) + [result.id]) }
                        }
                    }
                }
                if !query.trimmingCharacters(in: .whitespaces).isEmpty, results.isEmpty {
                    Text("No matching tasks.").font(.system(size: 12)).foregroundStyle(Palette.muted).padding(.leading, 4)
                }
            }
            // The tasks that wait for this one (the web's Dependents), only when there are any.
            if !task.dependents.isEmpty {
                Text("Dependents").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.fg)
                    .frame(height: 28).padding(.top, 8)
                ForEach(task.dependents, id: \.taskId) { dependent in
                    Button(dependent.title.isEmpty ? "Referenced task" : dependent.title) {
                        Task { await model.openTask(dependent.taskId, previous: [task.id]) }
                    }
                    .buttonStyle(.kitLink)
                    .lineLimit(1)
                    .frame(minHeight: 30, alignment: .leading)
                }
            }
        }
        .font(.system(size: 13))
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
