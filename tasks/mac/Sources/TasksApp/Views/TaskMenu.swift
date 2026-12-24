import SwiftUI
import TasksKit

/// A task's menu (TaskMenu), the same for right-click and the row's More button, drawn as frosted glass in the manner
/// of Todoist's: the dates and priority flags as rows of icons, then grouped actions with icons; Move to opens the
/// project select's list in the menu's place, as the web's does, and Delete asks first.
@MainActor
enum TaskMenu {
    static func key(_ task: TaskItem) -> String { "task-menu-\(task.id)" }

    static func open(_ task: TaskItem, at anchor: CGRect, quickEdit: @escaping () -> Void) {
        // surface: task.menu
        Overlays.shared.show(key(task), at: anchor) {
            TaskMenuPanel(task: task, quickEdit: quickEdit).auditSurface("task.menu")
        }
    }

    /// Deletes a task with nothing under it at once, as the notice's Undo brings it back; one with children asks first.
    static func delete(_ task: TaskItem, model: AppModel) {
        guard task.childCount == 0 else { return confirmDelete(task, model: model) }
        Task {
            do { try await model.deleteTask(task) } catch { model.notice = describeError(error) }
        }
    }

    static func confirmDelete(_ task: TaskItem, model: AppModel) {
        let step = task.kind == "step"
        // ui: task.menu/delete
        // surface: confirm.delete-task
        Overlays.shared.confirm(step ? "Delete step?" : "Delete task?",
                                message: "“\(task.title)”\(task.childCount > 0 ? " and its subtasks" : "") will be deleted.",
                                action: step ? "Delete step" : "Delete task") {
            Task {
                do { try await model.deleteTask(task) } catch { model.notice = describeError(error) }
            }
        }
    }
}

struct TaskMenuPanel: View {
    @Environment(AppModel.self) private var model
    @Environment(\.overlayLevel) private var level
    let task: TaskItem
    let quickEdit: () -> Void

    private var overlays: Overlays { Overlays.shared }

    var body: some View {
        let today = model.today
        let due = TaskDates.due(task)
        let priority = task.priority == 0 ? 4 : task.priority
        KitMenuPanel(width: 256) {
            // feature: task.menu.schedule
            // ui: task.menu/captions
            KitMenuCaption(title: "Date")
            HStack(spacing: 0) {
                dateButton("sun.max", Palette.tasksGreen, "Today", today, due: due)
                dateButton("sunrise", Palette.tasksViolet, "Tomorrow", TaskDates.shift(today, days: 1), due: due)
                dateButton("sofa", Palette.tasksBlue, "This weekend", Vocabulary.thisWeekend(today), due: due)
                dateButton("calendar.badge.plus", Palette.tasksPurple, "Next week", Vocabulary.nextWeek(today), due: due)
                // ui: task.menu/dates
                dateButton("nosign", Palette.subtle, "No date", "", due: due)
                KitStripButton(icon: "ellipsis", color: Palette.muted, help: "More dates…") { moreDates() }
            }
            .padding(.horizontal, 4)
            // feature: task.menu.priority
            // ui: task.menu/priority
            KitMenuCaption(title: "Priority")
            HStack(spacing: 4) {
                ForEach(1...4, id: \.self) { value in
                    KitStripButton(icon: value == 4 ? "flag" : "flag.fill", color: Theme.priority(value), help: "Priority \(value)",
                                   on: priority == value) {
                        overlays.close()
                        Task { await model.setPriority(task, value) }
                    }
                }
            }
            .padding(.horizontal, 4)
            .padding(.bottom, 2)
            KitMenuDivider()
            // feature: task.quick-edit
            row("Edit", "pencil") {
                overlays.close()
                quickEdit()
            }
            // ui: task.menu/items
            row("Open details", "arrow.up.forward.square") {
                overlays.close()
                Task { await model.openTask(task.id) }
            }
            // feature: task.menu.deadline
            // ui: task.menu/deadline
            row(task.deadline.isEmpty ? "Add deadline…" : "Deadline", "flag.checkered",
                detail: task.deadline.isEmpty ? "" : TaskDates.label(task.deadline, today: today)) { deadline() }
            if !task.completed {
                row("Do today in Focus", "timer") {
                    overlays.close()
                    Task { await model.doToday(task) }
                }
            }
            row(task.completed ? "Reopen" : "Complete", task.completed ? "arrow.uturn.backward.circle" : "checkmark.circle") {
                overlays.close()
                Task { await model.complete(task) }
            }
            KitMenuDivider()
            // feature: task.menu.move
            row("Move to", "folder") { openMove() }
            // feature: task.menu.duplicate
            row("Duplicate", "plus.square.on.square") {
                overlays.close()
                Task { await model.duplicateTask(task) }
            }
            // feature: task.menu.copy-link
            row("Copy link to task", "link") {
                overlays.close()
                model.copyTaskLink(task)
            }
            row("Go to project", "number") {
                overlays.close()
                let inbox = model.catalog.projects.first(where: \.inbox)?.id
                model.route = task.projectId.isEmpty || task.projectId == inbox ? Route(page: .inbox) : Route(page: .project, id: task.projectId)
            }
            KitMenuDivider()
            row(model.selected.contains(task.id) ? "Deselect task" : "Select task", "checkmark.square") {
                overlays.close()
                model.selectMode = true
                model.select(task.id, range: false, visible: [])
            }
            KitMenuDivider()
            // feature: task.delete
            KitMenuRow(title: "Delete", icon: "trash", destructive: true, onHover: closeSubmenu) {
                overlays.close()
                TaskMenu.delete(task, model: model)
            }
        }
    }

    private func row(_ title: String, _ icon: String, detail: String = "", action: @escaping () -> Void) -> some View {
        KitMenuRow(title: title, icon: icon, detail: detail, onHover: closeSubmenu, action: action)
    }

    private func closeSubmenu(_ inside: Bool) {
        if inside { overlays.closeAbove(level ?? 0) }
    }

    private func dateButton(_ icon: String, _ color: Color, _ title: String, _ date: String, due: String) -> some View {
        KitStripButton(icon: icon, color: color, help: date.isEmpty ? title : "\(title) · \(TaskDates.shortWeekday(date))",
                       on: due == date && !(date.isEmpty && !due.isEmpty)) {
            overlays.close()
            Task { await model.scheduleTask(task, date: date) }
        }
    }

    private func moreDates() {
        let model = model
        let task = task
        let overlays = overlays
        let typedTime = TypedTimeRule(kept: PlanLogic.isSchedulable(task), keep: { typed in
            Task { await model.applyParsed(task, typed, standalone: true) }
        }, asks: true)
        // surface: date.panel
        overlays.replace(level: level ?? 0, key: "date-\(task.id)") {
            DatePanel(value: DateChoice(date: TaskDates.due(task)), typedTime: typedTime, onParsed: { result in
                Task { await model.applyParsed(task, result) }
            }) { choice, done in
                guard done else { return }
                overlays.close()
                Task { await model.scheduleTask(task, date: choice.date) }
            }
        }
    }

    private func deadline() {
        let model = model
        let task = task
        let overlays = overlays
        // surface: date.panel
        overlays.replace(level: level ?? 0, key: "deadline-\(task.id)") {
            DatePanel(value: DateChoice(date: task.deadline), deadline: true) { choice, done in
                guard done else { return }
                overlays.close()
                Task { await model.setDeadline(task, choice.date) }
            }
        }
    }

    /// The project select's list (ProjectSectionPicker) in the menu's place, as the web opens its ProjectPicker at the
    /// More button: choosing a project or section moves the task there.
    private func openMove() {
        let task = task
        let model = model
        KitOptionList.replace("move-\(task.id)", level: level ?? 0,
                              options: ProjectSectionPicker.options(model.catalog, projectId: task.projectId, sectionId: task.sectionId),
                              selected: "\(task.projectId)|\(task.sectionId)", width: 260) { value in
            let place = ProjectChoice.place(value)
            Task { await model.moveTask(task, projectId: place.projectId, sectionId: place.sectionId) }
        }
    }
}

/// Inbox, then active projects (and the current one if archived), each followed by its open sections and subprojects.
struct ProjectChoice: Identifiable, Hashable {
    var projectId: String
    var sectionId: String
    var title: String
    var detail = ""
    var icon = ""
    var iconColor: Color?
    var swatch = ""
    var indent = 0

    var id: String { "\(projectId)|\(sectionId)" }

    var option: KitOption<String> {
        KitOption(value: id, title: title, icon: icon, iconColor: iconColor, swatch: swatch, indent: indent)
    }

    /// The project and section an `id` names; a project's ID alone is the project without a section.
    static func place(_ id: String) -> (projectId: String, sectionId: String) {
        let parts = id.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
        return (parts.first ?? "", parts.count > 1 ? parts[1] : "")
    }
}

enum ProjectChoices {
    static func list(_ catalog: Catalog, current: String = "") -> [ProjectChoice] {
        let inbox = catalog.projects.first(where: \.inbox)
        var result = [ProjectChoice(projectId: inbox?.id ?? "", sectionId: "", title: "Inbox", icon: "tray", iconColor: Palette.tasksBlue)]
        // As the web's ProjectPicker: a project is a # in its colour, a section a list in its project's colour.
        let active = Set(ArchivedProjects.active(catalog.projects).map(\.id))
        let shown = catalog.projects.filter { !$0.inbox && (active.contains($0.id) || $0.id == current) }
        for (project, depth) in ArchivedProjects.tree(shown) {
            let color = project.color.isEmpty ? Palette.tasksGrey : Theme.color(hex: project.color)
            result.append(ProjectChoice(projectId: project.id, sectionId: "", title: project.title, icon: "number",
                                        iconColor: color, indent: depth))
            for section in catalog.sections where section.projectId == project.id && !section.archived {
                result.append(ProjectChoice(projectId: project.id, sectionId: section.id, title: section.title, detail: project.title,
                                            icon: "list.bullet", iconColor: color, indent: depth + 1))
            }
        }
        return result
    }
}
