import XCTest

@testable import TasksKit

/// A downloaded update installs and relaunches the app only while nobody is using it.
final class UpdateTimingTests: XCTestCase {
    func testInstallsInTheBackground() {
        XCTAssertTrue(UpdateTiming.unused(active: false, idleSeconds: 0, holding: false))
    }

    func testWaitsWhileTheAppIsInUse() {
        XCTAssertFalse(UpdateTiming.unused(active: true, idleSeconds: 30, holding: false))
        XCTAssertFalse(UpdateTiming.unused(active: true, idleSeconds: UpdateTiming.awayAfter - 1, holding: false))
    }

    func testInstallsWhenTheMacIsLeftAlone() {
        XCTAssertTrue(UpdateTiming.unused(active: true, idleSeconds: UpdateTiming.awayAfter, holding: false))
    }

    func testNeverDropsOpenTaskDetails() {
        XCTAssertFalse(UpdateTiming.unused(active: false, idleSeconds: 0, holding: true))
        XCTAssertFalse(UpdateTiming.unused(active: true, idleSeconds: 86_400, holding: true))
    }
}
