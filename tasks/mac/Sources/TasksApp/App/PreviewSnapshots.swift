import AppKit
import SwiftUI
import TasksKit

/// Window pictures of a development build against the stand-in API (tasks/mac/scripts/preview.py, synthetic data):
/// with `TASKS_SNAPSHOT_DIR` set, the app shows the main pages, a task's details and the menu bar window, writes each
/// as a PNG there and quits. It never runs against production (TasksServer.isDevelopment).
@MainActor
enum PreviewSnapshots {
    static var directory: URL? {
        guard TasksServer.isDevelopment, let path = ProcessInfo.processInfo.environment["TASKS_SNAPSHOT_DIR"], !path.isEmpty
        else { return nil }
        return URL(fileURLWithPath: path, isDirectory: true)
    }

    static func run(_ model: AppModel) async {
        guard let directory else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        mainWindow()?.setContentSize(NSSize(width: 1440, height: 900))
        let pages: [(String, Page)] = [("today", .today), ("inbox", .inbox), ("upcoming", .upcoming), ("plan", .plan),
                                       ("focus", .focus)]
        for (name, page) in pages {
            model.editor = nil
            model.route = Route(page: page)
            await pause(2)
            capture(name, in: directory)
        }
        // The Upcoming board too, then the layout as it was.
        let defaults = UserDefaults.standard
        let layout = defaults.string(forKey: "tasks.upcoming-layout")
        defaults.set("board", forKey: "tasks.upcoming-layout")
        model.route = Route(page: .upcoming)
        await pause(1.5)
        capture("upcoming-board", in: directory)
        defaults.set(layout, forKey: "tasks.upcoming-layout")
        model.route = Route(page: .today)
        await pause(1.5)
        if let first = model.tasks.first(where: { $0.childCount > 0 }) ?? model.tasks.first {
            await model.openTask(first.id)
            await pause(2)
            capture("today-details", in: directory)
        }
        await menuBar(model, in: directory)
        NSApp.terminate(nil)
    }

    private static func pause(_ seconds: Double) async {
        try? await Task.sleep(for: .seconds(seconds))
    }

    /// The menu bar window's content, hosted in a plain window of its own (the status item cannot be opened here).
    private static func menuBar(_ model: AppModel, in directory: URL) async {
        let surfaces = NativeSurfaces.shared
        await surfaces.refreshTimer()
        let view = NSHostingView(rootView: MenuBarView().environment(model).environment(surfaces))
        let window = NSWindow(contentRect: NSRect(x: 80, y: 80, width: 384, height: 600), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.contentView = view
        window.orderFront(nil)
        await pause(2.5)
        window.setContentSize(NSSize(width: 384, height: view.fittingSize.height))
        view.layoutSubtreeIfNeeded()
        await pause(0.5)
        write(view, name: "menu-bar", in: directory)
        window.orderOut(nil)
    }

    private static func capture(_ name: String, in directory: URL) {
        guard let window = mainWindow(), let view = window.contentView?.superview ?? window.contentView else { return }
        write(view, name: name, in: directory)
    }

    private static func write(_ view: NSView, name: String, in directory: URL) {
        let bounds = view.bounds
        guard let picture = view.bitmapImageRepForCachingDisplay(in: bounds) else { return }
        view.cacheDisplay(in: bounds, to: picture)
        try? picture.representation(using: .png, properties: [:])?.write(to: directory.appendingPathComponent("\(name).png"))
    }

    private static func mainWindow() -> NSWindow? {
        NSApp.windows.first { $0.isVisible && $0.frame.width >= 600 && !($0 is NSPanel) }
    }
}
