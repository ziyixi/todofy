import Foundation

// feature: mac.updates
/// When the Mac app installs a downloaded update and relaunches (Updater in TasksApp.swift): only while nobody is
/// using it, so that a relaunch never interrupts typing or drops an open task's unsaved form.
public enum UpdateTiming {
    /// Seconds without keyboard or pointer input after which a frontmost app counts as unused.
    public static let awayAfter: TimeInterval = 600

    /// Unused: in the background, or frontmost on a Mac nobody has touched for `awayAfter`; never while task details
    /// are open.
    public static func unused(active: Bool, idleSeconds: TimeInterval, holding: Bool) -> Bool {
        !holding && (!active || idleSeconds >= awayAfter)
    }
}
