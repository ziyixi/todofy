import SwiftUI
import TasksKit

// ui: goals/editor
struct GoalEditorRequest: Identifiable {
    enum Kind { case objective, keyResult, focus }
    let id = UUID()
    var kind: Kind
    var year: Int
    var objective: TasksApi.Objective?
    var keyResult: TasksApi.KeyResult?
}

// feature: goals.edit
/// Add or edit an objective or key result, or a key result's current focus (GoalEditor, GoalFocusEditor), as the web's
/// dialog over the window: Title, then an objective's Description, or a key result's Objective and Kind, Floor,
/// Ceiling, Notes and an outcome's milestones; Source link and Archived; Cancel and Save.
struct GoalEditorPanel: View {
    @Environment(AppModel.self) private var app
    let request: GoalEditorRequest
    /// The year's objectives, for a key result's Objective.
    let objectives: [TasksApi.Objective]
    let saved: () async -> Void
    @State private var objective: TasksApi.Objective
    @State private var result: TasksApi.KeyResult
    @State private var milestones: [TasksApi.KeyResultMilestone]
    @State private var error = ""
    @State private var busy = false
    @State private var requestId = TasksConnection.requestId()

    /// The drafts start from the request as the panel is made, not in onAppear: the number and select fields inside
    /// take their first value before an onAppear runs (rule MAC-APPEAR-STATE).
    init(request: GoalEditorRequest, objectives: [TasksApi.Objective], saved: @escaping () async -> Void) {
        self.request = request
        self.objectives = objectives
        self.saved = saved
        let result = request.keyResult ?? .with {
            $0.year = request.year
            $0.kind = "outcome"
            $0.objectiveId = request.objective?.id ?? objectives.first?.id ?? ""
        }
        _objective = State(initialValue: request.objective ?? .with { $0.year = request.year })
        _result = State(initialValue: result)
        _milestones = State(initialValue: result.milestones)
    }

    var body: some View {
        KitDialogFrame(title: heading, width: 540, close: { Overlays.shared.dismissSheet() }) {
            VStack(alignment: .leading, spacing: 14) {
                switch request.kind {
                case .objective: objectiveFields
                case .keyResult: resultFields
                case .focus: focusFields
                }
                if !error.isEmpty { Text(error).font(.system(size: 12.5)).foregroundStyle(Palette.danger) }
                HStack(spacing: 9) {
                    Spacer()
                    Button("Cancel") { Overlays.shared.dismissSheet() }.buttonStyle(.kit(.secondary)).disabled(busy)
                    Button(busy ? "Saving…" : "Save") { Task { await save() } }
                        .buttonStyle(.kit(.primary))
                        .disabled(busy || !valid)
                }
                .padding(.top, 15)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 16)
        }
    }

    @ViewBuilder
    private var objectiveFields: some View {
        KitFormField(label: "Title", weight: .regular) { KitTextField(prompt: "", text: $objective.title, height: 38, autofocus: true) }
        KitFormField(label: "Description", weight: .regular) {
            KitTextField(prompt: "", text: $objective.description, axis: .vertical, lines: 3...3)
        }
        source($objective.sourceUrl)
        if request.objective != nil { KitCheckbox(isOn: $objective.archived, label: "Archived", fontSize: 12) }
    }

    @ViewBuilder
    private var resultFields: some View {
        KitFormField(label: "Title", weight: .regular) {
            KitTextField(prompt: "", text: $result.title, height: 38, autofocus: request.keyResult == nil)
        }
        HStack(alignment: .top, spacing: 14) {
            KitFormField(label: "Objective", weight: .regular) {
                KitSelect(selection: $result.objectiveId, options: objectives.map { item in
                    KitOption(value: item.id, title: item.title + (item.archived ? " · Archived" : ""))
                }, width: 260)
            }
            KitFormField(label: "Kind", weight: .regular) {
                KitSelect(selection: $result.kind, options: [
                    KitOption(value: "outcome", title: "Outcome"), KitOption(value: "routine", title: "Routine"),
                    KitOption(value: "exploration", title: "Exploration"),
                ], width: 260)
            }
        }
        KitFormField(label: "Floor", weight: .regular) { KitTextField(prompt: "", text: $result.floorText, axis: .vertical, lines: 2...2) }
        KitFormField(label: "Ceiling", weight: .regular) {
            KitTextField(prompt: "", text: $result.targetText, axis: .vertical, lines: 2...2)
        }
        KitFormField(label: "Notes", weight: .regular) { KitTextField(prompt: "", text: $result.notes, axis: .vertical, lines: 3...3) }
        if result.kind == "outcome" { milestoneFields }
        source($result.sourceUrl)
        if request.keyResult != nil { KitCheckbox(isOn: $result.archived, label: "Archived", fontSize: 12) }
    }

    /// An outcome's milestones (at most 20), each its own field with Remove, then Add milestone (MilestoneFields).
    private var milestoneFields: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Milestones").font(.system(size: 12)).foregroundStyle(Palette.muted)
            ForEach(milestones.indices, id: \.self) { index in
                HStack(spacing: 6) {
                    KitTextField(prompt: "", text: $milestones[index].title, height: 36).auditLabel("Milestone \(index + 1)")
                    Button {
                        milestones.remove(at: index)
                    } label: {
                        Image(systemName: "trash")
                    }
                    .buttonStyle(.kitIcon(size: 29))
                    .accessibilityLabel("Remove milestone \(index + 1)")
                }
            }
            if milestones.count < 20 {
                Button {
                    milestones.append(TasksApi.KeyResultMilestone())
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "plus").font(.system(size: 10.5, weight: .semibold))
                        Text("Add milestone")
                    }
                }
                .buttonStyle(.kit(.quiet, small: true))
                .fixedSize()
            }
        }
        .padding(10)
        .overlay(Rectangle().strokeBorder(Palette.line))
    }

    private func source(_ text: Binding<String>) -> some View {
        KitFormField(label: "Source link", weight: .regular) { KitTextField(prompt: "https://", text: text, height: 36) }
    }

    @ViewBuilder
    private var focusFields: some View {
        HStack(alignment: .top, spacing: 14) {
            KitFormField(label: "From", weight: .regular) {
                KitSelect(selection: $result.focusStartMonth, options: GoalMonths.options(year: request.year, from: ""), width: 260)
            }
            KitFormField(label: "Through", weight: .regular) {
                KitSelect(selection: $result.focusEndMonth, options: GoalMonths.options(year: request.year, from: result.focusStartMonth),
                          width: 260)
            }
        }
        .onChange(of: result.focusStartMonth) { _, start in
            if !start.isEmpty, !result.focusEndMonth.isEmpty, result.focusEndMonth < start { result.focusEndMonth = "" }
        }
        KitFormField(label: "Current focus", weight: .regular) {
            KitTextField(prompt: "", text: $result.focusText, axis: .vertical, lines: 3...3, autofocus: true)
        }
        // The web's Clear focus spans the form, its words centred.
        Button {
            result.focusStartMonth = ""
            result.focusEndMonth = ""
            result.focusText = ""
        } label: {
            Text("Clear focus").frame(maxWidth: .infinity)
        }
        .buttonStyle(.kit(.quiet))
    }

    private var heading: String {
        switch request.kind {
        case .objective: return request.objective == nil ? "Add objective" : "Edit objective"
        case .keyResult: return request.keyResult == nil ? "Add key result" : "Edit key result"
        case .focus: return "Adjust current focus"
        }
    }

    private var valid: Bool {
        switch request.kind {
        case .objective: return !objective.title.trimmingCharacters(in: .whitespaces).isEmpty
        case .keyResult:
            return !result.title.trimmingCharacters(in: .whitespaces).isEmpty && !result.objectiveId.isEmpty
                && milestones.allSatisfy { !$0.title.trimmingCharacters(in: .whitespaces).isEmpty }
        case .focus:
            return result.focusStartMonth.isEmpty || result.focusEndMonth.isEmpty || result.focusStartMonth <= result.focusEndMonth
        }
    }

    private func save() async {
        busy = true
        defer { busy = false }
        do {
            switch request.kind {
            case .objective:
                if let current = request.objective {
                    _ = try await app.api.updateObjective(.with {
                        $0.objective = objective; $0.etag = current.etag; $0.requestId = requestId
                        $0.updateMask = ["title", "description", "source_url", "archived"]
                    })
                } else {
                    _ = try await app.api.createObjective(.with { $0.objective = objective; $0.requestId = requestId; $0.objectiveId = requestId })
                }
            case .keyResult:
                result.milestones = milestones
                if let current = request.keyResult {
                    _ = try await app.api.updateKeyResult(.with {
                        $0.keyResult = result; $0.etag = current.etag; $0.requestId = requestId
                        $0.updateMask = ["title", "objective_id", "kind", "floor_text", "target_text", "notes", "milestones", "source_url", "archived"]
                    })
                } else {
                    _ = try await app.api.createKeyResult(.with { $0.keyResult = result; $0.requestId = requestId; $0.keyResultId = requestId })
                }
            case .focus:
                guard let current = request.keyResult else { return }
                _ = try await app.api.updateKeyResult(.with {
                    $0.keyResult = .with {
                        $0.name = current.name
                        $0.focusStartMonth = result.focusStartMonth
                        $0.focusEndMonth = result.focusEndMonth
                        $0.focusText = result.focusText
                    }
                    $0.etag = current.etag
                    $0.requestId = requestId
                    $0.updateMask = ["focus_start_month", "focus_end_month", "focus_text"]
                })
            }
            Overlays.shared.dismissSheet()
            await saved()
        } catch {
            self.error = describeError(error)
        }
    }
}
