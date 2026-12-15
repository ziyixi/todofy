import XCTest

@testable import TasksKit

/// PlanLogic.outcome mirrors planning-ui's outcomeForTask: the card a day's step names under its title.
final class PlanLogicTests: XCTestCase {
    private func task(_ id: String, parent: String = "", lane: String = "") -> TaskItem {
        TaskItem.with {
            $0.id = id
            $0.title = id
            $0.parentId = parent
            $0.boardStage = lane
            $0.kind = lane.isEmpty ? "step" : "task"
        }
    }

    func testOutcomeOfAStep() {
        let tasks = [
            task("quarter", lane: "quarterly"),
            task("month", parent: "quarter", lane: "monthly"),
            task("step", parent: "month"),
            task("loose"),
            task("child", parent: "loose"),
            task("alone"),
        ]
        let byId = Dictionary(uniqueKeysWithValues: tasks.map { ($0.id, $0) })
        // The innermost stage task that no outer task of the same stage covers.
        XCTAssertEqual(PlanLogic.outcome(of: byId["step"]!, byId).id, "month")
        // No stage along the branch: its parent, else itself.
        XCTAssertEqual(PlanLogic.outcome(of: byId["child"]!, byId).id, "loose")
        XCTAssertEqual(PlanLogic.outcome(of: byId["alone"]!, byId).id, "alone")
        // A stage task is its own outcome.
        XCTAssertEqual(PlanLogic.outcome(of: byId["quarter"]!, byId).id, "quarter")
    }
}
