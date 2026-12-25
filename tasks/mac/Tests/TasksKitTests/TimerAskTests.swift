import XCTest

@testable import TasksKit

/// "Still going?" as every surface shows it: one question for a timer, with the time chosen under its etag. The rules
/// behind it are pinned by tasks/parity/fixtures/timer-ask.json (ParityFixtureTests).
final class TimerAskTests: XCTestCase {
    private let start = Date(timeIntervalSince1970: 1_902_516_360)
    private let zone = "America/Los_Angeles"

    /// A count-up of an estimated step that began on 2030-04-15 at 13:46.
    private func session(etag: String = "1") -> TasksApi.FocusTimer {
        .with {
            $0.name = "focusTimer"
            $0.state = .running
            $0.taskId = "step"
            $0.day = "2030-04-15"
            $0.startTime = start
            $0.segmentStartTime = start
            $0.askAfterSeconds = 5400
            $0.suggestedSeconds = 2700
            $0.etag = etag
        }
    }

    private func question(_ timer: TasksApi.FocusTimer, after seconds: Int, choice: TimerAsk.Choice? = nil) -> TimerAsk.Question? {
        TimerAsk.question(timer, counted: timer.counted(now: start.addingTimeInterval(Double(seconds))), choice: choice,
                          today: "2030-04-15", timeZone: zone)
    }

    func testAsksOnceTheTimeHasPassed() throws {
        XCTAssertNil(question(session(), after: 5399))
        let asked = try XCTUnwrap(question(session(), after: 5400))
        XCTAssertEqual(asked.words, "Started 13:46. Still going?")
        XCTAssertEqual(asked.choices.map(TimerAsk.title), ["45m", "1h", "1h 15m", "All"])
        XCTAssertEqual(asked.minutes, 45)
        XCTAssertEqual(asked.seconds, 2700)
        XCTAssertEqual(asked.stopHelp, "Stop and save 45m")
        XCTAssertEqual(asked.doneHelp, "Save 45m and complete the step")
        XCTAssertTrue(asked.canKeep)
    }

    func testAChoiceHoldsForItsEtagOnly() throws {
        let all = TimerAsk.Choice(etag: "1", minutes: TimerAsk.all)
        let asked = try XCTUnwrap(question(session(), after: 11530, choice: all))
        XCTAssertEqual(asked.minutes, TimerAsk.all)
        XCTAssertEqual(asked.seconds, 11520)
        XCTAssertEqual(asked.time, "3h 12m")
        // Still going, Resume or another session: the next question starts from the suggestion.
        XCTAssertEqual(try XCTUnwrap(question(session(etag: "2"), after: 11530, choice: all)).minutes, 45)
    }

    /// Between two choices nothing of the question changes but the time of All, so what shows it rests.
    func testAQuestionStaysTheSameWhileTimePasses() {
        XCTAssertEqual(question(session(), after: 11530), question(session(), after: 12999))
        XCTAssertEqual(question(session(), after: 11530)?.canKeep, true)
        XCTAssertEqual(question(session(), after: 20000)?.canKeep, false)
    }

    func testCountsASessionRunningPausedAndEnded() {
        var timer = session()
        XCTAssertEqual(timer.counted(now: start.addingTimeInterval(90)), 90)
        XCTAssertEqual(timer.counted(now: start.addingTimeInterval(20000)), TimerAsk.limitSeconds)
        XCTAssertEqual(timer.logged(now: start.addingTimeInterval(5399)), 5399)
        XCTAssertEqual(timer.logged(now: start.addingTimeInterval(20000)), 2700)
        timer.state = .paused
        timer.savedSeconds = 6000
        timer.segmentStartTime = nil
        XCTAssertEqual(timer.counted(now: start.addingTimeInterval(20000)), 6000)
        XCTAssertNotNil(question(timer, after: 20000))
        timer.state = .idle
        XCTAssertEqual(timer.counted(now: start.addingTimeInterval(20000)), 0)
    }

    func testAPomodoroNeverAsks() {
        var timer = session()
        timer.askAfterSeconds = nil
        timer.suggestedSeconds = nil
        timer.targetSeconds = 1500
        XCTAssertNil(question(timer, after: 20000))
        XCTAssertEqual(timer.logged(now: start.addingTimeInterval(20000)), 1500)
    }
}
