import AppKit
import SwiftUI
import TasksKit

// feature: goals.view
/// Goals (GoalsPage, laid out as the web's): a year's objectives as tabs, their key results as cards, and the chosen
/// result with its focus period, then its definition, milestones and progress notes beside this week's bets and the
/// tasks that support it. Task completion never writes goal progress. Every text is a shared role (fixture ui.json
/// `type`); editors open over the window as the web's dialogs.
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
    @State private var saving = false
    @State private var plan = TasksApi.Plan()
    @State private var moreAnchor = KitAnchorBox()

    private var objectives: [TasksApi.Objective] { (catalog?.objectives ?? []).filter { showArchived || !$0.archived } }
    private var objective: TasksApi.Objective? { objectives.first { $0.id == objectiveId } ?? objectives.first }
    private var results: [TasksApi.KeyResultSummary] {
        (catalog?.keyResults ?? []).filter { $0.objectiveId == objective?.id && (showArchived || !$0.archived) }
    }
    private var shownResultId: String {
        results.contains { $0.id == resultId } ? resultId : (results.first?.id ?? "")
    }
    /// Definition and support side by side, 1.3 to 1 (the web's from an 850 px window).
    private var twoColumns: Bool { pageWidth >= 640 }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                header.padding(.bottom, 23)
                if !error.isEmpty {
                    HStack(spacing: 8) {
                        Text(error).font(.type(.pageNote)).foregroundStyle(Palette.danger)
                        Button("Retry") { Task { await load() } }.buttonStyle(.pageLink).font(.type(.pageCaption))
                    }
                    .pageError(bottom: 12)
                }
                if !objectives.isEmpty {
                    PageTabs(selection: Binding(get: { objective?.id ?? "" }, set: { value in
                        objectiveId = value
                        resultId = (catalog?.keyResults ?? []).first { $0.objectiveId == value && (showArchived || !$0.archived) }?.id ?? ""
                    }), options: objectives.map { ($0.id, $0.archived ? "\($0.title) · Archived" : $0.title) }, spacing: 29, top: 6, bottom: 11)
                }
                if !results.isEmpty { resultCards.padding(.vertical, 16) }
                if objectives.isEmpty || results.isEmpty { empty }
                if let result, result.id == shownResultId { detail(result) }
            }
            .pageColumn(1160)
        }
        .background(Palette.surface)
        .task(id: "\(year)/\(app.returnRevision)") { await load() }
        .task(id: "\(shownResultId)/\(app.returnRevision)") { await readResult(shownResultId) }
        .task(id: app.returnRevision) { await readPlan() }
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
                Text(String(year)).font(.type(.pageLabel, weight: .semibold)).monospacedDigit().padding(.horizontal, 6)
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
                Button { Task { await load(); await readResult(shownResultId); await readPlan() } } label: { Image(systemName: "arrow.clockwise") }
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
                            .font(.type(.pageLabel, weight: on ? .semibold : .regular))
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
                .font(.type(.pageText, weight: .semibold)).foregroundStyle(Palette.fg)
            Text(objectives.isEmpty ? "Add an annual objective, then the results you want to work toward."
                : "Add a result, routine or exploration under this objective.")
                .font(.type(.pageNote)).foregroundStyle(Palette.muted).multilineTextAlignment(.center)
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
        focusBand(result).padding(.bottom, 25)
        if twoColumns {
            RatioColumns(gap: 26, weights: (1.3, 1)) {
                definition(result)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    .padding(.trailing, 24)
                    .overlay(alignment: .trailing) { Rectangle().fill(Palette.line).frame(width: 1) }
                support(result).frame(maxWidth: .infinity, alignment: .topLeading)
            }
        } else {
            VStack(alignment: .leading, spacing: 30) {
                definition(result).frame(maxWidth: .infinity, alignment: .leading)
                support(result)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 24)
                    .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
            }
        }
    }

    /// The result's focus period and line, tinted while it has one, with Set or Adjust focus.
    private func focusBand(_ result: TasksApi.KeyResult) -> some View {
        HStack(spacing: 20) {
            Text(GoalMonths.period(result.focusStartMonth, result.focusEndMonth))
                .font(.type(.pageLabel)).foregroundStyle(Palette.fg).lineLimit(1).fixedSize()
                .padding(.trailing, 20)
                .overlay(alignment: .trailing) { Rectangle().fill(Palette.border).frame(width: 1) }
            Text(result.focusText.isEmpty ? "No focus period set" : result.focusText)
                .font(.type(.pageEmphasis, weight: .bold))
                .foregroundStyle(Palette.fg)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button {
                edit(GoalEditorRequest(kind: .focus, year: year, keyResult: result))
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "pencil").font(.system(size: 12))
                    Text(result.focusText.isEmpty ? "Set focus" : "Adjust focus")
                }
            }
            .buttonStyle(.kit(.secondary, small: true))
            .fixedSize()
            .opensSurface("goal.focus") { edit(GoalEditorRequest(kind: .focus, year: year, keyResult: result)) }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
        .frame(minHeight: 72)
        .background(RoundedRectangle(cornerRadius: 5).fill(result.focusText.isEmpty ? Palette.surface2 : Palette.accentBg))
    }

    /// The objective above the result's title, Edit key result beside it, its floor and ceiling, notes, milestones and
    /// progress notes (web GoalDefinition).
    private func definition(_ result: TasksApi.KeyResult) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Text(objective?.title ?? "").font(.type(.pageLabel)).foregroundStyle(Palette.muted)
                if result.archived || result.objectiveArchived { KitChip(title: "Archived", tone: .outline).fixedSize() }
                if let url = URL(string: result.sourceUrl), !result.sourceUrl.isEmpty {
                    GoalLink(title: "Source") { NSWorkspace.shared.open(url) }
                }
            }
            .padding(.top, 3)
            .padding(.bottom, 9)
            HStack(alignment: .top, spacing: 8) {
                Text(result.title).font(.type(.goalTitle, weight: .bold)).tracking(-0.3).foregroundStyle(Palette.fg)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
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
            if result.kind != "exploration", !result.floorText.isEmpty || !result.targetText.isEmpty {
                HStack(alignment: .top, spacing: 0) {
                    if !result.floorText.isEmpty {
                        bound("Floor", result.floorText).padding(.trailing, result.targetText.isEmpty ? 0 : 22)
                    }
                    if !result.targetText.isEmpty {
                        bound("Ceiling", result.targetText)
                            .padding(.leading, result.floorText.isEmpty ? 0 : 22)
                            .overlay(alignment: .leading) {
                                if !result.floorText.isEmpty { Rectangle().fill(Palette.line).frame(width: 1) }
                            }
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 25)
            }
            // feature: goals.notes.markdown
            if !result.notes.isEmpty {
                MarkdownText(text: result.notes, size: TypeRole.pageText.size).padding(.top, 22)
            }
            Group {
                if result.kind == "outcome" {
                    milestones(result)
                } else {
                    VStack(alignment: .leading, spacing: 0) {
                        GoalHeading(title: result.kind == "routine" ? "Routine" : "Exploration")
                        Text(result.kind == "routine" ? "Record how this routine is going and what needs adjustment."
                            : "Keep notes on what you tried, learned and want to explore next.")
                            .font(.type(.pageNote)).foregroundStyle(Palette.muted)
                    }
                }
            }
            .goalSection()
            progressNotes(result).goalSection()
        }
    }

    private func bound(_ title: String, _ text: String) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(title).font(.type(.pageText, weight: .semibold)).foregroundStyle(Palette.fg)
            Text(text).font(.type(.pageText)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    // feature: goals.milestones
    // ui: goals/milestones
    /// Result progress: the milestones confirmed so far, each confirmed or reopened from its mark, the day it was
    /// confirmed, and the result's own Result confirmed complete.
    private func milestones(_ result: TasksApi.KeyResult) -> some View {
        let confirmed = result.milestones.filter(\.completed).count
        return VStack(alignment: .leading, spacing: 0) {
            GoalHeading(title: "Result progress") {
                Text("\(confirmed) \(confirmed == 1 ? "milestone" : "milestones") confirmed")
                    .font(.type(.pageNote)).foregroundStyle(Palette.muted).lineLimit(1)
            }
            Text("Confirm milestones from actual results.").font(.type(.pageNote)).foregroundStyle(Palette.muted)
            if result.milestones.isEmpty {
                Text("No milestones defined.").font(.type(.pageNote)).foregroundStyle(Palette.muted).padding(.top, 14)
            } else {
                VStack(spacing: 0) {
                    ForEach(result.milestones, id: \.id) { milestone in
                        HStack(spacing: 13) {
                            Button {
                                Task {
                                    var updated = result
                                    updated.milestones = result.milestones.map { item in
                                        var item = item
                                        if item.id == milestone.id { item.completed.toggle() }
                                        return item
                                    }
                                    await saveResult(result, values: updated, paths: ["milestones"])
                                }
                            } label: {
                                GoalMark(done: milestone.completed)
                            }
                            .buttonStyle(.kitBare)
                            .disabled(saving)
                            .accessibilityLabel("\(milestone.completed ? "Reopen" : "Confirm") milestone \(milestone.title)")
                            Text(milestone.title).font(.type(.pageText)).foregroundStyle(Palette.fg)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Text(milestone.completeTime.map(day) ?? "—").font(.type(.pageNote)).foregroundStyle(Palette.muted)
                        }
                        .frame(minHeight: 48)
                        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1) }
                    }
                }
                .padding(.vertical, 12)
            }
            KitCheckbox(isOn: Binding(get: { result.completed }, set: { value in
                Task {
                    var updated = result
                    updated.completed = value
                    await saveResult(result, values: updated, paths: ["completed"])
                }
            }), label: "Result confirmed complete", fontSize: TypeRole.pageCaption.size)
            .disabled(saving)
            .padding(.top, 12)
        }
    }

    /// A moment as the day it fell on in the goals' zone: "Today", "Dec 8" or "Dec 8, 2025" (web goalDate).
    private func day(_ time: Date) -> String {
        let zone = catalog?.timeZone.isEmpty == false ? catalog?.timeZone ?? app.timeZone : app.timeZone
        return TaskDates.label(TaskDates.today(zone, now: time), today: TaskDates.today(zone))
    }

    // feature: goals.progress
    // ui: goals/notes
    /// Recent progress (GoalProgress): the notes, each with its day, Edit and Delete, then Record progress, which opens
    /// the progress dialog as the web's does.
    private func progressNotes(_ result: TasksApi.KeyResult) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            GoalHeading(title: "Recent progress")
            if progress.isEmpty {
                Text("No progress recorded yet. Add a note when you have something to report.")
                    .font(.type(.pageNote)).foregroundStyle(Palette.muted)
            }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(progress.enumerated()), id: \.element.name) { index, entry in
                    ProgressEntryRow(entry: entry, date: entry.createTime.map(day) ?? "",
                                     edit: { recordProgress(result, entry: entry) }, delete: { confirmDelete(entry) })
                        .padding(.top, index == 0 ? 0 : 12)
                        .overlay(alignment: .top) { if index > 0 { Rectangle().fill(Palette.line).frame(height: 1) } }
                        .padding(.top, index == 0 ? 0 : 14)
                }
            }
            .padding(.top, progress.isEmpty ? 0 : 12)
            .opensSurface("confirm.delete-progress") { if let entry = progress.first { confirmDelete(entry) } }
            Button("Record progress") { recordProgress(result, entry: nil) }
                .buttonStyle(.kit(.primary))
                .fixedSize()
                .padding(.top, 18)
                .opensSurface("progress.editor") { recordProgress(result, entry: nil) }
            Text("Task completion is recorded separately. Confirm results here.")
                .font(.type(.pageCaption)).foregroundStyle(Palette.muted).lineSpacing(3).padding(.top, 17)
        }
    }

    private func confirmDelete(_ entry: TasksApi.GoalProgress) {
        // surface: confirm.delete-progress
        Overlays.shared.confirm("Delete progress note?", message: "This removes the note and its evidence link.",
                                action: "Delete note") {
            Task { await deleteProgress(entry) }
        }
    }

    /// The progress dialog over the window (the web's ProgressEditor): a new note, or `entry` to change.
    // feature: goals.progress.edit
    private func recordProgress(_ result: TasksApi.KeyResult, entry: TasksApi.GoalProgress?) {
        // surface: progress.editor
        Overlays.shared.present("progress-editor") {
            ProgressEditorPanel(keyResultId: result.id, entry: entry) { saved in
                if let index = progress.firstIndex(where: { $0.name == saved.name }) {
                    progress[index] = saved
                } else {
                    progress.insert(saved, at: 0)
                }
            }
            .environment(app)
            .auditSurface("progress.editor", title: entry == nil ? "Record progress" : "Edit progress")
        }
    }

    /// This week's bets for the result, then the tasks supporting it (web GoalRelatedTasks).
    private func support(_ result: TasksApi.KeyResult) -> some View {
        VStack(alignment: .leading, spacing: 26) {
            GoalWeek(plan: plan, result: result)
            GoalSupport(result: result)
        }
    }

    // MARK: Data

    /// The weekly Bets need just the plan. The supporting tasks have their own bounded read.
    private func readPlan() async {
        do {
            let current = try await app.api.getPlan(.with { $0.name = "plan" })
            if !Task.isCancelled { plan = current }
        } catch {
            if !Task.isCancelled { self.error = describeError(error) }
        }
    }

    private func load() async {
        do {
            let current = try await app.api.getGoalCatalog(.with { $0.name = "goalCatalog"; $0.year = year })
            guard !Task.isCancelled else { return }
            catalog = current
            GoalStore.shared.catalog = year == Calendar.current.component(.year, from: Date()) ? catalog : GoalStore.shared.catalog
            error = ""
        } catch {
            if !Task.isCancelled { self.error = describeError(error) }
        }
    }

    private func readResult(_ id: String) async {
        guard !id.isEmpty else { result = nil; return }
        do {
            let current = try await app.api.getKeyResult(.with { $0.name = "keyResults/\(id)" })
            guard !Task.isCancelled, shownResultId == id else { return }
            result = current
            let notes = try await app.api.listGoalProgress(.with { $0.keyResultId = id; $0.pageSize = 50 }).goalProgress
            guard !Task.isCancelled, shownResultId == id else { return }
            progress = notes
        } catch {
            if !Task.isCancelled, shownResultId == id { self.error = describeError(error) }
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
        } catch let refusal as RpcStatusError where refusal.reason == "ETAG_MISMATCH" {
            await readAgain(result.id)
        } catch {
            self.error = describeError(error)
        }
    }

    private func deleteProgress(_ entry: TasksApi.GoalProgress) async {
        // The notes may have been read again since the card opened.
        let note = progress.first { $0.name == entry.name } ?? entry
        do {
            _ = try await app.api.deleteGoalProgress(.with { $0.name = note.name; $0.etag = note.etag; $0.requestId = TasksConnection.requestId() })
            progress.removeAll { $0.name == note.name }
            error = ""
        } catch let refusal as RpcStatusError where refusal.reason == "ETAG_MISMATCH" {
            await readAgain(note.keyResultId)
        } catch {
            self.error = describeError(error)
        }
    }

    /// After a refusal because the goal or note changed elsewhere: it is read again, so that the next change goes over
    /// what it is now. A failed read says so itself.
    private func readAgain(_ id: String) async {
        error = "This was changed on another device. It is up to date here now; try again."
        await readResult(id)
    }
}

/// One progress note: its day with Edit and Delete, the note as Markdown, and its evidence link (web ProgressEntry).
private struct ProgressEntryRow: View {
    let entry: TasksApi.GoalProgress
    let date: String
    let edit: () -> Void
    let delete: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Text(date).font(.type(.pageLabel)).foregroundStyle(Palette.fg)
                Spacer(minLength: 6)
                HStack(spacing: 0) {
                    Button(action: edit) { Image(systemName: "pencil") }
                        .buttonStyle(.kitIcon(size: 25))
                        .help("Edit progress")
                        .accessibilityLabel("Edit progress from \(date)")
                    Button(action: delete) { Image(systemName: "trash") }
                        .buttonStyle(.kitIcon(size: 25))
                        .help("Delete progress")
                        .accessibilityLabel("Delete progress from \(date)")
                }
            }
            .padding(.bottom, 4)
            MarkdownText(text: entry.note, size: TypeRole.pageText.size)
            if let url = URL(string: entry.evidenceUrl), !entry.evidenceUrl.isEmpty {
                GoalLink(title: "View evidence") { NSWorkspace.shared.open(url) }.padding(.top, 7)
            }
        }
    }
}

/// A link out of the page (a result's Source, a note's evidence): the accent, an out-arrow, the note's size.
struct GoalLink: View {
    let title: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: "arrow.up.right.square").font(.system(size: 12))
                Text(title)
            }
            .font(.type(.pageNote))
            .foregroundStyle(Palette.accent)
            .contentShape(Rectangle())
        }
        .buttonStyle(.kitBare)
    }
}

/// A milestone's or supporting task's mark: an open ring, or the accent with a check.
struct GoalMark: View {
    let done: Bool
    var size: CGFloat = 21

    var body: some View {
        ZStack {
            if done {
                Circle().fill(Palette.accent)
                Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(Palette.onAccent)
            } else {
                Circle().strokeBorder(Palette.muted, lineWidth: 1.5)
            }
        }
        .frame(width: size, height: size)
        .contentShape(Circle())
    }
}

/// A section title of the Goals page (web .goal-section-heading h3), with what goes at its far end.
struct GoalHeading<Trailing: View>: View {
    let title: String
    @ViewBuilder var trailing: () -> Trailing

    var body: some View {
        HStack(spacing: 10) {
            Text(title).font(.type(.sectionTitle, weight: .semibold)).foregroundStyle(Palette.fg)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            trailing()
        }
        .padding(.bottom, 6)
    }
}

extension GoalHeading where Trailing == EmptyView {
    init(title: String) {
        self.init(title: title) { EmptyView() }
    }
}

extension View {
    /// A part of the definition under a hairline (web .goal-outcomes, .goal-progress).
    func goalSection() -> some View {
        padding(.top, 24)
            .overlay(alignment: .top) { Rectangle().fill(Palette.line).frame(height: 1) }
            .padding(.top, 22)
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
                    .font(.type(.ringValue, weight: .bold)).monospacedDigit().foregroundStyle(Palette.fg)
            } else {
                let icon = summary.kind == "routine" ? "repeat" : (summary.kind == "exploration" ? "sparkles" : "flag")
                Image(systemName: icon).font(.system(size: 10, weight: .semibold)).foregroundStyle(Palette.muted)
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
        let style = Date.FormatStyle(locale: TaskDates.english).month(.abbreviated)
        return date.formatted(year ? style.year() : style)
    }

    /// A focus period's month choices (the web's monthOptions): Not set, then the year's months from `from` on, by
    /// their full names.
    static func options(year: Int, from: String) -> [KitOption<String>] {
        var calendar = Calendar(identifier: .gregorian)
        calendar.locale = TaskDates.english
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
