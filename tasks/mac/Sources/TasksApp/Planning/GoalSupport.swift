import SwiftUI
import TasksKit

// feature: goals.related-tasks
// ui: goals/support
/// This week's Bets linked to the result under the week they belong to (the web's WeekBets): each Bet's area, its text
/// and the result it serves, or a note that none is linked.
struct GoalWeek: View {
    let plan: TasksApi.Plan
    let result: TasksApi.KeyResult

    private var bets: [TasksApi.WeeklyBet] {
        plan.weeklyBets.filter {
            $0.weekStart == plan.weekStart && $0.keyResultId == result.id && !$0.text.trimmingCharacters(in: .whitespaces).isEmpty
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text("Moving this forward this week").font(.type(.sectionTitle, weight: .semibold)).foregroundStyle(Palette.fg)
            if !plan.weekStart.isEmpty {
                Text("Week of \(TaskDates.monthDay(GtdLogic.planningWeekStart(plan.weekStart)))")
                    .font(.type(.pageNote)).foregroundStyle(Palette.muted)
                    .padding(.top, 5)
            }
            if bets.isEmpty {
                Text("No weekly Bet linked to this result. Choose one in Plan.")
                    .font(.type(.pageNote)).foregroundStyle(Palette.muted)
                    .padding(.top, 16)
            } else {
                ForEach(bets, id: \.name) { bet in
                    VStack(alignment: .leading, spacing: 0) {
                        Text("Weekly Bet · \(bet.area == "work" ? "Work" : "Personal")").font(.type(.pageLabel)).foregroundStyle(Palette.fg)
                        Text(bet.text).font(.type(.sectionTitle, weight: .semibold)).foregroundStyle(Palette.fg)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.top, 6)
                        Text(result.title).font(.type(.pageNote)).foregroundStyle(Palette.accent)
                            .padding(.vertical, 4).padding(.horizontal, 9)
                            .background(RoundedRectangle(cornerRadius: 4).fill(Palette.accentBg))
                            .padding(.top, 7)
                    }
                    .padding(.top, 18)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Goals' supporting tasks (the web's GoalRelatedTasks): the tasks linked to a key result with their count and Review
/// lane stage, Add task for the result, each task's completion and, opened under it, its steps (complete, estimate,
/// Add step). Any task write in the app reads them again (mutationRevision), so a task completed or linked elsewhere
/// shows here too. Sizes and spacing follow the web's goals.css.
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
                Text("Tasks supporting this goal").font(.type(.sectionTitle, weight: .semibold)).foregroundStyle(Palette.fg)
                if !tasks.isEmpty { Text("\(tasks.count)").font(.type(.pageCaption)).monospacedDigit().foregroundStyle(Palette.subtle) }
                Spacer(minLength: 10)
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
            .padding(.bottom, 6)
            if !error.isEmpty {
                HStack(spacing: 8) {
                    Text(error).font(.type(.pageNote)).foregroundStyle(Palette.danger)
                    Button("Retry") { Task { await load(page: "") } }.buttonStyle(.pageLink).font(.type(.pageNote))
                }
            }
            if loading, tasks.isEmpty {
                Text("Loading tasks…").font(.type(.pageNote)).foregroundStyle(Palette.muted).padding(.vertical, 6)
            } else if loaded, tasks.isEmpty, error.isEmpty {
                Text("No linked tasks yet.").font(.type(.pageNote)).foregroundStyle(Palette.muted).padding(.vertical, 6)
            }
            ForEach(tasks, id: \.id) { task in GoalSupportRow(task: task) }
            if !nextPage.isEmpty {
                Button(loading ? "Loading…" : "More tasks") { Task { await load(page: nextPage) } }
                    .buttonStyle(.pageLink)
                    .font(.type(.pageNote))
                    .disabled(loading)
                    .padding(.top, 8)
            }
            Button {
                app.route = Route(page: .plan)
            } label: {
                HStack(spacing: 9) {
                    Image(systemName: "calendar").imageScale(.medium)
                    Text("Arrange in Plan").font(.type(.pageText))
                }
                .foregroundStyle(Palette.accent)
                .contentShape(Rectangle())
            }
            .buttonStyle(.kitBare)
            .padding(.top, 19)
            .padding(.bottom, 20)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
            Text("Everyday tasks can stay unlinked.").font(.type(.pageCaption)).foregroundStyle(Palette.muted).padding(.top, 17)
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
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                // feature: goals.related-tasks.complete
                CompleteButton(task: task, busy: app.busyIds.contains(task.id), size: 18) { Task { await app.complete(task) } }
                    .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                Button {
                    Task { await app.openTask(task.id) }
                } label: {
                    Text(task.title)
                        .font(.type(.pageText))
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
                    .buttonStyle(.kitIcon(size: 23))
                    .opacity(hover || adding ? 1 : 0)
                    .help("Add step")
                    .accessibilityLabel("Add step to \(task.title)")
                }
                Button {
                    Task { await app.openTask(task.id) }
                } label: {
                    Image(systemName: "ellipsis")
                }
                .buttonStyle(.kitIcon(size: 23))
                .accessibilityLabel("Open \(task.title)")
            }
            // hit-area: the hover only shows the row's Add step button; the title, the completion and the buttons take
            // the clicks themselves.
            .onHover { hover = $0 }
            if task.childCount > 0 || adding || steps?.isEmpty == false {
                Button {
                    expanded.toggle()
                    if !expanded { adding = false }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "chevron.down").imageScale(.small).rotationEffect(.degrees(expanded ? 0 : -90))
                        Text(expanded ? "Steps · inherit this goal" : "Steps").font(.type(.pageNote))
                    }
                    .padding(.vertical, 5)
                    .padding(.trailing, 7)
                }
                .buttonStyle(.pageLink)
                .padding(.leading, 30)
                .padding(.top, 9)
            }
            if expanded {
                stepList
                    .padding(.leading, 19)
                    .overlay(alignment: .leading) { Rectangle().fill(Palette.line).frame(width: 1) }
                    .padding(.leading, 11)
                    .padding(.top, 7)
            }
        }
        .padding(.vertical, 15)
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
        .task(id: expanded) { if expanded, steps == nil { await loadSteps(page: "") } }
        .onChange(of: app.mutationRevision) { _, _ in if expanded { Task { await loadSteps(page: "") } } }
    }

    private var stepList: some View {
        VStack(alignment: .leading, spacing: 0) {
            if steps == nil, error.isEmpty { Text("Loading steps…").font(.type(.pageNote)).foregroundStyle(Palette.muted) }
            if !error.isEmpty { Text(error).font(.type(.pageNote)).foregroundStyle(Palette.danger) }
            ForEach(Array((steps ?? []).enumerated()), id: \.element.id) { index, step in
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    CompleteButton(task: step, busy: app.busyIds.contains(step.id), size: 18) { Task { await app.complete(step) } }
                        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                    Button {
                        Task { await app.openTask(step.id, previous: [task.id]) }
                    } label: {
                        Text(step.title)
                            .font(.type(.pageText))
                            .foregroundStyle(step.completed ? Palette.muted : Palette.fg)
                            .strikethrough(step.completed, color: Palette.subtle)
                            .lineLimit(1)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.kitBare)
                    Text(step.durationMinutes > 0 ? TaskDates.minutes(step.durationMinutes) : "No estimate")
                        .font(.type(.pageCaption)).monospacedDigit().foregroundStyle(Palette.muted)
                        .fixedSize()
                }
                .padding(.vertical, 9)
                .frame(minHeight: 42)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(index == (steps?.count ?? 0) - 1 ? .clear : Palette.line).frame(height: 1)
                }
            }
            if steps?.isEmpty == true, !adding {
                Text("No Steps. Open the task to see its Subtasks.").font(.type(.pageNote)).foregroundStyle(Palette.muted)
            }
            if !nextPage.isEmpty {
                Button("More children") { Task { await loadSteps(page: nextPage) } }
                    .buttonStyle(.pageLink).font(.type(.pageNote)).disabled(busy)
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
                .padding(.vertical, 9)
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
