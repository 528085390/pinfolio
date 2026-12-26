# Deployment

English overview · [Canonical guide in Chinese](deploy.zh.md) · [Documentation index](README.md)

Choose [Compose](../docker-compose.yml) or a bare-metal build. Use a dedicated data directory, finish setup privately and put remote access behind a trusted TLS proxy. Check the [runtime settings](deploy.zh.md#运行参数) before starting.

For a custom SSH build, use the root [package version](../package.json) in `pinfolio:X.Y.Z-ssh`. The public GHCR image uses `:vX.Y.Z`. Verify the deployed version and commit in **Settings → System status**. See the [release checklist](release.md#版本与镜像).
