# Windows desktop client

English overview · [Canonical guide in Chinese](desktop.zh.md) · [Documentation index](README.md)

Electron remains the published client. **Pinfolio Rust** is a separate Tauri 2 preview that uses the system WebView2 runtime. Both connect to an existing service. Set `PINBOARD_WEB_URL` to its HTTPS base URL and sign in through the main window. The preview also accepts `client-config.json` under `%LOCALAPPDATA%\com.pinfolio.desktop.rust`.

Open Quick Note from the tray or press **Ctrl+Alt+N**. Enter a note or select an incident review and enter its incident ID and a sanitized summary. Press **Ctrl+Enter** and wait for local confirmation before quitting. The window shows the connection and local draft count. Saved drafts sync when the service and a non-demo session are available.

The preview stores Windows drafts with per-user DPAPI, separately for each service and deployment path. A note with an uncertain outcome needs a server check before you resend it. Reviews use the incident ID for idempotency and preserve conflicting text locally. Server backups exclude drafts. Drain the old queue, quit from the tray and sign in again when switching clients. Never copy draft files or cookies between them.

## Build and verify the preview

Use Node 24, stable Rust MSVC, Visual Studio C++ tools, the Windows SDK and WebView2. In `desktop-rs/`, run `node run.mjs test --locked` and `node run.mjs run --locked`. Exit the app before building with `node run.mjs build --release --locked`. Install Tauri CLI with `cargo install tauri-cli --version 2.13.1 --locked`, then run `cargo tauri bundle --bundles nsis`.

The 0.6.5 cross-build produced a 5.45 MiB x64 executable and a 1.81 MiB unsigned NSIS installer, about 98.5% smaller than the roughly 125 MB Electron installer. WebView2 may require a separate download. Linux ARM64 measured 9.07 MiB for the executable. Windows installation, upgrades and memory use still need native verification.

The [Windows workflow](../.github/workflows/desktop-rs.yml) tests DPAPI and uploads the executable, installer, sizes and hashes as Actions artifacts. Follow the [acceptance and rollback guide](desktop.zh.md#rust-桌面预览) before switching releases. Preview updates are manual. The Electron updater and release workflow remain in place.
