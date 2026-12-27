# Windows desktop client

English overview · [Canonical guide in Chinese](desktop.zh.md) · [Documentation index](README.md)

Electron remains the published client. **Pinfolio Rust** is a separate Tauri 2 preview that uses the system WebView2 runtime. Both connect to an existing service. Set `PINBOARD_WEB_URL` to its HTTPS base URL and sign in through the main window. The preview also accepts `client-config.json` under `%LOCALAPPDATA%\com.pinfolio.desktop.rust`.

Open Quick Note from the tray or press **Ctrl+Alt+N**. Enter a note or select an incident review and enter its incident ID and a sanitized summary. Press **Ctrl+Enter** and wait for local confirmation before quitting. The window shows the connection and local draft count. Saved drafts sync when the service and a non-demo session are available.

The preview stores Windows drafts with per-user DPAPI, separately for each service and deployment path. A note with an uncertain outcome needs a server check before you resend it. Reviews use the incident ID for idempotency and preserve conflicting text locally. Server backups exclude drafts. Drain the old queue, quit from the tray and sign in again when switching clients. Never copy draft files or cookies between them.

## Build and verify the preview

The preview requires HTTPS except on loopback. New notes are limited to 100,000 UTF-16 units after trimming and incident reviews to 4,000. Oversized input stays in the editor for revision.

Use Node 24, stable Rust MSVC, Visual Studio C++ tools, the Windows SDK and WebView2. In `desktop-rs/`, run `node run.mjs test --locked` and `node run.mjs run --locked`. Exit the app before building with `node run.mjs build --release --locked`. Install Tauri CLI with `cargo install tauri-cli --version 2.13.1 --locked`, then run `node run.mjs bundle`. Both stages inject the version from the root `package.json` and the temporary frontend directory. Cargo's default 0.0.0 identifies the unpublished crate.

**The [0.6.5 measurements and hashes](desktop.zh.md#构建与实测) come solely from phx-arm at commit `3343d47` and await native Windows verification.** This cross-build measured 5.45 MiB for the x64 executable and 1.81 MiB for unsigned NSIS, roughly 98.5% below the 125 MB Electron installer. WebView2 may require a separate download. Linux ARM64 measured 9.07 MiB for the executable.

Use the [Windows workflow](../.github/workflows/desktop-rs.yml) artifact `sizes.txt` for authoritative sizes and SHA-256 hashes for each commit. It runs on pushes to `kettu/33-rust` and relevant pull requests. Manual dispatch requires the workflow on the default branch.

The [Windows release checklist](desktop.zh.md#windows-原生验收清单) requires native DPAPI recovery, WebView2 session reuse, installation, upgrade, memory and rollback tests. Toggle startup twice and compare the tray check mark with the current user's Run registry entry after each change. Linux smoke tests cannot clear these gates. Preview updates are manual. Electron remains the published client.
