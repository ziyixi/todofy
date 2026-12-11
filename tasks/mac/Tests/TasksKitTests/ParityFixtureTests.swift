import Foundation
import XCTest

@testable import TasksKit

/// The shared fixtures in tasks/parity/fixtures, which the web's parity.test.ts runs too: a behaviour change on one
/// side fails here until the other side matches.
final class ParityFixtureTests: XCTestCase {
    private func fixture(_ name: String) throws -> [String: Any] {
        let url = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath()
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().appendingPathComponent("parity/fixtures/\(name).json")
        let data = try Data(contentsOf: url)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    func testRecurrenceRead() throws {
        let cases = try XCTUnwrap(fixture("recurrence")["read"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)
        for item in cases {
            let rule = try XCTUnwrap(item["rule"] as? String)
            let value = Recurrence.read(rule, date: try XCTUnwrap(item["date"] as? String))
            let expect = try XCTUnwrap(item["expect"] as? [String: Any])
            if let frequency = expect["frequency"] as? String {
                XCTAssertEqual(value.frequency.rawValue, frequency, rule)
            }
            if let interval = expect["interval"] as? Int { XCTAssertEqual(value.interval, interval, rule) }
            if let days = expect["days"] as? [String] { XCTAssertEqual(value.days, days, rule) }
            if let month = expect["month"] as? Int { XCTAssertEqual(value.month, month, rule) }
            if let day = expect["monthDay"] as? Int { XCTAssertEqual(value.monthDay, day, rule) }
            if let after = expect["afterCompletion"] as? Bool { XCTAssertEqual(value.afterCompletion, after, rule) }
            if let preserved = expect["preserved"] as? Bool {
                XCTAssertEqual(!(value.preserved ?? "").isEmpty, preserved, rule)
            }
        }
    }

    func testRecurrenceWrite() throws {
        let cases = try XCTUnwrap(fixture("recurrence")["write"] as? [[String: Any]])
        for item in cases {
            let rule = try XCTUnwrap(item["rule"] as? String)
            var value = Recurrence.read(rule, date: try XCTUnwrap(item["date"] as? String))
            if let interval = item["interval"] as? Int { value.interval = interval }
            XCTAssertEqual(Recurrence.write(value), try XCTUnwrap(item["expect"] as? String), rule)
        }
    }

    func testRecurrenceLabel() throws {
        let cases = try XCTUnwrap(fixture("recurrence")["label"] as? [[String: Any]])
        for item in cases {
            let rule = try XCTUnwrap(item["rule"] as? String)
            XCTAssertEqual(Recurrence.label(rule), try XCTUnwrap(item["expect"] as? String), rule)
        }
    }

    func testPastedTitles() throws {
        let file = try fixture("pasted-tasks")
        XCTAssertEqual(PastedTasks.max, try XCTUnwrap(file["max"] as? Int))
        for item in try XCTUnwrap(file["cases"] as? [[String: Any]]) {
            let text = try XCTUnwrap(item["text"] as? String)
            XCTAssertEqual(PastedTasks.titles(text), try XCTUnwrap(item["expect"] as? [String]))
        }
        XCTAssertEqual(PastedTasks.titles(String(repeating: "a", count: 600) + "\nb").first?.count, 500)
    }
}
