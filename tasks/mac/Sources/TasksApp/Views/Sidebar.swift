import SwiftUI
import TasksKit

/// The web's Sidebar: Search and Add task, the Tasks and Planning groups, Favorites, My projects (a tree, with
/// archived projects behind a toggle), Labels & filters and Completed tasks. Inbox, Today, projects and labels take
/// dropped tasks (TaskCategoryLink). In a narrow window it is an icon rail (SidebarRail). The window's buttons sit
/// in its top strip, which also drags the window.
struct Sidebar: View {
    @Environment(AppModel.self) private var model
    @AppStorage("sidebar.collapsedProjects") private var collapsedRaw = ""
    @AppStorage("sidebar.projectsOpen") private var projectsOpen = true
    @State private var showArchived = false
    let rail: Bool
    var floating = false
    /// Folds or unfolds the sidebar (or closes the floating one).
    let toggle: () -> Void

    private var collapsed: Set<String> { Set(collapsedRaw.split(separator: ",").map(String.init)) }

    var body: some View {
        VStack(spacing: 0) {
            WindowDragArea().frame(height: floating ? 8 : 40)
            if rail {
                SidebarRail(favorites: favorites.map { ($0.route, $0.title, $0.icon, $0.color) }, toggle: toggle)
            } else {
                full
            }
        }
        .background(Palette.bg)
        .overlay(alignment: .trailing) {
            if !floating { Rectangle().fill(Palette.track).frame(width: 1) }
        }
    }

    private var full: some View {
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
                                .onRightClick { CatalogMenu.open(kind: favorite.kind, id: favorite.route.id) }
                        }
                    }

                    SidebarGroup(title: showArchived ? "Archived projects" : "My projects", open: $projectsOpen) {
                        Button {
                            model.catalogEditor = CatalogEditorRequest(kind: .project)
                        } label: {
                            Image(systemName: "plus")
                        }
                        .buttonStyle(.kitIcon(size: 22))
                        .help("Add project")
                    }
                    if projectsOpen { projectRows(parent: "", depth: 0) }
                }
                .padding(.horizontal, 10)
                .padding(.bottom, 12)
            }
            .scrollIndicators(.never)
            Rectangle().fill(Palette.track).frame(height: 1).padding(.horizontal, 10)
            VStack(alignment: .leading, spacing: 1) {
                item(Route(page: .catalog), "Labels & filters", "square.grid.2x2", small: true)
                item(Route(page: .completed), "Completed tasks", "checkmark.circle", small: true)
                SidebarItem(title: showArchived ? "Hide archived projects" : "Archived projects", icon: "archivebox",
                            selected: showArchived, small: true) {
                    showArchived.toggle()
                    projectsOpen = true
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
        }
    }

    /// The app's name under the window buttons (the web's switcher spot), and the button that folds the sidebar.
    private var brand: some View {
        HStack(spacing: 10) {
            Image(systemName: "checkmark")
                .font(.system(size: 13, weight: .bold))
                .foregroundStyle(Palette.onAccent)
                .frame(width: 26, height: 26)
                .background(RoundedRectangle(cornerRadius: 8).fill(Palette.accent))
                .accessibilityHidden(true)
            Text("Tasks").font(.system(size: 15, weight: .semibold)).foregroundStyle(Palette.fg).accessibilityHidden(true)
            Spacer()
            Button(action: toggle) {
                Image(systemName: floating ? "xmark" : "sidebar.left")
            }
            .buttonStyle(.kitIcon(size: 28))
            .help(floating ? "Close sidebar" : "Hide sidebar")
            .accessibilityLabel(floating ? "Close sidebar" : "Hide sidebar")
        }
        .padding(.leading, 10)
        .padding(.trailing, 2)
        .padding(.bottom, 10)
    }

    private struct Favorite {
        var route: Route
        var title: String
        var icon: String
        var color: String
        var kind: CatalogKind
    }

    private var favorites: [Favorite] {
        let projects = ArchivedProjects.active(model.catalog.projects).filter { $0.favorite && !$0.inbox }
            .map { Favorite(route: Route(page: .project, id: $0.id), title: $0.title, icon: "", color: $0.color, kind: .project) }
        let filters = model.catalog.filters.filter(\.favorite)
            .map { Favorite(route: Route(page: .filter, id: $0.id), title: $0.title, icon: "line.3.horizontal.decrease", color: $0.color, kind: .filter) }
        let labels = model.catalog.labels.filter(\.favorite)
            .map { Favorite(route: Route(page: .label, id: $0.id), title: $0.title, icon: "tag", color: $0.color, kind: .label) }
        return projects + filters + labels
    }

    private func projects(parent: String) -> [Project] {
        let active = Set(ArchivedProjects.active(model.catalog.projects).map(\.id))
        let shown = model.catalog.projects.filter { active.contains($0.id) != showArchived && !$0.inbox }
        let ids = Set(shown.map(\.id))
        return shown.filter { $0.parentId == parent || (parent.isEmpty && !ids.contains($0.parentId)) }
            .sorted { $0.sortOrder < $1.sortOrder }
    }

    private func projectRows(parent: String, depth: Int) -> AnyView {
        AnyView(ForEach(projects(parent: parent), id: \.id) { project in
            let children = depth < 8 ? projects(parent: project.id) : []
            let open = !collapsed.contains(project.id)
            let siblings = projects(parent: parent)
            item(Route(page: .project, id: project.id), project.title, "",
                 count: model.count("project", project.id), color: project.color, dragged: true,
                 indent: depth, disclosure: children.isEmpty ? nil : open) {
                    var next = collapsed
                    if open { next.insert(project.id) } else { next.remove(project.id) }
                    collapsedRaw = next.sorted().joined(separator: ",")
                }
                // ui: lists/sidebar.reorder
                .kitDraggableRow(CatalogDrag.payload("project", project.id), enabled: !showArchived && siblings.count > 1) {
                    Text(project.title).font(.type(.sidebarItem)).foregroundStyle(Palette.fg2).lineLimit(1).padding(.horizontal, 10)
                }
                // feature: task.drag.sidebar
                .kitPlaceDrop(after: { model.landsAfter(.project, $0, at: project.id) }, onto: { dropped in
                    Task { await model.dropOnCategory(dropped, route: Route(page: .project, id: project.id)) }
                }) { dragged in
                    Task { await model.placeCatalog(.project, dragged, at: project.id) }
                }
                .onRightClick { CatalogMenu.open(kind: .project, id: project.id) }
            if open, !children.isEmpty { projectRows(parent: project.id, depth: depth + 1) }
        })
    }

    /// One destination: selecting it routes there; Inbox, Today and projects take dropped tasks (TaskCategoryLink).
    @ViewBuilder
    private func item(_ route: Route, _ title: String, _ icon: String, count: Int? = nil, color: String = "",
                      drop: Bool = false, dragged: Bool = false, indent: Int = 0, disclosure: Bool? = nil, small: Bool = false,
                      toggle: @escaping () -> Void = {}) -> some View
    {
        let content = SidebarItem(title: title, icon: icon, color: color, count: count, selected: model.route.shows(route),
                                  indent: indent, disclosure: disclosure, small: small, dragged: dragged, toggle: toggle) {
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
    /// The row drags: a button inside would keep the mouse for itself, so the row's own tap opens it.
    var dragged = false
    var toggle: () -> Void = {}
    let action: () -> Void
    @State private var hover = false

    private var label: some View {
        HStack(spacing: 10) {
            if indent > 0 { Spacer().frame(width: CGFloat(indent) * 14) }
            mark.frame(width: 18)
            Text(title).lineLimit(1)
            Spacer(minLength: 4)
            if let count, count > 0 {
                Text("\(count)").font(.type(.sidebarCount)).monospacedDigit()
                    .foregroundStyle(selected ? Palette.accentFg : Palette.subtle)
                    .help("\(count) open tasks")
            }
        }
        .contentShape(Rectangle())
    }

    var body: some View {
        HStack(spacing: 0) {
            if dragged {
                label
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isButton)
                    .accessibilityAction(.default, action)
            } else {
                Button(action: action) { label }.buttonStyle(.kitBare)
            }
            if let disclosure {
                Button(action: toggle) {
                    Image(systemName: disclosure ? "chevron.down" : "chevron.right")
                        .font(.system(size: 9, weight: .semibold))
                        .frame(width: 18, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.kitBare)
                .foregroundStyle(Palette.subtle)
                .accessibilityLabel("\(disclosure ? "Collapse" : "Expand") \(title)")
            }
        }
        .font(.type(small ? .sidebarFooter : .sidebarItem, weight: selected ? .semibold : .regular))
        .foregroundStyle(selected ? Palette.accentFg : Palette.fg2)
        .padding(.leading, 10)
        .padding(.trailing, disclosure == nil ? 10 : 4)
        // The web's 40 px rows (.sidebar .nav-item), the footer's too.
        .frame(height: 40)
        .background(RoundedRectangle(cornerRadius: 8).fill(selected ? Palette.accentBg : (hover ? Palette.hover : Color.clear)))
        // The whole highlighted row opens it, not only the title: the padding around the buttons answers too.
        .contentShape(Rectangle())
        .onTapGesture(perform: action)
        .onHover { hover = $0 }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    @ViewBuilder
    private var mark: some View {
        if icon.isEmpty {
            // ui: lists/sidebar.projects
            Circle().fill(color.isEmpty ? Palette.tasksGrey : Theme.color(hex: color)).frame(width: 9, height: 9)
        } else {
            Image(systemName: icon)
                .font(.system(size: small ? 12.5 : 14, weight: .regular))
                .foregroundStyle(selected ? Palette.accentFg : (color.isEmpty ? Palette.muted : Theme.color(hex: color)))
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
                Text("Add task").font(.type(.sidebarItem, weight: .semibold)).foregroundStyle(Palette.accent)
                Spacer()
            }
            .padding(.horizontal, 10)
            .frame(height: 42)
            .background(RoundedRectangle(cornerRadius: 5).fill(hover ? Palette.hover : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.kitBare)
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
                .buttonStyle(.kitBare)
                .accessibilityLabel("\(open.wrappedValue ? "Collapse" : "Expand") \(title)")
            } else {
                Text(title)
            }
            Spacer()
            action()
        }
        .font(.type(.sidebarHeading, weight: .medium))
        .foregroundStyle(Palette.muted)
        .padding(.leading, 10)
        .padding(.trailing, 2)
        .padding(.top, 16)
        .padding(.bottom, 5)
    }
}

extension SidebarGroup where Action == EmptyView {
    init(title: String) {
        self.init(title: title, open: nil) { EmptyView() }
    }
}

/// A project's, label's or filter's menu (CatalogMenu) on right-click: Edit, Favorite, Archive.
@MainActor
enum CatalogMenu {
    /// Opens at the mouse (a right-click), or at `anchor`.
    static func open(kind: CatalogKind, id: String, at anchor: CGRect? = nil) {
        let overlays = Overlays.shared
        // surface: catalog.menu
        overlays.show("catalog-\(id)", at: anchor ?? overlays.mouse()) {
            CatalogMenuPanel(kind: kind, id: id).auditSurface("catalog.menu")
        }
    }
}

private struct CatalogMenuPanel: View {
    @Environment(AppModel.self) private var model
    let kind: CatalogKind
    let id: String

    var body: some View {
        let overlays = Overlays.shared
        KitMenuPanel(width: 256) {
            KitMenuRow(title: "Edit", icon: "pencil") {
                overlays.close()
                model.editCatalog(kind, id: id)
            }
            // feature: catalog.favorite
            let favorite = model.isFavorite(kind, id: id)
            KitMenuRow(title: favorite ? "Remove from favorites" : "Add to favorites", icon: favorite ? "star.slash" : "star") {
                overlays.close()
                Task { await model.toggleFavorite(kind, id: id) }
            }
            let archived = model.catalog.projects.first { $0.id == id }?.archived ?? false
            // Under an archived project its own archive would change nothing.
            if kind == .project, archived || ArchivedProjects.keeping(id, in: model.catalog.projects) == nil {
                // feature: catalog.archive
                KitMenuDivider()
                KitMenuRow(title: archived ? "Unarchive" : "Archive", icon: archived ? "tray.and.arrow.up" : "archivebox") {
                    overlays.close()
                    Task { await model.toggleArchived(projectId: id) }
                }
            }
        }
    }
}

/// The sidebar as an icon rail (a narrow window): Add task, Search, the pages, favourites and top projects as colour
/// dots, and the button that shows the full sidebar. Every icon has its name as a tooltip.
private struct SidebarRail: View {
    @Environment(AppModel.self) private var model
    let favorites: [(route: Route, title: String, icon: String, color: String)]
    let toggle: () -> Void

    var body: some View {
        VStack(spacing: 2) {
            Button {
                model.addTask()
            } label: {
                Image(systemName: "plus").font(.system(size: 13, weight: .bold)).foregroundStyle(Palette.onAccent)
                    .frame(width: 30, height: 30)
                    .background(Circle().fill(Palette.accent))
                    .contentShape(Circle())
            }
            .buttonStyle(.kitBare)
            .help("Add task")
            .accessibilityLabel("Add task")
            .padding(.bottom, 6)
            ScrollView {
                VStack(spacing: 2) {
                    // feature: nav.search
                    icon(Route(page: .search), "Search", "magnifyingglass")
                    divider
                    icon(Route(page: .inbox), "Inbox", "tray", drop: true)
                    icon(Route(page: .today), "Today", "calendar", drop: true)
                    icon(Route(page: .upcoming), "Upcoming", "calendar.badge.clock")
                    icon(Route(page: .mail), "Mail", "envelope")
                    divider
                    icon(Route(page: .goals), "Goals", "target")
                    icon(Route(page: .plan), "Plan", "square.grid.3x2")
                    icon(Route(page: .focus), "Focus", "timer")
                    icon(Route(page: .gtd), "GTD", "chart.xyaxis.line")
                    divider
                    ForEach(destinations, id: \.route) { item in
                        icon(item.route, item.title, item.icon, color: item.color, drop: item.route.page != .filter)
                    }
                }
            }
            .scrollIndicators(.never)
            Spacer(minLength: 4)
            Button(action: toggle) {
                Image(systemName: "sidebar.left")
            }
            .buttonStyle(.kitIcon(size: 34))
            .help("Show sidebar")
            .accessibilityLabel("Show sidebar")
            .padding(.bottom, 10)
        }
        .frame(maxWidth: .infinity)
    }

    /// Favourites, then top-level projects, at most twelve.
    private var destinations: [(route: Route, title: String, icon: String, color: String)] {
        let projects = model.catalog.projects.filter { !$0.archived && !$0.inbox && !$0.favorite && $0.parentId.isEmpty }
            .sorted { $0.sortOrder < $1.sortOrder }
            .map { (route: Route(page: .project, id: $0.id), title: $0.title, icon: "", color: $0.color) }
        return Array((favorites + projects).prefix(12))
    }

    private var divider: some View {
        Rectangle().fill(Palette.track).frame(width: 22, height: 1).padding(.vertical, 6)
    }

    @ViewBuilder
    private func icon(_ route: Route, _ title: String, _ symbol: String, color: String = "", drop: Bool = false) -> some View {
        let selected = model.route.shows(route)
        let button = Button {
            model.route = route
        } label: {
            Group {
                if symbol.isEmpty {
                    Circle().fill(color.isEmpty ? Palette.tasksGrey : Theme.color(hex: color)).frame(width: 9, height: 9)
                } else {
                    Image(systemName: symbol).font(.system(size: 14))
                        .foregroundStyle(selected ? Palette.accentFg : (color.isEmpty ? Palette.fg2 : Theme.color(hex: color)))
                }
            }
            .frame(width: 38, height: 34)
            .background(RoundedRectangle(cornerRadius: 9).fill(selected ? Palette.accentBg : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(KitHoverFill(radius: 9))
        .help(title)
        .accessibilityLabel(title)
        .accessibilityAddTraits(selected ? .isSelected : [])
        if drop {
            // feature: task.drag.sidebar
            button.dropDestination(for: String.self) { ids, _ in
                guard !ids.isEmpty else { return false }
                Task { for id in ids { await model.dropOnCategory(id, route: route) } }
                return true
            }
        } else {
            button
        }
    }
}
