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
        VStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 1) {
                    brand
                    // feature: nav.search
                    item(Route(page: .search), "Search", "magnifyingglass")
                    SidebarAddButton { model.addTask() }

                    SidebarGroup(title: "Tasks")
                    item(Route(page: .inbox), "Inbox", "tray", count: model.count("inbox"), drop: true)
                    item(Route(page: .today), "Today", "calendar", count: model.count("today"), drop: true)
                    item(Route(page: .upcoming), "Upcoming", "calendar.badge.clock")
                    item(Route(page: .mail), "Mail", "envelope")

                    SidebarGroup(title: "Planning")
                    item(Route(page: .goals), "Goals", "target")
                    item(Route(page: .plan), "Plan", "square.grid.3x2")
                    item(Route(page: .focus), "Focus", "timer")
                    item(Route(page: .gtd), "GTD", "chart.xyaxis.line")

                    if !favorites.isEmpty {
                        SidebarGroup(title: "Favorites")
                        ForEach(favorites, id: \.route) { favorite in
                            item(favorite.route, favorite.title, favorite.icon,
                                 count: model.count(favorite.route.page.rawValue, favorite.route.id),
                                 color: favorite.color, drop: favorite.route.page != .filter)
                                .contextMenu { CatalogMenuItems(kind: favorite.kind, id: favorite.route.id) }
                        }
                    }

                    SidebarGroup(title: showArchived ? "Archived projects" : "My projects", open: $projectsOpen) {
                        Button {
                            model.catalogEditor = CatalogEditorRequest(kind: .project)
                        } label: {
                            Image(systemName: "plus").font(.system(size: 11, weight: .semibold)).frame(width: 20, height: 20)
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(Palette.subtle)
                        .help("Add project")
                    }
                    if projectsOpen { projectRows(parent: "", depth: 0) }
                }
                .padding(.horizontal, 13)
                .padding(.bottom, 12)
            }
            .scrollIndicators(.never)
            Rectangle().fill(Palette.border).frame(height: 1).padding(.horizontal, 13)
            VStack(alignment: .leading, spacing: 1) {
                item(Route(page: .catalog), "Labels & filters", "square.grid.2x2", small: true)
                item(Route(page: .completed), "Completed tasks", "checkmark.circle", small: true)
                SidebarItem(title: showArchived ? "Hide archived projects" : "Archived projects", icon: "archivebox",
                            selected: showArchived, small: true) {
                    showArchived.toggle()
                    projectsOpen = true
                }
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 8)
        }
        .background(Palette.bg)
    }

    /// The app's name under the window buttons (the web's switcher spot).
    private var brand: some View {
        HStack(spacing: 10) {
            Image(systemName: "checkmark")
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(Palette.onAccent)
                .frame(width: 26, height: 26)
                .background(RoundedRectangle(cornerRadius: 7).fill(Palette.accent))
            Text("Tasks").font(.system(size: 15, weight: .semibold)).foregroundStyle(Palette.fg)
        }
        .padding(.horizontal, 10)
        .padding(.top, 4)
        .padding(.bottom, 12)
        .accessibilityHidden(true)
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
            .map { Favorite(route: Route(page: .project, id: $0.id), title: $0.title, icon: "", color: $0.color, kind: .project) }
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
            item(Route(page: .project, id: project.id), project.title, "",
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

    /// One destination: selecting it routes there; Inbox, Today and projects take dropped tasks (TaskCategoryLink).
    @ViewBuilder
    private func item(_ route: Route, _ title: String, _ icon: String, count: Int? = nil, color: String = "",
                      drop: Bool = false, indent: Int = 0, disclosure: Bool? = nil, small: Bool = false,
                      toggle: @escaping () -> Void = {}) -> some View
    {
        let content = SidebarItem(title: title, icon: icon, color: color, count: count, selected: model.route == route,
                                  indent: indent, disclosure: disclosure, small: small, toggle: toggle) {
            model.route = route
        }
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

/// A sidebar row: an icon (or a project's colour dot), the name, its open-task count, and a disclosure for a project
/// with sub-projects. The selected row takes the accent tint, as the web's sidebar does.
struct SidebarItem: View {
    let title: String
    var icon = ""
    var color = ""
    var count: Int?
    var selected = false
    var indent = 0
    var disclosure: Bool?
    /// The footer's smaller rows (the web's sidebar footer links).
    var small = false
    var toggle: () -> Void = {}
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        HStack(spacing: 0) {
            Button(action: action) {
                HStack(spacing: 12) {
                    if indent > 0 { Spacer().frame(width: CGFloat(indent) * 14) }
                    mark.frame(width: 18)
                    Text(title).lineLimit(1)
                    Spacer(minLength: 4)
                    if let count, count > 0 {
                        Text("\(count)").font(.system(size: 12, weight: .regular)).monospacedDigit()
                            .foregroundStyle(Palette.muted)
                            .help("\(count) open tasks")
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if let disclosure {
                Button(action: toggle) {
                    Image(systemName: disclosure ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .frame(width: 18, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(Palette.subtle)
                .accessibilityLabel("\(disclosure ? "Collapse" : "Expand") \(title)")
            }
        }
        .font(.system(size: small ? 13 : 14, weight: selected ? .medium : .regular))
        .foregroundStyle(selected ? Palette.accentFg : Palette.fg)
        .padding(.leading, 12)
        .padding(.trailing, disclosure == nil ? 12 : 4)
        // The web uses 40px rows; a desktop window is shorter, so rows are a little tighter.
        .frame(height: small ? 28 : 34)
        .background(RoundedRectangle(cornerRadius: 5).fill(selected ? Palette.accentBg : (hover ? Palette.hover : Color.clear)))
        .onHover { hover = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    @ViewBuilder
    private var mark: some View {
        if icon.isEmpty {
            Circle().fill(color.isEmpty ? Palette.tasksGrey : Theme.color(hex: color)).frame(width: 9, height: 9)
        } else {
            Image(systemName: icon)
                .font(.system(size: small ? 13 : 15, weight: .light))
                .foregroundStyle(selected ? Palette.accent : (color.isEmpty ? Palette.muted : Theme.color(hex: color)))
        }
    }
}

/// Add task in the sidebar: the accent disc and label (the web's sidebar button).
struct SidebarAddButton: View {
    let action: () -> Void
    @State private var hover = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: "plus")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(Palette.onAccent)
                    .frame(width: 20, height: 20)
                    .background(Circle().fill(Palette.accent))
                Text("Add task").font(.system(size: 14, weight: .semibold)).foregroundStyle(Palette.accent)
                Spacer()
            }
            .padding(.horizontal, 10)
            .frame(height: 36)
            .background(RoundedRectangle(cornerRadius: 5).fill(hover ? Palette.hover : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hover = $0 }
        .padding(.top, 4)
    }
}

/// A sidebar group's small heading; with `open`, it folds the group and may carry an action (Add project).
struct SidebarGroup<Action: View>: View {
    let title: String
    var open: Binding<Bool>?
    @ViewBuilder var action: () -> Action

    var body: some View {
        HStack(spacing: 4) {
            if let open {
                Button {
                    open.wrappedValue.toggle()
                } label: {
                    HStack(spacing: 4) {
                        Text(title)
                        Image(systemName: open.wrappedValue ? "chevron.down" : "chevron.right").font(.system(size: 8, weight: .bold))
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(open.wrappedValue ? "Collapse" : "Expand") \(title)")
            } else {
                Text(title)
            }
            Spacer()
            action()
        }
        .font(.system(size: 12))
        .foregroundStyle(Palette.muted)
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .padding(.top, 16)
        .padding(.bottom, 4)
    }
}

extension SidebarGroup where Action == EmptyView {
    init(title: String) {
        self.init(title: title, open: nil) { EmptyView() }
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
