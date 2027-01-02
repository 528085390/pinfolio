# Windows desktop client

English overview · [Canonical guide in Chinese](desktop.zh.md) · [Documentation index](README.md)

Electron remains the published client. The expected Windows x64 installer for this release is `pinfolio-Setup-0.16.4.exe`. **Pinfolio Rust** is a separate Tauri 2 preview that uses the system WebView2 runtime. Both connect to an existing service. Set `PINBOARD_WEB_URL` to its HTTPS base URL and sign in through the main window. The preview also accepts `client-config.json` under `%LOCALAPPDATA%\com.pinfolio.desktop.rust`.

Open Quick Note from the tray or press **Ctrl+Alt+N**. Enter a note or select an incident review and enter its incident ID and a sanitized summary. Press **Ctrl+Enter** and wait for local confirmation before quitting. The window shows the connection and local draft count. Saved drafts sync when the service and a non-demo session are available.

The preview stores Windows drafts with per-user DPAPI, separately for each service and deployment path. A note with an uncertain outcome needs a server check before you resend it. Reviews use the incident ID for idempotency and preserve conflicting text locally. Server backups exclude drafts. Drain the old queue, quit from the tray and sign in again when switching clients. Never copy draft files or cookies between them.

## Build and verify the preview

The preview requires HTTPS except on loopback. New notes are limited to 100,000 UTF-16 units after trimming and incident reviews to 4,000. Oversized input stays in the editor for revision.

Use Node 24, stable Rust MSVC, Visual Studio C++ tools, the Windows SDK and WebView2. In `desktop-rs/`, run `node run.mjs test --locked` and `node run.mjs run --locked`. Exit the app before building with `node run.mjs build --release --locked`. Install Tauri CLI with `cargo install tauri-cli --version 2.13.1 --locked`, then run `node run.mjs bundle`. Both stages inject the version from the root `package.json` and the temporary frontend directory. Cargo's default 0.0.0 identifies the unpublished crate.

### Build measurements

**Native Windows x64 (0.6.5)**. The following files appear in `sizes.txt` from [`desktop-rs.yml` run 52103107654](https://github.com/528085390/pinfolio/actions/runs/52103107654) at commit `06d841446efd3d0fd4e5cd5a89ee881a4b471143`. The Electron installer is about 125 MB. The Rust installer excludes WebView2 and downloads the runtime if needed.

| Windows x64 artifact | Bytes | MiB | SHA-256 |
| --- | ---: | ---: | --- |
| `Pinfolio Rust_0.6.5_x64-setup.exe` (NSIS) | 1,765,718 | 1.68 | `DFC90D67895F5C4E495D0781268876C44F1D395B2181FB0CFDEC1E80E86867F1` |
| `pinfolio-rs.exe` | 5,731,840 | 5.47 | `819D224458A8D79BB21B20701E881CFFA459F98C235742CEB41C736E4C9CD621` |

The 0.16.4 version bump does not repackage the Rust preview. The measurements above apply to 0.6.5 only. For another build, follow the [release guide](release.md#rust-preview-verification) and use the native Windows `sizes.txt` matching both the target commit and application version.

**Historical phx-arm measurements (0.6.5)**. The [earlier build](desktop.zh.md#构建与实测) at `3343d472df49a9172b26ba10db2e64d0ced79666` used Linux ARM64 with Rust 1.101.0, cargo-xwin 0.25.0 and Tauri CLI 2.13.1. Both Windows files below were cross-compiled on Linux.

| Artifact | Bytes | MiB | SHA-256 |
| --- | ---: | ---: | --- |
| Linux ARM64 release executable | 9,512,168 | 9.07 | `4219575d5a11e1529a5adfd60cc2d92a6ef6e6168403c3a8d5ce0dc58ae8805a` |
| Windows x64 MSVC executable | 5,711,360 | 5.45 | `dfc200739b3a2998a737bc9963e44cfaa3bc19859511f1e7bde1390dc9a8ff82` |
| Windows x64 NSIS installer (unsigned) | 1,898,612 | 1.81 | `6b3dee31322cdd32c5c28b5655bd90cc0e69507ac1170a3757dc9fb8bdeede47` |

### Windows acceptance checks

The [Windows release checklist](desktop.zh.md#windows-原生验收清单) requires native DPAPI recovery, WebView2 session reuse, installation, upgrade, memory and rollback tests. Toggle startup twice and compare the tray check mark with the current user's Run registry entry after each change. Linux smoke tests cannot clear these gates. Preview updates are manual. Electron remains the published client.
