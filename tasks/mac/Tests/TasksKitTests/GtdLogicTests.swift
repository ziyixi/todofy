import XCTest
@testable import TasksKit

/// The GTD report's grouping and wording, the cases of the web's gtd/model.test.ts.
final class GtdLogicTests: XCTestCase {
    private func item(_ id: String, _ title: String, kind: String = "task", parent: (String, String)? = nil,
                      planned: Bool = false, completed: Bool = false, completions: Int = 0, routine: Bool = false,
                      seconds: Int = 0, estimate: Int = 0, parentEstimate: Int = 0) -> GtdLogic.Progress {
        .with {
            $0.taskId = id
            $0.title = title
            $0.kind = kind
            $0.parentId = parent?.0 ?? ""
            $0.parentTitle = parent?.1 ?? ""
            $0.planned = planned
            $0.completed = completed
            $0.completionCount = .init(completions)
            $0.routine = routine
            $0.recordedSeconds = .init(seconds)
            $0.durationMinutes = .init(estimate)
            $0.parentDurationMinutes = .init(parentEstimate)
        }
    }

    func testGroupsKeepOrphanStepsAndSortCompletedFirst() {
        let tasks = [
            item("task-open", "Beta open task", planned: true),
            item("task-done", "Zulu completed task", planned: true, completed: true, completions: 1),
            item("step-under-open", "Step 1", kind: "step", parent: ("task-open", "Beta open task"), planned: true),
            item("step-orphan", "Step under unplanned parent", kind: "step",
                 parent: ("task-unplanned-parent", "Alpha parent task"), completions: 1),
            item("routine-1", "Morning review", completions: 1, routine: true),
        ]
        let groups = GtdLogic.groups(tasks)
        XCTAssertEqual(groups.map(\.id), ["task-done", "task-unplanned-parent", "task-open"])
        XCTAssertNil(groups[1].task)
        XCTAssertEqual(groups[1].title, "Alpha parent task")
        XCTAssertEqual(groups[1].steps.map(\.taskId), ["step-orphan"])
        XCTAssertEqual(groups[2].steps.map(\.taskId), ["step-under-open"])
        XCTAssertEqual(GtdLogic.groups(tasks, routine: true).map(\.id), ["routine-1"])
        XCTAssertEqual(GtdLogic.steps(tasks).map(\.taskId), ["step-under-open", "step-orphan"])
    }

    func testWordsForAreasAndCompletedDays() {
        XCTAssertEqual(GtdLogic.areaLabel("work"), "Work")
        XCTAssertEqual(GtdLogic.areaLabel("personal"), "Personal")
        XCTAssertEqual(GtdLogic.areaLabel("unassigned"), "No area")
        XCTAssertEqual(GtdLogic.completedDay("", today: "2030-04-15"), "Not completed")
        XCTAssertFalse(GtdLogic.completedDay("2030-04-15", today: "2030-04-20").contains("2030"))
        XCTAssertTrue(GtdLogic.completedDay("2029-12-31", today: "2030-04-20").contains("2029"))
    }

    func testRangeLabelNamesTheYearOnceAtTheEnd() {
        XCTAssertTrue(GtdLogic.rangeLabel("2030-04-15", "2030-04-21", month: false).hasSuffix(" – 21, 2030"))
        XCTAssertTrue(GtdLogic.rangeLabel("2030-04-29", "2030-05-05", month: false).hasSuffix(", 2030"))
        let years = GtdLogic.rangeLabel("2029-12-31", "2030-01-06", month: false)
        XCTAssertTrue(years.contains("2029") && years.hasSuffix(", 2030"), years)
        XCTAssertTrue(GtdLogic.rangeLabel("2030-04-01", "2030-04-30", month: true).contains("2030"))
    }

    func testTimeGroupsCountStepsTowardTheirParent() {
        let tasks = [
            item("a", "Alpha", seconds: 600, estimate: 30),
            item("s1", "Step", kind: "step", parent: ("p", "Parent"), seconds: 1200, parentEstimate: 60),
            item("s2", "Step two", kind: "step", parent: ("p", "Parent"), seconds: 300, parentEstimate: 60),
            item("idle", "Nothing recorded"),
        ]
        let groups = GtdLogic.timeGroups(tasks)
        XCTAssertEqual(groups.map(\.id), ["p", "a"])
        XCTAssertEqual(groups[0].seconds, 1500)
        XCTAssertEqual(groups[0].estimateMinutes, 60)
        XCTAssertEqual(groups[0].title, "Parent")
        XCTAssertEqual([0, 60, 3600, 3601, 10800, 10801].map(GtdLogic.level), [0, 1, 1, 2, 2, 3])
    }

    func testBucketsByDayOrByPlanningWeek() {
        let days: [TasksApi.GtdReportDay] = ["2026-12-06", "2026-12-07", "2026-12-13"].enumerated().map { index, day in
            .with {
                $0.day = day
                $0.taskCompletionCount = .init(index + 1)
                $0.stepCompletionCount = 1
            }
        }
        XCTAssertEqual(GtdLogic.buckets(days, month: false).map(\.tasks), [1, 2, 3])
        let weeks = GtdLogic.buckets(days, month: true)
        XCTAssertEqual(weeks.map(\.id), ["2026-12-06", "2026-12-13"])
        XCTAssertEqual(weeks.map(\.tasks), [3, 3])
        XCTAssertEqual(weeks.map(\.steps), [2, 1])
    }

    func testTheChosenPeriodMovesAndFollowsTodayAgain() {
        var choice = GtdChoice()
        choice.move(-1, today: "2026-12-23")
        XCTAssertEqual(choice.anchor, "2026-12-16")
        choice.move(1, today: "2026-12-23")
        XCTAssertEqual(choice.anchor, "", "this week goes on with the days")
        choice.period = "month"
        choice.move(-1, today: "2026-12-23")
        choice.move(-1, today: "2026-12-23")
        XCTAssertEqual(choice.anchor, "2026-10-01")
        choice.move(1, today: "2026-12-23")
        choice.move(1, today: "2026-12-23")
        XCTAssertEqual(choice.anchor, "")
    }
}
