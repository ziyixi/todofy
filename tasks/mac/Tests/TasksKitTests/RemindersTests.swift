import XCTest

@testable import TasksKit

final class RemindersTests: XCTestCase {
    private let zone = "America/Los_Angeles"
    private let now = Date(timeIntervalSince1970: 1_797_008_400)  // 2026-12-11T17:00:00Z, 09:00 in Los Angeles

    private func task(_ id: String, due: String = "", at: String = "", done: Bool = false) -> TaskItem {
        .with {
            $0.id = id
            $0.title = "Task  \(id)"
            $0.dueDate = due
            $0.dueDatetime = at
            $0.completed = done
        }
    }

    func testLeadTextMatchesTheWorkersPush() {
        XCTAssertEqual(ReminderPlan.leadText(0), "")
        XCTAssertEqual(ReminderPlan.leadText(15), "In 15 min · ")
        XCTAssertEqual(ReminderPlan.leadText(90), "In 1 h 30 min · ")
        XCTAssertEqual(ReminderPlan.leadText(1440), "In 24 h · ")
    }

    func testTimedRemindersComeTheLeadBeforeAndOnlyAhead() {
        let tasks = [
            task("past", at: "2026-12-11T17:10:00Z"),  // its reminder (16:55Z) has gone
            task("later", at: "2026-12-11T20:30:00Z"),
            task("done", at: "2026-12-11T21:00:00Z", done: true),
            task("dateonly", due: "2026-12-11"),
            task("later", at: "2026-12-11T20:30:00Z"),  // the same task from Upcoming
        ]
        let alerts = ReminderPlan.timed(tasks, values: .init(leadMinutes: 15), zone: zone, now: now)
        XCTAssertEqual(alerts.map(\.id), ["due-later"])
        XCTAssertEqual(alerts.first?.title, "Task later")
        XCTAssertEqual(alerts.first?.body, "In 15 min · 12:30")
        XCTAssertEqual(alerts.first?.at, Date(timeIntervalSince1970: 1_797_008_400 + 3 * 3600 + 15 * 60))
        XCTAssertTrue(ReminderPlan.timed(tasks, values: .init(timed: false), zone: zone, now: now).isEmpty)
    }

    func testSummaryCountsTodayAndOverdue() {
        let step = TaskItem.with {
            $0.id = "s1"
            $0.title = "Step s1"
            $0.kind = "step"
            $0.dueDate = "2026-12-11"
        }
        let tasks = [task("a", due: "2026-12-09"), task("b", due: "2026-12-11"), task("b", due: "2026-12-11"),
                     task("c", due: "2026-12-12"), task("d", due: "2026-12-11", done: true), step]
        let summary = ReminderPlan.summary(tasks, today: "2026-12-11")
        XCTAssertEqual(summary?.title, "Today · 2 tasks")
        XCTAssertEqual(summary?.body, "1 overdue · Task a · Task b")
        let tomorrow = ReminderPlan.summary(tasks, today: "2026-12-12")
        XCTAssertEqual(tomorrow?.title, "Today · 3 tasks")
        XCTAssertEqual(tomorrow?.body, "2 overdue · Task a · Task b · Task c")
        XCTAssertNil(ReminderPlan.summary([task("c", due: "2026-12-12")], today: "2026-12-11"))
    }

    func testNextSummaryIsTodayWhileAheadElseTomorrow() {
        let ten = ReminderPlan.nextSummary(hour: 10, zone: zone, now: now)
        XCTAssertEqual(ten, now.addingTimeInterval(3600))
        let nine = ReminderPlan.nextSummary(hour: 9, zone: zone, now: now)
        XCTAssertEqual(nine, now.addingTimeInterval(24 * 3600))
    }
}
