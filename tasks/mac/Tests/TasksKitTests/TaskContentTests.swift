import XCTest

@testable import TasksKit

/// What the task editors and the bulk actions do with task content, as the web does.
final class TaskContentTests: XCTestCase {
    /// A bulk action looks tasks up in the list shown and the selection together, which hold the selected ones twice.
    func testSelectedTasksThatAreListedCountOnce() {
        let listed = ["a", "b"].map { id in TaskItem.with { $0.id = id; $0.etag = "old" } }
        let selected = ["b", "c"].map { id in TaskItem.with { $0.id = id; $0.etag = "new" } }
        let byId = UndoPlan.byId(listed + selected)
        XCTAssertEqual(byId.keys.sorted(), ["a", "b", "c"])
        XCTAssertEqual(byId["b"]?.etag, "new")
    }
}
