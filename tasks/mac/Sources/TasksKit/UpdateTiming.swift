import Foundation

// feature: mac.updates
/// When the Mac app installs a downloaded update and relaunches (Updater in TasksApp.swift): only while nobody is
/// using it, so that a relaunch never interrupts typing or drops a form or text that is not saved (`UnsavedText`).
public enum UpdateTiming {
    /// Seconds without keyboard or pointer input after which a frontmost app counts as unused.
    public static let awayAfter: TimeInterval = 600

    /// Unused: in the background, or frontmost on a Mac nobody has touched for `awayAfter`; never while something
    /// unsaved is open (`holding`).
    public static func unused(active: Bool, idleSeconds: TimeInterval, holding: Bool) -> Bool {
        !holding && (!active || idleSeconds >= awayAfter)
    }
}

/// Text typed into a page that is saved nowhere yet: Quick edit, a weekly bet, new steps. The view keeps one in its
/// state and turns `held` on while there is something to lose; one whose view has gone counts no more.
@MainActor
public final class UnsavedText {
    private struct Holder { weak var value: UnsavedText? }
    private static var holders: [Holder] = []

    public init() {}

    public var held = false {
        didSet {
            guard held != oldValue else { return }
            Self.holders.removeAll { $0.value == nil || $0.value === self }
            if held { Self.holders.append(Holder(value: self)) }
        }
    }

    /// Whether any view holds unsaved text.
    public static var any: Bool { holders.contains { $0.value != nil } }
}

/// What the Mac app reports to Tasks about itself (UpdateMacApp): the version and build in its bundle. Tasks compares
/// the build with the update feed's newest release and tells Home when the app keeps running behind it.
public enum VersionReport {
    /// How often the app reports while it runs (Tasks counts the time behind from these reports).
    public static let every: TimeInterval = 1800

    /// The bundle's `CFBundleShortVersionString` and `CFBundleVersion`; nil when either is missing or is not what a
    /// release carries (two to four numbers; a whole build from 1 to 1,000,000,000), as in a SwiftPM build.
    public static func values(_ info: [String: Any]?) -> (version: String, build: Int)? {
        guard let version = info?["CFBundleShortVersionString"] as? String,
              let text = info?["CFBundleVersion"] as? String, let build = Int(text), (1...1_000_000_000).contains(build)
        else { return nil }
        let parts = version.split(separator: ".", omittingEmptySubsequences: false)
        let numbers = parts.allSatisfy { !$0.isEmpty && $0.count <= 9 && $0.allSatisfy(\.isASCII) && $0.allSatisfy(\.isNumber) }
        guard (2...4).contains(parts.count), numbers else { return nil }
        return (version, build)
    }
}
