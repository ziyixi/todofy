import SwiftUI
import TasksKit

// feature: task.quick-edit
// ui: lists/row.quick-edit
/// A row swapped for an inline card (TaskQuickEdit): name, description, then date, deadline, priority, labels and
/// project as compact kit controls, with Details opening the full panel. It reads the full task once: only the name can
/// be typed before the answer, and it stays. A row scrolled out of sight and back keeps its form.
struct QuickEditCard: View {
    @Environment(AppModel.self) private var model
    let task: TaskItem
    let close: () -> Void
    @State private var original: TaskItem?
    @State private var form: TaskForm
    @State private var saving = false
    @State private var error = ""
    /// An open card may hold unsaved fields, so the update that relaunches the app waits for it.
    @State private var unsaved = UnsavedText()

    init(task: TaskItem, close: @escaping () -> Void) {
        self.task = task
        self.close = close
        _form = State(initialValue: TaskForm(task: task, defaults: TaskItem(), timeZone: ""))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !error.isEmpty { Text(error).font(.system(size: 12)).foregroundStyle(Palette.danger) }
            KitTextField(prompt: "Task name", text: $form.draft.title, font: .system(size: 14, weight: .semibold), bare: true,
                         autofocus: true) { Task { await save() } }
            KitTextField(prompt: original == nil ? "Loading description…" : "Description", text: $form.draft.description,
                         axis: .vertical, lines: 1...5, font: .system(size: 12.5), bare: true)
                .disabled(original == nil)
            FlowLayout(spacing: 6, lineSpacing: 6) {
                chip {
                    DateField(date: $form.draft.dueDate, clock: form.executable ? form.time : "", recurrence: $form.draft.recurrence,
                              typedTime: TypedTimeRule(kept: form.executable, keep: { typed in
                                  form.apply(typed, timeZone: model.timeZone, standalone: PlanningDraft(original))
                              })) { form.apply($0, timeZone: model.timeZone) }
                }
                chip { DateField(date: $form.draft.deadline, deadline: true) }
                chip { PriorityChips(priority: $form.draft.priority) }
                chip { LabelsField(labelIds: $form.draft.labelIds) }
                chip { ProjectSectionPicker(draft: $form.draft, plain: true) }
            }
            .disabled(original == nil || saving)
            .padding(.top, 2)
            Rectangle().fill(Palette.line).frame(height: 1).padding(.top, 4)
            HStack(spacing: 8) {
                Button {
                    leave()
                    Task { await model.openTask(task.id) }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "arrow.up.left.and.arrow.down.right").font(.system(size: 10.5))
                        Text("Details")
                    }
                }
                .buttonStyle(.kit(.quiet, small: true))
                .help("Open task details")
                Spacer()
                Button("Cancel", action: leave)
                    .buttonStyle(.kit(.quiet, small: true))
                    .keyboardShortcut(.cancelAction)
                Button(saving ? "Saving…" : "Save") { Task { await save() } }
                    .buttonStyle(.kit(.primary, small: true))
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(original == nil || saving)
            }
        }
        .padding(.horizontal, 14)
        .padding(.top, 12)
        .padding(.bottom, 10)
        .background(RoundedRectangle(cornerRadius: 12).fill(Palette.surface))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.border))
        .shadow(color: .black.opacity(0.06), radius: 8, y: 3)
        .task {
            unsaved.held = true
            // It runs again each time the row scrolls back into view.
            guard original == nil else { return }
            do {
                let full = try await model.api.getTask(.with { $0.name = task.name })
                original = full
                var fresh = TaskForm(task: full, defaults: TaskItem(), timeZone: model.timeZone)
                // A name typed while the read was in flight wins over the fresh one.
                if form.draft.title != task.title { fresh.draft.title = form.draft.title }
                form = fresh
            } catch {
                self.error = describeError(error)
            }
        }
    }

    /// A property as a compact outlined chip.
    private func chip(@ViewBuilder _ content: () -> some View) -> some View {
        content()
            .padding(.horizontal, 2)
            .background(RoundedRectangle(cornerRadius: 8).strokeBorder(Palette.line))
    }

    private func leave() {
        unsaved.held = false
        close()
    }

    private func save() async {
        guard let original, !saving, await Overlays.shared.takeTypedDate() else { return }
        guard !form.draft.title.trimmingCharacters(in: .whitespaces).isEmpty else {
            error = "Add a task name."
            return
        }
        saving = true
        error = ""
        do {
            let value = try await form.resolved(model)
            // Made Standalone here to keep a typed time, unless that time was taken out again.
            let planning = form.planning.changes(from: PlanningDraft(original))
            _ = try await model.saveTask(value, original: original, planning: value.dueDatetime.isEmpty || planning.paths.isEmpty ? nil : planning)
            leave()
        } catch {
            self.error = describeError(error)
            saving = false
        }
    }
}
