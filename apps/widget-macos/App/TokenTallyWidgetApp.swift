import SwiftUI
import WidgetKit

@main
struct TokenTallyWidgetApp: App {
    var body: some Scene {
        WindowGroup("Token Tally Widget") {
            SettingsView()
                .frame(minWidth: 460, minHeight: 360)
        }
        .windowResizability(.contentSize)
    }
}

struct SettingsView: View {
    @State private var hubUrl: String = WidgetConfigStore.loadHubUrl()
    @State private var readToken: String = WidgetConfigStore.loadReadToken() ?? ""
    @State private var statusMessage: String = "Configure your Hub URL and optional read-only token, then add Token Tally from the macOS Desktop Widget Gallery."
    @State private var isTesting: Bool = false
    @State private var previewPayload: WidgetPayload?

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Token Tally Desktop Widget")
                    .font(.title2.bold())
                Text("Native macOS WidgetKit extension powered by your self-hosted Token Tally Hub.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }

            Form {
                TextField("Hub URL", text: $hubUrl, prompt: Text("http://127.0.0.1:8787"))
                    .textFieldStyle(.roundedBorder)

                SecureField("Read-Only Token (HUB_READ_TOKEN)", text: $readToken, prompt: Text("Optional for localhost; required for remote Hub"))
                    .textFieldStyle(.roundedBorder)

                Text("Stored in macOS Keychain. Use HUB_READ_TOKEN only — never paste HUB_INGEST_TOKEN.")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            HStack(spacing: 10) {
                Button("Save & Refresh Widgets") {
                    saveSettings()
                }
                .buttonStyle(.borderedProminent)

                Button(isTesting ? "Testing…" : "Test /api/v1/widget") {
                    Task { await testConnection() }
                }
                .disabled(isTesting)

                Button("Clear Token") {
                    readToken = ""
                    WidgetConfigStore.clearReadToken()
                    WidgetCenter.shared.reloadAllTimelines()
                    statusMessage = "Cleared read-only token from macOS Keychain."
                }
            }

            Text(statusMessage)
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)

            if let payload = previewPayload {
                Divider()
                HStack(spacing: 16) {
                    VStack(alignment: .leading) {
                        Text("Today").font(.caption).foregroundStyle(.secondary)
                        Text(WidgetFormatters.usd(payload.today.costUsd)).font(.headline.monospacedDigit())
                        Text(WidgetFormatters.tokens(payload.today.totalTokens)).font(.caption2).foregroundStyle(.secondary)
                    }
                    VStack(alignment: .leading) {
                        Text("7 Days").font(.caption).foregroundStyle(.secondary)
                        Text(WidgetFormatters.usd(payload.last7d.costUsd)).font(.headline.monospacedDigit())
                        Text(WidgetFormatters.tokens(payload.last7d.totalTokens)).font(.caption2).foregroundStyle(.secondary)
                    }
                    VStack(alignment: .leading) {
                        Text("Machines").font(.caption).foregroundStyle(.secondary)
                        Text("\(payload.machinesOnline)/\(payload.machinesTotal) online").font(.headline.monospacedDigit())
                        Text("\(payload.quotaSeries.count) quota series").font(.caption2).foregroundStyle(.secondary)
                    }
                }
            }

            Spacer()
        }
        .padding(20)
    }

    private func saveSettings() {
        WidgetConfigStore.saveHubUrl(hubUrl)
        WidgetConfigStore.saveReadToken(readToken)
        WidgetCenter.shared.reloadAllTimelines()
        statusMessage = "Saved configuration and triggered WidgetKit timeline reload."
    }

    private func testConnection() async {
        isTesting = true
        defer { isTesting = false }

        WidgetConfigStore.saveHubUrl(hubUrl)
        WidgetConfigStore.saveReadToken(readToken)

        let client = HubApiClient(baseUrl: hubUrl, readToken: readToken.isEmpty ? nil : readToken)
        do {
            let payload = try await client.fetchWidget(timeZone: TimeZone.current.identifier, quotaDays: 30)
            previewPayload = payload
            WidgetCenter.shared.reloadAllTimelines()
            statusMessage = "Connected — fetched live snapshot (\(payload.machinesOnline)/\(payload.machinesTotal) machines online, \(payload.quotaSeries.count) quota series)."
        } catch {
            previewPayload = nil
            statusMessage = "Connection failed: \(error.localizedDescription)"
        }
    }
}
