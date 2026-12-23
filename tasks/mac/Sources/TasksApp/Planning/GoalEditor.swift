import SwiftUI
import TasksKit
import ZiyixiProto

private let refreshedGoal = "This goal changed elsewhere. Review your edits. Save again to apply them."
private let removedGoal = "This item was removed elsewhere. Your draft is still here."

// ui: goals/editor
struct GoalEditorRequest: Identifiable {
    enum Kind { case objective, keyResult, focus }
    let id = UUID()
    var kind: Kind
    var year: Int
    var objective: TasksApi.Objective?
    var keyResult: TasksApi.KeyResult?

    /// Which form it is and of which goal: what was typed in it is kept under this.
    var key: String {
        switch kind {
        case .objective: return "objective/\(objective?.id ?? String(year))"
        case .keyResult: return "keyResult/\(keyResult?.id ?? String(year))"
        case .focus: return "focus/\(keyResult?.id ?? "")"
        }
    }
}

/// The Goals dialogs that were closed before Save or Cancel, by form and goal: no way out loses what was typed.
@MainActor
final class KeptGoalForms {
    static let shared = KeptGoalForms()

    var objectives: [String: KeptForm<TasksApi.Objective, TasksApi.Objective>] = [:]
    var results: [String: KeptForm<TasksApi.KeyResult, TasksApi.KeyResult>] = [:]
    var notes: [String: KeptForm<GoalNoteForm, TasksApi.GoalProgress>] = [:]

    var isEmpty: Bool { objectives.isEmpty && results.isEmpty && notes.isEmpty }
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
    @State private var retriedObjective: RetriedWrite<TasksApi.Objective, TasksApi.Objective>
    @State private var retriedResult: RetriedWrite<TasksApi.KeyResult, TasksApi.KeyResult>
    /// What the form shows before anything is changed.
    @State private var startObjective: TasksApi.Objective
    @State private var startResult: TasksApi.KeyResult

    /// The drafts start from the request, with what was typed before under it, as the panel is made, not in onAppear:
    /// the number and select fields inside take their first value before an onAppear runs (rule MAC-APPEAR-STATE).
    init(request: GoalEditorRequest, objectives: [TasksApi.Objective], saved: @escaping () async -> Void) {
        self.request = request
        self.objectives = objectives
        self.saved = saved
        let objective = request.objective ?? .with { $0.year = request.year }
        let result = request.keyResult ?? .with {
            $0.year = request.year
            $0.kind = "outcome"
            $0.objectiveId = request.objective?.id ?? objectives.first?.id ?? ""
        }
        _startObjective = State(initialValue: objective)
        _startResult = State(initialValue: result)
        let keptObjective = KeptGoalForms.shared.objectives[request.key]
        let keptResult = KeptGoalForms.shared.results[request.key]
        let shown = keptResult?.over(result) ?? result
        _objective = State(initialValue: keptObjective?.over(objective) ?? objective)
        _result = State(initialValue: shown)
        _milestones = State(initialValue: shown.milestones)
        _retriedObjective = State(initialValue: RetriedWrite(lost: keptObjective?.lost))
        _retriedResult = State(initialValue: RetriedWrite(lost: keptResult?.lost))
    }

    var body: some View {
        KitDialogFrame(title: heading, width: 540, close: { Overlays.shared.closeSheet() }) {
            VStack(alignment: .leading, spacing: 14) {
                switch request.kind {
                case .objective: objectiveFields
                case .keyResult: resultFields
                case .focus: focusFields
                }
                if !error.isEmpty { Text(error).font(.type(.pageNote)).foregroundStyle(Palette.danger) }
                HStack(spacing: 9) {
                    Spacer()
                    Button("Cancel") {
                        forget()
                        Overlays.shared.dismissSheet()
                    }
                    .buttonStyle(.kit(.secondary)).disabled(busy)
                    Button(busy ? "Saving…" : "Save") { Task { await save() } }
                        .buttonStyle(.kit(.primary))
                        .disabled(busy || !valid)
                }
                .padding(.top, 15)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 16)
        }
        .onChange(of: objective) { _, _ in keep() }
        .onChange(of: resultForm) { _, _ in keep() }
        .onChange(of: busy) { _, now in Overlays.shared.sheetBusy = now }
    }

    /// The key result as the form holds it.
    private var resultForm: TasksApi.KeyResult {
        var form = result
        form.milestones = milestones
        return form
    }

    private func keep() {
        if request.kind == .objective {
            let kept = KeptForm(start: startObjective, form: objective, lost: retriedObjective.lost)
            KeptGoalForms.shared.objectives[request.key] = kept.worthKeeping ? kept : nil
        } else {
            let kept = KeptForm(start: startResult, form: resultForm, lost: retriedResult.lost)
            KeptGoalForms.shared.results[request.key] = kept.worthKeeping ? kept : nil
        }
    }

    private func forget() {
        KeptGoalForms.shared.objectives[request.key] = nil
        KeptGoalForms.shared.results[request.key] = nil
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
            Text("Milestones").font(.type(.pageCaption)).foregroundStyle(Palette.muted)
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
        error = ""
        defer { busy = false }
        do {
            switch request.kind {
            case .objective:
                _ = try await retriedObjective.write(objective, over: request.objective == nil ? nil : startObjective) { form, original, requestId in
                    try await writeObjective(form, over: original, requestId: requestId)
                }
            case .keyResult:
                _ = try await retriedResult.write(resultForm, over: request.keyResult == nil ? nil : startResult) { form, original, requestId in
                    try await writeResult(form, over: original, requestId: requestId)
                }
            case .focus:
                guard request.keyResult != nil else { return }
                let current = startResult
                _ = try await retriedResult.write(resultForm, over: current) { form, original, requestId in
                    try await writeFocus(form, over: original ?? current, requestId: requestId)
                }
            }
            forget()
            Overlays.shared.dismissSheet()
            await saved()
        } catch let refusal as RpcStatusError where refusal.reason == "ETAG_MISMATCH" {
            do { self.error = try await refreshDraft() } catch { self.error = describeError(error) }
            keep()
        } catch {
            self.error = describeError(error)
            keep()
        }
    }

    /// Reuse the same merge as a closed draft. Only the next press of Save writes over the new etag.
    private func refreshDraft() async throws -> String {
        switch request.kind {
        case .objective:
            let catalog = try await app.api.getGoalCatalog(.with { $0.name = "goalCatalog"; $0.year = startObjective.year })
            guard let current = catalog.objectives.first(where: { $0.id == startObjective.id }) else { return removedGoal }
            objective = KeptForm<TasksApi.Objective, TasksApi.Objective>(start: startObjective, form: objective).over(current)
            startObjective = current
            retriedObjective = RetriedWrite()
        case .keyResult, .focus:
            let current = try await app.api.getKeyResult(.with { $0.name = startResult.name })
            let merged = KeptForm<TasksApi.KeyResult, TasksApi.KeyResult>(start: startResult, form: resultForm).over(current)
            startResult = current
            result = merged
            milestones = merged.milestones
            retriedResult = RetriedWrite()
        }
        return refreshedGoal
    }

    /// Adds the objective, or writes it over `original`: the one that was opened, or that a try with a lost answer
    /// turned out to have added.
    private func writeObjective(_ form: TasksApi.Objective, over original: TasksApi.Objective?, requestId: String)
        async throws -> TasksApi.Objective
    {
        guard let original else {
            return try await app.api.createObjective(.with { $0.objective = form; $0.requestId = requestId; $0.objectiveId = requestId })
        }
        var body = form
        body.name = original.name
        body.etag = original.etag
        return try await app.api.updateObjective(.with {
            $0.objective = body; $0.etag = original.etag; $0.requestId = requestId
            $0.updateMask = ["title", "description", "source_url", "archived"]
        })
    }

    /// The same for a key result.
    private func writeResult(_ form: TasksApi.KeyResult, over original: TasksApi.KeyResult?, requestId: String)
        async throws -> TasksApi.KeyResult
    {
        guard let original else {
            return try await app.api.createKeyResult(.with { $0.keyResult = form; $0.requestId = requestId; $0.keyResultId = requestId })
        }
        var body = form
        body.name = original.name
        body.etag = original.etag
        return try await app.api.updateKeyResult(.with {
            $0.keyResult = body; $0.etag = original.etag; $0.requestId = requestId
            $0.updateMask = ["title", "objective_id", "kind", "floor_text", "target_text", "notes", "milestones", "source_url", "archived"]
        })
    }

    /// Writes only the current focus of the key result.
    private func writeFocus(_ form: TasksApi.KeyResult, over original: TasksApi.KeyResult, requestId: String)
        async throws -> TasksApi.KeyResult
    {
        try await app.api.updateKeyResult(.with {
            $0.keyResult = .with {
                $0.name = original.name
                $0.focusStartMonth = form.focusStartMonth
                $0.focusEndMonth = form.focusEndMonth
                $0.focusText = form.focusText
            }
            $0.etag = original.etag
            $0.requestId = requestId
            $0.updateMask = ["focus_start_month", "focus_end_month", "focus_text"]
        })
    }
}

// ui: goals/notes
/// Record or edit a progress note (the web's ProgressEditor), as its dialog over the window: Progress note, Evidence
/// link (optional), Cancel and Save progress. Only the note and its evidence are written.
struct ProgressEditorPanel: View {
    @Environment(AppModel.self) private var app
    let keyResultId: String
    @State private var entry: TasksApi.GoalProgress?
    let saved: (TasksApi.GoalProgress) -> Void
    @State private var form: GoalNoteForm
    @State private var busy = false
    @State private var error = ""
    @State private var retried: RetriedWrite<GoalNoteForm, TasksApi.GoalProgress>
    /// Which note it is, or which goal's new one: what was typed is kept under this.
    private let key: String
    @State private var start: GoalNoteForm

    init(keyResultId: String, entry: TasksApi.GoalProgress?, saved: @escaping (TasksApi.GoalProgress) -> Void) {
        self.keyResultId = keyResultId
        _entry = State(initialValue: entry)
        self.saved = saved
        let key = entry.map { "note/" + $0.name } ?? "progress/" + keyResultId
        let start = GoalNoteForm(note: entry?.note ?? "", evidenceUrl: entry?.evidenceUrl ?? "")
        self.key = key
        _start = State(initialValue: start)
        let kept = KeptGoalForms.shared.notes[key]
        _form = State(initialValue: kept?.over(start) ?? start)
        _retried = State(initialValue: RetriedWrite(lost: kept?.lost))
    }

    var body: some View {
        KitDialogFrame(title: entry == nil ? "Record progress" : "Edit progress", width: 540, close: { Overlays.shared.closeSheet() }) {
            VStack(alignment: .leading, spacing: 14) {
                KitFormField(label: "Progress note", weight: .regular) {
                    // Five rows, as the web's textarea (rows=5) draws them.
                    KitTextField(prompt: "", text: $form.note, axis: .vertical, lines: 5...5, height: 116, autofocus: true)
                }
                KitFormField(label: "Evidence link (optional)", weight: .regular) {
                    KitTextField(prompt: "https://", text: $form.evidenceUrl, height: 36)
                }
                if !error.isEmpty { Text(error).font(.type(.pageNote)).foregroundStyle(Palette.danger) }
                HStack(spacing: 9) {
                    Spacer()
                    Button("Cancel") {
                        KeptGoalForms.shared.notes[key] = nil
                        Overlays.shared.dismissSheet()
                    }
                    .buttonStyle(.kit(.secondary)).disabled(busy)
                    Button(busy ? "Saving…" : "Save progress") { Task { await save() } }
                        .buttonStyle(.kit(.primary))
                        .disabled(busy || form.note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
                .padding(.top, 15)
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 16)
        }
        .onChange(of: form) { _, _ in keep() }
        .onChange(of: busy) { _, now in Overlays.shared.sheetBusy = now }
    }

    private func keep() {
        let kept = KeptForm(start: start, form: form, lost: retried.lost)
        KeptGoalForms.shared.notes[key] = kept.worthKeeping ? kept : nil
    }

    private func save() async {
        busy = true
        error = ""
        defer { busy = false }
        var sent = form
        sent.note = form.note.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            let result = try await retried.write(sent, over: entry) { form, original, requestId in
                try await write(form, over: original, requestId: requestId)
            }
            saved(result)
            KeptGoalForms.shared.notes[key] = nil
            Overlays.shared.dismissSheet()
        } catch let refusal as RpcStatusError where refusal.reason == "ETAG_MISMATCH" {
            do { self.error = try await refreshDraft() } catch { self.error = describeError(error) }
            keep()
        } catch {
            self.error = describeError(error)
            keep()
        }
    }

    private func refreshDraft() async throws -> String {
        guard let previous = entry else { return removedGoal }
        var token = ""
        repeat {
            let page = try await app.api.listGoalProgress(.with {
                $0.keyResultId = keyResultId
                $0.pageSize = 50
                $0.pageToken = token
            })
            if let current = page.goalProgress.first(where: { $0.id == previous.id }) {
                let latest = GoalNoteForm(note: current.note, evidenceUrl: current.evidenceUrl)
                form = KeptForm<GoalNoteForm, TasksApi.GoalProgress>(start: start, form: form).over(latest)
                start = latest
                entry = current
                retried = RetriedWrite()
                return refreshedGoal
            }
            if let oldest = page.goalProgress.last?.createTime, let created = previous.createTime, oldest < created { break }
            token = page.nextPageToken
        } while !token.isEmpty
        return removedGoal
    }

    /// Records the note, or writes it over `original`: the one that was opened, or that a try with a lost answer turned
    /// out to have recorded.
    private func write(_ form: GoalNoteForm, over original: TasksApi.GoalProgress?, requestId: String) async throws -> TasksApi.GoalProgress {
        guard let original else {
            return try await app.api.createGoalProgress(.with {
                $0.requestId = requestId
                $0.goalProgress = .with {
                    $0.keyResultId = keyResultId
                    $0.note = form.note
                    $0.evidenceUrl = form.evidenceUrl
                }
            })
        }
        return try await app.api.updateGoalProgress(.with {
            $0.goalProgress = .with {
                $0.name = original.name
                $0.note = form.note
                $0.evidenceUrl = form.evidenceUrl
            }
            $0.updateMask = ["note", "evidence_url"]
            $0.etag = original.etag
            $0.requestId = requestId
        })
    }
}
