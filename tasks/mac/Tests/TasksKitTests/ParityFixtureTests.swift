import Foundation
import XCTest
import ZiyixiProto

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
            if let mode = expect["monthlyMode"] as? String { XCTAssertEqual(value.monthlyMode.rawValue, mode, rule) }
            if let month = expect["month"] as? Int { XCTAssertEqual(value.month, month, rule) }
            if let months = expect["months"] as? [Int] { XCTAssertEqual(value.months, months, rule) }
            if let day = expect["monthDay"] as? Int { XCTAssertEqual(value.monthDay, day, rule) }
            if let monthDays = expect["monthDays"] as? [Int] { XCTAssertEqual(value.monthDays, monthDays, rule) }
            if let ord = expect["weekdayOrdinal"] as? Int { XCTAssertEqual(value.weekdayOrdinal, ord, rule) }
            if let target = expect["weekdayTarget"] as? String { XCTAssertEqual(value.weekdayTarget, target, rule) }
            if let endMode = expect["endMode"] as? String { XCTAssertEqual(value.endMode.rawValue, endMode, rule) }
            if let until = expect["until"] as? String { XCTAssertEqual(value.until, until, rule) }
            if let count = expect["count"] as? Int { XCTAssertEqual(value.count, count, rule) }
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

    func testRecurrenceFirstDate() throws {
        let cases = try XCTUnwrap(fixture("recurrence")["firstDate"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)
        for item in cases {
            let rule = try XCTUnwrap(item["rule"] as? String)
            let from = try XCTUnwrap(item["from"] as? String)
            XCTAssertEqual(Recurrence.firstDate(rule, from: from), try XCTUnwrap(item["expect"] as? String), "\(rule) from \(from)")
        }
    }

    func testRecurrencePreview() throws {
        let cases = try XCTUnwrap(fixture("recurrence")["preview"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)
        for item in cases {
            let text = try XCTUnwrap(item["text"] as? String)
            let from = try XCTUnwrap(item["from"] as? String)
            let actual = Recurrence.preview(text, from: from)
            if item["expect"] is NSNull {
                XCTAssertNil(actual, text)
            } else {
                let want = try XCTUnwrap(item["expect"] as? [String: Any])
                XCTAssertEqual(actual?.dueDate, want["dueDate"] as? String, text)
                XCTAssertEqual(actual?.rule, want["recurrence"] as? String, text)
                XCTAssertEqual(actual?.label, want["label"] as? String, text)
            }
        }
    }

    func testRecurrenceNextPreview() throws {
        let cases = try XCTUnwrap(fixture("recurrence")["nextPreview"] as? [[String: Any]])
        XCTAssertFalse(cases.isEmpty)
        for item in cases {
            let rule = try XCTUnwrap(item["rule"] as? String)
            let anchorDate = try XCTUnwrap(item["anchorDate"] as? String)
            let today = try XCTUnwrap(item["today"] as? String)
            XCTAssertEqual(
                Recurrence.nextPreview(rule, anchorDate: anchorDate, today: today),
                try XCTUnwrap(item["expect"] as? String),
                "\(rule) @ \(anchorDate)/\(today)"
            )
        }
    }

    /// A key result with these milestones ([id, title]).
    private func goal(_ milestones: Any?) throws -> TasksApi.KeyResult {
        var goal = TasksApi.KeyResult()
        for pair in try XCTUnwrap(milestones as? [[String]]) {
            goal.milestones.append(.with { $0.id = pair[0]; $0.title = pair[1] })
        }
        return goal
    }

    func testKeptMilestones() throws {
        for item in try XCTUnwrap(fixture("kept-milestones")["cases"] as? [[String: Any]]) {
            let name = try XCTUnwrap(item["name"] as? String)
            let kept = try KeptForm<TasksApi.KeyResult, TasksApi.KeyResult>(start: goal(item["start"]), form: goal(item["typed"]))
            let opened = try kept.over(goal(item["now"]))
            XCTAssertEqual(opened, try goal(item["opened"]), name)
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

    func testIdlePause() throws {
        let file = try fixture("idle-pause")
        XCTAssertEqual(IdlePause.awayAfter, try XCTUnwrap(file["awayAfterSeconds"] as? Double))
        XCTAssertEqual(IdlePause.beat, try XCTUnwrap(file["beatSeconds"] as? Double))
        let t0 = try XCTUnwrap(ISO8601DateFormatter().date(from: try XCTUnwrap(file["t0"] as? String)))
        let date = { (seconds: Any?) in t0.addingTimeInterval(seconds as? Double ?? 0) }
        let seconds = { (value: Date) in (value.timeIntervalSince(t0) * 1000).rounded() / 1000 }
        for item in try XCTUnwrap(file["cases"] as? [[String: Any]]) {
            let name = try XCTUnwrap(item["name"] as? String)
            var state = IdlePause.start
            var commands: [[String: AnyHashable]] = []
            for event in try XCTUnwrap(item["events"] as? [[String: Any]]) {
                let (next, command) = IdlePause.step(state, try idleEvent(event, date))
                state = next
                switch command {
                case let .pause(at, retry): commands.append(["action": "pause", "at": seconds(at), "retry": retry])
                case let .resume(at?): commands.append(["action": "resume", "at": seconds(at)])
                case .resume(nil): commands.append(["action": "resume"])
                case nil: break
                }
            }
            XCTAssertEqual(describe(state.phase, seconds), try hashable(item["phase"]), name)
            XCTAssertEqual(commands, try XCTUnwrap(item["commands"] as? [[String: Any]]).map { try hashable($0) }, name)
            if let minutes = item["awayMinutes"] as? Int, case let .asking(_, pausedAt, returnedAt, _) = state.phase {
                XCTAssertEqual(IdlePause.awayMinutes(pausedAt: pausedAt, returnedAt: returnedAt), minutes, name)
            }
        }
    }

    private func idleEvent(_ event: [String: Any], _ date: (Any?) -> Date) throws -> IdlePause.Event {
        let at = date(event["at"])
        switch try XCTUnwrap(event["type"] as? String) {
        case "allow": return .allow(try XCTUnwrap(event["allowed"] as? Bool), at: at)
        case "timer":
            let timer = (event["timer"] as? [String: Any]).map {
                IdlePause.WatchedTimer(
                    taskId: $0["taskId"] as? String ?? "", etag: $0["etag"] as? String ?? "",
                    countingUp: $0["countingUp"] as? Bool ?? false, pausedAt: $0["pausedAt"].map { date($0) })
            }
            return .timer(timer, at: at)
        case "reading":
            let reading = (event["reading"] as? [String: Any]).map {
                IdlePause.Reading(idle: $0["idle"] as? Bool ?? false, locked: $0["locked"] as? Bool ?? false)
            }
            return .reading(reading, at: at)
        case "beat": return .beat(at: at)
        case "paused": return .paused(etag: try XCTUnwrap(event["etag"] as? String), pausedAt: date(event["pausedAt"]))
        case "failed": return .failed(at: at)
        case "answer": return .answer(keep: try XCTUnwrap(event["keep"] as? Bool))
        case let other: throw XCTSkip("unknown event \(other)")
        }
    }

    /// A phase in the fixture's form: its name and fields, times in seconds after t0.
    private func describe(_ phase: IdlePause.Phase, _ seconds: (Date) -> Double) -> [String: AnyHashable] {
        switch phase {
        case .off: return ["name": "off"]
        case .arming: return ["name": "arming"]
        case .watching: return ["name": "watching"]
        case let .pausing(taskId, since, sending, returnedAt):
            var value: [String: AnyHashable] = ["name": "pausing", "taskId": taskId, "since": seconds(since), "sending": sending]
            if let returnedAt { value["returnedAt"] = seconds(returnedAt) }
            return value
        case let .away(etag, pausedAt): return ["name": "away", "etag": etag, "pausedAt": seconds(pausedAt)]
        case let .asking(etag, pausedAt, returnedAt, answered):
            return ["name": "asking", "etag": etag, "pausedAt": seconds(pausedAt), "returnedAt": seconds(returnedAt), "answered": answered]
        }
    }

    /// JSON values as comparable ones: numbers as Double, booleans as Bool.
    private func hashable(_ value: Any?) throws -> [String: AnyHashable] {
        let object = try XCTUnwrap(value as? [String: Any])
        return object.mapValues { field -> AnyHashable in
            if let number = field as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() { return number.doubleValue }
            if let flag = field as? Bool { return flag }
            return field as? String ?? ""
        }
    }

    func testTimerAsk() throws {
        let file = try fixture("timer-ask")
        func cases(_ key: String) throws -> [(name: String, item: [String: Any])] {
            let found = try XCTUnwrap(file[key] as? [[String: Any]], key)
            XCTAssertFalse(found.isEmpty, key)
            return try found.map { (name: try XCTUnwrap($0["name"] as? String), item: $0) }
        }
        for (name, item) in try cases("asks") {
            let askAfter = item["askAfterSeconds"] as? Int
            let counted = try XCTUnwrap(item["counted"] as? Int, name)
            XCTAssertEqual(TimerAsk.asks(askAfter: askAfter, counted: counted), try XCTUnwrap(item["asks"] as? Bool), name)
            XCTAssertEqual(TimerAsk.canKeep(askAfter: askAfter, counted: counted), try XCTUnwrap(item["canKeep"] as? Bool), name)
        }
        for (name, item) in try cases("choices") {
            let choices = TimerAsk.choices(suggested: try XCTUnwrap(item["suggestedSeconds"] as? Int, name),
                                           counted: try XCTUnwrap(item["counted"] as? Int, name))
            XCTAssertEqual(choices, try XCTUnwrap(item["minutes"] as? [Int]), name)
        }
        for (name, item) in try cases("recorded") {
            let seconds = TimerAsk.recorded(minutes: try XCTUnwrap(item["minutes"] as? Int, name),
                                            counted: try XCTUnwrap(item["counted"] as? Int, name))
            XCTAssertEqual(seconds, try XCTUnwrap(item["seconds"] as? Int), name)
        }
        for (name, item) in try cases("logged") {
            let seconds = TimerAsk.logged(askAfter: item["askAfterSeconds"] as? Int, suggested: item["suggestedSeconds"] as? Int,
                                          counted: try XCTUnwrap(item["counted"] as? Int, name))
            XCTAssertEqual(seconds, try XCTUnwrap(item["seconds"] as? Int), name)
        }
        for (name, item) in try cases("clock") {
            let minutes = TimerAsk.clockMinutes(seconds: try XCTUnwrap(item["seconds"] as? Int, name),
                                                clockSeconds: item["clockSeconds"] as? Int)
            XCTAssertEqual(minutes, item["minutes"] as? Int, name)
        }
        // The Mac app is in English; the web's test checks the Chinese words too.
        let since = try XCTUnwrap(file["since"] as? [String: Any])
        let zone = try XCTUnwrap(since["timeZone"] as? String)
        let today = try XCTUnwrap(since["today"] as? String)
        let starts = try XCTUnwrap(since["cases"] as? [[String: Any]])
        XCTAssertFalse(starts.isEmpty)
        for item in starts {
            let start = try XCTUnwrap(ISO8601DateFormatter().date(from: try XCTUnwrap(item["start"] as? String)))
            let words = TimerAsk.words(start: start, day: try XCTUnwrap(item["day"] as? String), today: today, timeZone: zone)
            XCTAssertEqual(words, try XCTUnwrap(item["en"] as? String), item["name"] as? String ?? "")
        }
    }

    func testTakesSteps() throws {
        let file = try XCTUnwrap(fixture("execution")["takesSteps"] as? [String: Any])
        for item in try XCTUnwrap(file["cases"] as? [[String: Any]]) {
            let name = item["name"] as? String ?? ""
            let flags = try XCTUnwrap(item["flags"] as? [String], name)
            XCTAssertEqual(PlanLogic.takesSteps(flags: flags), item["takes"] as? Bool, name)
        }
    }

    func testExecutionChoice() throws {
        let cases = try XCTUnwrap(fixture("execution")["cases"] as? [[String: Any]])
        func draft(_ value: [String: Any]) -> PlanningDraft {
            var draft = PlanningDraft()
            draft.stage = value["stage"] as? String ?? "none"
            draft.singleAction = value["singleAction"] as? Bool ?? false
            draft.quick = value["quick"] as? Bool ?? false
            return draft
        }
        for item in cases {
            let name = item["name"] as? String ?? ""
            var value = draft(try XCTUnwrap(item["draft"] as? [String: Any]))
            let base = draft(try XCTUnwrap(item["base"] as? [String: Any]))
            let mode = try XCTUnwrap(ExecutionMode(rawValue: item["mode"] as? String ?? ""), name)
            value.choose(mode, base: base)
            let expected = try XCTUnwrap(item["expect"] as? [String: Any])
            XCTAssertEqual(value.stage, expected["stage"] as? String, name)
            XCTAssertEqual(value.singleAction, expected["singleAction"] as? Bool, name)
            XCTAssertEqual(value.quick, expected["quick"] as? Bool, name)
        }
    }

    func testStageChoice() throws {
        let section = try XCTUnwrap(fixture("execution")["stageChoice"] as? [String: Any])
        for item in try XCTUnwrap(section["shown"] as? [[String: Any]]) {
            let name = item["name"] as? String ?? ""
            let input = try XCTUnwrap(item["draft"] as? [String: Any])
            var draft = PlanningDraft()
            draft.stage = input["stage"] as? String ?? "none"
            draft.parked = input["parked"] as? Bool ?? false
            draft.quick = input["quick"] as? Bool ?? false
            XCTAssertEqual(draft.stageChoice, item["expect"] as? String, name)
        }
        for item in try XCTUnwrap(section["choose"] as? [[String: Any]]) {
            let name = item["name"] as? String ?? ""
            let input = try XCTUnwrap(item["draft"] as? [String: Any])
            var draft = PlanningDraft()
            draft.stage = input["stage"] as? String ?? "none"
            draft.parked = input["parked"] as? Bool ?? false
            draft.active = input["active"] as? Bool ?? false
            draft.waiting = input["waiting"] as? Bool ?? false
            draft.chooseStage(try XCTUnwrap(item["choice"] as? String, name))
            let expected = try XCTUnwrap(item["expect"] as? [String: Any])
            XCTAssertEqual(draft.stage, expected["stage"] as? String, name)
            XCTAssertEqual(draft.parked, expected["parked"] as? Bool, name)
            XCTAssertEqual(draft.active, expected["active"] as? Bool, name)
            XCTAssertEqual(draft.waiting, expected["waiting"] as? Bool, name)
        }
    }

    func testQuickTasks() throws {
        let file = try fixture("quick-tasks")
        let today = try XCTUnwrap(file["today"] as? String)
        let tasks = try XCTUnwrap(file["tasks"] as? [[String: Any]]).map { item in
            TaskItem.with {
                $0.id = item["id"] as? String ?? ""
                $0.title = $0.id
                $0.kind = item["kind"] as? String ?? ""
                $0.planningFlags = item["flags"] as? [String] ?? []
                $0.dueDate = item["due"] as? String ?? ""
                $0.deadline = item["deadline"] as? String ?? ""
                $0.leadDays = item["leadDays"] as? Int ?? 0
                $0.priority = item["priority"] as? Int ?? 0
            }
        }
        XCTAssertEqual(PlanLogic.quickTasks(tasks, today: today).map(\.id), try XCTUnwrap(file["quick"] as? [String]))
        let tray = try XCTUnwrap(file["tray"] as? [String: Any])
        let steps = try XCTUnwrap(tray["steps"] as? [String])
        let shown = PlanLogic.quickTray(
            tasks, today: today, queued: Set(try XCTUnwrap(tray["queued"] as? [String])),
            steps: tasks.filter { steps.contains($0.id) })
        XCTAssertEqual(shown.map(\.id), try XCTUnwrap(tray["expect"] as? [String]))
    }

    func testBlockedLane() throws {
        let file = try fixture("blocked-lane")
        let today = try XCTUnwrap(file["today"] as? String)
        let tasks = try XCTUnwrap(file["tasks"] as? [[String: Any]]).map { item in
            TaskItem.with {
                $0.id = item["id"] as? String ?? ""
                $0.title = $0.id
                $0.parentId = item["parent"] as? String ?? ""
                $0.kind = item["kind"] as? String ?? "task"
                $0.boardStage = item["board_stage"] as? String ?? ""
                $0.stage = item["stage"] as? String ?? ""
                $0.planningFlags = item["flags"] as? [String] ?? []
                $0.deadline = item["deadline"] as? String ?? ""
                $0.mustStart = item["must_start"] as? Bool ?? false
                $0.priority = item["priority"] as? Int ?? 0
                $0.recurrence = item["recurrence"] as? String ?? ""
                $0.dependencies = [("waits_for", false), ("done_waits_for", true)].flatMap { key, done in
                    (item[key] as? [String] ?? []).map { id in
                        TasksApi.TaskDependency.with { $0.prerequisiteId = id; $0.title = id; $0.done = done }
                    }
                }
            }
        }
        let lanes = PlanLogic.boardLanes(tasks, laneOrders: [:], today: today)
        for (lane, ids) in try XCTUnwrap(file["lanes"] as? [String: [String]]) {
            XCTAssertEqual(lanes[lane]?.map(\.id), ids, lane)
        }
        let byId = Dictionary(uniqueKeysWithValues: tasks.map { ($0.id, $0) })
        for (id, prerequisites) in try XCTUnwrap(file["blocked_by"] as? [String: [String]]) {
            XCTAssertEqual(PlanLogic.blockedBy(try XCTUnwrap(byId[id]), byId).map(\.prerequisiteId), prerequisites, id)
        }
        // The week's list and the bets' meter count what Plan shows, not what waits.
        XCTAssertEqual(PlanLogic.committed(PlanLogic.visible(tasks), laneOrders: [:]).map(\.id), ["b-venue"])
    }

    func testWeeklyReset() throws {
        let file = try fixture("weekly-reset")
        for item in try XCTUnwrap(file["words"] as? [[String: Any]]) {
            let today = try XCTUnwrap(item["today"] as? String)
            let date = try XCTUnwrap(item["date"] as? String)
            let usual = try XCTUnwrap(item["usual"] as? String)
            let kept = try XCTUnwrap(item["kept"] as? Bool)
            XCTAssertEqual(WeeklyReset.label(date, today: today), item["label"] as? String)
            XCTAssertEqual(WeeklyReset.what(date, today: today, kept: kept), item["what"] as? String)
            XCTAssertEqual(date == usual ? "" : WeeklyReset.back(usual, today: today), item["back"] as? String)
        }
        for item in try XCTUnwrap(file["review"] as? [[String: Any]]) {
            let line = WeeklyReset.reviewLine(
                week: try XCTUnwrap(item["week"] as? String), today: try XCTUnwrap(item["today"] as? String),
                reset: try XCTUnwrap(item["reset"] as? String))
            let about = item["about"] as? String ?? ""
            XCTAssertEqual(line.keep, item["keep"] as? Bool, about)
            XCTAssertEqual(line.bets, item["bets"] as? String, about)
            XCTAssertEqual(line.note, item["note"] as? String, about)
        }
    }

    /// As planning-ui's withNextWeek: a choice on the last day is kept, and a task no longer committed is not.
    func testKeptForNextWeek() {
        XCTAssertEqual(WeeklyReset.kept(["1"], task: "2", chosen: true, committed: true), ["1", "2"])
        XCTAssertEqual(WeeklyReset.kept(["1", "2"], task: "1", chosen: true, committed: true), ["2", "1"])
        XCTAssertEqual(WeeklyReset.kept(["1", "2"], task: "1", chosen: false, committed: true), ["2", "1"])
        XCTAssertEqual(WeeklyReset.kept(["1", "2"], task: "1", chosen: false, committed: false), ["2"])
        XCTAssertEqual(WeeklyReset.kept(["1"], task: "2", chosen: false, committed: true), ["1"])
    }

    func testBulkSelectionSkipsGoneAndDoneBeforeGrouping() throws {
        let file = try fixture("undo-plan")
        for item in try XCTUnwrap(file["selection_cases"] as? [[String: Any]]) {
            let action = try XCTUnwrap(UndoPlan.BatchActionKind(rawValue: try XCTUnwrap(item["action"] as? String)))
            func ids(_ key: String) throws -> [String] {
                try XCTUnwrap(item[key] as? [Int]).map { String($0) }
            }
            let plan = try UndoPlan.planBatchUndo(
                selectedIds: ids("selected"), parentOf: { $0 == "2" ? "1" : nil }, action: action,
                gone: Set(ids("gone")), completed: Set(ids("completed"))
            )
            XCTAssertEqual(plan.targets, try ids("targets"))
        }
    }

    func testUndoPlan() throws {
        let file = try fixture("undo-plan")
        for row in try XCTUnwrap(file["batch_actions"] as? [[String: Any]]) {
            let name = try XCTUnwrap(row["action"] as? String)
            let action = try XCTUnwrap(UndoPlan.BatchActionKind(rawValue: name))
            XCTAssertEqual(UndoPlan.isSubtree(action), try XCTUnwrap(row["subtree"] as? Bool), name)
            XCTAssertEqual(UndoPlan.keepsSelection(action), try XCTUnwrap(row["keeps_selection"] as? Bool), name)
        }
        for item in try XCTUnwrap(file["single_cases"] as? [[String: Any]]) {
            let name = try XCTUnwrap(item["name"] as? String)
            let action = try XCTUnwrap(UndoPlan.SingleActionKind(rawValue: try XCTUnwrap(item["action"] as? String)))
            let paths = try XCTUnwrap(item["paths"] as? [String])
            let resultCompleted = try XCTUnwrap(item["result_completed"] as? Bool)
            let actual = UndoPlan.singleUndoCall(action, paths: paths, resultCompleted: resultCompleted)
            if let expect = item["expect"] as? [String: Any] {
                let want = UndoPlan.UndoCall(
                    call: try XCTUnwrap(expect["call"] as? String),
                    paths: try XCTUnwrap(expect["paths"] as? [String])
                )
                XCTAssertEqual(actual, want, name)
            } else {
                XCTAssertNil(actual, name)
            }
        }
        for item in try XCTUnwrap(file["batch_cases"] as? [[String: Any]]) {
            let name = try XCTUnwrap(item["name"] as? String)
            let idOf: (Int) -> String = { "t\($0)" }
            let rawParents = try XCTUnwrap(item["parents"] as? [Any])
            var parentById: [String: String] = [:]
            for (index, raw) in rawParents.enumerated() {
                if let parent = raw as? Int { parentById[idOf(index)] = idOf(parent) }
            }
            let selected = try XCTUnwrap(item["selected"] as? [Int]).map(idOf)
            let action = try XCTUnwrap(UndoPlan.BatchActionKind(rawValue: try XCTUnwrap(item["action"] as? String)))
            let clearDate = try XCTUnwrap(item["clear_date"] as? Bool)
            let stopAfter = item["stop_after"] as? Int
            let skipped = Set(try XCTUnwrap(item["skipped"] as? [Int]).map(idOf))
            let recurring = Set(try XCTUnwrap(item["recurring"] as? [Int]).map(idOf))
            let plan = UndoPlan.planBatchUndo(
                selectedIds: selected,
                parentOf: { parentById[$0] },
                action: action,
                clearDate: clearDate,
                stopAfter: stopAfter,
                skipped: skipped,
                recurring: recurring
            )
            let wantTargets = try XCTUnwrap(item["targets"] as? [Int]).map(idOf)
            XCTAssertEqual(plan.targets, wantTargets, name)
            XCTAssertEqual(plan.keepsSelection, try XCTUnwrap(item["keeps_selection"] as? Bool), name)
            let wantCovered = try XCTUnwrap(item["covered"] as? [[String: Any]])
            XCTAssertEqual(plan.targets.count, wantCovered.count, name)
            for (root, entry) in zip(plan.targets, wantCovered) {
                XCTAssertEqual(root, idOf(try XCTUnwrap(entry["root"] as? Int)), name)
                XCTAssertEqual(plan.covered[root] ?? [], try XCTUnwrap(entry["ids"] as? [Int]).map(idOf), name)
            }
            let wantUndo = try XCTUnwrap(item["undo"] as? [[String: Any]]).map { step -> UndoPlan.BatchUndoStep in
                UndoPlan.BatchUndoStep(
                    call: try XCTUnwrap(step["call"] as? String),
                    task: idOf(try XCTUnwrap(step["task"] as? Int)),
                    paths: try XCTUnwrap(step["paths"] as? [String])
                )
            }
            XCTAssertEqual(plan.undo, wantUndo, name)
        }
    }

    func testStartAhead() throws {
        let file = try fixture("start-ahead")
        XCTAssertEqual(StartAhead.maxDays, try XCTUnwrap(file["maxDays"] as? Int))
        func check(_ field: StartAhead, _ want: [String: Any], _ name: String) throws {
            XCTAssertEqual(field.days, try XCTUnwrap(want["days"] as? Int), name)
            XCTAssertEqual(field.amount, try XCTUnwrap(want["amount"] as? Int), name)
            XCTAssertEqual(field.weeks ? "weeks" : "days", try XCTUnwrap(want["unit"] as? String), name)
        }
        for item in try XCTUnwrap(file["open"] as? [[String: Any]]) {
            try check(StartAhead(days: try XCTUnwrap(item["days"] as? Int)), item, "open")
        }
        for flow in try XCTUnwrap(file["flows"] as? [[String: Any]]) {
            let name = try XCTUnwrap(flow["name"] as? String)
            var field = StartAhead(days: try XCTUnwrap(flow["days"] as? Int))
            for step in try XCTUnwrap(flow["steps"] as? [[String: Any]]) {
                if let unit = step["pick"] as? String { field.pick(weeks: unit == "weeks") }
                if let amount = step["type"] as? Int { field.type(amount) }
                try check(field, step, name)
            }
            try check(StartAhead(days: field.days), try XCTUnwrap(flow["reopen"] as? [String: Any]), name)
        }
    }
}
