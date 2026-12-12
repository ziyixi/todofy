import SwiftUI
import TasksKit

/// Add or edit a project, section, label or saved filter (CatalogEditor), with Delete behind a confirmation.
struct CatalogEditorSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let request: CatalogEditorRequest
    @State private var draft: CatalogDraft
    @State private var busy = false
    @State private var error = ""
    @State private var confirmDelete = false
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

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("\(editing ? "Edit" : "Add") \(noun)").font(.headline)
            if !error.isEmpty { Text(error).foregroundStyle(Palette.danger).font(.callout) }
            Form {
                TextField("Name", text: $draft.title)
                if request.kind == .project {
                    Picker("Parent project", selection: $draft.parentId) {
                        Text("No parent").tag("")
                        ForEach(model.catalog.projects.filter { !$0.inbox && !$0.archived && $0.id != request.project?.id }, id: \.id) {
                            Text($0.title).tag($0.id)
                        }
                    }
                    if editing { Toggle("Archived", isOn: $draft.archived) }
                }
                if request.kind == .section {
                    Picker("Project", selection: $draft.projectId) {
                        ForEach(model.catalog.projects.filter { !$0.archived }, id: \.id) { Text($0.title).tag($0.id) }
                    }
                }
                if request.kind != .section {
                    ColorField(hex: $draft.color)
                }
                if request.kind == .filter {
                    TextField("Query", text: $draft.query, prompt: Text("@waiting & !@blocked"), axis: .vertical)
                        .lineLimit(2...4)
                    Text("Use labels (@), projects (#), priority, dates and &, |, !. Commas separate groups.")
                        .font(.caption).foregroundStyle(Palette.muted)
                }
                if request.kind != .section { Toggle("Add to favorites", isOn: $draft.favorite) }
            }
            .formStyle(.grouped)
            if confirmDelete {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Delete this \(noun)? \(CatalogDraft.deleteConsequences[request.kind] ?? "")").font(.callout)
                    HStack {
                        Button("Cancel") { confirmDelete = false }
                        Button("Delete \(noun)", role: .destructive) { run { try await model.deleteCatalog(request) } }
                    }
                }
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 8).fill(Palette.dangerBg))
            }
            HStack {
                if editing, !(request.project?.inbox ?? false) {
                    Button("Delete", role: .destructive) { confirmDelete = true }.disabled(busy)
                }
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button(editing ? "Save" : "Add") {
                    run { try await model.saveCatalog(request, draft, requestId: requestId) }
                }
                .keyboardShortcut(.defaultAction)
                .disabled(busy || draft.title.trimmingCharacters(in: .whitespaces).isEmpty
                    || (request.kind == .section && draft.projectId.isEmpty))
            }
        }
        .padding(20)
        .frame(width: 440)
    }

    private func run(_ work: @escaping () async throws -> Void) {
        busy = true
        error = ""
        Task {
            do {
                try await work()
                dismiss()
            } catch {
                self.error = describeError(error)
            }
            busy = false
        }
    }
}

/// The named colour picker (ColorPicker): Todoist's palette, plus the item's own colour when it is not one of them.
struct ColorField: View {
    @Binding var hex: String

    var body: some View {
        let current = hex.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "#"))
        let known = TaskColors.all.contains { $0.hex == current }
        Picker("Color", selection: Binding(get: { current }, set: { hex = "#\($0)" })) {
            if !known { colorRow("Custom", current).tag(current) }
            ForEach(TaskColors.all, id: \.hex) { colorRow($0.name, $0.hex).tag($0.hex) }
        }
    }

    private func colorRow(_ name: String, _ value: String) -> some View {
        HStack {
            Image(systemName: "circle.fill").foregroundStyle(Theme.color(hex: value))
            Text(name)
        }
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
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(title).font(.headline)
                Spacer()
                Button {
                    model.catalogEditor = CatalogEditorRequest(kind: kind)
                } label: {
                    Image(systemName: "plus")
                }
                .buttonStyle(.kitIcon(size: 26))
                .help("Add \(kind.rawValue)")
            }
            Divider()
            if items.isEmpty { Text("None yet").foregroundStyle(Palette.muted).font(.callout) }
            ForEach(items, id: \.id) { item in
                HStack(spacing: 10) {
                    Image(systemName: kind == .label ? "tag" : "line.3.horizontal.decrease")
                        .foregroundStyle(Theme.color(hex: item.color))
                    Button(item.title) { model.route = item.route }.buttonStyle(.plain)
                    if !item.detail.isEmpty { Text(item.detail).foregroundStyle(Palette.muted).font(.caption).lineLimit(1) }
                    Spacer()
                    if let count = model.count(kind.rawValue, item.id), count > 0 {
                        Text("\(count)").foregroundStyle(Palette.muted).font(.caption).monospacedDigit()
                    }
                    Button {
                        CatalogMenu.open(kind: kind, id: item.id)
                    } label: {
                        Image(systemName: "ellipsis")
                    }
                    .buttonStyle(.kitIcon(size: 26))
                    .accessibilityLabel("More actions for \(item.title)")
                }
                .padding(.vertical, 4)
                .onRightClick { CatalogMenu.open(kind: kind, id: item.id) }
            }
        }
    }
}
