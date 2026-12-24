import AppKit
import ServiceManagement
import SwiftUI
import TasksKit
import WebKit

/// Settings: General (Dock badge, reminders, open at login), Account (how the app signs in) and Updates, drawn with
/// the app's own tabs, rows and switches. The window has its own popup layer for the selects.
struct SettingsView: View {
    @State private var tab = "general"

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            KitTabs(selection: $tab, options: [("general", "General", nil), ("account", "Account", nil), ("updates", "Updates", nil)])
                .padding(.horizontal, 24)
                .padding(.top, 10)
            ScrollView {
                Group {
                    switch tab {
                    case "account": AccountSetup()
                    case "updates": UpdateSettings()
                    default: GeneralSettings()
                    }
                }
                .padding(24)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .frame(width: 580, height: 540)
        .background(Palette.surface)
        .buttonStyle(.kitBare)
        .overlay { OverlayLayer() }
    }
}

/// A titled group of settings rows in one paper card, hairlines between rows.
struct SettingsGroup<Content: View>: View {
    let title: String
    var note = ""
    @ViewBuilder var content: () -> Content

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(Palette.muted)
            VStack(alignment: .leading, spacing: 0) {
                content()
            }
            .padding(.horizontal, 14)
            .kitCard(radius: 12)
            if !note.isEmpty {
                Text(note).font(.system(size: 12)).foregroundStyle(Palette.subtle).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// One setting: its title and an optional explanation on the left, its control on the right.
struct SettingsRow<Control: View>: View {
    let title: String
    var detail = ""
    var last = false
    @ViewBuilder var control: () -> Control

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title).font(.system(size: 13.5)).foregroundStyle(Palette.fg)
                if !detail.isEmpty {
                    Text(detail).font(.system(size: 12)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 12)
            control()
        }
        .padding(.vertical, 11)
        .overlay(alignment: .bottom) {
            if !last { Rectangle().fill(Palette.line).frame(height: 1) }
        }
    }
}

struct GeneralSettings: View {
    @AppStorage("native.dockBadge") private var dockBadge = true
    @AppStorage("native.notifications") private var notifications = true
    @State private var openAtLogin = SMAppService.mainApp.status == .enabled
    @State private var idle = IdleWatcher.shared
    @State private var error = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            SettingsGroup(title: "This Mac") {
                SettingsRow(title: "Show Today's count on the Dock icon") {
                    KitSwitch(isOn: $dockBadge, label: "Show Today's count on the Dock icon", showLabel: false)
                }
                SettingsRow(title: "Show reminders on this Mac") {
                    KitSwitch(isOn: $notifications, label: "Show reminders on this Mac", showLabel: false)
                }
                SettingsRow(title: "Pause a count-up when I'm away") {
                    KitSwitch(isOn: Binding(get: { idle.enabled }, set: { idle.enabled = $0 }),
                              label: "Pause a count-up when I'm away", showLabel: false)
                }
                // feature: mac.login-item
                SettingsRow(title: "Open at login", detail: error, last: true) {
                    KitSwitch(isOn: Binding(get: { openAtLogin }, set: { value in
                        do {
                            if value { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
                            openAtLogin = value
                            error = ""
                        } catch {
                            self.error = error.localizedDescription
                        }
                    }), label: "Open at login", showLabel: false)
                }
            }
            ReminderSettingsSection()
        }
        .onChange(of: dockBadge) {
            NativeSurfaces.shared.syncDockBadge()
            Task { await NativeSurfaces.shared.refreshToday() }
        }
        .onChange(of: notifications) { NativeSurfaces.shared.scheduleNotifications() }
    }
}

// feature: reminders.settings
/// What Tasks reminds about, for the whole account: the web's Notifications dialog edits the same settings, and the
/// iPhone's pushes follow them as this Mac's notifications do.
struct ReminderSettingsSection: View {
    @State private var surfaces = NativeSurfaces.shared
    @State private var saving = false
    @State private var error = ""

    var body: some View {
        let values = surfaces.reminders
        SettingsGroup(title: "Reminders", note: error.isEmpty ? "These settings are shared with the web app and your other devices." : error) {
            SettingsRow(title: "Tasks with a time") {
                HStack(spacing: 10) {
                    KitSelect(selection: Binding(get: { values.leadMinutes }, set: { value in save { $0.leadMinutes = value } }),
                              options: ReminderPlan.leads.map { KitOption(value: $0.minutes, title: $0.label) }, width: 200)
                        .frame(width: 170)
                        .disabled(!values.timed)
                        .opacity(values.timed ? 1 : 0.5)
                    KitSwitch(isOn: Binding(get: { values.timed }, set: { value in save { $0.timed = value } }),
                              label: "Tasks with a time", showLabel: false)
                }
            }
            SettingsRow(title: "Summary of Today", last: true) {
                HStack(spacing: 10) {
                    KitSelect(selection: Binding(get: { values.summaryHour }, set: { value in save { $0.summaryHour = value } }),
                              options: (0..<24).map { KitOption(value: $0, title: Self.hourLabel($0)) }, width: 160)
                        .frame(width: 170)
                        .disabled(!values.dailySummary)
                        .opacity(values.dailySummary ? 1 : 0.5)
                    KitSwitch(isOn: Binding(get: { values.dailySummary }, set: { value in save { $0.dailySummary = value } }),
                              label: "Summary of Today", showLabel: false)
                }
            }
        }
        .disabled(saving)
        .task { await surfaces.refreshReminders() }
    }

    static func hourLabel(_ hour: Int) -> String {
        var parts = DateComponents()
        parts.year = 2000
        parts.month = 1
        parts.day = 1
        parts.hour = hour
        parts.minute = 0
        let date = Calendar(identifier: .gregorian).date(from: parts) ?? Date()
        return date.formatted(Date.FormatStyle(date: .omitted, time: .shortened, locale: TaskDates.english))
    }

    private func save(_ change: (inout ReminderPlan.Values) -> Void) {
        var values = surfaces.reminders
        change(&values)
        saving = true
        Task {
            defer { saving = false }
            do {
                try await surfaces.saveReminders(values)
                error = ""
            } catch {
                self.error = describeError(error)
            }
        }
    }
}

struct UpdateSettings: View {
    @State private var automatic = Updater.shared.automatic

    var body: some View {
        let info = Bundle.main.infoDictionary ?? [:]
        VStack(alignment: .leading, spacing: 22) {
            SettingsGroup(title: "This build", note: Updater.shared.available ? ""
                : "This build has no update key (a local build); updates come with the released app.") {
                SettingsRow(title: "Version") {
                    Text("\(info["CFBundleShortVersionString"] ?? "") (\(info["CFBundleVersion"] ?? ""))")
                        .font(.system(size: 13)).monospacedDigit().foregroundStyle(Palette.muted).textSelection(.enabled)
                }
                SettingsRow(title: "Source", last: true) {
                    Text(String((info["TasksSourceCommit"] as? String ?? "").prefix(12)))
                        .font(.system(size: 12.5, design: .monospaced)).foregroundStyle(Palette.muted).textSelection(.enabled)
                }
            }
            SettingsGroup(title: "Updates") {
                SettingsRow(title: "Check for updates automatically") {
                    KitSwitch(isOn: Binding(get: { automatic }, set: { value in
                        Updater.shared.automatic = value
                        automatic = value
                    }), label: "Check for updates automatically", showLabel: false)
                    .disabled(!Updater.shared.available)
                }
                SettingsRow(title: "Check now", last: true) {
                    Button("Check for Updates…") { Updater.shared.checkForUpdates() }
                        .buttonStyle(.kit(.secondary, small: true))
                        .disabled(!Updater.shared.available)
                }
            }
        }
    }
}

// feature: mac.sign-in
/// How the app reaches Tasks. A Cloudflare Access service token (never expires) is the normal way; signing in once
/// in a browser window is the fallback, valid for Access' session length. `compact` is the panel the main window shows
/// when Tasks needs a sign-in.
struct AccountSetup: View {
    @Environment(AppModel.self) private var model
    var compact = false
    @State private var clientId = ""
    @State private var clientSecret = ""
    @State private var server = UserDefaults.standard.string(forKey: "apiURL") ?? ""
    @State private var status = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            if compact {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Sign in to Tasks").font(.system(size: 16, weight: .semibold)).foregroundStyle(Palette.fg)
                    Text("Tasks needs you to sign in again.").font(.system(size: 13)).foregroundStyle(Palette.warn)
                }
            }
            HStack(spacing: 8) {
                Image(systemName: TasksConnection.credential == .none ? "person.crop.circle.badge.exclamationmark" : "checkmark.seal")
                    .font(.system(size: 14))
                    .foregroundStyle(TasksConnection.credential == .none ? Palette.warn : Palette.ok)
                Text(describe(TasksConnection.credential)).font(.system(size: 13.5)).foregroundStyle(Palette.fg)
                if !compact, model.needsSignIn {
                    KitChip(title: "Sign in again", tone: .warn).fixedSize()
                }
            }
            SettingsGroup(title: "Service token", note: "A token never expires; the app keeps it in the Keychain.") {
                VStack(alignment: .leading, spacing: 8) {
                    KitTextField(prompt: "Client ID", text: $clientId, icon: "person.badge.key")
                    KitTextField(prompt: "Client secret", text: $clientSecret, icon: "key", secure: true)
                    HStack {
                        Spacer()
                        Button("Save token") {
                            save(.serviceToken(clientId: clientId.trimmingCharacters(in: .whitespaces),
                                               clientSecret: clientSecret.trimmingCharacters(in: .whitespaces)))
                        }
                        .buttonStyle(.kit(.primary, small: true))
                        .disabled(clientId.isEmpty || clientSecret.isEmpty)
                    }
                }
                .padding(.vertical, 12)
            }
            SettingsGroup(title: "Browser sign-in") {
                SettingsRow(title: "Sign in with Cloudflare Access", detail: "Opens the sign-in page in its own window.") {
                    Button("Sign in…") {
                        BrowserSignInWindow.open { cookie in save(.session(cookie: cookie)) }
                    }
                    .buttonStyle(.kit(.secondary, small: true))
                }
                SettingsRow(title: "Sign out", last: true) {
                    Button("Sign out") { save(.none) }.buttonStyle(.kit(.dangerQuiet, small: true))
                }
            }
            if !compact {
                SettingsGroup(title: "Server", note: "Leave empty for \(TasksServer.production.host ?? ""). A change applies after the app restarts.") {
                    HStack(spacing: 8) {
                        KitTextField(prompt: TasksServer.production.absoluteString, text: $server, icon: "server.rack")
                        Button("Save") {
                            let value = server.trimmingCharacters(in: .whitespaces)
                            if value.isEmpty { UserDefaults.standard.removeObject(forKey: "apiURL") } else {
                                UserDefaults.standard.set(value, forKey: "apiURL")
                            }
                            status = "Saved. Restart Tasks to use it."
                        }
                        .buttonStyle(.kit(.secondary, small: true))
                    }
                    .padding(.vertical, 12)
                }
            }
            if !status.isEmpty { Text(status).font(.system(size: 12.5)).foregroundStyle(Palette.muted) }
            if compact {
                HStack {
                    Spacer()
                    Button("Later") { model.needsSignIn = false }.buttonStyle(.kit(.quiet, small: true))
                }
            }
        }
        .padding(compact ? 20 : 0)
    }

    private func describe(_ credential: TasksCredential) -> String {
        switch credential {
        case .serviceToken: return "Signed in with a service token."
        case .session: return "Signed in through the browser."
        case .none: return "Not signed in."
        }
    }

    private func save(_ credential: TasksCredential) {
        do {
            try TasksConnection.update(credential)
            status = "Saved."
            Task {
                if await model.loadCatalog() != nil {
                    model.needsSignIn = false
                    await model.read()
                    await NativeSurfaces.shared.refreshToday()
                    status = "Connected."
                }
            }
        } catch {
            status = describeError(error)
        }
    }
}

/// The browser sign-in in a small window of its own (a web page does not belong in a popup).
@MainActor
enum BrowserSignInWindow {
    private static var window: NSWindow?

    static func open(done: @escaping (String) -> Void) {
        if let window {
            window.makeKeyAndOrderFront(nil)
            return
        }
        let view = BrowserSignIn { cookie in
            close()
            done(cookie)
        }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 520, height: 680),
                              styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "Sign in to Tasks"
        window.isReleasedWhenClosed = false
        window.contentViewController = NSHostingController(rootView: view.frame(width: 520, height: 680))
        window.center()
        window.makeKeyAndOrderFront(nil)
        self.window = window
    }

    static func close() {
        window?.close()
        window = nil
    }
}

/// Access' login page in a private web view; the CF_Authorization cookie it sets for the Tasks host is the session.
struct BrowserSignIn: NSViewRepresentable {
    let done: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(done: done) }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: configuration)
        configuration.websiteDataStore.httpCookieStore.add(context.coordinator)
        context.coordinator.store = configuration.websiteDataStore.httpCookieStore
        view.load(URLRequest(url: TasksServer.url))
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKHTTPCookieStoreObserver {
        let done: (String) -> Void
        weak var store: WKHTTPCookieStore?
        private var finished = false

        init(done: @escaping (String) -> Void) { self.done = done }

        func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
            let host = TasksServer.url.host ?? ""
            cookieStore.getAllCookies { cookies in
                guard !self.finished,
                      let cookie = cookies.first(where: { $0.name == "CF_Authorization" && host.hasSuffix($0.domain.trimmingCharacters(in: CharacterSet(charactersIn: "."))) })
                else { return }
                self.finished = true
                DispatchQueue.main.async { self.done(cookie.value) }
            }
        }
    }
}
