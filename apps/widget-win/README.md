# Token Tally — Windows Desktop Widget (BeWidgets `.wpkg`)

Native BeWidgets custom widget plugin (`.NET 8` / `WinUI 3` / `BeWidgets.Widget 1.7.5.24`) that embeds a hardened `WebView2` surface pointed at your self-hosted Token Tally Hub's `/widget` route.

Because it runs as a first-class BeWidgets plugin:
- BeWidgets pins the widget to the desktop layer so **`Win+D` does not hide it**.
- Dragging, resizing, multi-monitor placement, and startup persistence are handled natively by BeWidgets.
- The widget renders the exact same T3-styled Token Tally `/widget` surface (spend counters, 14-day trend, Recent Plan Usage drawdown bars with dashed Reset lines, and 7-day activity summary).

## Security Model

- Consumes **only** the read-only `GET /api/v1/widget` endpoint.
- The optional read-only `HUB_READ_TOKEN` is stored in **Windows Credential Manager** (`PasswordVault`, DPAPI-encrypted per-user) — never in plaintext BeWidgets JSON settings and never in URL query strings.
- The token is injected strictly in-memory into `window.__TOKEN_TALLY_WIDGET_TOKEN__` only when the WebView2 origin matches your configured `HubUrl`.
- Top-level navigation outside the configured Hub origin is blocked.
- **Never** enter `HUB_INGEST_TOKEN` in this widget.

## Prerequisites (Windows)

This project is compiled as an unpackaged WinUI 3 app (`.NET 8 SDK` is required to build; runtimes alone cannot compile).

1. Install the **.NET 8 SDK** pinned in `apps/widget-win/mise.toml`:
   ```powershell
   cd apps/widget-win
   mise trust
   mise install
   ```
   Without mise, `winget install Microsoft.DotNet.SDK.8` works too; drop the `mise exec --` prefix below.
2. Ensure **Windows App SDK 1.7 Runtime** and **WebView2 Runtime** are installed (usually already present on Windows 11 and required by BeWidgets itself).
3. Install **BeWidgets** from Microsoft Store.

## Build (Unpackaged Release)

```powershell
cd apps/widget-win
mise exec -- dotnet build -c Release -p:Platform=x64
```

The unpackaged output will be in:
`apps/widget-win/bin/x64/Release/net8.0-windows10.0.22621.0/TokenTallyWidget.exe`
(alongside `Metadata.json` and WinUI dependencies).

> **Tip**: Whenever you edit `Metadata.json`, delete `apps/widget-win/bin` before rebuilding so BeWidgets picks up the updated metadata cleanly.

## Package as `.wpkg` & Sideload into BeWidgets

1. Open **BeWidgets** → **Settings** → **Advanced** → enable **Show developer tools menu**.
2. Open **Developer Tools** → **Widget Packager**.
3. Select the compiled `TokenTallyWidget.exe` inside the Release output directory and export `TokenTallyWidget.wpkg`.
4. Install/sideload the `.wpkg` in BeWidgets, add **Token Tally** to your desktop, and open **Customize → Preferences** to set:
   - **Hub URL** (e.g., `http://127.0.0.1:8787` or your Tailscale/LAN HTTPS Hub URL)
   - **Read-Only Token** (`HUB_READ_TOKEN`, optional for localhost)
   - **Theme** & **Transparent Glass Card**
