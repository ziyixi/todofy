import XCTest

@testable import TasksKit

/// A pomodoro whose time is up is finished once, and again after a request that failed.
final class PomodoroFinishTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_800_000_000)

    func testFinishesASessionOnce() throws {
        var finishing = PomodoroFinish()
        let first = try XCTUnwrap(finishing.next("etag-1/a", now: start))
        // Still under way, or answered: nothing more is sent, however long it takes.
        XCTAssertNil(finishing.next("etag-1/a", now: start.addingTimeInterval(1)))
        XCTAssertNil(finishing.next("etag-1/a", now: start.addingTimeInterval(600)))
        let second = try XCTUnwrap(finishing.next("etag-2/a", now: start.addingTimeInterval(601)))
        XCTAssertNotEqual(first, second)
    }

    func testAFailedRequestGoesAgainUnderTheSameId() throws {
        var finishing = PomodoroFinish()
        let first = try XCTUnwrap(finishing.next("etag-1/a", now: start))
        finishing.failed("etag-1/a", now: start.addingTimeInterval(2))
        XCTAssertNil(finishing.next("etag-1/a", now: start.addingTimeInterval(3)))
        let again = start.addingTimeInterval(2 + PomodoroFinish.retryAfter)
        XCTAssertEqual(finishing.next("etag-1/a", now: again), first)
        XCTAssertNil(finishing.next("etag-1/a", now: again.addingTimeInterval(60)))
        finishing.failed("etag-1/a", now: again.addingTimeInterval(60))
        XCTAssertEqual(finishing.next("etag-1/a", now: again.addingTimeInterval(90)), first)
    }

    /// The answer of an earlier session says nothing about the one that runs now.
    func testALateFailureOfAnotherSessionChangesNothing() {
        var finishing = PomodoroFinish()
        XCTAssertNotNil(finishing.next("etag-1/a", now: start))
        XCTAssertNotNil(finishing.next("etag-2/a", now: start.addingTimeInterval(5)))
        finishing.failed("etag-1/a", now: start.addingTimeInterval(6))
        XCTAssertNil(finishing.next("etag-2/a", now: start.addingTimeInterval(60)))
    }
}
