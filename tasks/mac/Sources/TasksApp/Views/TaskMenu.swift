import SwiftUI
import TasksKit

/// A row's menu (TaskMenu), used for both the More button and right-click: date shortcuts, priority flags, Edit,
/// Go to project, Deadline, Complete or Reopen, Move to, Duplicate, Copy link, Select, Delete.
struct TaskMenuItems: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    var quickEdit: () -> Void = {}
    var delete: () -> Void = {}

    var body: some View {
        let today = model.today
        // feature: task.menu.schedule
        Section("Date") {
            Button("Today") { Task { await model.scheduleTask(task, date: today) } }
            Button("Tomorrow") { Task { await model.scheduleTask(task, date: TaskDates.shift(today, days: 1)) } }
            Button("Next week") { Task { await model.scheduleTask(task, date: Vocabulary.nextWeek(today)) } }
            Button("Next weekend") { Task { await model.scheduleTask(task, date: Vocabulary.nextWeekend(today)) } }
            Button("More dates…") { model.chooser = TaskChooser(task: task, kind: .schedule) }
        }
        // feature: task.menu.priority
        Menu("Priority") {
            ForEach(1...4, id: \.self) { value in
                Button {
                    Task { await model.setPriority(task, value) }
                } label: {
                    Label("Priority \(value)", systemImage: (task.priority == 0 ? 4 : task.priority) == value ? "checkmark" : "flag")
                }
            }
        }
        Divider()
        // feature: task.quick-edit
        Button("Edit") { quickEdit() }
        Button("Open details") { Task { await model.openTask(task.id) } }
        Button("Go to project") {
            let inbox = model.catalog.projects.first(where: \.inbox)?.id
            model.route = task.projectId.isEmpty || task.projectId == inbox ? Route(page: .inbox) : Route(page: .project, id: task.projectId)
        }
        // feature: task.menu.deadline
        Button("Deadline…") { model.chooser = TaskChooser(task: task, kind: .deadline) }
        Button(task.completed ? "Reopen" : "Complete") { Task { await model.complete(task) } }
        // feature: task.menu.move
        Button("Move to…") { model.chooser = TaskChooser(task: task, kind: .move) }
        // feature: task.menu.duplicate
        Button("Duplicate") { Task { await model.duplicateTask(task) } }
        // feature: task.menu.copy-link
        Button("Copy link to task") { model.copyTaskLink(task) }
        Button(model.selected.contains(task.id) ? "Deselect task" : "Select task") {
            model.selectMode = true
            model.select(task.id, range: false, visible: [])
        }
        Divider()
        // feature: task.delete
        Button("Delete", role: .destructive) { delete() }
    }
}

/// The chooser a menu item opens (TaskMenu's second step): the date picker, the deadline picker or the project list.
struct TaskChooserSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let chooser: TaskChooser
    @State private var date = ""
    @State private var projectId = ""
    @State private var sectionId = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(heading).font(.headline)
            Text(chooser.task.title).foregroundStyle(Palette.muted).lineLimit(2)
            Form {
                switch chooser.kind {
                case .schedule:
                    ScheduleField(label: "Date", date: $date) { result in
                        dismiss()
                        Task { await model.applyParsed(chooser.task, result) }
                    }
                case .deadline:
                    ScheduleField(label: "Deadline", date: $date, deadline: true)
                case .move:
                    ProjectSectionPicker(projectId: $projectId, sectionId: $sectionId)
                }
            }
            .formStyle(.grouped)
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Save") {
                    let task = chooser.task
                    dismiss()
                    Task {
                        switch chooser.kind {
                        case .schedule: await model.scheduleTask(task, date: date)
                        case .deadline: await model.setDeadline(task, date)
                        case .move: await model.moveTask(task, projectId: projectId, sectionId: sectionId)
                        }
                    }
                }
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 400)
        .onAppear {
            date = chooser.kind == .deadline ? chooser.task.deadline : TaskDates.due(chooser.task)
            projectId = chooser.task.projectId
            sectionId = chooser.task.sectionId
        }
    }

    private var heading: String {
        switch chooser.kind {
        case .schedule: return "Date"
        case .deadline: return "Deadline"
        case .move: return "Move to"
        }
    }
}
