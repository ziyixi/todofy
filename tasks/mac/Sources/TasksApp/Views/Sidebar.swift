import SwiftUI
import TasksKit

/// The web's Sidebar: Search and Add task, the Tasks and Planning groups, Favorites, My projects (a tree, with
/// archived projects behind a toggle), Labels & filters and Completed tasks. Inbox, Today, projects and labels take
/// dropped tasks (TaskCategoryLink).
struct Sidebar: View {
    @Environment(AppModel.self) private var model
    @AppStorage("sidebar.collapsedProjects") private var collapsedRaw = ""
    @AppStorage("sidebar.projectsOpen") private var projectsOpen = true
    @State private var showArchived = false

    private var collapsed: Set<String> { Set(collapsedRaw.split(separator: ",").map(String.init)) }

    var body: some View {
        @Bindable var model = model
        List(selection: Binding(get: { model.route }, set: { if let route = $0 { model.route = route } })) {
            // feature: nav.search
            row(Route(page: .search), "Search", "magnifyingglass")
            Button {
                model.addTask()
            } label: {
                Label("Add task", systemImage: "plus.circle.fill").foregroundStyle(Palette.accent)
            }
            .buttonStyle(.plain)

            SwiftUI.Section("Tasks") {
                row(Route(page: .inbox), "Inbox", "tray", count: model.count("inbox"), drop: true)
                row(Route(page: .today), "Today", "calendar", count: model.count("today"), drop: true)
                row(Route(page: .upcoming), "Upcoming", "calendar.badge.clock")
                row(Route(page: .mail), "Mail", "envelope")
            }
            SwiftUI.Section("Planning") {
                row(Route(page: .goals), "Goals", "target")
                row(Route(page: .plan), "Plan", "square.grid.3x2")
                row(Route(page: .focus), "Focus", "timer")
                row(Route(page: .gtd), "GTD", "chart.xyaxis.line")
            }
            if !favorites.isEmpty {
                SwiftUI.Section("Favorites") {
                    ForEach(favorites, id: \.route) { item in
                        row(item.route, item.title, item.icon, count: model.count(item.route.page.rawValue, item.route.id),
                            color: item.color, drop: item.route.page != .filter)
                            .contextMenu { CatalogMenuItems(kind: item.kind, id: item.route.id) }
                    }
                }
            }
            SwiftUI.Section(isExpanded: $projectsOpen) {
                projectRows(parent: "", depth: 0)
            } header: {
                HStack {
                    Text(showArchived ? "Archived projects" : "My projects")
                    Spacer()
                    Button {
                        model.catalogEditor = CatalogEditorRequest(kind: .project)
                    } label: {
                        Image(systemName: "plus")
                    }
                    .buttonStyle(.plain)
                    .help("Add project")
                }
            }
            SwiftUI.Section {
                row(Route(page: .catalog), "Labels & filters", "square.grid.2x2")
                row(Route(page: .completed), "Completed tasks", "archivebox")
                Button {
                    showArchived.toggle()
                    projectsOpen = true
                } label: {
                    Label(showArchived ? "Hide archived projects" : "Archived projects", systemImage: "archivebox.circle")
                }
                .buttonStyle(.plain)
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .background(Palette.surface2)
    }

    private struct Favorite {
        var route: Route
        var title: String
        var icon: String
        var color: String
        var kind: CatalogKind
    }

    private var favorites: [Favorite] {
        let projects = model.catalog.projects.filter { $0.favorite && !$0.archived && !$0.inbox }
            .map { Favorite(route: Route(page: .project, id: $0.id), title: $0.title, icon: "number", color: $0.color, kind: .project) }
        let filters = model.catalog.filters.filter(\.favorite)
            .map { Favorite(route: Route(page: .filter, id: $0.id), title: $0.title, icon: "line.3.horizontal.decrease", color: $0.color, kind: .filter) }
        let labels = model.catalog.labels.filter(\.favorite)
            .map { Favorite(route: Route(page: .label, id: $0.id), title: $0.title, icon: "tag", color: $0.color, kind: .label) }
        return projects + filters + labels
    }

    private func projects(parent: String) -> [Project] {
        let shown = model.catalog.projects.filter { $0.archived == showArchived && !$0.inbox }
        if showArchived { return parent.isEmpty ? shown : [] }
        let ids = Set(shown.map(\.id))
        return shown.filter { $0.parentId == parent || (parent.isEmpty && !ids.contains($0.parentId)) }
            .sorted { $0.sortOrder < $1.sortOrder }
    }

    private func projectRows(parent: String, depth: Int) -> AnyView {
        AnyView(ForEach(projects(parent: parent), id: \.id) { project in
            let children = depth < 8 && !showArchived ? projects(parent: project.id) : []
            let open = !collapsed.contains(project.id)
            row(Route(page: .project, id: project.id), project.title, "number",
                count: model.count("project", project.id), color: project.color, drop: true,
                indent: depth, disclosure: children.isEmpty ? nil : open) {
                    var next = collapsed
                    if open { next.insert(project.id) } else { next.remove(project.id) }
                    collapsedRaw = next.sorted().joined(separator: ",")
                }
                .contextMenu { CatalogMenuItems(kind: .project, id: project.id) }
            if open, !children.isEmpty { projectRows(parent: project.id, depth: depth + 1) }
        })
    }

    @ViewBuilder
    private func row(_ route: Route, _ title: String, _ icon: String, count: Int? = nil, color: String = "",
                     drop: Bool = false, indent: Int = 0, disclosure: Bool? = nil,
                     toggle: @escaping () -> Void = {}) -> some View
    {
        let content = HStack(spacing: 6) {
            if indent > 0 { Spacer().frame(width: CGFloat(indent) * 14) }
            Label {
                Text(title).lineLimit(1)
            } icon: {
                Image(systemName: icon).foregroundStyle(color.isEmpty ? Palette.muted : Theme.color(hex: color))
            }
            Spacer(minLength: 4)
            if let count, count > 0 {
                Text("\(count)").font(.system(size: 11)).foregroundStyle(Palette.muted).monospacedDigit()
                    .help("\(count) open tasks")
            }
            if let disclosure {
                Button(action: toggle) {
                    Image(systemName: disclosure ? "chevron.down" : "chevron.right").font(.system(size: 9, weight: .semibold))
                }
                .buttonStyle(.plain)
                .foregroundStyle(Palette.muted)
                .accessibilityLabel("\(disclosure ? "Collapse" : "Expand") \(title)")
            }
        }
        .tag(route)
        if drop {
            // feature: task.drag.sidebar
            content.dropDestination(for: String.self) { ids, _ in
                guard !ids.isEmpty else { return false }
                Task { for id in ids { await model.dropOnCategory(id, route: route) } }
                return true
            }
        } else {
            content
        }
    }
}

/// A project's, label's or filter's context menu (CatalogMenu): Edit, Favorite, Archive.
struct CatalogMenuItems: View {
    @Environment(AppModel.self) private var model
    let kind: CatalogKind
    let id: String

    var body: some View {
        Button("Edit") { model.editCatalog(kind, id: id) }
        // feature: catalog.favorite
        Button(model.isFavorite(kind, id: id) ? "Remove from favorites" : "Add to favorites") {
            Task { await model.toggleFavorite(kind, id: id) }
        }
        if kind == .project {
            // feature: catalog.archive
            let archived = model.catalog.projects.first { $0.id == id }?.archived ?? false
            Button(archived ? "Unarchive" : "Archive") { Task { await model.toggleArchived(projectId: id) } }
        }
    }
}
