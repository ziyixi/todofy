import SwiftUI
import TasksKit

// feature: goals.view
/// Goals (GoalsPage): a year's objectives as tabs, one key result at a time with its focus period, definition,
/// milestones, progress notes and related tasks. Task completion never writes goal progress.
struct GoalsPage: View {
    @Environment(AppModel.self) private var app
    @State private var year = Calendar.current.component(.year, from: Date())
    @State private var catalog: TasksApi.GoalCatalog?
    @State private var objectiveId = ""
    @State private var resultId = ""
    @State private var result: TasksApi.KeyResult?
    @State private var progress: [TasksApi.GoalProgress] = []
    @State private var related: [TaskItem] = []
    @State private var error = ""
    @State private var editor: GoalEditorRequest?
    @State private var note = ""
    @State private var evidence = ""
    @State private var editing: TasksApi.GoalProgress?
    @State private var showArchived = false

    var body: some View {
        let objectives = (catalog?.objectives ?? []).filter { showArchived || !$0.archived }
        let objective = objectives.first { $0.id == objectiveId } ?? objectives.first
        let results = (catalog?.keyResults ?? []).filter { $0.objectiveId == objective?.id && (showArchived || !$0.archived) }
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                HStack {
                    PageTitle(title: "Goals")
                    Button { year -= 1 } label: { Image(systemName: "chevron.left") }.help("Previous year")
                    Text(String(year)).font(.headline).monospacedDigit()
                    Button { year += 1 } label: { Image(systemName: "chevron.right") }.help("Next year")
                    Spacer()
                    Toggle("Show archived", isOn: $showArchived).toggleStyle(.checkbox)
                    Menu {
                        Button("Add objective") { editor = GoalEditorRequest(kind: .objective, year: year) }
                        if let objective {
                            Button("Edit objective") { editor = GoalEditorRequest(kind: .objective, year: year, objective: objective) }
                            Button("Add key result") { editor = GoalEditorRequest(kind: .keyResult, year: year, objective: objective) }
                        }
                    } label: { Image(systemName: "ellipsis.circle") }
                        .menuStyle(.borderlessButton)
                        .fixedSize()
                        .help("Manage goals")
                    Button { Task { await load() } } label: { Image(systemName: "arrow.clockwise") }.help("Refresh Goals")
                }
                if !error.isEmpty { Text(error).foregroundStyle(Palette.danger) }
                if !objectives.isEmpty {
                    Picker("Annual objectives", selection: Binding(get: { objective?.id ?? "" }, set: { value in
                        objectiveId = value
                        resultId = (catalog?.keyResults ?? []).first { $0.objectiveId == value && !$0.archived }?.id ?? ""
                    })) {
                        ForEach(objectives, id: \.id) { Text($0.archived ? "\($0.title) · Archived" : $0.title).tag($0.id) }
                    }
                    .pickerStyle(.segmented)
                }
                if objective != nil, !results.isEmpty {
                    HStack {
                        Picker("Key result", selection: Binding(get: { resultId.isEmpty ? (results.first?.id ?? "") : resultId }, set: { resultId = $0 })) {
                            ForEach(results, id: \.id) { Text($0.archived ? "\($0.title) · Archived" : $0.title).tag($0.id) }
                        }
                        if let result {
                            Button { editor = GoalEditorRequest(kind: .keyResult, year: year, objective: objective, keyResult: result) } label: {
                                Image(systemName: "pencil")
                            }
                            .help("Edit key result")
                        }
                    }
                }
                if objectives.isEmpty || results.isEmpty {
                    VStack(spacing: 8) {
                        Image(systemName: "target").font(.system(size: 30)).foregroundStyle(Palette.muted)
                        Text(objectives.isEmpty ? "No goals for this year" : "No key results yet").font(.headline)
                        Text(objectives.isEmpty ? "Add an annual objective, then the results you want to work toward."
                            : "Add a result, routine or exploration under this objective.").foregroundStyle(Palette.muted)
                        Button(objective == nil ? "Add objective" : "Add key result") {
                            editor = GoalEditorRequest(kind: objective == nil ? .objective : .keyResult, year: year, objective: objective)
                        }
                        .buttonStyle(.borderedProminent)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 30)
                }
                if let result { detail(result) }
            }
            .padding(28)
            .frame(maxWidth: 980, alignment: .leading)
        }
        .background(Palette.bg)
        .task(id: year) { await load() }
        .task(id: resultId.isEmpty ? results.first?.id ?? "" : resultId) { await readResult(resultId.isEmpty ? results.first?.id ?? "" : resultId) }
        .sheet(item: $editor) { request in
            GoalEditorSheet(request: request) { await load() ; await readResult(resultId.isEmpty ? results.first?.id ?? "" : resultId) }
        }
    }

    @ViewBuilder
    private func detail(_ result: TasksApi.KeyResult) -> some View {
        HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text(result.focusStartMonth.isEmpty ? "Current focus" : "\(result.focusStartMonth) – \(result.focusEndMonth)")
                    .font(.caption).foregroundStyle(Palette.muted)
                Text(result.focusText.isEmpty ? "No focus period set" : result.focusText).font(.headline)
            }
            Spacer()
            Button(result.focusText.isEmpty ? "Set focus" : "Adjust focus") {
                editor = GoalEditorRequest(kind: .focus, year: year, keyResult: result)
            }
        }
        .padding(12)
        .card()
        HStack(alignment: .top, spacing: 14) {
            VStack(alignment: .leading, spacing: 8) {
                Text(result.title).font(.title3.bold())
                Text(result.kind.capitalized).font(.caption).foregroundStyle(Palette.muted)
                if result.kind != "exploration" {
                    if !result.floorText.isEmpty { LabeledContent("Floor", value: result.floorText) }
                    if !result.targetText.isEmpty { LabeledContent("Target", value: result.targetText) }
                }
                if !result.notes.isEmpty { Text(result.notes).foregroundStyle(Palette.fg2) }
                if result.kind == "outcome" {
                    // feature: goals.milestones
                    let confirmed = result.milestones.filter(\.completed).count
                    Text("\(confirmed) \(confirmed == 1 ? "milestone" : "milestones") confirmed").font(.subheadline.bold())
                    Text("Confirm milestones from actual results.").font(.caption).foregroundStyle(Palette.muted)
                    ForEach(result.milestones, id: \.id) { milestone in
                        Toggle(milestone.title, isOn: Binding(get: { milestone.completed }, set: { value in
                            Task {
                                var updated = result
                                updated.milestones = result.milestones.map { item in
                                    var item = item
                                    if item.id == milestone.id { item.completed = value }
                                    return item
                                }
                                await saveResult(result, values: updated, paths: ["milestones"])
                            }
                        }))
                        .toggleStyle(.checkbox)
                    }
                }
                Divider()
                // feature: goals.progress
                Text("Progress").font(.headline)
                ForEach(progress, id: \.name) { entry in
                    VStack(alignment: .leading, spacing: 2) {
                        HStack {
                            if let time = entry.createTime { Text(time.formatted(date: .abbreviated, time: .omitted)).font(.caption).foregroundStyle(Palette.muted) }
                            Spacer()
                            // feature: goals.progress.edit
                            Button {
                                editing = entry
                                note = entry.note
                                evidence = entry.evidenceUrl
                            } label: { Image(systemName: "pencil") }.buttonStyle(.borderless).help("Edit note")
                            Button { Task { await deleteProgress(entry) } } label: { Image(systemName: "trash") }.buttonStyle(.borderless)
                        }
                        Text(entry.note).textSelection(.enabled)
                        if let url = URL(string: entry.evidenceUrl), !entry.evidenceUrl.isEmpty { Link("View evidence", destination: url) }
                    }
                    .padding(8)
                    .background(RoundedRectangle(cornerRadius: 6).fill(Palette.surface2))
                }
                if progress.isEmpty { Text("No progress recorded yet. Add a note when you have something to report.").font(.callout).foregroundStyle(Palette.muted) }
                TextField("Progress note", text: $note, axis: .vertical).lineLimit(2...5)
                TextField("Evidence link (optional)", text: $evidence)
                HStack {
                    Button(editing == nil ? "Add note" : "Save note") { Task { await saveProgress(result) } }
                        .disabled(note.trimmingCharacters(in: .whitespaces).isEmpty)
                    if editing != nil {
                        Button("Cancel") {
                            editing = nil
                            note = ""
                            evidence = ""
                        }
                    }
                }
                Text("Task completion is recorded separately. Confirm results here.").font(.caption).foregroundStyle(Palette.muted)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
            // feature: goals.related-tasks
            VStack(alignment: .leading, spacing: 6) {
                Text("Related tasks").font(.headline)
                if related.isEmpty { Text("No tasks linked to this result.").font(.callout).foregroundStyle(Palette.muted) }
                ForEach(related, id: \.id) { task in
                    HStack {
                        Image(systemName: task.completed ? "checkmark.circle.fill" : "circle").foregroundStyle(task.completed ? Palette.ok : Palette.muted)
                        Button(task.title) { Task { await app.openTask(task.id) } }.buttonStyle(.plain).lineLimit(2)
                    }
                }
            }
            .padding(14)
            .frame(width: 300, alignment: .leading)
            .card()
        }
    }

    private func load() async {
        do {
            catalog = try await app.api.getGoalCatalog(.with { $0.name = "goalCatalog"; $0.year = year })
            GoalStore.shared.catalog = year == Calendar.current.component(.year, from: Date()) ? catalog : GoalStore.shared.catalog
            error = ""
        } catch {
            self.error = describeError(error)
        }
    }

    private func readResult(_ id: String) async {
        guard !id.isEmpty else { result = nil; return }
        do {
            result = try await app.api.getKeyResult(.with { $0.name = "keyResults/\(id)" })
            progress = try await app.api.listGoalProgress(.with { $0.keyResultId = id; $0.pageSize = 50 }).goalProgress
            related = try await app.api.listTasks(.with { $0.view = "all"; $0.keyResultId = id; $0.pageSize = 30; $0.includeCompleted = true }).tasks
        } catch {
            self.error = describeError(error)
        }
    }

    private func saveResult(_ result: TasksApi.KeyResult, values: TasksApi.KeyResult, paths: [String]) async {
        do {
            var body = values
            body.name = result.name
            self.result = try await app.api.updateKeyResult(.with {
                $0.keyResult = body; $0.updateMask = paths; $0.etag = result.etag; $0.requestId = TasksConnection.requestId()
            })
        } catch {
            self.error = describeError(error)
        }
    }

    /// Adds a note, or saves the one being edited (note and evidence only, as the web's GoalProgress does).
    private func saveProgress(_ result: TasksApi.KeyResult) async {
        let text = note.trimmingCharacters(in: .whitespacesAndNewlines)
        let link = evidence.trimmingCharacters(in: .whitespaces)
        do {
            if let entry = editing {
                let saved = try await app.api.updateGoalProgress(.with {
                    $0.goalProgress = .with {
                        $0.name = entry.name
                        $0.note = text
                        $0.evidenceUrl = link
                    }
                    $0.updateMask = ["note", "evidence_url"]
                    $0.etag = entry.etag
                    $0.requestId = TasksConnection.requestId()
                })
                if let index = progress.firstIndex(where: { $0.name == entry.name }) { progress[index] = saved }
            } else {
                let saved = try await app.api.createGoalProgress(.with {
                    $0.requestId = TasksConnection.requestId()
                    $0.goalProgress = .with {
                        $0.keyResultId = result.id
                        $0.note = text
                        $0.evidenceUrl = link
                    }
                })
                progress.insert(saved, at: 0)
            }
            editing = nil
            note = ""
            evidence = ""
        } catch {
            self.error = describeError(error)
        }
    }

    private func deleteProgress(_ entry: TasksApi.GoalProgress) async {
        do {
            _ = try await app.api.deleteGoalProgress(.with { $0.name = entry.name; $0.etag = entry.etag; $0.requestId = TasksConnection.requestId() })
            progress.removeAll { $0.name == entry.name }
        } catch {
            self.error = describeError(error)
        }
    }
}

struct GoalEditorRequest: Identifiable {
    enum Kind { case objective, keyResult, focus }
    let id = UUID()
    var kind: Kind
    var year: Int
    var objective: TasksApi.Objective?
    var keyResult: TasksApi.KeyResult?
}

// feature: goals.edit
/// Add or edit an objective or key result, or a key result's focus period (GoalEditor).
struct GoalEditorSheet: View {
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    let request: GoalEditorRequest
    let saved: () async -> Void
    @State private var objective = TasksApi.Objective()
    @State private var result = TasksApi.KeyResult()
    @State private var milestones = ""
    @State private var error = ""
    @State private var requestId = TasksConnection.requestId()

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(heading).font(.headline)
            if !error.isEmpty { Text(error).foregroundStyle(Palette.danger) }
            Form {
                switch request.kind {
                case .objective:
                    TextField("Title", text: $objective.title)
                    TextField("Description", text: $objective.description, axis: .vertical).lineLimit(2...5)
                    TextField("Source link", text: $objective.sourceUrl)
                    if request.objective != nil { Toggle("Archived", isOn: $objective.archived) }
                case .keyResult:
                    TextField("Title", text: $result.title)
                    Picker("Kind", selection: $result.kind) {
                        Text("Outcome").tag("outcome")
                        Text("Routine").tag("routine")
                        Text("Exploration").tag("exploration")
                    }
                    if result.kind != "exploration" {
                        TextField("Floor", text: $result.floorText)
                        TextField("Target", text: $result.targetText)
                    }
                    TextField("Notes", text: $result.notes, axis: .vertical).lineLimit(2...5)
                    if result.kind == "outcome" {
                        TextField("Milestones (one per line)", text: $milestones, axis: .vertical).lineLimit(2...8)
                    }
                    TextField("Source link", text: $result.sourceUrl)
                    if request.keyResult != nil { Toggle("Archived", isOn: $result.archived) }
                case .focus:
                    TextField("Start month (YYYY-MM)", text: $result.focusStartMonth)
                    TextField("End month (YYYY-MM)", text: $result.focusEndMonth)
                    TextField("Focus", text: $result.focusText, axis: .vertical).lineLimit(1...3)
                }
            }
            .formStyle(.grouped)
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }
                Button("Save") { Task { await save() } }.buttonStyle(.borderedProminent)
            }
        }
        .padding(20)
        .frame(width: 480)
        .onAppear {
            objective = request.objective ?? .with { $0.year = request.year }
            result = request.keyResult ?? .with { $0.year = request.year; $0.kind = "outcome"; $0.objectiveId = request.objective?.id ?? "" }
            milestones = result.milestones.map(\.title).joined(separator: "\n")
        }
    }

    private var heading: String {
        switch request.kind {
        case .objective: return request.objective == nil ? "Add objective" : "Edit objective"
        case .keyResult: return request.keyResult == nil ? "Add key result" : "Edit key result"
        case .focus: return "Focus period"
        }
    }

    private func save() async {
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
            await saved()
            dismiss()
        } catch {
            self.error = describeError(error)
        }
    }
}
