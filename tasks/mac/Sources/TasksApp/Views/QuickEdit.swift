import SwiftUI
import TasksKit

// feature: task.quick-edit
/// A row swapped for an inline card (TaskQuickEdit): name, description, date, deadline, priority, labels and project,
/// with Details opening the full dialog. It reads the full task first; what the owner already changed stays.
struct QuickEditCard: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    let close: () -> Void
    @State private var original: TaskItem?
    @State private var form: TaskForm
    @State private var saving = false
    @State private var error = ""
    @FocusState private var focused: Bool

    init(task: TaskItem, close: @escaping () -> Void) {
        self.task = task
        self.close = close
        _form = State(initialValue: TaskForm(task: task, defaults: TaskItem(), timeZone: ""))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !error.isEmpty { Text(error).font(.caption).foregroundStyle(Palette.danger) }
            TextField("Task name", text: $form.draft.title)
                .textFieldStyle(.plain)
                .font(.system(size: 14, weight: .semibold))
                .focused($focused)
                .onSubmit { Task { await save() } }
            TextField(original == nil ? "Loading description…" : "Description", text: $form.draft.description, axis: .vertical)
                .textFieldStyle(.plain)
                .lineLimit(1...5)
                .font(.system(size: 12))
            Form {
                ScheduleField(label: "Date", date: $form.draft.dueDate, recurrence: $form.draft.recurrence) { result in
                    form.draft.dueDate = result.dueDate
                    form.draft.recurrence = result.recurrence
                }
                ScheduleField(label: "Deadline", date: $form.draft.deadline, deadline: true)
                PriorityPicker(priority: $form.draft.priority)
                LabelsField(labelIds: $form.draft.labelIds)
                ProjectSectionPicker(projectId: $form.draft.projectId, sectionId: $form.draft.sectionId)
            }
            .formStyle(.columns)
            .disabled(original == nil || saving)
            HStack {
                Button {
                    close()
                    Task { await model.openTask(task.id) }
                } label: {
                    Label("Details", systemImage: "arrow.up.left.and.arrow.down.right")
                }
                .buttonStyle(.link)
                .help("Open task details")
                Spacer()
                Button("Cancel", action: close).keyboardShortcut(.cancelAction)
                Button(saving ? "Saving…" : "Save") { Task { await save() } }
                    .buttonStyle(.borderedProminent)
                    .tint(Palette.accent)
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(original == nil || saving)
            }
        }
        .padding(12)
        .card()
        .task {
            focused = true
            do {
                let full = try await model.api.getTask(.with { $0.name = task.name })
                original = full
                var fresh = TaskForm(task: full, defaults: TaskItem(), timeZone: model.timeZone)
                // Fields typed while the read was in flight win over the fresh values.
                if form.draft.title != task.title { fresh.draft.title = form.draft.title }
                form = fresh
            } catch {
                self.error = describeError(error)
            }
        }
    }

    private func save() async {
        guard let original, !saving else { return }
        guard !form.draft.title.trimmingCharacters(in: .whitespaces).isEmpty else {
            error = "Add a task name."
            return
        }
        saving = true
        error = ""
        do {
            let value = try await form.resolved(model)
            _ = try await model.saveTask(value, original: original)
            close()
        } catch {
            self.error = describeError(error)
            saving = false
        }
    }
}
