import AppKit
import SwiftUI
import TasksKit

/// Window pictures of a development build against the stand-in API (tasks/mac/scripts/preview.py, synthetic data):
/// with `TASKS_SNAPSHOT_DIR` set, the app shows the main pages, a task's details and the menu bar window, writes each
/// as a PNG there and quits. It never runs against production (TasksServer.isDevelopment).
@MainActor
enum PreviewSnapshots {
    /// How many colours each page's own area has in its picture. `check_surfaces.py --reports` reads them from
    /// pages.json and fails on a page that shows nothing.
    private static var pageColours: [String: Int] = [:]

    static var directory: URL? {
        guard TasksServer.isDevelopment, let path = ProcessInfo.processInfo.environment["TASKS_SNAPSHOT_DIR"], !path.isEmpty
        else { return nil }
        return URL(fileURLWithPath: path, isDirectory: true)
    }

    /// The window sizes to picture, from `TASKS_SNAPSHOT_SIZES` ("1440x900,1080x1500"); one size keeps plain names.
    private static var sizes: [(name: String, size: NSSize)] {
        let raw = ProcessInfo.processInfo.environment["TASKS_SNAPSHOT_SIZES"] ?? ""
        let parsed = raw.split(separator: ",").compactMap { item -> (String, NSSize)? in
            let parts = item.split(separator: "x").compactMap { Double($0) }
            return parts.count == 2 ? (String(item), NSSize(width: parts[0], height: parts[1])) : nil
        }
        return parsed.isEmpty ? [("", NSSize(width: 1440, height: 900))] : parsed
    }

    static func run(_ model: AppModel) async {
        guard let directory else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let defaults = UserDefaults.standard
        let layout = defaults.string(forKey: "tasks.upcoming-layout")
        let tab = defaults.string(forKey: "plan.tab")
        let pages: [(String, Route)] = [
            ("today", Route(page: .today)), ("inbox", Route(page: .inbox)), ("upcoming", Route(page: .upcoming)),
            ("project", Route(page: .project, id: model.catalog.projects.first { !$0.inbox }?.id ?? "")),
            ("completed", Route(page: .completed)), ("catalog", Route(page: .catalog)), ("plan", Route(page: .plan)),
            ("focus", Route(page: .focus)), ("mail", Route(page: .mail)), ("goals", Route(page: .goals)),
            ("gtd", Route(page: .gtd)), ("gtd-completion", Route(page: .gtd, id: "completion")),
            ("gtd-time", Route(page: .gtd, id: "time")),
        ]
        // Each scene's dialog or popup is also written as its surface report (Views/Kit/SurfaceAudit.swift).
        let audit = SurfaceAudit.shared
        for (label, size) in sizes {
            let prefix = label.isEmpty ? "" : "\(label)-"
            resize(to: size)
            defaults.set("list", forKey: "tasks.upcoming-layout")
            defaults.set("review", forKey: "plan.tab")
            for (name, route) in pages {
                model.editor = nil
                model.route = route
                await pause(2)
                capturePage(prefix + name, in: directory)
            }
            // The other layouts of Upcoming and Plan.
            defaults.set("board", forKey: "tasks.upcoming-layout")
            model.route = Route(page: .upcoming)
            await pause(1.5)
            capturePage(prefix + "upcoming-board", in: directory)
            defaults.set("week", forKey: "plan.tab")
            model.route = Route(page: .plan)
            await pause(1.5)
            capturePage(prefix + "plan-week", in: directory)
            // Committed's weekly reset, which the stand-in moved a week on, as its date on the title row opens it.
            defaults.set("review", forKey: "plan.tab")
            await pause(1)
            await open("plan.reset", picture: prefix + "plan-reset", in: directory, prefix: prefix)
            Overlays.shared.close()
            // A task's details beside Today, and a new task.
            model.route = Route(page: .today)
            await pause(1.5)
            if let first = model.tasks.first(where: { $0.childCount > 0 }) ?? model.tasks.first {
                await model.openTask(first.id)
                await pause(2)
                capture(prefix + "today-details", in: directory)
                audit.write("task.details", in: directory, prefix: prefix)
                // Its More menu and the Labels and Goal lists of its right column, as a click opens each.
                for id in ["details.more", "label.picker", "goal.picker"] {
                    await open(id, picture: prefix + id, in: directory, prefix: prefix)
                    Overlays.shared.close()
                    await pause(0.5)
                }
                // One of its steps: a narrow dialog with only the date and the estimate.
                let children = try? await model.api.listTasks(.with { $0.parentId = first.id; $0.pageSize = 20 })
                if let step = children?.tasks.first(where: { $0.kind == "step" && !$0.completed }) {
                    await model.openTask(step.id, previous: [first.id])
                    await pause(2)
                    capture(prefix + "step-details", in: directory)
                    audit.write("step.details", in: directory, prefix: prefix)
                }
                // The task again, for the date panel over its right column.
                await model.openTask(first.id)
                await pause(1)
            }
            // The date panel over the details, as the task's Date row opens it: its day and repeat, and no time (a task
            // done in steps has none; the web's scene opens the same).
            if let root = Overlays.shared.root {
                // Beside the dialog's right column, where the Date property sits.
                let dialog = DetailsDialog.size(in: root.bounds.size)
                let column = (root.bounds.width + dialog.width) / 2 - 272
                let today = model.today
                Overlays.shared.show("snapshot-date", at: CGRect(x: max(8, column - 300), y: 150, width: 0, height: 0)) {
                    DatePanel(value: DateChoice(date: today, time: "", rule: "RRULE:FREQ=MONTHLY;INTERVAL=3"), showsTime: false,
                              showsRepeat: true) { _, _ in }
                }
                await pause(1.5)
                capture(prefix + "date-panel", in: directory)
                audit.write("date.panel", in: directory, prefix: prefix)
                Overlays.shared.close()
            }
            // A mail opened into its card, and the key result editor over Goals.
            model.editor = nil
            MailPage.snapshotOpen = true
            model.route = Route(page: .today)
            await pause(0.5)
            model.route = Route(page: .mail)
            await pause(2.5)
            capture(prefix + "mail-open", in: directory)
            MailPage.snapshotOpen = false
            // Mail's categories and deleting a mail.
            model.route = Route(page: .mail)
            await pause(1.5)
            await open("mail.categories", picture: prefix + "mail-categories", in: directory, prefix: prefix)
            Overlays.shared.dismissSheet()
            await open("confirm.delete-mail", picture: prefix + "confirm-mail", in: directory, prefix: prefix)
            Overlays.shared.dismissDialog()
            // Goals: its More menu, the key result editor, its focus and deleting a progress note.
            model.route = Route(page: .goals)
            await pause(3)
            await open("goals.menu", picture: prefix + "goals-menu", in: directory, prefix: prefix)
            Overlays.shared.close()
            await open("goal.editor", picture: prefix + "goal-editor", in: directory, prefix: prefix)
            Overlays.shared.dismissSheet()
            await open("goal.focus", picture: prefix + "goal-focus", in: directory, prefix: prefix)
            Overlays.shared.dismissSheet()
            await open("confirm.delete-progress", picture: prefix + "confirm-progress", in: directory, prefix: prefix)
            Overlays.shared.dismissDialog()
            await open("progress.editor", picture: prefix + "progress-editor", in: directory, prefix: prefix)
            Overlays.shared.dismissSheet()
            // Focus: the first queued step's time records, as its logged time opens them.
            model.route = Route(page: .focus)
            await pause(2)
            await open("focus.entries", picture: prefix + "focus-entries", in: directory, prefix: prefix)
            Overlays.shared.close()
            await stillGoing(model, in: directory, prefix: prefix)
            model.route = Route(page: .today)
            await pause(1)
            model.addTask()
            await pause(1.5)
            capture(prefix + "new-task", in: directory)
            audit.write("new.task", in: directory, prefix: prefix)
            model.editor = nil
            // A row's menu (as right-click opens it) and a delete confirmation, for the task the details showed.
            await pause(1)
            if let first = model.tasks.first(where: { $0.childCount > 0 }) ?? model.tasks.first, let root = Overlays.shared.root {
                TaskMenu.open(first, at: CGRect(x: root.bounds.width * 0.42, y: 210, width: 0, height: 0)) {}
                await pause(1.5)
                capture(prefix + "task-menu", in: directory)
                audit.write("task.menu", in: directory, prefix: prefix)
                Overlays.shared.close()
                TaskMenu.confirmDelete(first, model: model)
                await pause(1)
                capture(prefix + "confirm", in: directory)
                audit.write("confirm", as: "confirm.delete-task", in: directory, prefix: prefix)
                Overlays.shared.dismissDialog()
            }
            // A project's list: its Display menu and deleting two selected tasks.
            if let work = model.catalog.projects.first(where: { !$0.inbox }), let root = Overlays.shared.root {
                model.route = Route(page: .project, id: work.id)
                await pause(2)
                await open("view.display", picture: prefix + "view-display", in: directory, prefix: prefix)
                Overlays.shared.close()
                model.selected = Set(model.tasks.prefix(2).map(\.id))
                await pause(1)
                await open("confirm.delete-tasks", picture: prefix + "confirm-tasks", in: directory, prefix: prefix)
                Overlays.shared.dismissDialog()
                model.selected = []
                // The project's menu in the sidebar (as right-click opens it), its editor and deleting it.
                CatalogMenu.open(kind: .project, id: work.id, at: CGRect(x: 150, y: min(root.bounds.height - 160, 520), width: 0, height: 0))
                await pause(1.5)
                capture(prefix + "catalog-menu", in: directory)
                audit.write("catalog.menu", in: directory, prefix: prefix)
                Overlays.shared.close()
                model.editCatalog(.project, id: work.id)
                await pause(1.5)
                capture(prefix + "catalog-editor", in: directory)
                audit.write("catalog.editor", in: directory, prefix: prefix)
                await open("confirm.delete-catalog", picture: prefix + "confirm-catalog", in: directory, prefix: prefix)
                Overlays.shared.dismissDialog()
                model.catalogEditor = nil
            }
            // The label editor over Labels & filters.
            model.route = Route(page: .catalog)
            model.catalogEditor = CatalogEditorRequest(kind: .label, label: model.catalog.labels.first)
            await pause(1.5)
            capture(prefix + "label-editor", in: directory)
            model.catalogEditor = nil
        }
        try? JSONEncoder().encode(pageColours).write(to: directory.appendingPathComponent("pages.json"))
        defaults.set(layout, forKey: "tasks.upcoming-layout")
        defaults.set(tab, forKey: "plan.tab")
        await menuBar(model, in: directory)
        await settings(model, in: directory)
        NSApp.terminate(nil)
    }

    // feature: focus.still-going
    /// A count-up on the stand-in's session step that nobody stopped for 3 hours 12 minutes: it asks "Still going?".
    private static var forgotten: TasksApi.FocusTimer {
        .with {
            $0.name = "focusTimer"
            $0.state = .running
            $0.taskId = "s2"
            $0.day = PlanningModel.shared.today
            $0.area = "work"
            $0.startTime = Date().addingTimeInterval(-11_530)
            $0.segmentStartTime = Date().addingTimeInterval(-11_530)
            $0.askAfterSeconds = 5400
            $0.suggestedSeconds = 2700
            $0.etag = "still-going"
        }
    }

    /// Focus with the session card that asks and a record shorter than its clock ran, then the bar that asks on Today,
    /// at the first choice and at All; the stand-in's own session comes back after.
    private static func stillGoing(_ model: AppModel, in directory: URL, prefix: String) async {
        let surfaces = NativeSurfaces.shared
        let planning = PlanningModel.shared
        let running = surfaces.timer
        planning.timer = forgotten
        surfaces.timer = forgotten
        await pause(1.5)
        capture(prefix + "focus-still-going", in: directory)
        if let root = Overlays.shared.root {
            Overlays.shared.show("snapshot-records", at: CGRect(x: root.bounds.width * 0.5, y: 360, width: 0, height: 0)) {
                FocusRecordsPanel(taskId: "slides", day: planning.today)
            }
            await pause(1.5)
            capture(prefix + "focus-record-clock", in: directory)
            Overlays.shared.close()
        }
        model.route = Route(page: .today)
        await pause(1.5)
        capture(prefix + "bar-still-going", in: directory)
        surfaces.choose(TimerAsk.all)
        await pause(1)
        capture(prefix + "bar-still-going-all", in: directory)
        // The choice holds for the etag, which the next size and the menu bar window picture again.
        surfaces.choose(45)
        if let running { planning.timer = running }
        surfaces.timer = running
        await pause(0.5)
    }

    private static func pause(_ seconds: Double) async {
        try? await Task.sleep(for: .seconds(seconds))
    }

    /// Asks the view that opens surface `id` to open it (SurfaceRequest, as a click there would), then pictures the
    /// window and writes the surface's report; a confirmation reports as "confirm" and is written under `id`.
    private static func open(_ id: String, picture: String, in directory: URL, prefix: String) async {
        SurfaceRequest.shared.ask(id)
        await pause(id == "goal.picker" ? 2.5 : 1.5)
        capture(picture, in: directory)
        if id.hasPrefix("confirm.") {
            SurfaceAudit.shared.write("confirm", as: id, in: directory, prefix: prefix)
        } else {
            SurfaceAudit.shared.write(id, in: directory, prefix: prefix)
        }
    }

    /// The menu bar window's content, hosted in a plain window of its own (the status item cannot be opened here):
    /// with the stand-in's running session, then one that asks "Still going?", on a break and before a session; and the
    /// item's icons.
    private static func menuBar(_ model: AppModel, in directory: URL) async {
        let surfaces = NativeSurfaces.shared
        await surfaces.refreshTimer()
        let view = NSHostingView(rootView: MenuBarView().environment(model).environment(surfaces))
        let window = NSWindow(contentRect: NSRect(x: 80, y: 80, width: 384, height: 700), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.contentView = view
        window.orderFront(nil)
        await pause(3)
        let fit = {
            window.setContentSize(NSSize(width: 384, height: view.fittingSize.height))
            view.layoutSubtreeIfNeeded()
        }
        fit()
        await pause(0.5)
        write(view, name: "menu-bar", in: directory)
        statusItem("menu-bar-item-running", in: directory)
        let running = surfaces.timer
        surfaces.timer = forgotten
        await pause(1.2)
        fit()
        await pause(0.4)
        write(view, name: "menu-bar-still-going", in: directory)
        statusItem("menu-bar-item-still-going", in: directory)
        surfaces.timer = TasksApi.FocusTimer.with { $0.name = "focusTimer"; $0.state = .idle; $0.etag = "2" }
        surfaces.startBreak(seconds: 300, after: "Write the outline")
        await pause(1.2)
        fit()
        await pause(0.4)
        write(view, name: "menu-bar-break", in: directory)
        statusItem("menu-bar-item-break", in: directory)
        surfaces.endBreak()
        await pause(0.8)
        fit()
        await pause(0.4)
        write(view, name: "menu-bar-idle", in: directory)
        statusItem("menu-bar-item-idle", in: directory)
        window.orderOut(nil)
        // Add step with a title typed: its task and estimate chips.
        MenuAddStep.snapshotTitle = "Check the numbers with finance"
        let typed = NSHostingView(rootView: MenuBarView().environment(model).environment(surfaces))
        window.contentView = typed
        window.orderFront(nil)
        await pause(2)
        window.setContentSize(NSSize(width: 384, height: typed.fittingSize.height))
        typed.layoutSubtreeIfNeeded()
        await pause(0.5)
        write(typed, name: "menu-bar-add-step", in: directory)
        MenuAddStep.snapshotTitle = ""
        surfaces.timer = running
        window.orderOut(nil)
        icons(in: directory)
    }

    /// The menu bar item's icons, as macOS tints them on a light and a dark menu bar: the day's progress, all done,
    /// a session running and paused, and a break.
    private static func icons(in directory: URL) {
        let states: [(Double, MenuBarIcon.Center, String)] = [
            (0, .none, "4"), (0.4, .none, "3"), (1, .check, ""), (0.62, .running, "17:05"), (0.62, .pause, "17:05"), (0.3, .cup, "3:30"),
        ]
        let size = NSSize(width: 560, height: 64)
        // At the Retina menu bar's scale: two pixels a point.
        guard let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(size.width) * 2, pixelsHigh: Int(size.height) * 2,
                                            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                                            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
        else { return }
        bitmap.size = size
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        for (row, dark) in [false, true].enumerated() {
            let y = CGFloat(row) * 32
            (dark ? NSColor(white: 0.16, alpha: 1) : NSColor(white: 0.93, alpha: 1)).setFill()
            NSRect(x: 0, y: y, width: size.width, height: 32).fill()
            let ink = dark ? NSColor.white : NSColor.black
            for (index, state) in states.enumerated() {
                let x = 14 + CGFloat(index) * 90
                let icon = MenuBarIcon.image(progress: state.0, center: state.1)
                let tinted = NSImage(size: icon.size, flipped: false) { rect in
                    icon.draw(in: rect)
                    ink.set()
                    rect.fill(using: .sourceAtop)
                    return true
                }
                let box = NSRect(x: x + (18 - icon.size.width) / 2, y: y + 7 + (18 - icon.size.height) / 2,
                                 width: icon.size.width, height: icon.size.height)
                tinted.draw(in: box)
                (state.2 as NSString).draw(at: NSPoint(x: x + 23, y: y + 8), withAttributes: [
                    .font: NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .regular), .foregroundColor: ink,
                ])
            }
        }
        NSGraphicsContext.restoreGraphicsState()
        try? bitmap.representation(using: .png, properties: [:])?.write(to: directory.appendingPathComponent("menu-bar-icons.png"))
    }

    /// The real status item as AppKit draws it in the menu bar (the label SwiftUI makes from MenuBarLabel) at the
    /// screen's scale, and what its image holds (size, template, pixel representations) in menu-bar-item.txt.
    private static func statusItem(_ name: String, in directory: URL) {
        let views = NSApp.windows.flatMap { window -> [NSView] in
            var found: [NSView] = []
            var stack = [window.contentView].compactMap { $0 }
            while let view = stack.popLast() {
                stack.append(contentsOf: view.subviews)
                found.append(view)
            }
            return found
        }
        guard let button = views.compactMap({ $0 as? NSStatusBarButton }).first else { return }
        write(button, name: name, in: directory)
        let reps = button.image?.representations.map { "\(type(of: $0)) \($0.pixelsWide)x\($0.pixelsHigh)" } ?? []
        let note = "\(name): '\(button.title)' \(button.frame.size) image \(button.image?.size ?? .zero) "
            + "template=\(button.image?.isTemplate ?? false) reps=\(reps.joined(separator: ", "))\n"
        let file = directory.appendingPathComponent("menu-bar-item.txt")
        let previous = (try? String(contentsOf: file, encoding: .utf8)) ?? ""
        try? (previous + note).write(to: file, atomically: true, encoding: .utf8)
    }

    /// The Settings window's content, General and Account, in a plain window of its own.
    private static func settings(_ model: AppModel, in directory: URL) async {
        let view = NSHostingView(rootView: SettingsView().environment(model))
        let window = NSWindow(contentRect: NSRect(x: 80, y: 80, width: 580, height: 540), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.contentView = view
        window.orderFront(nil)
        await pause(2)
        write(view, name: "settings", in: directory)
        window.orderOut(nil)
    }

    @discardableResult
    private static func capture(_ name: String, in directory: URL) -> NSBitmapImageRep? {
        guard let window = mainWindow(), let view = window.contentView?.superview ?? window.contentView else { return nil }
        return write(view, name: name, in: directory)
    }

    /// A page without a dialog over it, whose own area must show something.
    private static func capturePage(_ name: String, in directory: URL) {
        pageColours[name] = capture(name, in: directory).map { coloursOfPage($0) } ?? 0
    }

    @discardableResult
    private static func write(_ view: NSView, name: String, in directory: URL) -> NSBitmapImageRep? {
        let bounds = view.bounds
        guard let picture = view.bitmapImageRepForCachingDisplay(in: bounds) else { return nil }
        let effects = scrollEdgeEffects(in: view)
        effects.forEach { $0.isHidden = true }
        view.cacheDisplay(in: bounds, to: picture)
        effects.forEach { $0.isHidden = false }
        try? picture.representation(using: .png, properties: [:])?.write(to: directory.appendingPathComponent("\(name).png"))
        return picture
    }

    /// What macOS 26 lays over a scroll view that reaches the title bar (NSScrollPocket and its BackdropView): its
    /// backdrop layer samples the window behind it, which only the window server can draw, and cacheDisplay then leaves
    /// out the scroll view and everything under it. Every page scrolls up there; the sidebar starts lower.
    private static func scrollEdgeEffects(in view: NSView) -> [NSView] {
        var found: [NSView] = []
        for part in view.subviews {
            let kind = String(describing: type(of: part))
            if view is NSScrollView, !part.isHidden, kind.contains("Pocket") || kind.contains("Backdrop") {
                found.append(part)
            } else {
                found += scrollEdgeEffects(in: part)
            }
        }
        return found
    }

    /// The colours in a page's own area: right of the sidebar, under the title bar and above the focus bar.
    private static func coloursOfPage(_ picture: NSBitmapImageRep) -> Int {
        guard let bytes = picture.bitmapData, picture.size.width > 0 else { return 0 }
        let scale = Double(picture.pixelsWide) / picture.size.width
        let pixel = picture.bitsPerPixel / 8
        var colours = Set<[UInt8]>()
        for y in stride(from: Int(40 * scale), to: picture.pixelsHigh - Int(90 * scale), by: 2) {
            for x in stride(from: Int(260 * scale), to: picture.pixelsWide - Int(20 * scale), by: 2) {
                let start = y * picture.bytesPerRow + x * pixel
                colours.insert((0 ..< pixel).map { bytes[start + $0] })
            }
        }
        return colours.count
    }

    /// Sizes the main window's content. A screen shorter than the size (a CI runner's) would clip the window to itself
    /// and shrink the dialogs measured against the surface spec, so in a snapshot run the window's class keeps any
    /// frame it is given (an override of constrainFrameRect on that class only; this run quits when it is done).
    private static func resize(to size: NSSize) {
        guard let window = mainWindow() else { return }
        window.setContentSize(size)
        guard let content = window.contentView, content.frame.height + 0.5 < size.height else { return }
        let selector = #selector(NSWindow.constrainFrameRect(_:to:))
        if let method = class_getInstanceMethod(NSWindow.self, selector) {
            let keep: @convention(block) (NSWindow, NSRect, NSScreen?) -> NSRect = { _, rect, _ in rect }
            class_replaceMethod(type(of: window), selector, imp_implementationWithBlock(keep), method_getTypeEncoding(method))
        }
        window.setContentSize(size)
    }

    private static func mainWindow() -> NSWindow? {
        NSApp.windows.first { $0.isVisible && $0.frame.width >= 600 && !($0 is NSPanel) }
    }
}
