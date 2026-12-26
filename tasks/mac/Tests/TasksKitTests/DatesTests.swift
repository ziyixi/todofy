import XCTest

@testable import TasksKit

final class DatesTests: XCTestCase {
    func testShiftAndWeekdayStayOnCalendarDates() {
        XCTAssertEqual(TaskDates.shift("2026-12-31", days: 1), "2027-01-01")
        XCTAssertEqual(TaskDates.shift("2028-03-01", days: -1), "2028-02-29")
        XCTAssertEqual(TaskDates.weekday("2026-12-13"), 0)  // a Sunday
        XCTAssertEqual(TaskDates.weekday("2026-12-11"), 5)
    }

    func testCompletionUsesTheAccountZoneAcrossMidnight() throws {
        let date = try XCTUnwrap(TaskDates.parseInstant("2026-03-01T02:30:00Z"))
        XCTAssertTrue(TaskDates.completion(date, "America/Los_Angeles").contains("Feb 28, 2026"))
        XCTAssertTrue(TaskDates.completion(date, "Asia/Tokyo").contains("Mar 1, 2026"))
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

    func testDatesAreInEnglishWhateverTheMacsLanguage() {
        XCTAssertEqual(TaskDates.label("2026-12-14", today: "2026-12-11"), "Dec 14")
        XCTAssertEqual(TaskDates.label("2027-01-04", today: "2026-12-11"), "Jan 4, 2027")
        XCTAssertEqual(TaskDates.longDate("2026-12-11"), "Friday, December 11")
        XCTAssertEqual(TaskDates.monthYear("2026-12-11"), "December 2026")
    }

    /// Plan's header (planning-ui weekLabel): the planning week's Sunday and the ISO week of its Monday, from any day.
    func testPlanWeekLabelNamesTheSundayAndTheIsoWeek() {
        for day in ["2026-12-06", "2026-12-07", "2026-12-12"] {
            let label = TaskDates.planWeekLabel(day, today: "2026-12-11")
            XCTAssertTrue(label.hasPrefix("Week 50 · from "), label)
            XCTAssertTrue(label.hasSuffix("6"), label)
        }
        XCTAssertTrue(TaskDates.planWeekLabel("2026-12-13", today: "2026-12-11").hasPrefix("Week 51 · from "))
        // The week of 2027-01-01: its Monday, Dec 28, is in ISO week 53 of 2026.
        XCTAssertTrue(TaskDates.planWeekLabel("2027-01-01", today: "2026-12-11").hasPrefix("Week 53 · from "))
    }
}
