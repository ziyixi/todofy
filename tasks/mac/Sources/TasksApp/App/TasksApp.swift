import AppKit
#if canImport(Sparkle)
import Sparkle
#endif
import SwiftUI
import TasksKit

@main
struct TasksApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var model = AppModel()
    @State private var surfaces = NativeSurfaces.shared
    private let updater = Updater.shared

    var body: some Scene {
        Window("Tasks", id: "main") {
            RootView()
                .environment(model)
                .environment(surfaces)
                .onOpenURL { url in model.open(url) }
                .frame(minWidth: 720, minHeight: 520)
        }
        .defaultSize(width: 1320, height: 820)
        // The app draws the whole window; the system keeps only the window buttons (RootView, WindowDragArea).
        .windowStyle(.hiddenTitleBar)
        .commands {
            CommandGroup(after: .appInfo) {
                Button("Check for Updates…") { updater.checkForUpdates() }.disabled(!updater.available)
            }
            CommandGroup(replacing: .newItem) {
                Button("New Task") { model.addTask() }.keyboardShortcut("n", modifiers: .command)
            }
            CommandMenu("Go") {
                ForEach([Page.inbox, .today, .upcoming, .mail, .goals, .plan, .focus, .gtd], id: \.self) { page in
                    Button(page.rawValue.capitalized == "Gtd" ? "GTD" : page.rawValue.capitalized) {
                        model.route = Route(page: page)
                    }
                }
                Divider()
                Button("Refresh") { Task { await model.refreshAll() } }
            }
        }

        // feature: mac.menu-bar
        MenuBarExtra {
            MenuBarView()
                .environment(model)
                .environment(surfaces)
        } label: {
            MenuBarLabel().environment(surfaces)
        }
        .menuBarExtraStyle(.window)

        Settings {
            SettingsView()
                .environment(model)
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        CredentialImport.run()
        NSApp.setActivationPolicy(.regular)
        Task { @MainActor in
            NativeSurfaces.shared.installNotificationDelegate()
            IdleWatcher.shared.start()
            Updater.shared.startReporting()
            await NativeSurfaces.shared.refreshToday()
            // Today, the badge, the widget and the menu bar stay current while the window is closed.
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(300))
                await NativeSurfaces.shared.refreshToday()
            }
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

/// A credential file the owner's setup step left (Application Support/…/credential.json, mode 0600) moves into the
/// Keychain (`CredentialStore`) on launch and is deleted.
enum CredentialImport {
    static var url: URL {
        WidgetSnapshot.url.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("credential.json")
    }

    static func run() {
        guard let data = try? Data(contentsOf: url) else { return }
        struct File: Decodable { var clientId: String; var clientSecret: String }
        guard let file = try? JSONDecoder().decode(File.self, from: data), !file.clientId.isEmpty, !file.clientSecret.isEmpty
        else { return }
        do {
            try TasksConnection.update(.serviceToken(clientId: file.clientId, clientSecret: file.clientSecret))
            try? FileManager.default.removeItem(at: url)
        } catch {
            // Keep credential.json if the Keychain write fails so the next launch can retry.
        }
    }
}

// feature: mac.updates
/// Sparkle's updater (appcast on the fixed `tasks-mac-appcast` release), started only in a build that carries the
/// release signing key. A build without Sparkle (a SwiftPM compile check) has no updater.
///
/// Sparkle checks hourly and downloads an update by itself, but on its own installs it only when the app quits, and the
/// app runs from login to logout: a downloaded update waited for days and newer releases were never taken. So the
/// updater takes over the install (`willInstallUpdateOnQuit`) and installs and relaunches as soon as nobody is using
/// the app (`UpdateTiming`): when it is in the background, or the Mac has had no input for ten minutes, and nothing
/// unsaved is open (`holds`, which RootView sets). It also reports the running version to
/// Tasks, which tells Home when the app keeps running behind the feed (`startReporting`).
@MainActor
final class Updater {
    static let shared = Updater()
    /// While true the update waits (an open form, unsaved text); RootView sets it.
    var holds: () -> Bool = { false }
    private var reporting: Task<Void, Never>?

    /// Reports the running version to Tasks at launch and every half hour while the app runs (`VersionReport`), so
    /// that Home hears of an app that keeps running behind the update feed. A failed report waits for the next. A
    /// build without a release's version (a SwiftPM compile check) reports nothing.
    func startReporting() {
        guard reporting == nil, let values = VersionReport.values(Bundle.main.infoDictionary) else { return }
        reporting = Task { @MainActor in
            while !Task.isCancelled {
                _ = try? await TasksConnection.shared.updateMacApp(.with {
                    $0.macApp = .with {
                        $0.name = "macApp"
                        $0.version = values.version
                        $0.build = values.build
                    }
                    $0.updateMask = ["version", "build"]
                })
                try? await Task.sleep(for: .seconds(VersionReport.every))
            }
        }
    }

    #if canImport(Sparkle)
    private var controller: SPUStandardUpdaterController?
    private let delegate = Delegate()
    private var install: (() -> Void)?
    private var timer: Timer?

    var available: Bool { controller != nil }

    private init() {
        let key = Bundle.main.object(forInfoDictionaryKey: "SUPublicEDKey") as? String ?? ""
        if !key.trimmingCharacters(in: .whitespaces).isEmpty {
            controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: delegate, userDriverDelegate: nil)
            _ = NotificationCenter.default.addObserver(forName: NSApplication.didResignActiveNotification, object: nil,
                                                   queue: .main) { _ in
                Task { @MainActor in Updater.shared.installIfUnused() }
            }
        }
    }

    func checkForUpdates() { controller?.updater.checkForUpdates() }

    var automatic: Bool {
        get { controller?.updater.automaticallyChecksForUpdates ?? false }
        set { controller?.updater.automaticallyChecksForUpdates = newValue }
    }

    /// A downloaded update is ready: install it now if the app is unused, else when it next is (checked on leaving
    /// the foreground and every minute).
    fileprivate func ready(_ handler: @escaping () -> Void) {
        install = handler
        installIfUnused()
        if install != nil, timer == nil {
            timer = Timer.scheduledTimer(withTimeInterval: 60, repeats: true) { _ in
                Task { @MainActor in Updater.shared.installIfUnused() }
            }
        }
    }

    private func installIfUnused() {
        guard let handler = install else { return }
        let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
        guard UpdateTiming.unused(active: NSApp.isActive, idleSeconds: idle, holding: holds()) else { return }
        install = nil
        timer?.invalidate()
        timer = nil
        handler()
    }

    private final class Delegate: NSObject, SPUUpdaterDelegate {
        func updater(_ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
                     immediateInstallationBlock immediateInstallHandler: @escaping () -> Void) -> Bool {
            Task { @MainActor in Updater.shared.ready(immediateInstallHandler) }
            return true
        }
    }
    #else
    var available: Bool { false }
    private init() {}
    func checkForUpdates() {}
    var automatic: Bool {
        get { false }
        set {}
    }
    #endif
}

private struct HoldsUpdate: ViewModifier {
    let unsaved: Bool
    @State private var text = UnsavedText()

    func body(content: Content) -> some View {
        content
            .onChange(of: unsaved, initial: true) { _, now in text.held = now }
            .onDisappear { text.held = false }
    }
}

extension View {
    /// While `unsaved`, the update that relaunches the app waits (`Updater`): the view has text that is saved nowhere.
    func holdsUpdate(_ unsaved: Bool) -> some View { modifier(HoldsUpdate(unsaved: unsaved)) }
}

extension AppModel {
    /// Whether a relaunch now would lose something: an open form (task details, a catalog, goal, progress or mail
    /// categories editor), a new task's kept draft or a goal form's, text a page has not saved, or a running break.
    var hasUnsavedWork: Bool {
        editor != nil || catalogEditor != nil || keptDraft != nil || Overlays.shared.sheet != nil || UnsavedText.any
            || !KeptGoalForms.shared.isEmpty || NativeSurfaces.shared.breakEnd != nil
    }

    /// A deep link: `ziyixi-tasks://today`, `ziyixi-tasks://project/<id>`, `ziyixi-tasks://task/<id>`.
    func open(_ url: URL) {
        if url.host == "task", let id = url.pathComponents.dropFirst().first {
            Task { await openTask(id) }
        } else if url.host == "add" {
            addTask()
        } else if let route = Route(url: url) {
            self.route = route
        }
        NSApp.activate(ignoringOtherApps: true)
    }
}
