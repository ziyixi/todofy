import XCTest
@testable import TasksKit

final class ArchivedProjectsTests: XCTestCase {
    private func project(_ id: String, under parent: String = "", archived: Bool = false) -> Project {
        var project = Project()
        project.id = id
        project.title = id
        project.parentId = parent
        project.archived = archived
        return project
    }

    func testAProjectUnderAnArchivedOneIsArchivedWithIt() {
        let projects = [project("home"), project("trips", archived: true), project("island", under: "trips"),
                        project("ferry", under: "island")]
        XCTAssertNil(ArchivedProjects.keeping("home", in: projects))
        XCTAssertNil(ArchivedProjects.keeping("gone", in: projects))
        for id in ["trips", "island", "ferry"] { XCTAssertEqual(ArchivedProjects.keeping(id, in: projects)?.id, "trips") }
        XCTAssertEqual(ArchivedProjects.active(projects).map(\.id), ["home"])
    }

    func testTheTreeListsEachProjectBeforeItsSubprojects() {
        // The catalog's order is by place among siblings, so a subproject can come before its parent there.
        let projects = [project("home"), project("island", under: "trips"), project("ferry", under: "island"), project("trips"),
                        project("lost", under: "gone")]
        let tree = ArchivedProjects.tree(projects)
        XCTAssertEqual(tree.map(\.project.id), ["home", "trips", "island", "ferry", "lost"])
        XCTAssertEqual(tree.map(\.depth), [0, 0, 1, 2, 0])
    }

    func testTheNoticeCountsTheSubprojectsThatGoOrComeBack() {
        let trips = project("trips"), gone = project("trips", archived: true), old = project("old", under: "trips", archived: true)
        let others = [project("island", under: "trips"), project("ferry", under: "island"), old]
        XCTAssertEqual(ArchivedProjects.notice(trips, in: [trips] + others), "trips and 2 subprojects archived")
        XCTAssertEqual(ArchivedProjects.notice(gone, in: [gone] + others), "trips and 2 subprojects unarchived")
        XCTAssertEqual(ArchivedProjects.notice(old, in: [gone] + others), "old unarchived, but trips is still archived")
        XCTAssertEqual(ArchivedProjects.notice(trips, in: [trips]), "trips archived")
    }
}
