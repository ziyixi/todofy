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
/// Add or edit an objective or key result, or a key result's focus period (GoalEditor), as a glass panel beside the
/// control that asked. It scrolls itself when the window is shorter than the panel.
struct GoalEditorPanel: View {
    @Environment(AppModel.self) private var app
    let request: GoalEditorRequest
    let saved: () async -> Void
    @State private var objective: TasksApi.Objective
    @State private var result: TasksApi.KeyResult
    @State private var milestones: String
    @State private var error = ""
    @State private var busy = false
    @State private var requestId = TasksConnection.requestId()

    /// The drafts start from the request as the panel is made, not in onAppear: the number and select fields inside
    /// take their first value before an onAppear runs (rule MAC-APPEAR-STATE).
    init(request: GoalEditorRequest, saved: @escaping () async -> Void) {
        self.request = request
        self.saved = saved
        let result = request.keyResult ?? .with {
            $0.year = request.year
            $0.kind = "outcome"
            $0.objectiveId = request.objective?.id ?? ""
        }
        _objective = State(initialValue: request.objective ?? .with { $0.year = request.year })
        _result = State(initialValue: result)
        _milestones = State(initialValue: result.milestones.map(\.title).joined(separator: "\n"))
    }

    var body: some View {
        ViewThatFits(in: .vertical) {
            panel.glass()
            ScrollView(.vertical, showsIndicators: false) { panel }.frame(width: 420).glass()
        }
    }

    private var panel: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(heading).font(.system(size: 15, weight: .semibold)).foregroundStyle(Palette.fg)
            if !error.isEmpty { Text(error).font(.system(size: 12.5)).foregroundStyle(Palette.danger) }
            switch request.kind {
            case .objective: objectiveFields
            case .keyResult: resultFields
            case .focus: focusFields
            }
            HStack(spacing: 6) {
                Spacer()
                Button("Cancel") { Overlays.shared.close() }.buttonStyle(.kit(.quiet, small: true))
                Button(busy ? "Saving…" : "Save") { Task { await save() } }
                    .buttonStyle(.kit(.primary, small: true))
                    .disabled(busy || !valid)
            }
            .padding(.top, 2)
        }
        .padding(18)
        .frame(width: 420, alignment: .leading)
    }

    @ViewBuilder
    private var objectiveFields: some View {
        field("Title") { KitTextField(prompt: "What you want this year", text: $objective.title, autofocus: true) }
        field("Description") { KitTextField(prompt: "Why it matters (optional)", text: $objective.description, axis: .vertical, lines: 2...5) }
        field("Source link") { KitTextField(prompt: "https://…", text: $objective.sourceUrl, icon: "link") }
        if request.objective != nil { KitSwitch(isOn: $objective.archived, label: "Archived") }
    }

    @ViewBuilder
    private var resultFields: some View {
        field("Title") { KitTextField(prompt: "A result you can check", text: $result.title, autofocus: request.keyResult == nil) }
        field("Kind") {
            KitSegmented(selection: $result.kind, options: [("outcome", "Outcome"), ("routine", "Routine"), ("exploration", "Exploration")],
                         small: true)
        }
        if result.kind != "exploration" {
            HStack(alignment: .top, spacing: 10) {
                field("Floor") { KitTextField(prompt: "Good enough", text: $result.floorText, axis: .vertical, lines: 1...3) }
                field("Ceiling") { KitTextField(prompt: "Great", text: $result.targetText, axis: .vertical, lines: 1...3) }
            }
        }
        field("Notes") { KitTextField(prompt: "Markdown works here", text: $result.notes, axis: .vertical, lines: 3...8) }
        if result.kind == "outcome" {
            field("Milestones") { KitTextField(prompt: "One per line", text: $milestones, axis: .vertical, lines: 2...8) }
        }
        field("Source link") { KitTextField(prompt: "https://…", text: $result.sourceUrl, icon: "link") }
        if request.keyResult != nil { KitSwitch(isOn: $result.archived, label: "Archived") }
    }

    @ViewBuilder
    private var focusFields: some View {
        let months = [KitOption(value: "", title: "Not set")] + (1...12).map { month in
            let value = String(format: "%04d-%02d", request.year, month)
            return KitOption(value: value, title: GoalMonths.name(value, year: true))
        }
        HStack(spacing: 10) {
            field("From") { KitSelect(selection: $result.focusStartMonth, options: months, width: 180) }
            field("Until") { KitSelect(selection: $result.focusEndMonth, options: months, width: 180) }
        }
        field("Focus") { KitTextField(prompt: "What this stretch is about", text: $result.focusText, axis: .vertical, lines: 1...3, autofocus: true) }
    }

    private func field(_ title: String, @ViewBuilder _ content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 5) {
            Text(title).font(.system(size: 12, weight: .medium)).foregroundStyle(Palette.muted)
            content()
        }
    }

    private var heading: String {
        switch request.kind {
        case .objective: return request.objective == nil ? "Add objective" : "Edit objective"
        case .keyResult: return request.keyResult == nil ? "Add key result" : "Edit key result"
        case .focus: return "Focus period"
        }
    }

    private var valid: Bool {
        switch request.kind {
        case .objective: return !objective.title.trimmingCharacters(in: .whitespaces).isEmpty
        case .keyResult: return !result.title.trimmingCharacters(in: .whitespaces).isEmpty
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
                let titles = milestones.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
                result.milestones = titles.map { title in
                    result.milestones.first { $0.title == title } ?? .with { $0.title = title }
                }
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
            Overlays.shared.close()
            await saved()
        } catch {
            self.error = describeError(error)
        }
    }
}
