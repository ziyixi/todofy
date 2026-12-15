import SwiftUI
import TasksKit

// feature: goals.related-tasks
// ui: goals/support
/// Goals' supporting tasks (the web's GoalRelatedTasks): the tasks linked to a key result with their count and Review
/// lane stage, Add task for the result, each task's completion and, opened under it, its steps (complete, estimate,
/// Add step). Any task write in the app reads them again (mutationRevision), so a task completed or linked elsewhere
/// shows here too.
struct GoalSupport: View {
    @Environment(AppModel.self) private var app
    let result: TasksApi.KeyResult
    @State private var tasks: [TaskItem] = []
    @State private var nextPage = ""
    @State private var loading = false
    @State private var loaded = false
    @State private var error = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 7) {
                Text("Tasks supporting this goal").font(Theme.sectionFont).foregroundStyle(Palette.fg)
                if !tasks.isEmpty { Text("\(tasks.count)").font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.subtle) }
                Spacer(minLength: 6)
                // feature: goals.related-tasks.add
                // ui: goals/support.add
                Button {
                    app.addTask(keyResult: result.id, title: result.title)
                } label: {
                    Image(systemName: "plus")
                }
                .buttonStyle(.kitIcon(size: 26))
                .help("Add task for this goal")
                .accessibilityLabel("Add task for this goal")
            }
            .padding(.bottom, 4)
            if !error.isEmpty {
                HStack(spacing: 8) {
                    Text(error).font(.system(size: 12.5)).foregroundStyle(Palette.danger)
                    Button("Retry") { Task { await load(page: "") } }.buttonStyle(.kitLink)
                }
            }
            if loading, tasks.isEmpty {
                Text("Loading tasks…").font(.system(size: 13)).foregroundStyle(Palette.muted).padding(.vertical, 6)
            } else if loaded, tasks.isEmpty, error.isEmpty {
                Text("No linked tasks yet.").font(.system(size: 13)).foregroundStyle(Palette.muted).padding(.vertical, 6)
            }
            ForEach(tasks, id: \.id) { task in GoalSupportRow(task: task) }
            if !nextPage.isEmpty {
                Button(loading ? "Loading…" : "More tasks") { Task { await load(page: nextPage) } }
                    .buttonStyle(.kitLink)
                    .disabled(loading)
                    .padding(.top, 8)
            }
            Button {
                app.route = Route(page: .plan)
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "calendar")
                    Text("Arrange in Plan")
                }
            }
            .buttonStyle(.kitLink)
            .padding(.top, 14)
            Text("Everyday tasks can stay unlinked.").font(.system(size: 12)).foregroundStyle(Palette.subtle).padding(.top, 4)
        }
        .task(id: result.id) { await load(page: "") }
        .onChange(of: app.mutationRevision) { _, _ in Task { await load(page: "") } }
    }

    private func load(page: String) async {
        loading = true
        defer { loading = false }
        do {
            let listed = try await app.api.listTasks(.with {
                $0.view = "all"
                $0.keyResultId = result.id
                $0.pageSize = 30
                $0.pageToken = page
                $0.includeCompleted = true
            })
            tasks = page.isEmpty ? listed.tasks : tasks + listed.tasks.filter { task in !tasks.contains { $0.id == task.id } }
            nextPage = listed.nextPageToken
            error = ""
            loaded = true
        } catch {
            self.error = describeError(error)
        }
    }
}

/// One supporting task: complete, its title (opens its details), its Review lane stage, Add step (a task done in
/// steps) and Open; under it, Steps opens its steps with their estimates, each with its own completion.
private struct GoalSupportRow: View {
    @Environment(AppModel.self) private var app
    let task: TaskItem
    @State private var expanded = false
    @State private var adding = false
    @State private var steps: [TaskItem]?
    @State private var nextPage = ""
    @State private var error = ""
    @State private var title = ""
    @State private var requestId = TasksConnection.requestId()
    @State private var busy = false
    @State private var hover = false

    private var takesSteps: Bool { !task.completed && PlanLogic.takesSteps(task) }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                // feature: goals.related-tasks.complete
                CompleteButton(task: task, busy: app.busyIds.contains(task.id), size: 17) { Task { await app.complete(task) } }
                Button {
                    Task { await app.openTask(task.id) }
                } label: {
                    Text(task.title)
                        .font(.system(size: 13.5))
                        .foregroundStyle(task.completed ? Palette.muted : Palette.fg)
                        .strikethrough(task.completed, color: Palette.subtle)
                        .lineLimit(1)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                switch task.boardStage {
                case "committed": KitChip(title: "Committed", tone: .accent).fixedSize()
                case "weekly": KitChip(title: "This week", tone: .outline).fixedSize()
                default: EmptyView()
                }
                if takesSteps {
                    // ui: goals/support.add-step
                    Button {
                        expanded = true
                        adding = true
                    } label: {
                        Image(systemName: "text.badge.plus")
                    }
                    .buttonStyle(.kitIcon(size: 24))
                    .opacity(hover || adding ? 1 : 0)
                    .help("Add step")
                    .accessibilityLabel("Add step to \(task.title)")
                }
                Button {
                    Task { await app.openTask(task.id) }
                } label: {
                    Image(systemName: "ellipsis")
                }
                .buttonStyle(.kitIcon(size: 24))
                .accessibilityLabel("Open \(task.title)")
            }
            .padding(.vertical, 6)
            // hit-area: the hover only shows the row's Add step button; the title, the completion and the buttons take
            // the clicks themselves.
            .onHover { hover = $0 }
            if task.childCount > 0 || adding || steps?.isEmpty == false {
                Button {
                    expanded.toggle()
                    if !expanded { adding = false }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold))
                            .rotationEffect(.degrees(expanded ? 0 : -90))
                        Text(expanded ? "Steps · inherit this goal" : "Steps")
                    }
                }
                .buttonStyle(.kitLink)
                .padding(.leading, 27)
                .padding(.bottom, 6)
            }
            if expanded { stepList.padding(.leading, 27).padding(.bottom, 8) }
        }
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
        .task(id: expanded) { if expanded, steps == nil { await loadSteps(page: "") } }
        .onChange(of: app.mutationRevision) { _, _ in if expanded { Task { await loadSteps(page: "") } } }
    }

    private var stepList: some View {
        VStack(alignment: .leading, spacing: 0) {
            if steps == nil, error.isEmpty { Text("Loading steps…").font(.system(size: 12.5)).foregroundStyle(Palette.muted) }
            if !error.isEmpty { Text(error).font(.system(size: 12)).foregroundStyle(Palette.danger) }
            ForEach(steps ?? [], id: \.id) { step in
                HStack(spacing: 9) {
                    CompleteButton(task: step, busy: app.busyIds.contains(step.id), size: 15) { Task { await app.complete(step) } }
                    Button {
                        Task { await app.openTask(step.id, previous: [task.id]) }
                    } label: {
                        Text(step.title)
                            .font(.system(size: 13))
                            .foregroundStyle(step.completed ? Palette.muted : Palette.fg)
                            .strikethrough(step.completed, color: Palette.subtle)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.kitBare)
                    Text(step.durationMinutes > 0 ? TaskDates.minutes(step.durationMinutes) : "No estimate")
                        .font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.subtle)
                }
                .padding(.vertical, 4)
            }
            if steps?.isEmpty == true, !adding {
                Text("No Steps. Open the task to see its Subtasks.").font(.system(size: 12.5)).foregroundStyle(Palette.muted)
            }
            if !nextPage.isEmpty {
                Button("More children") { Task { await loadSteps(page: nextPage) } }.buttonStyle(.kitLink).disabled(busy)
            }
            if adding {
                HStack(spacing: 6) {
                    KitTextField(prompt: "Add an executable step", text: $title, height: 30, autofocus: true) {
                        Task { await addStep() }
                    }
                    Button("Add") { Task { await addStep() } }
                        .buttonStyle(.kit(.primary, small: true))
                        .disabled(busy || title.trimmingCharacters(in: .whitespaces).isEmpty)
                    Button("Cancel") { closeAdding() }.buttonStyle(.kit(.quiet, small: true))
                }
                .padding(.top, 6)
                .onExitCommand(perform: closeAdding)
            }
        }
    }

    private func closeAdding() {
        adding = false
        title = ""
    }

    private func loadSteps(page: String) async {
        do {
            let listed = try await app.api.listTasks(.with {
                $0.parentId = task.id
                $0.pageSize = 30
                $0.pageToken = page
                $0.includeCompleted = true
            })
            let found = listed.tasks.filter { $0.kind == "step" }
            steps = page.isEmpty ? found : (steps ?? []) + found
            nextPage = listed.nextPageToken
            error = ""
        } catch {
            self.error = describeError(error)
        }
    }

    // feature: goals.related-tasks.add
    /// A step of the task with the planning default of 30 minutes; it inherits the task's goal.
    private func addStep() async {
        let name = title.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let step = try await app.api.createTask(.with {
                $0.requestId = requestId
                $0.taskId = requestId
                $0.task = .with {
                    $0.title = name
                    $0.parentId = task.id
                    $0.projectId = task.projectId
                    $0.sectionId = task.sectionId
                    $0.priority = 4
                    $0.kind = "step"
                    $0.durationMinutes = 30
                }
            })
            steps = (steps ?? []) + [step]
            title = ""
            requestId = TasksConnection.requestId()
            app.childAdded()
        } catch {
            self.error = describeError(error)
        }
    }
}
