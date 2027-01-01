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

    /// Plan follows the date while no other week was chosen: on the Sunday after 2026-12-13 it shows the week from there.
    func testShownWeekFollowsTheDateUntilAnotherIsChosen() {
        XCTAssertEqual(PlanLogic.shownWeek("", today: "2026-12-19"), "2026-12-13")
        XCTAssertEqual(PlanLogic.shownWeek("", today: "2026-12-20"), "2026-12-20")
        XCTAssertEqual(PlanLogic.shownWeek("2026-12-27", today: "2026-12-20"), "2026-12-27")
        // Going to the current week, also with the arrows, chooses nothing.
        XCTAssertEqual(PlanLogic.chosenWeek("2026-12-20", today: "2026-12-22"), "")
        XCTAssertEqual(PlanLogic.chosenWeek("2026-12-13", today: "2026-12-22"), "2026-12-13")
    }

    /// Dragging a step of one day card leaves that card's day, though the step is queued on another day as well.
    func testADraggedStepLeavesTheDayOfItsCard() {
        let days: [TasksApi.FocusDay] = [("2026-12-20", ["a"]), ("2026-12-22", ["b"]), ("2026-12-23", ["a", "b"])].map { day, ids in
            .with {
                $0.day = day
                $0.taskIds = ids
            }
        }
        let today = "2026-12-22"
        XCTAssertEqual(PlanLogic.dragSource("b", card: "2026-12-23", days: days, today: today), "2026-12-23")
        XCTAssertEqual(PlanLogic.dragSource("a", card: "2026-12-20", days: days, today: today), "2026-12-20")
        // From Next steps or Quick tasks: the first day from today on that has it, never a past one.
        XCTAssertEqual(PlanLogic.dragSource("a", card: "", days: days, today: today), "2026-12-23")
        XCTAssertEqual(PlanLogic.dragSource("b", card: "", days: days, today: today), "2026-12-22")
        XCTAssertEqual(PlanLogic.dragSource("c", card: "", days: days, today: today), "")
    }

    /// Recurring tasks are automatic Routines excluded from Plan's outcomes, Parked lane and readiness counts.
    func testRecurringTasksAreExcludedFromPlanBoardAndReadiness() {
        let today = "2026-12-11"
        let recurring = TaskItem.with {
            $0.id = "routine"
            $0.title = "Synthetic recurring"
            $0.recurrence = "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=MO"
            $0.boardStage = "committed"
            $0.stage = "committed"
            $0.deadline = "2026-12-09"
            $0.mustStart = true
            $0.planningFlags = ["parked"]
        }
        XCTAssertTrue(PlanLogic.isRoutine(recurring))
        XCTAssertFalse(PlanLogic.isParked(recurring))
        XCTAssertFalse(PlanLogic.ready(recurring, today: today))
        XCTAssertNil(PlanLogic.readiness(recurring, today: today))
        XCTAssertTrue(PlanLogic.outcomes([recurring]).isEmpty)
        let lanes = PlanLogic.boardLanes([recurring], laneOrders: [:], today: today)
        XCTAssertTrue(lanes.values.allSatisfy(\.isEmpty))
        let counts = PlanLogic.unplannedDue([recurring], queued: [], today: today)
        XCTAssertEqual(counts.past, 0)
        XCTAssertEqual(counts.window, 0)
        XCTAssertEqual(counts.dependencies, 0)
    }

    /// A Blocked card's line (planning-ui cardStatus): the one task it waits for, how many, or its untouched days.
    func testABlockedCardSaysWhatItWaitsFor() {
        func waiting(_ titles: [String]) -> TaskItem {
            .with {
                $0.id = "waits-\(titles.count)"
                $0.dependencies = titles.map { title in .with { $0.prerequisiteId = title; $0.title = title } }
            }
        }
        let one = waiting(["[TASK] Book the venue"])
        let beneath = TaskItem.with { $0.id = "beneath"; $0.parentId = one.id }
        let byId = [one.id: one, beneath.id: beneath]
        XCTAssertEqual(PlanLogic.blockedText(one, byId), "Waiting for “Book the venue”")
        XCTAssertEqual(PlanLogic.blockedText(beneath, byId), "Waiting for “Book the venue”")
        XCTAssertEqual(PlanLogic.blockedText(waiting(["a", "b"]), byId), "Waiting for 2 tasks")
        let now = Date()
        let flagged = TaskItem.with { $0.id = "flagged"; $0.planningFlags = ["waiting"]; $0.updateTime = now.addingTimeInterval(-3 * 86_400) }
        XCTAssertEqual(PlanLogic.blockedText(flagged, byId, now: now), "No change in 3 days")
    }
}
