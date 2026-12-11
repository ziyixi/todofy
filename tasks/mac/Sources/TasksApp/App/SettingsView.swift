import ServiceManagement
import SwiftUI
import TasksKit
import WebKit

/// Settings: General (Dock badge, reminders, open at login), Account (how the app signs in) and Updates.
struct SettingsView: View {
    var body: some View {
        TabView {
            GeneralSettings().tabItem { Label("General", systemImage: "gearshape") }
            AccountSetup().tabItem { Label("Account", systemImage: "person.crop.circle") }
            UpdateSettings().tabItem { Label("Updates", systemImage: "arrow.down.circle") }
        }
        .frame(width: 520)
        .padding(20)
    }
}

struct GeneralSettings: View {
    @AppStorage("native.dockBadge") private var dockBadge = true
    @AppStorage("native.notifications") private var notifications = true
    @State private var openAtLogin = SMAppService.mainApp.status == .enabled
    @State private var idle = IdleWatcher.shared
    @State private var error = ""

    var body: some View {
        Form {
            Toggle("Show Today's count on the Dock icon", isOn: $dockBadge)
                .onChange(of: dockBadge) { Task { await NativeSurfaces.shared.refreshToday() } }
            Toggle("Show reminders on this Mac", isOn: $notifications)
                .onChange(of: notifications) { NativeSurfaces.shared.scheduleNotifications() }
            Toggle("Pause a count-up when I'm away", isOn: Binding(get: { idle.enabled }, set: { idle.enabled = $0 }))
            // feature: mac.login-item
            Toggle("Open at login", isOn: Binding(get: { openAtLogin }, set: { value in
                do {
                    if value { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() }
                    openAtLogin = value
                    error = ""
                } catch {
                    self.error = error.localizedDescription
                }
            }))
            if !error.isEmpty { Text(error).foregroundStyle(Palette.danger).font(.caption) }
            ReminderSettingsSection()
        }
        .formStyle(.grouped)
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
        Section("Reminders") {
            let values = surfaces.reminders
            HStack {
                Toggle("Tasks with a time", isOn: Binding(get: { values.timed }, set: { value in
                    save { $0.timed = value }
                }))
                Spacer()
                Picker("When", selection: Binding(get: { values.leadMinutes }, set: { value in
                    save { $0.leadMinutes = value }
                })) {
                    ForEach(ReminderPlan.leads, id: \.minutes) { lead in Text(lead.label).tag(lead.minutes) }
                }
                .labelsHidden()
                .frame(width: 170)
                .disabled(!values.timed)
            }
            HStack {
                Toggle("Summary of Today", isOn: Binding(get: { values.dailySummary }, set: { value in
                    save { $0.dailySummary = value }
                }))
                Spacer()
                Picker("Summary time", selection: Binding(get: { values.summaryHour }, set: { value in
                    save { $0.summaryHour = value }
                })) {
                    ForEach(0..<24, id: \.self) { hour in Text(Self.hourLabel(hour)).tag(hour) }
                }
                .labelsHidden()
                .frame(width: 170)
                .disabled(!values.dailySummary)
            }
            Text("These settings are shared with the web app and your other devices.")
                .font(.caption).foregroundStyle(Palette.muted)
            if !error.isEmpty { Text(error).foregroundStyle(Palette.danger).font(.caption) }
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
        return date.formatted(date: .omitted, time: .shortened)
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
        Form {
            LabeledContent("Version", value: "\(info["CFBundleShortVersionString"] ?? "") (\(info["CFBundleVersion"] ?? ""))")
            LabeledContent("Source", value: String((info["TasksSourceCommit"] as? String ?? "").prefix(12)))
            Toggle("Check for updates automatically", isOn: Binding(get: { automatic }, set: { value in
                Updater.shared.automatic = value
                automatic = value
            }))
            .disabled(!Updater.shared.available)
            Button("Check for Updates…") { Updater.shared.checkForUpdates() }.disabled(!Updater.shared.available)
            if !Updater.shared.available {
                Text("This build has no update key (a local build); updates come with the released app.")
                    .font(.caption).foregroundStyle(Palette.muted)
            }
        }
        .formStyle(.grouped)
    }
}

// feature: mac.sign-in
/// How the app reaches Tasks. A Cloudflare Access service token (never expires) is the normal way; signing in once
/// in a browser window is the fallback, valid for Access' session length.
struct AccountSetup: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var clientId = ""
    @State private var clientSecret = ""
    @State private var server = UserDefaults.standard.string(forKey: "apiURL") ?? ""
    @State private var signingIn = false
    @State private var status = ""

    var body: some View {
        Form {
            Section {
                Text(describe(TasksConnection.credential)).foregroundStyle(Palette.muted)
                if model.needsSignIn {
                    Text("Tasks needs you to sign in again.").foregroundStyle(Palette.warn)
                }
            }
            Section("Service token") {
                TextField("Client ID", text: $clientId)
                SecureField("Client secret", text: $clientSecret)
                Button("Save token") {
                    save(.serviceToken(clientId: clientId.trimmingCharacters(in: .whitespaces),
                                       clientSecret: clientSecret.trimmingCharacters(in: .whitespaces)))
                }
                .disabled(clientId.isEmpty || clientSecret.isEmpty)
            }
            Section("Browser sign-in") {
                Button("Sign in with Cloudflare Access…") { signingIn = true }
                Button("Sign out", role: .destructive) { save(.none) }
            }
            Section("Server") {
                TextField("Tasks URL", text: $server, prompt: Text(TasksServer.production.absoluteString))
                Text("Leave empty for \(TasksServer.production.host ?? ""). A change applies after the app restarts.")
                    .font(.caption).foregroundStyle(Palette.muted)
                Button("Save server") {
                    let value = server.trimmingCharacters(in: .whitespaces)
                    if value.isEmpty { UserDefaults.standard.removeObject(forKey: "apiURL") } else {
                        UserDefaults.standard.set(value, forKey: "apiURL")
                    }
                    status = "Saved. Restart Tasks to use it."
                }
            }
            if !status.isEmpty { Text(status).font(.caption) }
        }
        .formStyle(.grouped)
        .frame(minWidth: 460, minHeight: 420)
        .sheet(isPresented: $signingIn) {
            BrowserSignIn { cookie in
                signingIn = false
                save(.session(cookie: cookie))
            }
            .frame(width: 520, height: 680)
        }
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
