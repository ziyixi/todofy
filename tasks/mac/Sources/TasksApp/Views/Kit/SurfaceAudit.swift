import AppKit
import SwiftUI
import TasksKit

/// What each open dialog, popup and menu draws, for the shared surface spec (tasks/parity/fixtures/surfaces.json,
/// checked by tasks/parity/check_surfaces.py): the surface's size, and every kit control in it with its kind and the
/// label a person reads beside it. The web reads the same from its page (web/test/browser/surfaces.ts).
///
/// Only a development build that takes window pictures (`TASKS_SNAPSHOT_DIR`, App/PreviewSnapshots.swift) records;
/// everywhere else the modifiers below add nothing to the view.
@MainActor
final class SurfaceAudit {
    static let shared = SurfaceAudit()

    nonisolated static let enabled: Bool = {
        guard TasksServer.isDevelopment, let path = ProcessInfo.processInfo.environment["TASKS_SNAPSHOT_DIR"] else { return false }
        return !path.isEmpty
    }()

    struct Control {
        var kind: String
        var label: String
        var frame: CGRect
    }

    private var sizes: [String: CGSize] = [:]
    private var titles: [String: String] = [:]
    private var controls: [String: [UUID: Control]] = [:]

    func surface(_ id: String, size: CGSize, title: String?) {
        sizes[id] = size
        titles[id] = title
    }

    func control(_ key: UUID, in surface: String, _ control: Control?) {
        controls[surface, default: [:]][key] = control
    }

    /// The surface's report, as the web's `SurfaceReport`: size in points, then its controls top to bottom and left to
    /// right (rows within 4 pt count as one line).
    func report(_ id: String) -> [String: Any]? {
        guard let size = sizes[id] else { return nil }
        let sorted = (controls[id] ?? [:]).values.sorted { first, second in
            if abs(first.frame.minY - second.frame.minY) > 4 { return first.frame.minY < second.frame.minY }
            return first.frame.minX < second.frame.minX
        }
        var report: [String: Any] = [
            "width": Int(size.width.rounded()),
            "height": Int(size.height.rounded()),
            "controls": sorted.map { ["kind": $0.kind, "label": $0.label] },
        ]
        if let title = titles[id] { report["title"] = title }
        return report
    }

    /// Writes `<name>.surface.json` beside the window pictures: the report of surface `id` (the root's own id, such as
    /// "confirm") as spec surface `spec` (such as "confirm.delete-task").
    func write(_ id: String, as spec: String? = nil, in directory: URL, prefix: String = "") {
        guard var report = report(id) else { return }
        let name = spec ?? id
        report["id"] = name
        guard let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]) else { return }
        try? data.write(to: directory.appendingPathComponent("\(prefix)\(name).surface.json"))
    }
}

/// A snapshot scene's ask (App/PreviewSnapshots.swift) that the view which opens surface `id` open it, as a click on
/// its control would: the view carries `opensSurface(id) { ... }`.
@MainActor @Observable
final class SurfaceRequest {
    static let shared = SurfaceRequest()
    private(set) var id: String?

    func ask(_ id: String) {
        self.id = id
    }

    /// True once, for the view that opens `id`.
    func take(_ id: String) -> Bool {
        guard self.id == id else { return false }
        self.id = nil
        return true
    }
}

private struct SurfaceOpener: ViewModifier {
    let id: String
    let open: () -> Void
    @State private var request = SurfaceRequest.shared

    func body(content: Content) -> some View {
        if SurfaceAudit.enabled {
            content.onChange(of: request.id, initial: true) { _, asked in
                if asked == id, request.take(id) { open() }
            }
        } else {
            content
        }
    }
}

private struct AuditSurfaceKey: EnvironmentKey {
    static let defaultValue: String? = nil
}

private struct AuditLabelKey: EnvironmentKey {
    static let defaultValue: String? = nil
}

private struct AuditClaimedKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// The surface (a `surfaces.json` id) the view is drawn in.
    var auditSurface: String? {
        get { self[AuditSurfaceKey.self] }
        set { self[AuditSurfaceKey.self] = newValue }
    }

    /// The label of the row a control sits in (PropertyRow's title), which names the control as the web's property
    /// heading does.
    var auditLabel: String? {
        get { self[AuditLabelKey.self] }
        set { self[AuditLabelKey.self] = newValue }
    }

    /// Inside a reported control: the parts it is drawn from (its button's style) do not report again.
    fileprivate var auditClaimed: Bool {
        get { self[AuditClaimedKey.self] }
        set { self[AuditClaimedKey.self] = newValue }
    }
}

private struct AuditSurface: ViewModifier {
    let id: String
    let title: String?

    func body(content: Content) -> some View {
        if SurfaceAudit.enabled {
            content
                .environment(\.auditSurface, id)
                .onGeometryChange(for: CGSize.self) { $0.size } action: { size in
                    SurfaceAudit.shared.surface(id, size: size, title: title)
                }
        } else {
            content
        }
    }
}

private struct AuditControl: ViewModifier {
    let kind: String
    let label: String
    @Environment(\.auditSurface) private var surface
    @Environment(\.auditLabel) private var row
    @Environment(\.auditClaimed) private var claimed
    @State private var key = UUID()

    func body(content: Content) -> some View {
        if SurfaceAudit.enabled, let surface, !claimed {
            let label = row.flatMap { $0.isEmpty ? nil : $0 } ?? label
            content
                .environment(\.auditClaimed, true)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { frame in
                    SurfaceAudit.shared.control(key, in: surface, .init(kind: kind, label: label, frame: frame))
                }
                .onDisappear { SurfaceAudit.shared.control(key, in: surface, nil) }
        } else {
            content
        }
    }
}

extension View {
    /// A surface's root: its controls report to it, and it reports its size.
    /// `title` is the words its heading shows, where the spec compares them (a confirmation's question).
    func auditSurface(_ id: String, title: String? = nil) -> some View {
        modifier(AuditSurface(id: id, title: title))
    }

    /// Reports this control to its surface: its kind (the shared vocabulary of surfaces.json: text, number, select,
    /// picker, segmented, switch, checkbox, menu, item, tab, button.<kind>) and its own label, which a row's label
    /// replaces.
    func auditControl(_ kind: String, label: String = "") -> some View {
        modifier(AuditControl(kind: kind, label: label))
    }

    /// A control that shows only under the pointer reports only while it shows, as the web's check passes over one at
    /// opacity 0.
    func auditShown(_ shown: Bool) -> some View {
        transformEnvironment(\.auditClaimed) { claimed in if !shown { claimed = true } }
    }

    /// Opens surface `id` when a snapshot scene asks for it (SurfaceRequest); nothing outside a snapshot run.
    func opensSurface(_ id: String, _ open: @escaping () -> Void) -> some View {
        modifier(SurfaceOpener(id: id, open: open))
    }

    /// Names the controls inside as a row's label does.
    func auditLabel(_ label: String) -> some View {
        environment(\.auditLabel, label)
    }
}
