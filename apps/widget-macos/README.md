# Token Tally — Native macOS Desktop Widget (`SwiftUI` + `WidgetKit`)

Native macOS 14+ (Sonoma/Sequoia) `WidgetKit` extension + lightweight SwiftUI settings companion app. Registers **Token Tally** directly in the **macOS native Desktop & Notification Center Widget Gallery** in Small, Medium, and Large sizes.

Because Apple's `WidgetKit` does not allow embedded WebViews, this extension renders the T3 dark/light visual design natively in SwiftUI, including:
- Multi-machine online status & Today / 7-day / 30-day spend and token counters
- 14-day spend sparkline & provider share
- **Recent Plan Usage** drawdown bar charts with vertical dashed **Reset** markers, Most recent reset date, and Next reset countdown
- 7-day Tool / MCP / Skill / Subagent activity summary

## Security Model

- Consumes **only** the read-only `GET /api/v1/widget` endpoint.
- The optional read-only `HUB_READ_TOKEN` is stored in **macOS Keychain** (`Security.framework`), never in plaintext `UserDefaults`.
- **Never** enter `HUB_INGEST_TOKEN` in this widget.

## Prerequisites (macOS)

- macOS 14.0+ with **Xcode 15+**
- Optional: [XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`) to generate `TokenTallyWidget.xcodeproj` directly from `project.yml`.

## Build & Install into Desktop Widget Gallery

1. Generate the Xcode project:
   ```bash
   cd apps/widget-macos
   xcodegen generate
   open TokenTallyWidget.xcodeproj
   ```
2. In Xcode, select both **TokenTallyWidgetApp** and **TokenTallyWidgetExtension** targets → **Signing & Capabilities**:
   - Choose your Apple Developer Team (a personal free Apple ID works for local builds).
   - Ensure both targets share the same **App Group** identifier (matching `WidgetConfigStore.appGroupId` in `Shared/WidgetConfigStore.swift`).
   - If your Hub runs over plain HTTP on a LAN/Tailscale IP (not `localhost`), add `NSAppTransportSecurity` → `NSAllowsArbitraryLoads` (or `NSAllowsLocalNetworking`) in Info.plist; HTTPS works out of the box.
3. Build and run **TokenTallyWidgetApp** (`⌘R`) once so macOS registers the embedded `WidgetKit` extension.
4. In the companion window, set your **Hub URL** and optional **`HUB_READ_TOKEN`**, click **Test `/api/v1/widget`**, then click **Save & Refresh Widgets**.
5. Right-click your macOS desktop → **Edit Widgets…** → search **Token Tally** → drag Small, Medium, or Large onto the desktop.
