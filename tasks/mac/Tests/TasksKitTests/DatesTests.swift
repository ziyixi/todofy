import XCTest

@testable import TasksKit

final class DatesTests: XCTestCase {
    func testShiftAndWeekdayStayOnCalendarDates() {
        XCTAssertEqual(TaskDates.shift("2026-12-31", days: 1), "2027-01-01")
        XCTAssertEqual(TaskDates.shift("2028-03-01", days: -1), "2028-02-29")
        XCTAssertEqual(TaskDates.weekday("2026-12-13"), 0)  // a Sunday
        XCTAssertEqual(TaskDates.weekday("2026-12-11"), 5)
    }

    func testTodayFollowsTheAccountZone() {
        let instant = Date(timeIntervalSince1970: 1_796_966_400)  // 2026-12-11T05:20:00Z
        XCTAssertEqual(TaskDates.today("America/Los_Angeles", now: instant), "2026-12-10")
        XCTAssertEqual(TaskDates.today("Asia/Shanghai", now: instant), "2026-12-11")
    }

    func testLabelNamesToday() {
        XCTAssertEqual(TaskDates.label("2026-12-11", today: "2026-12-11"), "Today")
        XCTAssertEqual(TaskDates.label("", today: "2026-12-11"), "")
    }
}
