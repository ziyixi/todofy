import AppKit
import SwiftUI
import TasksKit

// feature: goals.view
/// Goals (GoalsPage): a year's objectives as tabs, their key results as cards, and the chosen result with its focus
/// period, definition, milestones, progress notes and the tasks that support it. Task completion never writes goal
/// progress. Drawn with the app's own controls; editors open as glass panels beside the control that asked.
struct GoalsPage: View {
    @Environment(AppModel.self) private var app
    @Environment(\.pageWidth) private var pageWidth
    @State private var year = Calendar.current.component(.year, from: Date())
    @State private var catalog: TasksApi.GoalCatalog?
    @State private var objectiveId = ""
    @State private var resultId = ""
    @State private var result: TasksApi.KeyResult?
    @State private var progress: [TasksApi.GoalProgress] = []
    @State private var error = ""
    @State private var showArchived = false
    @State private var composing = false
    @State private var note = ""
    @State private var evidence = ""
    @State private var editing: TasksApi.GoalProgress?
    @State private var saving = false
    @State private var planning = PlanningModel.shared
    @State private var moreAnchor = KitAnchorBox()

    private var objectives: [TasksApi.Objective] { (catalog?.objectives ?? []).filter { showArchived || !$0.archived } }
    private var objective: TasksApi.Objective? { objectives.first { $0.id == objectiveId } ?? objectives.first }
    private var results: [TasksApi.KeyResultSummary] {
        (catalog?.keyResults ?? []).filter { $0.objectiveId == objective?.id && (showArchived || !$0.archived) }
    }
    private var shownResultId: String {
        results.contains { $0.id == resultId } ? resultId : (results.first?.id ?? "")
    }
    private var twoColumns: Bool { pageWidth >= 860 }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                header
                if !error.isEmpty {
                    HStack(spacing: 8) {
                        Text(error).font(.system(size: 13)).foregroundStyle(Palette.danger)
                        Button("Refresh") { Task { await load() } }.buttonStyle(.kitLink)
                    }
                }
                if !objectives.isEmpty {
                    KitTabs(selection: Binding(get: { objective?.id ?? "" }, set: { value in
                        objectiveId = value
                        resultId = (catalog?.keyResults ?? []).first { $0.objectiveId == value && (showArchived || !$0.archived) }?.id ?? ""
                    }), options: objectives.map { ($0.id, $0.archived ? "\($0.title) · Archived" : $0.title, nil) })
                }
                if !results.isEmpty { resultCards }
                if objectives.isEmpty || results.isEmpty { empty }
                if let result, result.id == shownResultId { detail(result) }
            }
            .pageColumn(1080)
        }
        .background(Palette.surface)
        .task(id: year) { await load() }
        .task(id: shownResultId) { await readResult(shownResultId) }
        .task { if planning.plan.weekStart.isEmpty { await planning.load() } }
    }

    // MARK: Header

    // ui: goals/year
    private var header: some View {
        HStack(alignment: .center, spacing: 12) {
            Text("Goals").font(Theme.titleFont).tracking(-0.65).foregroundStyle(Palette.fg).lineLimit(1)
            HStack(spacing: 0) {
                Button { year -= 1 } label: { Image(systemName: "chevron.left") }
                    .buttonStyle(.kitIcon(size: 28))
                    .help("Previous year")
                    .accessibilityLabel("Previous year")
                Text(String(year)).font(.system(size: 14, weight: .semibold)).monospacedDigit().padding(.horizontal, 6)
                Button { year += 1 } label: { Image(systemName: "chevron.right") }
                    .buttonStyle(.kitIcon(size: 28))
                    .help("Next year")
                    .accessibilityLabel("Next year")
            }
            .padding(2)
            .background(RoundedRectangle(cornerRadius: 9).fill(Palette.surface2))
            Spacer(minLength: 8)
            HStack(spacing: 4) {
                Button { openMore() } label: { Image(systemName: "ellipsis") }
                    .buttonStyle(.kitIcon(on: Overlays.shared.isShowing("goals-more")))
                    .kitAnchor(moreAnchor)
                    .opensSurface("goals.menu", openMore)
                    .help("Manage goals")
                    .accessibilityLabel("Manage goals")
                Button { Task { await load(); await readResult(shownResultId) } } label: { Image(systemName: "arrow.clockwise") }
                    .buttonStyle(.kitIcon())
                    .help("Refresh Goals")
                    .accessibilityLabel("Refresh Goals")
            }
            .fixedSize()
        }
    }

    private func openMore() {
        let overlays = Overlays.shared
        let objective = objective
        let year = year
        let result = result
        let anchor = overlays.rect(of: moreAnchor.view)
        // surface: goals.menu
        overlays.show("goals-more", at: anchor) {
            // As the web's menu: Show archived goals without a mark.
            KitMenuPanel(width: 256) {
                KitMenuRow(title: "Add objective", icon: "plus") {
                    edit(GoalEditorRequest(kind: .objective, year: year))
                }
                if let objective {
                    KitMenuRow(title: "Edit objective", icon: "pencil") {
                        edit(GoalEditorRequest(kind: .objective, year: year, objective: objective))
                    }
                    KitMenuRow(title: "Add key result", icon: "plus") {
                        edit(GoalEditorRequest(kind: .keyResult, year: year, objective: objective))
                    }
                }
                if let result {
                    KitMenuRow(title: "Edit key result", icon: "pencil") {
                        edit(GoalEditorRequest(kind: .keyResult, year: year, objective: objective, keyResult: result))
                    }
                }
                KitMenuDivider()
                KitMenuRow(title: showArchived ? "Hide archived goals" : "Show archived goals") {
                    overlays.close()
                    showArchived.toggle()
                }
            }
            .auditSurface("goals.menu")
        }
    }

    /// Opens a goal editor: in place of the menu that asked (`level`), or under `anchor`.
    /// Opens a goal editor over the window, as the web's dialog.
    private func edit(_ request: GoalEditorRequest) {
        let objectives = catalog?.objectives.filter { $0.year == year } ?? []
        // surface: goal.editor, goal.focus
        Overlays.shared.present("goal-editor") {
            GoalEditorPanel(request: request, objectives: objectives) {
                await load()
                await readResult(shownResultId)
            }
            .environment(app)
            .auditSurface(request.kind == .focus ? "goal.focus" : "goal.editor")
        }
    }

    // MARK: Key results

    private var resultCards: some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 240), spacing: 10, alignment: .top)], alignment: .leading, spacing: 10) {
            ForEach(results, id: \.id) { summary in
                let on = summary.id == shownResultId
                Button {
                    resultId = summary.id
                } label: {
                    HStack(spacing: 10) {
                        GoalRing(summary: summary)
                        Text(summary.title)
                            .font(.system(size: 13.5, weight: on ? .semibold : .regular))
                            .foregroundStyle(on ? Palette.accentFg : Palette.fg)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                        Spacer(minLength: 0)
                        if summary.archived { KitChip(title: "Archived", tone: .outline).fixedSize() }
                    }
                    .padding(.horizontal, 12)
                    .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 11, style: .continuous).fill(Palette.surface))
                    .overlay {
                        RoundedRectangle(cornerRadius: 11, style: .continuous)
                            .strokeBorder(on ? Palette.accent : Palette.line, lineWidth: on ? 1.5 : 1)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
    }

    private var empty: some View {
        VStack(spacing: 8) {
            Image(systemName: "target").font(.system(size: 28, weight: .light)).foregroundStyle(Palette.subtle)
            Text(objectives.isEmpty ? "No goals for this year" : "No key results yet")
                .font(.system(size: 15, weight: .semibold)).foregroundStyle(Palette.fg)
            Text(objectives.isEmpty ? "Add an annual objective, then the results you want to work toward."
                : "Add a result, routine or exploration under this objective.")
                .font(.system(size: 13)).foregroundStyle(Palette.muted).multilineTextAlignment(.center)
            Button(objective == nil ? "Add objective" : "Add key result") {
                edit(GoalEditorRequest(kind: objective == nil ? .objective : .keyResult, year: year, objective: objective))
            }
            .buttonStyle(.kit(.primary, small: true))
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }

    // MARK: Detail

    @ViewBuilder
    private func detail(_ result: TasksApi.KeyResult) -> some View {
        focusBand(result)
        let columns = twoColumns ? AnyLayout(HStackLayout(alignment: .top, spacing: 40))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: 30))
        columns {
            definition(result).frame(maxWidth: .infinity, alignment: .leading)
            support(result).frame(width: twoColumns ? 340 : nil, alignment: .leading)
                .frame(maxWidth: twoColumns ? nil : .infinity, alignment: .leading)
        }
        .padding(.top, 6)
    }

    private func focusBand(_ result: TasksApi.KeyResult) -> some View {
        HStack(spacing: 14) {
            Text(GoalMonths.period(result.focusStartMonth, result.focusEndMonth))
                .font(.system(size: 12.5, weight: .medium)).foregroundStyle(Palette.accentFg).lineLimit(1).fixedSize()
            Text(result.focusText.isEmpty ? "No focus set for now" : result.focusText)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(result.focusText.isEmpty ? Palette.muted : Palette.fg)
                .lineLimit(2)
            Spacer(minLength: 8)
            Button {
                edit(GoalEditorRequest(kind: .focus, year: year, keyResult: result))
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "pencil").font(.system(size: 11))
                    Text(result.focusText.isEmpty ? "Set focus" : "Adjust focus")
                }
            }
            .buttonStyle(.kit(.secondary, small: true))
            .fixedSize()
            .opensSurface("goal.focus") { edit(GoalEditorRequest(kind: .focus, year: year, keyResult: result)) }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
        .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Palette.accentBg))
    }

    private func definition(_ result: TasksApi.KeyResult) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    Text("Key result · \(result.kind.capitalized)").font(.system(size: 12.5)).foregroundStyle(Palette.muted)
                    if result.archived || result.objectiveArchived { KitChip(title: "Archived", tone: .outline).fixedSize() }
                    if let url = URL(string: result.sourceUrl), !result.sourceUrl.isEmpty {
                        Button {
                            NSWorkspace.shared.open(url)
                        } label: {
                            HStack(spacing: 3) {
                                Image(systemName: "arrow.up.right.square").font(.system(size: 10.5))
                                Text("Source")
                            }
                        }
                        .buttonStyle(.kitLink)
                    }
                }
                HStack(alignment: .top, spacing: 8) {
                    Text(result.title).font(.system(size: 22, weight: .bold)).foregroundStyle(Palette.fg)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    Button {
                        edit(GoalEditorRequest(kind: .keyResult, year: year, objective: objective, keyResult: result))
                    } label: {
                        Image(systemName: "square.and.pencil")
                    }
                    .buttonStyle(.kitIcon())
                    .opensSurface("goal.editor") {
                        edit(GoalEditorRequest(kind: .keyResult, year: year, objective: objective, keyResult: result))
                    }
                    .help("Edit key result")
                    .accessibilityLabel("Edit key result")
                }
            }
            if result.kind != "exploration", !result.floorText.isEmpty || !result.targetText.isEmpty {
                HStack(alignment: .top, spacing: 28) {
                    if !result.floorText.isEmpty { bound("Floor", result.floorText) }
                    if !result.targetText.isEmpty { bound("Ceiling", result.targetText) }
                }
            }
            // feature: goals.notes.markdown
            if !result.notes.isEmpty { MarkdownText(text: result.notes, size: 13.5) }
            Rectangle().fill(Palette.line).frame(height: 1)
            if result.kind == "outcome" {
                milestones(result)
                Rectangle().fill(Palette.line).frame(height: 1)
            }
            progressNotes(result)
        }
    }

    private func bound(_ title: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Palette.muted)
            Text(text).font(.system(size: 13.5)).foregroundStyle(Palette.fg).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: 320, alignment: .leading)
    }

    // feature: goals.milestones
    // ui: goals/milestones
    private func milestones(_ result: TasksApi.KeyResult) -> some View {
        let confirmed = result.milestones.filter(\.completed).count
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                Text("Result progress").font(Theme.sectionFont).foregroundStyle(Palette.fg)
                Text("\(confirmed) of \(result.milestones.count) \(result.milestones.count == 1 ? "milestone" : "milestones")")
                    .font(.system(size: 12.5)).foregroundStyle(Palette.muted).lineLimit(1)
                if !result.milestones.isEmpty {
                    KitProgressBar(value: Double(confirmed) / Double(result.milestones.count)).frame(width: 110)
                }
            }
            .padding(.bottom, 6)
            if result.milestones.isEmpty {
                Text("No milestones yet. Add them when you edit the key result.")
                    .font(.system(size: 13)).foregroundStyle(Palette.muted).padding(.vertical, 6)
            }
            ForEach(result.milestones, id: \.id) { milestone in
                HStack(spacing: 10) {
                    KitCheckbox(isOn: Binding(get: { milestone.completed }, set: { value in
                        Task {
                            var updated = result
                            updated.milestones = result.milestones.map { item in
                                var item = item
                                if item.id == milestone.id { item.completed = value }
                                return item
                            }
                            await saveResult(result, values: updated, paths: ["milestones"])
                        }
                    }), label: milestone.title)
                    .disabled(saving)
                    .accessibilityLabel("\(milestone.completed ? "Reopen" : "Confirm") milestone \(milestone.title)")
                    Spacer(minLength: 8)
                    if milestone.completed, let time = milestone.completeTime {
                        Text(time.formatted(.dateTime.month(.abbreviated).day()))
                            .font(.system(size: 12)).foregroundStyle(Palette.subtle)
                    }
                }
                .padding(.vertical, 8)
                .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
            }
            Text("Confirm milestones from actual results.").font(.system(size: 12)).foregroundStyle(Palette.subtle).padding(.top, 8)
        }
    }

    // feature: goals.progress
    // ui: goals/notes
    private func progressNotes(_ result: TasksApi.KeyResult) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Recent progress").font(Theme.sectionFont).foregroundStyle(Palette.fg)
                Spacer(minLength: 8)
                if !composing {
                    Button {
                        editing = nil
                        note = ""
                        evidence = ""
                        composing = true
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "plus").font(.system(size: 10.5, weight: .semibold))
                            Text("Record progress")
                        }
                    }
                    .buttonStyle(.kit(.primary, small: true))
                    .fixedSize()
                }
            }
            if composing { composer(result) }
            if progress.isEmpty, !composing {
                Text("No progress recorded yet. Add a note when you have something to report.")
                    .font(.system(size: 13)).foregroundStyle(Palette.muted)
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(progress, id: \.name) { entry in ProgressEntryRow(entry: entry, edit: {
                    editing = entry
                    note = entry.note
                    evidence = entry.evidenceUrl
                    composing = true
                }, delete: { confirmDelete(entry) })
                }
            }
            .opensSurface("confirm.delete-progress") { if let entry = progress.first { confirmDelete(entry) } }
            Text("Task completion is recorded separately. Confirm results here.")
                .font(.system(size: 12)).foregroundStyle(Palette.subtle)
        }
    }

    private func confirmDelete(_ entry: TasksApi.GoalProgress) {
        // surface: confirm.delete-progress
        Overlays.shared.confirm("Delete progress note?", message: "This removes the note and its evidence link.",
                                action: "Delete note") {
            Task { await deleteProgress(entry) }
        }
    }

    private func composer(_ result: TasksApi.KeyResult) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            KitTextField(prompt: "What happened? Markdown works here.", text: $note, axis: .vertical, lines: 3...8, autofocus: true)
            KitTextField(prompt: "Evidence link (optional)", text: $evidence, icon: "link")
            HStack(spacing: 6) {
                Spacer()
                Button("Cancel") {
                    composing = false
                    editing = nil
                    note = ""
                    evidence = ""
                }
                .buttonStyle(.kit(.quiet, small: true))
                Button(saving ? "Saving…" : (editing == nil ? "Add note" : "Save note")) { Task { await saveProgress(result) } }
                    .buttonStyle(.kit(.primary, small: true))
                    .disabled(saving || note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(12)
        .kitCard()
    }

    /// This week's bet for the result, then the tasks supporting it (GoalSupport).
    private func support(_ result: TasksApi.KeyResult) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            if let bet = planning.plan.weeklyBets.first(where: { $0.keyResultId == result.id && $0.weekStart == planning.plan.weekStart }),
               !bet.text.isEmpty
            {
                VStack(alignment: .leading, spacing: 4) {
                    Text("This week's bet").font(.system(size: 12.5)).foregroundStyle(Palette.muted)
                    HStack(alignment: .firstTextBaseline) {
                        Text(bet.text).font(.system(size: 14, weight: .semibold)).foregroundStyle(Palette.fg).lineLimit(2)
                        Spacer(minLength: 8)
                        Button("Open Plan") { app.route = Route(page: .plan) }.buttonStyle(.kitLink).fixedSize()
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(Palette.surface2))
            }
            GoalSupport(result: result)
        }
    }

    // MARK: Data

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
        if result?.id != id {
            composing = false
            editing = nil
        }
        do {
            result = try await app.api.getKeyResult(.with { $0.name = "keyResults/\(id)" })
            progress = try await app.api.listGoalProgress(.with { $0.keyResultId = id; $0.pageSize = 50 }).goalProgress
        } catch {
            self.error = describeError(error)
        }
    }

    private func saveResult(_ result: TasksApi.KeyResult, values: TasksApi.KeyResult, paths: [String]) async {
        saving = true
        defer { saving = false }
        do {
            var body = values
            body.name = result.name
            self.result = try await app.api.updateKeyResult(.with {
                $0.keyResult = body; $0.updateMask = paths; $0.etag = result.etag; $0.requestId = TasksConnection.requestId()
            })
            await load()
        } catch {
            self.error = describeError(error)
        }
    }

    /// Adds a note, or saves the one being edited (note and evidence only, as the web's GoalProgress does).
    // feature: goals.progress.edit
    private func saveProgress(_ result: TasksApi.KeyResult) async {
        let text = note.trimmingCharacters(in: .whitespacesAndNewlines)
        let link = evidence.trimmingCharacters(in: .whitespaces)
        saving = true
        defer { saving = false }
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
            composing = false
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

/// One progress note on the timeline: a dot, its date, the note as Markdown and its evidence link; edit and delete
/// show while the mouse is over it.
private struct ProgressEntryRow: View {
    let entry: TasksApi.GoalProgress
    let edit: () -> Void
    let delete: () -> Void
    @State private var hover = false

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Circle().fill(Palette.accent).frame(width: 7, height: 7)
                .overlay(Circle().stroke(Palette.accentBg, lineWidth: 3))
                .padding(.top, 5)
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    if let time = entry.createTime {
                        Text(time.formatted(.dateTime.month(.abbreviated).day().year()))
                            .font(.system(size: 12)).foregroundStyle(Palette.muted)
                    }
                    Spacer(minLength: 6)
                    HStack(spacing: 0) {
                        Button(action: edit) { Image(systemName: "pencil") }
                            .buttonStyle(.kitIcon(size: 24))
                            .help("Edit note")
                            .accessibilityLabel("Edit note")
                        Button(action: delete) { Image(systemName: "trash") }
                            .buttonStyle(.kitIcon(size: 24))
                            .help("Delete note")
                            .accessibilityLabel("Delete note")
                    }
                    .opacity(hover ? 1 : 0)
                }
                .frame(height: 22)
                MarkdownText(text: entry.note, size: 13.5)
                if let url = URL(string: entry.evidenceUrl), !entry.evidenceUrl.isEmpty {
                    Button {
                        NSWorkspace.shared.open(url)
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "link").font(.system(size: 10.5))
                            Text("View evidence")
                        }
                    }
                    .buttonStyle(.kitLink)
                }
            }
        }
        .padding(.vertical, 8)
        .contentShape(Rectangle())
        // hit-area: no fill; the hover only shows the note's Edit and Delete
        .onHover { hover = $0 }
    }
}

// ui: goals/results
/// A key result's small ring: the share of confirmed milestones for an outcome, or its kind's symbol.
private struct GoalRing: View {
    let summary: TasksApi.KeyResultSummary

    var body: some View {
        let outcome = summary.kind == "outcome" && summary.milestoneCount > 0
        let fraction = outcome ? Double(summary.completedMilestoneCount) / Double(summary.milestoneCount) : 0
        ZStack {
            Circle().stroke(Palette.track, lineWidth: 2.5)
            if outcome {
                Circle().trim(from: 0, to: fraction)
                    .stroke(Palette.accent, style: StrokeStyle(lineWidth: 2.5, lineCap: .round))
                    .rotationEffect(.degrees(-90))
                Text("\(Int((fraction * 100).rounded()))")
                    .font(.system(size: 9.5, weight: .bold)).monospacedDigit().foregroundStyle(Palette.fg)
            } else {
                Image(systemName: summary.kind == "routine" ? "repeat" : (summary.kind == "exploration" ? "sparkle" : "flag"))
                    .font(.system(size: 10, weight: .semibold)).foregroundStyle(Palette.muted)
            }
        }
        .frame(width: 30, height: 30)
    }
}

/// Focus months ("2026-10") as words.
enum GoalMonths {
    static func name(_ month: String, year: Bool = false) -> String {
        let parts = month.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 2, let date = Calendar(identifier: .gregorian).date(from: DateComponents(year: parts[0], month: parts[1], day: 1))
        else { return month }
        return date.formatted(year ? .dateTime.month(.abbreviated).year() : .dateTime.month(.abbreviated))
    }

    /// A focus period's month choices (the web's monthOptions): Not set, then the year's months from `from` on, by
    /// their full names.
    static func options(year: Int, from: String) -> [KitOption<String>] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = Locale(identifier: "en_US")
        let names = calendar.standaloneMonthSymbols
        let months = names.enumerated().map { index, name in KitOption(value: String(format: "%04d-%02d", year, index + 1), title: name) }
        return [KitOption(value: "", title: "Not set")] + months.filter { from.isEmpty || $0.value >= from }
    }

    /// "Oct – Dec focus", "Oct focus", or "Current focus".
    static func period(_ start: String, _ end: String) -> String {
        switch (start.isEmpty, end.isEmpty) {
        case (true, true): return "Current focus"
        case (false, true): return "From \(name(start)) focus"
        case (true, false): return "Until \(name(end)) focus"
        default: return start == end ? "\(name(start)) focus" : "\(name(start)) – \(name(end)) focus"
        }
    }
}
