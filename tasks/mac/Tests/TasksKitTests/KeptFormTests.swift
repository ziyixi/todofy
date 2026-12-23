import XCTest
import ZiyixiProto

@testable import TasksKit

/// A Goals dialog that was closed before Save or Cancel (the web's GoalEditor.test.tsx).
final class KeptFormTests: XCTestCase {
    private let goal = TasksApi.KeyResult.with {
        $0.id = "result"
        $0.title = "Synthetic result"
        $0.notes = "Synthetic notes"
        $0.milestones = [
            .with { $0.id = "first"; $0.title = "Synthetic milestone" },
            .with { $0.id = "gone"; $0.title = "Synthetic milestone removed elsewhere" },
        ]
        $0.etag = "1"
    }

    func testWhatWasTypedGoesOverTheGoalAsItIsNow() {
        var typed = goal
        typed.title = "Synthetic typed title"
        typed.milestones[0].title = "Synthetic typed milestone"
        typed.milestones.append(.with { $0.title = "Synthetic new milestone" })
        var newer = goal
        newer.notes = "Synthetic notes from another device"
        newer.milestones[0].completed = true
        newer.milestones[1] = .with {
            $0.id = "elsewhere"
            $0.title = "Synthetic milestone from another device"
            $0.completed = true
        }
        newer.etag = "2"
        let opened = KeptForm<TasksApi.KeyResult, TasksApi.KeyResult>(start: goal, form: typed).over(newer)
        XCTAssertEqual(opened.title, "Synthetic typed title")
        XCTAssertEqual(opened.notes, "Synthetic notes from another device")
        XCTAssertEqual(opened.etag, "2")
        XCTAssertEqual(opened.milestones.map(\.title), [
            "Synthetic typed milestone", "Synthetic milestone from another device", "Synthetic new milestone",
        ])
        XCTAssertEqual(opened.milestones.map(\.completed), [true, true, false])
    }

    func testStaleObjectiveFocusAndProgressKeepOnlyWhatWasEdited() {
        let objective = TasksApi.Objective.with { $0.title = "Original"; $0.etag = "1" }
        var typed = objective
        typed.title = "Local"
        var current = objective
        current.description = "Second client"
        current.etag = "2"
        let merged = KeptForm<TasksApi.Objective, TasksApi.Objective>(start: objective, form: typed).over(current)
        XCTAssertEqual(merged.title, "Local")
        XCTAssertEqual(merged.description, current.description)
        XCTAssertEqual(merged.etag, current.etag)

        var focus = goal
        focus.focusText = "Revised"
        var newer = goal
        newer.focusEndMonth = "2026-07"
        newer.etag = "2"
        let result = KeptForm<TasksApi.KeyResult, TasksApi.KeyResult>(start: goal, form: focus).over(newer)
        XCTAssertEqual(result.focusText, "Revised")
        XCTAssertEqual(result.focusEndMonth, newer.focusEndMonth)
        XCTAssertEqual(result.etag, newer.etag)

        let note = GoalNoteForm(note: "Original", evidenceUrl: "")
        let draft = GoalNoteForm(note: "Local", evidenceUrl: "")
        let remote = GoalNoteForm(note: "Original", evidenceUrl: "https://example.com/evidence")
        let shown = KeptForm<GoalNoteForm, TasksApi.GoalProgress>(start: note, form: draft).over(remote)
        XCTAssertEqual(shown.note, draft.note)
        XCTAssertEqual(shown.evidenceUrl, remote.evidenceUrl)
    }

    func testOnlyAChangeOrALostSaveIsWorthKeeping() {
        let start = GoalNoteForm(note: "", evidenceUrl: "")
        let typed = GoalNoteForm(note: "Synthetic note", evidenceUrl: "")
        XCTAssertFalse(KeptForm<GoalNoteForm, TasksApi.GoalProgress>(start: start, form: start).worthKeeping)
        XCTAssertTrue(KeptForm<GoalNoteForm, TasksApi.GoalProgress>(start: start, form: typed).worthKeeping)
        let lost = WriteAttempt<GoalNoteForm, TasksApi.GoalProgress>(form: start, original: nil, requestId: "a")
        XCTAssertTrue(KeptForm(start: start, form: start, lost: lost).worthKeeping)
    }
}
