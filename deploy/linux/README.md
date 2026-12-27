# Fatiao Agent — Linux WebUI Deployment / Linux WebUI 部署

Fatiao Agent WebUI runs as a pure-Node web server (`apps/desktop/out/web/server.cjs`) with the
React SPA in `apps/desktop/out/renderer/`. Chromium is launched on demand and reaped after
`FATIAO_CHROMIUM_IDLE_MS` (default 5 minutes), so an idle instance uses roughly 120 MB of memory.

Fatiao Agent WebUI 以纯 Node Web 服务运行（`apps/desktop/out/web/server.cjs`），前端为
`apps/desktop/out/renderer/` 下的 React SPA。浏览器（Chromium）按需启动并在
`FATIAO_CHROMIUM_IDLE_MS`（默认 5 分钟）空闲后自动回收，空闲常驻内存约 120 MB。

Supported architectures / 支持架构: **`linux/amd64` (`linux-x64`)** and **`linux/arm64` (`linux-arm64`)**.

---

## Quick Start: One-Command Deploy / 一条命令一键部署

Install on any Linux host with a single command (auto-detects Docker Compose or falls back to non-Docker native mode):

在任何 Linux 主机上一条命令完成安装（自动检测 Docker Compose，否则回退到非 Docker 原生模式）：

```bash
curl -fsSL https://raw.githubusercontent.com/haoyiyin/fatiaoagent/main/deploy/linux/install.sh | bash
```

Pass flags over the pipe with `bash -s --` / 通过管道传参使用 `bash -s --`:

```bash
# Force Docker Compose
curl -fsSL https://raw.githubusercontent.com/haoyiyin/fatiaoagent/main/deploy/linux/install.sh | bash -s -- --mode docker

# Force non-Docker native mode (bare metal, VPS, LXC, proot, no systemd)
curl -fsSL https://raw.githubusercontent.com/haoyiyin/fatiaoagent/main/deploy/linux/install.sh | bash -s -- --mode native

# Custom port and bind address
curl -fsSL https://raw.githubusercontent.com/haoyiyin/fatiaoagent/main/deploy/linux/install.sh | bash -s -- --port 18790 --bind 0.0.0.0
```

Or deploy directly from a local git checkout / 或直接从本地仓库部署:

```bash
./deploy/linux/install.sh --source-dir .
```

---

## 1. One-command Docker Compose deployment / 一键 Docker Compose 部署

From the repository root / 在仓库根目录执行:

```sh
./deploy/linux/install.sh --mode docker
```

The installer writes `$INSTALL_DIR/docker-compose.yml` and a mode-`0600` `.env` with a generated
login token, pulls or builds the image, starts the service, and waits for
`http://127.0.0.1:18790/api/health` to return HTTP 200.

安装脚本会生成 `$INSTALL_DIR/docker-compose.yml` 与权限为 `0600` 的 `.env`（含随机登录 token），
拉取或构建镜像、启动容器，并轮询 `/api/health` 直到健康检查通过。

Manual Compose v2 equivalent / 手动 Compose v2 等价命令:

```sh
# Optional: export FATIAO_WEB_TOKEN / FATIAO_WEB_BIND / FATIAO_WEB_PORT first
docker compose -f deploy/linux/docker-compose.yml up -d --build
curl -fsS http://127.0.0.1:18790/api/health
```

The compose file defaults to binding `127.0.0.1:18790` on the host, keeps data in the named volume
`fatiao-data`, sets `init: true` and `shm_size: 512m` for Chromium. It has no deprecated `version:`
key.

### Build the multi-arch image manually / 手动构建多架构镜像

```sh
docker buildx build \
  --platform linux/amd64,linux/arm64 \
  -f deploy/linux/Dockerfile \
  -t ghcr.io/haoyiyin/fatiaoagent-linux:latest .
```

Both architectures use Debian bookworm's native `chromium` package and `fonts-noto-cjk` /
`fonts-liberation` / `fonts-dejavu-core` for Chinese + Latin rendering. The Linux office wasm engine
is arch-independent and is staged into `resources/office/linux-x64` for both targets.

---

## 2. Non-Docker deployment (bare metal, LXC, proot, VPS) / 非 Docker 部署

No Docker daemon, root, or systemd is required. / 无需 Docker 守护进程、root 或 systemd。

```sh
# Auto-detect: uses Docker when available, otherwise native mode
./deploy/linux/install.sh

# Force native mode
./deploy/linux/install.sh --mode native

# Install from a local checkout (builds the WebUI if needed)
./deploy/linux/install.sh --mode native --source-dir .

# Install a published release tarball (fatiao-agent-linux-x64 / -linux-arm64.tar.gz)
./deploy/linux/install.sh --mode native --release-tag <tag>
```

Native mode checks Node.js >= 22 and Chromium (printing exact Debian/Ubuntu, RHEL/Fedora, Alpine,
and Arch install commands if either is missing), installs the runtime into `$INSTALL_DIR/app`,
writes `$INSTALL_DIR/env` (mode `0600`), and generates a launcher CLI:

```sh
$INSTALL_DIR/bin/fatiao-agent-web start|stop|restart|status|logs|foreground
```

- If systemd is running (`/run/systemd/system` + `systemctl`), the installer writes and enables
  `fatiao-agent.service` (system unit for root, `--user` unit for non-root).
- If systemd is unavailable (containers, proot, LXC, WSL without systemd), it starts a managed
  background process with a PID file under `$INSTALL_DIR/run/` and a rotating log at
  `$DATA_DIR/logs/webui.log`, then polls `/api/health`.

Useful installer flags: `--port`, `--bind`, `--dir`, `--data-dir`, `--token`, `--source-dir`,
`--release-tag`, `--no-start`, `--dry-run`, `--help`. Use `--dry-run` to print the resolved mode,
architecture, paths, and commands without modifying the system.

---

## 3. Reverse proxy + HTTPS for remote access / 反向代理与 HTTPS（远程语音输入）

Browser microphone / voice input only works in a secure context (`https://` or `localhost`). Keep
the WebUI bound to `127.0.0.1:18790` and expose it through an HTTPS reverse proxy.

浏览器麦克风/语音输入要求安全上下文（`https://` 或 `localhost`）。请保持 WebUI 仅监听
`127.0.0.1:18790`，通过 HTTPS 反向代理对外提供服务。

### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name fatiao.example.com;

    ssl_certificate     /etc/letsencrypt/live/fatiao.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/fatiao.example.com/privkey.pem;

    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:18790;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

### Caddy

```caddyfile
fatiao.example.com {
    reverse_proxy 127.0.0.1:18790
}
```

---

## 4. Environment variables / 环境变量

| Variable | Default | Description / 说明 |
|---|---|---|
| `FATIAO_DATA_ROOT` | `/data` in Docker, `~/.config/Fatiao` native | Data root (sessions, library, credentials, logs). / 数据根目录。 |
| `FATIAO_WEB_HOST` | `0.0.0.0` in Docker, `127.0.0.1` native | WebUI listen address. / WebUI 监听地址。 |
| `FATIAO_WEB_PORT` | `18790` | WebUI listen port. / WebUI 监听端口。 |
| `FATIAO_WEB_TOKEN` | auto-generated in `<dataRoot>/.web-token` | WebUI login token. / WebUI 登录 token。 |
| `FATIAO_MASTER_KEY` | auto-generated in `<dataRoot>/.master.key` | Credential store master key. / 凭据加密主密钥。 |
| `FATIAO_CHROMIUM_PATH` | `/usr/bin/chromium` in Docker, auto-discovered native | Chromium executable. / Chromium 可执行文件路径。 |
| `FATIAO_CHROMIUM_IDLE_MS` | `300000` | Idle milliseconds before reaping Chromium. / Chromium 空闲回收时间（毫秒）。 |
| `FATIAO_CHROMIUM_NO_SANDBOX` | `1` in Docker | Pass `--no-sandbox` to Chromium (needed in containers). / 容器内关闭 Chromium 沙盒。 |
| `FATIAO_WEB_PACKAGED` | `1` | Marks a packaged/WebUI runtime. / 标记打包版 WebUI 运行时。 |

Healthcheck endpoint / 健康检查:

```sh
curl -fsS http://127.0.0.1:${FATIAO_WEB_PORT:-18790}/api/health
# {"ok":true,"runtime":"web",...}
```

License: AGPL-3.0-only.
