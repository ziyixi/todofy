import XCTest

@testable import TasksKit

/// What the task editors and the bulk actions do with task content, as the web does.
final class TaskContentTests: XCTestCase {
    /// A subtask that goes to another project leaves its parent; another section of its project keeps it.
    func testAnotherProjectTakesASubtaskOffItsParent() {
        var draft = TaskItem.with {
            $0.id = "child"
            $0.projectId = "home"
            $0.parentId = "parent"
        }
        draft.place(projectId: "home", sectionId: "garden")
        XCTAssertEqual(draft.parentId, "parent")
        XCTAssertEqual(draft.sectionId, "garden")
        draft.place(projectId: "work", sectionId: "")
        XCTAssertEqual(draft.parentId, "")
        XCTAssertEqual(draft.projectId, "work")
        XCTAssertEqual(draft.sectionId, "")
    }

    /// A bulk action looks tasks up in the list shown and the selection together, which hold the selected ones twice.
    func testSelectedTasksThatAreListedCountOnce() {
        let listed = ["a", "b"].map { id in TaskItem.with { $0.id = id; $0.etag = "old" } }
        let selected = ["b", "c"].map { id in TaskItem.with { $0.id = id; $0.etag = "new" } }
        let byId = UndoPlan.byId(listed + selected)
        XCTAssertEqual(byId.keys.sorted(), ["a", "b", "c"])
        XCTAssertEqual(byId["b"]?.etag, "new")
    }
}
