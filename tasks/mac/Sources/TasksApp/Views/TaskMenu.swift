import SwiftUI
import TasksKit

/// A task's menu (TaskMenu), the same for right-click and the row's More button, drawn as frosted glass in the manner
/// of Todoist's: the dates and priority flags as rows of icons, then grouped actions with icons, Move to as a submenu
/// with search, and Delete behind a confirmation.
@MainActor
enum TaskMenu {
    static func key(_ task: TaskItem) -> String { "task-menu-\(task.id)" }

    static func open(_ task: TaskItem, at anchor: CGRect, quickEdit: @escaping () -> Void) {
        // surface: task.menu
        Overlays.shared.show(key(task), at: anchor) {
            TaskMenuPanel(task: task, quickEdit: quickEdit).auditSurface("task.menu")
        }
    }

    static func confirmDelete(_ task: TaskItem, model: AppModel) {
        let step = task.kind == "step"
        // ui: task.menu/delete
        // surface: confirm.delete-task
        Overlays.shared.confirm(step ? "Delete step?" : "Delete task?",
                                message: step ? "“\(task.title)” will be deleted." : "“\(task.title)” and its subtasks will be deleted.",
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
    @State private var moveAnchor = KitAnchorBox()

    private var overlays: Overlays { Overlays.shared }
    private var moveKey: String { "move-\(task.id)" }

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
                dateButton("sofa", Palette.tasksBlue, "Next weekend", Vocabulary.nextWeekend(today), due: due)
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
            row(task.completed ? "Reopen" : "Complete", task.completed ? "arrow.uturn.backward.circle" : "checkmark.circle") {
                overlays.close()
                Task { await model.complete(task) }
            }
            KitMenuDivider()
            // feature: task.menu.move
            KitMenuRow(title: "Move to", icon: "folder", submenu: true, active: overlays.isShowing(moveKey),
                       onHover: { inside in if inside { openMove() } }) { openMove() }
                .kitAnchor(moveAnchor)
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
                TaskMenu.confirmDelete(task, model: model)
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
        // surface: date.panel
        overlays.replace(level: level ?? 0, key: "date-\(task.id)") {
            DatePanel(value: DateChoice(date: TaskDates.due(task)), onParsed: { result in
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

    private func openMove() {
        guard !overlays.isShowing(moveKey) else { return }
        let task = task
        // surface: task.move
        overlays.push(moveKey, from: level ?? 0, at: overlays.rect(of: moveAnchor.view)) {
            MoveMenu(task: task)
        }
    }
}

/// Move to (TaskMenu's project chooser): a search field, Inbox, then each open project with its sections.
struct MoveMenu: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    @State private var search = ""

    var body: some View {
        let choices = ProjectChoices.list(model.catalog, current: task.projectId)
        let shown = search.isEmpty ? choices : choices.filter { $0.title.localizedCaseInsensitiveContains(search) || $0.detail.localizedCaseInsensitiveContains(search) }
        KitMenuPanel(width: 236) {
            KitTextField(prompt: "Find a project", text: $search, icon: "magnifyingglass", height: 30, autofocus: true)
                .padding(2)
                .padding(.bottom, 4)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(shown) { choice in
                        KitMenuRow(title: choice.title, icon: choice.icon, iconColor: choice.iconColor, swatch: choice.swatch,
                                   checked: choice.projectId == task.projectId && choice.sectionId == task.sectionId,
                                   indent: choice.indent) {
                            Overlays.shared.close()
                            Task { await model.moveTask(task, projectId: choice.projectId, sectionId: choice.sectionId) }
                        }
                    }
                    if shown.isEmpty { Text("No projects match").font(.system(size: 12.5)).foregroundStyle(Palette.muted).padding(10) }
                }
            }
            .frame(height: min(CGFloat(max(shown.count, 1)) * 30, 320))
        }
    }
}

/// Inbox, then open projects (and the current one if archived), each followed by its open sections.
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
}

enum ProjectChoices {
    static func list(_ catalog: Catalog, current: String) -> [ProjectChoice] {
        let inbox = catalog.projects.first(where: \.inbox)
        var result = [ProjectChoice(projectId: inbox?.id ?? "", sectionId: "", title: "Inbox", icon: "tray", iconColor: Palette.tasksBlue)]
        // As the web's ProjectPicker: a project is a # in its colour, a section a list in its project's colour.
        for project in catalog.projects where !project.inbox && (!project.archived || project.id == current) {
            let color = project.color.isEmpty ? Palette.tasksGrey : Theme.color(hex: project.color)
            result.append(ProjectChoice(projectId: project.id, sectionId: "", title: project.title, icon: "number", iconColor: color))
            for section in catalog.sections where section.projectId == project.id && !section.archived {
                result.append(ProjectChoice(projectId: project.id, sectionId: section.id, title: section.title, detail: project.title,
                                            icon: "list.bullet", iconColor: color, indent: 1))
            }
        }
        return result
    }
}
