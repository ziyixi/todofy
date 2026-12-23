import SwiftUI
import TasksKit

// ui: catalog/editor
/// Add or edit a project, section, label or saved filter (CatalogEditor) as the app's own centred panel, with Delete
/// behind a confirmation.
struct CatalogEditorPanel: View {
    @Environment(AppModel.self) private var model
    let request: CatalogEditorRequest
    @State private var draft: CatalogDraft
    @State private var busy = false
    @State private var error = ""
    @State private var requestId = TasksConnection.requestId()

    init(request: CatalogEditorRequest) {
        self.request = request
        _draft = State(initialValue: CatalogDraft(request))
    }

    private var editing: Bool {
        request.project != nil || request.section != nil || request.label != nil || request.filter != nil
    }

    private var noun: String {
        switch request.kind {
        case .project: return "project"
        case .section: return "section"
        case .label: return "label"
        case .filter: return "filter"
        }
    }

    /// The web's CatalogEditor: Name, Color, the project's parent and Archived (or the section's project, the filter's
    /// query), Add to favorites, then Delete, Cancel and Save under a hairline.
    var body: some View {
        KitDialogFrame(title: "\(editing ? "Edit" : "Add") \(noun)", close: { model.catalogEditor = nil }) {
            VStack(alignment: .leading, spacing: 16) {
                if !error.isEmpty { Text(error).font(.system(size: 12.5)).foregroundStyle(Palette.danger) }
                KitFormField(label: "Name") {
                    KitTextField(prompt: "", text: $draft.title, height: 38, autofocus: true) { submit() }
                }
                if request.kind != .section {
                    KitFormField(label: "Color") { ColorField(hex: $draft.color) }
                }
                if request.kind == .project { projectFields }
                if request.kind == .section {
                    KitFormField(label: "Project") {
                        KitSelect(selection: $draft.projectId, options: ArchivedProjects.active(model.catalog.projects).map {
                            KitOption(value: $0.id, title: $0.title, swatch: $0.color)
                        }, placeholder: "Choose a project", width: 300)
                    }
                }
                if request.kind == .filter {
                    KitFormField(label: "Query") {
                        KitTextField(prompt: "@waiting & !@blocked", text: $draft.query, axis: .vertical, lines: 2...4)
                    }
                    Text("Use labels (@), projects (#), priority, dates and &, |, !. Commas separate groups.\n\(ListRows.filterExamples)")
                        .font(.system(size: 11)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
                    let query = draft.query.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !query.isEmpty { FilterMatches(query: query) }
                }
                if request.kind != .section { KitCheckbox(isOn: $draft.favorite, label: "Add to favorites", fontSize: 12) }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 16)
            KitDialogFooter {
                if editing, !(request.project?.inbox ?? false) {
                    Button("Delete") { confirmDelete() }
                        .buttonStyle(.kit(.dangerQuiet, small: true))
                        .disabled(busy)
                        .opensSurface("confirm.delete-catalog", confirmDelete)
                }
                Spacer()
                Button("Cancel") { model.catalogEditor = nil }.buttonStyle(.kit(.secondary))
                Button(busy ? "Saving…" : "Save") { submit() }
                    .buttonStyle(.kit(.primary))
                    .disabled(!valid)
            }
        }
    }

    /// A project's parent (the one it has, or any other active project), and Archived once it exists.
    @ViewBuilder
    private var projectFields: some View {
        let active = Set(ArchivedProjects.active(model.catalog.projects).map(\.id))
        let parents = model.catalog.projects.filter { project in
            if project.id == draft.parentId { return true }
            return active.contains(project.id) && !project.inbox && project.id != request.project?.id
        }
        KitFormField(label: "Parent project") {
            KitSelect(selection: $draft.parentId, options: [KitOption(value: "", title: "No parent")]
                + parents.map { KitOption(value: $0.id, title: $0.title, swatch: $0.color) }, width: 300)
        }
        if editing { KitCheckbox(isOn: $draft.archived, label: "Archived", fontSize: 12) }
    }

    private var valid: Bool {
        !busy && !draft.title.trimmingCharacters(in: .whitespaces).isEmpty && !(request.kind == .section && draft.projectId.isEmpty)
    }

    private func confirmDelete() {
        // surface: confirm.delete-catalog
        Overlays.shared.confirm("Delete this \(noun)?", message: CatalogDraft.deleteConsequences[request.kind] ?? "",
                                action: "Delete \(noun)") {
            run { try await model.deleteCatalog(request) }
        }
    }

    private func submit() {
        guard valid else { return }
        run { try await model.saveCatalog(request, draft, requestId: requestId) }
    }

    private func run(_ work: @escaping () async throws -> Void) {
        busy = true
        error = ""
        Task {
            do {
                try await work()
                model.catalogEditor = nil
            } catch {
                self.error = describeError(error)
            }
            busy = false
        }
    }
}

// feature: catalog.filter-preview
// ui: catalog/editor.matches
/// How many open tasks the query has now, or what is wrong with it, a moment after the typing stops.
private struct FilterMatches: View {
    @Environment(AppModel.self) private var model
    let query: String
    @State private var answer = (query: "", text: "")

    var body: some View {
        Text(answer.query == query ? answer.text : "…")
            .font(.system(size: 11)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
            .task(id: query) {
                try? await Task.sleep(for: .seconds(0.4))
                guard !Task.isCancelled else { return }
                let text: String
                do {
                    let found = try await model.api.listTasks(.with { $0.view = "filter"; $0.query = query; $0.pageSize = 100 })
                    text = ListRows.filterMatches(found.tasks.count, more: !found.nextPageToken.isEmpty)
                } catch {
                    text = describeError(error)
                }
                guard !Task.isCancelled else { return }
                answer = (query: query, text: text)
            }
    }
}

/// The named colour select (ColorPicker): Todoist's palette as swatches, plus the item's own colour when it is not one
/// of them.
struct ColorField: View {
    @Binding var hex: String

    var body: some View {
        let current = hex.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        let known = TaskColors.all.contains { $0.hex == current }
        let options = (known ? [] : [KitOption(value: current, title: "Custom", swatch: current)])
            + TaskColors.all.map { KitOption(value: $0.hex, title: $0.name, swatch: $0.hex) }
        KitSelect(selection: Binding(get: { current }, set: { hex = "#\($0)" }), options: options, width: 240, height: 36)
    }
}

// feature: catalog.browse
/// Labels & filters (CatalogView): every label and saved filter, with add and edit.
struct CatalogPage: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                PageTitle(title: "Labels & filters")
                // ui: catalog/groups
                group("Filters", kind: .filter, items: model.catalog.filters.sorted { $0.sortOrder < $1.sortOrder }
                    .map { ($0.id, $0.title, $0.color, $0.query, Route(page: .filter, id: $0.id)) })
                group("Labels", kind: .label, items: model.catalog.labels.sorted { $0.sortOrder < $1.sortOrder }
                    .map { ($0.id, $0.title, $0.color, "", Route(page: .label, id: $0.id)) })
            }
            .pageColumn(Theme.listWidth)
        }
        .background(Palette.surface)
    }

    private func group(_ title: String, kind: CatalogKind,
                       items: [(id: String, title: String, color: String, detail: String, route: Route)]) -> some View
    {
        VStack(alignment: .leading, spacing: 0) {
            SectionHeading(title: title, count: items.count) {
                Button {
                    model.catalogEditor = CatalogEditorRequest(kind: kind)
                } label: {
                    Image(systemName: "plus")
                }
                .buttonStyle(.kitIcon(size: 26))
                .help("Add \(kind.rawValue)")
                .accessibilityLabel("Add \(kind.rawValue)")
            }
            if items.isEmpty {
                Text(kind == .label ? "No labels yet." : "No saved filters yet.")
                    .font(.system(size: 13)).foregroundStyle(Palette.muted).padding(.vertical, 10)
            }
            ForEach(items, id: \.id) { item in CatalogRow(kind: kind, item: item) }
        }
    }
}

/// One label or filter: its mark, name and query, the count, and a menu on hover or right-click.
private struct CatalogRow: View {
    @Environment(AppModel.self) private var model
    let kind: CatalogKind
    let item: (id: String, title: String, color: String, detail: String, route: Route)
    @State private var hover = false

    var body: some View {
        HStack(spacing: 10) {
            Button {
                model.route = item.route
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: kind == .label ? "tag" : "line.3.horizontal.decrease")
                        .font(.system(size: 12.5))
                        .foregroundStyle(Theme.color(hex: item.color))
                        .frame(width: 18)
                    Text(item.title).font(.system(size: 14)).foregroundStyle(Palette.fg).lineLimit(1)
                    if !item.detail.isEmpty {
                        Text(item.detail).font(.system(size: 12)).foregroundStyle(Palette.muted).lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    if let count = model.count(kind.rawValue, item.id), count > 0 {
                        Text("\(count)").font(.system(size: 12)).monospacedDigit().foregroundStyle(Palette.subtle)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.kitBare)
            Button {
                CatalogMenu.open(kind: kind, id: item.id)
            } label: {
                Image(systemName: "ellipsis")
            }
            .buttonStyle(.kitIcon(size: 26))
            .opacity(hover ? 1 : 0)
            .accessibilityLabel("More actions for \(item.title)")
        }
        .padding(.horizontal, 8)
        .frame(minHeight: 38)
        .background(RoundedRectangle(cornerRadius: 8).fill(hover ? Palette.hover : Color.clear))
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.line).frame(height: 1).padding(.horizontal, 8) }
        .contentShape(Rectangle())
        .onTapGesture { model.route = item.route }
        .onHover { hover = $0 }
        .onRightClick { CatalogMenu.open(kind: kind, id: item.id) }
    }
}
