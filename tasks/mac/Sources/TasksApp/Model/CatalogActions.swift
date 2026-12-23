import Foundation
import TasksKit

/// Projects, sections, labels and saved filters (CatalogEditor, CatalogMenu).
extension AppModel {
    func editCatalog(_ kind: CatalogKind, id: String, projectId: String = "") {
        var request = CatalogEditorRequest(kind: kind)
        request.projectId = projectId
        switch kind {
        case .project: request.project = catalog.projects.first { $0.id == id }
        case .section: request.section = catalog.sections.first { $0.id == id }
        case .label: request.label = catalog.labels.first { $0.id == id }
        case .filter: request.filter = catalog.filters.first { $0.id == id }
        }
        catalogEditor = request
    }

    func isFavorite(_ kind: CatalogKind, id: String) -> Bool {
        switch kind {
        case .project: return catalog.projects.first { $0.id == id }?.favorite ?? false
        case .label: return catalog.labels.first { $0.id == id }?.favorite ?? false
        case .filter: return catalog.filters.first { $0.id == id }?.favorite ?? false
        case .section: return false
        }
    }

    func toggleFavorite(_ kind: CatalogKind, id: String) async {
        await catalogWrite {
            switch kind {
            case .project:
                guard let item = self.catalog.projects.first(where: { $0.id == id }) else { return }
                _ = try await self.api.updateProject(.with {
                    $0.etag = item.etag
                    $0.requestId = TasksConnection.requestId()
                    $0.project = .with { $0.name = item.name; $0.favorite = !item.favorite }
                    $0.updateMask = ["favorite"]
                })
            case .label:
                guard let item = self.catalog.labels.first(where: { $0.id == id }) else { return }
                _ = try await self.api.updateLabel(.with {
                    $0.etag = item.etag
                    $0.requestId = TasksConnection.requestId()
                    $0.label = .with { $0.name = item.name; $0.favorite = !item.favorite }
                    $0.updateMask = ["favorite"]
                })
            case .filter:
                guard let item = self.catalog.filters.first(where: { $0.id == id }) else { return }
                _ = try await self.api.updateSavedFilter(.with {
                    $0.etag = item.etag
                    $0.requestId = TasksConnection.requestId()
                    $0.savedFilter = .with { $0.name = item.name; $0.favorite = !item.favorite }
                    $0.updateMask = ["favorite"]
                })
            case .section:
                return
            }
        }
    }

    /// Archives a project, or brings an archived one back; the notice says what went with it and offers Undo.
    func toggleArchived(projectId id: String) async {
        guard let item = catalog.projects.first(where: { $0.id == id }), !item.inbox else { return }
        let message = ArchivedProjects.notice(item, in: catalog.projects)
        do {
            let etag = try await writeArchived(item, etag: item.etag, archived: !item.archived)
            taskChanged()
            if route.page.isList { await refresh() }
            offerUndo(message) {
                _ = try await self.writeArchived(item, etag: etag, archived: item.archived)
            }
        } catch {
            notice = describeError(error)
        }
    }

    /// Answers the project's new etag, for Undo.
    private func writeArchived(_ item: Project, etag: String, archived: Bool) async throws -> String {
        try await api.updateProject(.with {
            $0.etag = etag
            $0.requestId = TasksConnection.requestId()
            $0.project = .with { $0.name = item.name; $0.archived = archived }
            $0.updateMask = ["archived"]
        }).etag
    }

    /// A project's or section's siblings in the order they show: the projects under its parent, or its project's sections.
    func siblings(_ kind: CatalogKind, of id: String) -> [SiblingOrder.Sibling] {
        if kind == .section {
            let project = catalog.sections.first { $0.id == id }?.projectId
            return catalog.sections.filter { $0.projectId == project && !$0.archived }.map { ($0.id, $0.sortOrder) }
        }
        let shown = ArchivedProjects.active(catalog.projects).filter { !$0.inbox }
        let ids = Set(shown.map(\.id))
        let parent = { (project: Project) in ids.contains(project.parentId) ? project.parentId : "" }
        guard let project = shown.first(where: { $0.id == id }) else { return [] }
        return shown.filter { parent($0) == parent(project) }.sorted { $0.sortOrder < $1.sortOrder }.map { ($0.id, $0.sortOrder) }
    }

    /// Which side of `target` a dragged item (`payload`, CatalogDrag) lands on to take its place: after it when it comes
    /// from above, before it from below; nil when it is not one of its siblings.
    func landsAfter(_ kind: CatalogKind, _ payload: String, at target: String) -> Bool? {
        guard let id = CatalogDrag.id(payload, kind: kind.rawValue), id != target else { return nil }
        let siblings = siblings(kind, of: target)
        guard let from = siblings.firstIndex(where: { $0.id == id }), let to = siblings.firstIndex(where: { $0.id == target })
        else { return nil }
        return from < to
    }

    /// The dragged item takes the place of its sibling `target`, in one write with Undo.
    // feature: catalog.reorder
    func placeCatalog(_ kind: CatalogKind, _ payload: String, at target: String) async {
        let siblings = siblings(kind, of: target)
        guard let after = landsAfter(kind, payload, at: target), let id = CatalogDrag.id(payload, kind: kind.rawValue),
              let before = siblings.first(where: { $0.id == id })?.order,
              let order = SiblingOrder.drop(siblings, moving: id, target: target, after: after) else { return }
        await catalogWrite {
            let etag = try await self.writeOrder(kind, id, etag: self.catalogEtag(kind, id), order: order)
            self.offerUndo(kind == .section ? "Section moved" : "Project moved") {
                _ = try await self.writeOrder(kind, id, etag: etag, order: before)
            }
        }
    }

    private func catalogEtag(_ kind: CatalogKind, _ id: String) -> String {
        kind == .section ? catalog.sections.first { $0.id == id }?.etag ?? "" : catalog.projects.first { $0.id == id }?.etag ?? ""
    }

    /// Writes one project's or section's place; answers its new etag, for Undo.
    private func writeOrder(_ kind: CatalogKind, _ id: String, etag: String, order: Double) async throws -> String {
        if kind == .section {
            return try await api.updateSection(.with {
                $0.etag = etag
                $0.requestId = TasksConnection.requestId()
                $0.section = .with { $0.name = "sections/\(id)"; $0.sortOrder = order }
                $0.updateMask = ["sort_order"]
            }).etag
        }
        return try await api.updateProject(.with {
            $0.etag = etag
            $0.requestId = TasksConnection.requestId()
            $0.project = .with { $0.name = "projects/\(id)"; $0.sortOrder = order }
            $0.updateMask = ["sort_order"]
        }).etag
    }

    /// A catalog write, then a fresh catalog (onCatalogSaved); failures show as the notice.
    func catalogWrite(_ write: @escaping () async throws -> Void) async {
        do {
            try await write()
            await loadCatalog()
        } catch {
            notice = describeError(error)
        }
    }
}

/// The edited values of a catalog item (CatalogEditor's form state).
struct CatalogDraft {
    var title = ""
    var color = "#808080"
    var favorite = false
    var archived = false
    var parentId = ""
    var projectId = ""
    var query = ""

    init(_ request: CatalogEditorRequest) {
        projectId = request.projectId
        if let item = request.project {
            title = item.title; color = item.color.isEmpty ? color : item.color; favorite = item.favorite
            archived = item.archived; parentId = item.parentId
        } else if let item = request.section {
            title = item.title; projectId = item.projectId
        } else if let item = request.label {
            title = item.title; color = item.color.isEmpty ? color : item.color; favorite = item.favorite
        } else if let item = request.filter {
            title = item.title; color = item.color.isEmpty ? color : item.color; favorite = item.favorite
            query = item.query
        }
    }

    static let deleteConsequences: [CatalogKind: String] = [
        .project: "Its tasks, sections and subprojects will also be deleted. Archive it to keep them.",
        .section: "All tasks in this section will also be deleted.",
        .label: "It will be removed from tasks; the tasks will stay.",
        .filter: "The saved view will be removed; tasks will stay.",
    ]
}

extension AppModel {
    // feature: catalog.edit
    func saveCatalog(_ request: CatalogEditorRequest, _ draft: CatalogDraft, requestId: String) async throws {
        let title = draft.title.trimmingCharacters(in: .whitespacesAndNewlines)
        switch request.kind {
        case .project:
            var project = request.project ?? Project()
            project.title = title; project.color = draft.color; project.favorite = draft.favorite
            project.archived = draft.archived; project.parentId = draft.parentId
            if let item = request.project {
                _ = try await api.updateProject(.with {
                    $0.etag = item.etag; $0.requestId = requestId; $0.project = project
                    $0.updateMask = ["title", "color", "favorite", "archived", "parent_id"]
                })
            } else {
                _ = try await api.createProject(.with { $0.requestId = requestId; $0.projectId = requestId; $0.project = project })
            }
        case .section:
            var section = request.section ?? TaskSection()
            section.title = title; section.projectId = draft.projectId
            if let item = request.section {
                _ = try await api.updateSection(.with {
                    $0.etag = item.etag; $0.requestId = requestId; $0.section = section; $0.updateMask = ["title", "project_id"]
                })
            } else {
                _ = try await api.createSection(.with { $0.requestId = requestId; $0.sectionId = requestId; $0.section = section })
            }
        case .label:
            var label = request.label ?? TaskLabel()
            label.title = title; label.color = draft.color; label.favorite = draft.favorite
            if let item = request.label {
                _ = try await api.updateLabel(.with {
                    $0.etag = item.etag; $0.requestId = requestId; $0.label = label; $0.updateMask = ["title", "color", "favorite"]
                })
            } else {
                _ = try await api.createLabel(.with { $0.requestId = requestId; $0.labelId = requestId; $0.label = label })
            }
        case .filter:
            var filter = request.filter ?? SavedFilter()
            filter.title = title; filter.query = draft.query; filter.favorite = draft.favorite; filter.color = draft.color
            if let item = request.filter {
                _ = try await api.updateSavedFilter(.with {
                    $0.etag = item.etag; $0.requestId = requestId; $0.savedFilter = filter
                    $0.updateMask = ["title", "query", "favorite", "color"]
                })
            } else {
                _ = try await api.createSavedFilter(.with {
                    $0.requestId = requestId; $0.savedFilterId = requestId; $0.savedFilter = filter
                })
            }
        }
        await loadCatalog()
        await refresh()
    }

    // feature: catalog.delete
    func deleteCatalog(_ request: CatalogEditorRequest) async throws {
        let requestId = TasksConnection.requestId()
        if let item = request.project {
            _ = try await api.deleteProject(.with { $0.name = item.name; $0.etag = item.etag; $0.requestId = requestId })
            if route.page == .project, route.id == item.id { route = .today }
        } else if let item = request.section {
            _ = try await api.deleteSection(.with { $0.name = item.name; $0.etag = item.etag; $0.requestId = requestId })
        } else if let item = request.label {
            _ = try await api.deleteLabel(.with { $0.name = item.name; $0.etag = item.etag; $0.requestId = requestId })
            if route.page == .label, route.id == item.id { route = .today }
        } else if let item = request.filter {
            _ = try await api.deleteSavedFilter(.with { $0.name = item.name; $0.etag = item.etag; $0.requestId = requestId })
            if route.page == .filter, route.id == item.id { route = .today }
        }
        await loadCatalog()
        await refresh()
    }
}
