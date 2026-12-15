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

    /// Focus' quiet line (planning-ui unplannedDue and unplannedText): ready tasks Plan shows that are not committed
    /// and have nothing open queued, neither themselves nor a step.
    func testUnplannedDueCountsReadyTasksWithNothingQueued() {
        let today = "2026-12-11"
        let past = TaskItem.with { $0.id = "past"; $0.deadline = "2026-12-09"; $0.mustStart = true }
        let window = TaskItem.with { $0.id = "window"; $0.deadline = "2026-12-20"; $0.mustStart = true }
        let queuedWindow = TaskItem.with { $0.id = "queued"; $0.deadline = "2026-12-20"; $0.mustStart = true }
        let queuedStep = TaskItem.with { $0.id = "step"; $0.parentId = "queued"; $0.kind = "step" }
        let ready = TaskItem.with {
            $0.id = "ready"
            $0.dependencies = [.with { $0.prerequisiteId = "x"; $0.done = true }]
        }
        let waiting = TaskItem.with {
            $0.id = "waiting"
            $0.dependencies = [.with { $0.prerequisiteId = "x"; $0.done = false }]
        }
        let committed = TaskItem.with { $0.id = "committed"; $0.deadline = "2026-12-09"; $0.mustStart = true; $0.stage = "committed" }
        let running = TaskItem.with { $0.id = "running"; $0.deadline = "2026-12-09"; $0.mustStart = true; $0.planningFlags = ["active"] }
        let tasks = [past, window, queuedWindow, queuedStep, ready, waiting, committed, running]
        let counts = PlanLogic.unplannedDue(tasks, queued: ["step"], today: today)
        XCTAssertEqual(counts.past, 1)
        XCTAssertEqual(counts.window, 1)
        XCTAssertEqual(counts.dependencies, 1)
        XCTAssertEqual(PlanLogic.unplannedText(counts),
                       "1 past deadline and 1 in its start window and 1 with prerequisites completed, not planned this week")
        XCTAssertEqual(PlanLogic.unplannedText((past: 0, window: 2, dependencies: 0)), "2 in their start window, not planned this week")
    }
}
