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
@MainActor
final class Updater {
    static let shared = Updater()
    #if canImport(Sparkle)
    private var controller: SPUStandardUpdaterController?

    var available: Bool { controller != nil }

    private init() {
        let key = Bundle.main.object(forInfoDictionaryKey: "SUPublicEDKey") as? String ?? ""
        if !key.trimmingCharacters(in: .whitespaces).isEmpty {
            controller = SPUStandardUpdaterController(startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
        }
    }

    func checkForUpdates() { controller?.updater.checkForUpdates() }

    var automatic: Bool {
        get { controller?.updater.automaticallyChecksForUpdates ?? false }
        set { controller?.updater.automaticallyChecksForUpdates = newValue }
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

extension AppModel {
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
