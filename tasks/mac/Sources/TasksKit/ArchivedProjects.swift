import Foundation

/// Which projects are out of sight, and what archiving one says (the web's archived.ts).
public enum ArchivedProjects {
    /// The archived project that keeps a project and its tasks out of sight: itself, or the nearest one above it.
    public static func keeping(_ id: String, in projects: [Project]) -> Project? {
        keeping(id, byId: index(projects))
    }

    /// The projects that take tasks: neither archived nor under an archived one.
    public static func active(_ projects: [Project]) -> [Project] {
        let byId = index(projects)
        return projects.filter { keeping($0.id, byId: byId) == nil }
    }

    /// The projects in the sidebar's order, each before its subprojects, and how deep each stands. One whose parent is
    /// not among them stands at the top.
    public static func tree(_ projects: [Project]) -> [(project: Project, depth: Int)] {
        let ids = Set(projects.map(\.id))
        func rows(under parent: String, depth: Int) -> [(project: Project, depth: Int)] {
            projects.filter { (ids.contains($0.parentId) ? $0.parentId : "") == parent }
                .flatMap { [(project: $0, depth: depth)] + rows(under: $0.id, depth: depth + 1) }
        }
        return rows(under: "", depth: 0)
    }

    /// What archiving or unarchiving a project says: its name and the subprojects that go or come back with it.
    public static func notice(_ project: Project, in projects: [Project]) -> String {
        let archived = !project.archived
        var after = projects
        for place in after.indices where after[place].id == project.id { after[place].archived = archived }
        if !archived, let still = keeping(project.id, in: after) {
            return "\(project.title) unarchived, but \(still.title) is still archived"
        }
        // Archiving only takes projects away, and unarchiving only brings some back; the project itself is one of them.
        let others = abs(active(projects).count - active(after).count) - 1
        let also = others == 0 ? "" : " and \(others) \(others == 1 ? "subproject" : "subprojects")"
        return "\(project.title)\(also) \(archived ? "archived" : "unarchived")"
    }

    private static func index(_ projects: [Project]) -> [String: Project] {
        Dictionary(projects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    private static func keeping(_ id: String, byId: [String: Project]) -> Project? {
        var project = byId[id]
        // The walk ends even if two devices put two projects under each other.
        var steps = byId.count
        while let current = project, !current.archived, steps > 0 {
            project = byId[current.parentId]
            steps -= 1
        }
        return project?.archived == true ? project : nil
    }
}
