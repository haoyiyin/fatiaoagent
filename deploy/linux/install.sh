#!/usr/bin/env bash
# Fatiao Agent — Linux WebUI installer (Docker Compose OR non-Docker native).
#
# Supports linux/amd64 (x86_64) and linux/arm64 (aarch64), and installations
# without a Docker daemon or without systemd (LXC, proot, minimal VPS, WSL).
#
# Usage: bash deploy/linux/install.sh --help
set -euo pipefail

MODE="auto"
PORT="18790"
BIND="127.0.0.1"
INSTALL_DIR=""
DATA_DIR=""
TOKEN=""
SOURCE_DIR=""
RELEASE_TAG="latest"
NO_START=0
DRY_RUN=0

die() {
  echo "ERROR: $*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Fatiao Agent — Linux WebUI installer (Docker Compose or non-Docker native/container)

Usage:
  install.sh [options]

Options:
  --mode auto|docker|native   Deployment mode (default: auto).
                              auto uses Docker when a working Docker daemon and
                              Compose v2/v1 are available, otherwise native.
  --port <port>               WebUI listen port (default: 18790)
  --bind <ip>                 Host bind address (default: 127.0.0.1)
  --dir <install_dir>         Install directory
                              (default: /opt/fatiao-agent for root,
                               $HOME/.local/share/fatiao-agent otherwise)
  --data-dir <data_dir>       Data directory (default: $INSTALL_DIR/data in
                              Docker mode, $HOME/.config/Fatiao in native mode)
  --token <token>             WebUI login token (default: generated 32-char hex)
  --source-dir <repo_dir>     Use a local repository checkout instead of a release
                              (links source in native mode; builds image in Docker mode)
  --release-tag <tag>         GitHub Release tag for native tarball downloads
                              (default: latest)
  --no-start                  Install/configure only; do not start the service
  --dry-run                   Print the plan (mode, arch, paths, commands) and exit
                              without modifying the system
  -h, --help                  Show this help

Examples:
  sudo bash deploy/linux/install.sh
  bash deploy/linux/install.sh --mode native --source-dir .
  bash deploy/linux/install.sh --mode native --release-tag v3.6.6 --port 18790
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      [ $# -ge 2 ] || die "--mode requires a value"
      MODE="$2"; shift 2 ;;
    --mode=*)
      MODE="${1#*=}"; shift ;;
    --port)
      [ $# -ge 2 ] || die "--port requires a value"
      PORT="$2"; shift 2 ;;
    --port=*)
      PORT="${1#*=}"; shift ;;
    --bind)
      [ $# -ge 2 ] || die "--bind requires a value"
      BIND="$2"; shift 2 ;;
    --bind=*)
      BIND="${1#*=}"; shift ;;
    --dir)
      [ $# -ge 2 ] || die "--dir requires a value"
      INSTALL_DIR="$2"; shift 2 ;;
    --dir=*)
      INSTALL_DIR="${1#*=}"; shift ;;
    --data-dir)
      [ $# -ge 2 ] || die "--data-dir requires a value"
      DATA_DIR="$2"; shift 2 ;;
    --data-dir=*)
      DATA_DIR="${1#*=}"; shift ;;
    --token)
      [ $# -ge 2 ] || die "--token requires a value"
      TOKEN="$2"; shift 2 ;;
    --token=*)
      TOKEN="${1#*=}"; shift ;;
    --source-dir)
      [ $# -ge 2 ] || die "--source-dir requires a value"
      SOURCE_DIR="$2"; shift 2 ;;
    --source-dir=*)
      SOURCE_DIR="${1#*=}"; shift ;;
    --release-tag)
      [ $# -ge 2 ] || die "--release-tag requires a value"
      RELEASE_TAG="$2"; shift 2 ;;
    --release-tag=*)
      RELEASE_TAG="${1#*=}"; shift ;;
    --no-start)
      NO_START=1; shift ;;
    --dry-run)
      DRY_RUN=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      die "unknown option: $1 (use --help)" ;;
  esac
done

case "$MODE" in
  auto|docker|native) ;;
  *) die "invalid --mode: $MODE (expected auto, docker, or native)" ;;
esac
case "$PORT" in
  ''|*[!0-9]*) die "invalid --port: $PORT" ;;
esac
[ "$PORT" -ge 1 ] && [ "$PORT" -le 65535 ] || die "invalid --port: $PORT (1-65535)"
[ -n "$BIND" ] || die "--bind must not be empty"
[ -n "$RELEASE_TAG" ] || die "--release-tag must not be empty"

IS_ROOT=0
if [ "$(id -u)" -eq 0 ]; then
  IS_ROOT=1
fi

if [ -z "$INSTALL_DIR" ]; then
  if [ "$IS_ROOT" -eq 1 ]; then
    INSTALL_DIR="/opt/fatiao-agent"
  else
    INSTALL_DIR="$HOME/.local/share/fatiao-agent"
  fi
fi
case "$INSTALL_DIR" in
  /*) ;;
  *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;;
esac
[ "$INSTALL_DIR" = "/" ] && die "--dir must not be the filesystem root"
INSTALL_DIR="${INSTALL_DIR%/}"

RAW_ARCH="$(uname -m)"
case "$RAW_ARCH" in
  x86_64|amd64)
    ARCH_LABEL="x64"
    PLATFORM_TAG="linux-x64"
    DOCKER_PLATFORM="linux/amd64"
    ;;
  aarch64|arm64)
    ARCH_LABEL="arm64"
    PLATFORM_TAG="linux-arm64"
    DOCKER_PLATFORM="linux/arm64"
    ;;
  *)
    die "unsupported architecture: $RAW_ARCH (supported: x86_64/amd64 and aarch64/arm64)"
    ;;
esac

docker_available() {
  command -v docker >/dev/null 2>&1 || return 1
  docker info >/dev/null 2>&1 || return 1
  if docker compose version >/dev/null 2>&1; then
    return 0
  fi
  command -v docker-compose >/dev/null 2>&1
}

REQUESTED_MODE="$MODE"
if [ "$MODE" = "auto" ]; then
  if docker_available; then
    MODE="docker"
  else
    MODE="native"
  fi
fi

if [ -z "$DATA_DIR" ]; then
  if [ "$MODE" = "docker" ]; then
    DATA_DIR="$INSTALL_DIR/data"
  else
    DATA_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/Fatiao"
  fi
fi
case "$DATA_DIR" in
  /*) ;;
  *) DATA_DIR="$PWD/$DATA_DIR" ;;
esac
DATA_DIR="${DATA_DIR%/}"
[ -n "$DATA_DIR" ] || die "--data-dir must not be empty"

if [ -n "$SOURCE_DIR" ]; then
  case "$SOURCE_DIR" in
    /*) ;;
    *) SOURCE_DIR="$PWD/$SOURCE_DIR" ;;
  esac
  SOURCE_DIR="${SOURCE_DIR%/}"
fi

COMPOSE_CMD=(docker compose)
if [ "$MODE" = "docker" ]; then
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    COMPOSE_CMD=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_CMD=(docker-compose)
  fi
fi

TARBALL_NAME="fatiao-agent-${PLATFORM_TAG}.tar.gz"
RELEASES_BASE="${FATIAO_RELEASES_URL:-https://github.com/haoyiyin/fatiaoagent/releases/download}/${RELEASE_TAG}"

generate_token() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16
  elif [ -r /dev/urandom ] && command -v od >/dev/null 2>&1 && command -v tr >/dev/null 2>&1; then
    od -An -N16 -tx1 /dev/urandom | tr -d ' \n'
  else
    die "cannot generate a random token: install openssl or provide --token"
  fi
}

env_quote() {
  local s="$1"
  s=${s//\'/\'\\\'\'}
  printf "'%s'" "$s"
}

# ---------------------------------------------------------------------------
# Dry-run plan (pure stdout; no filesystem or service mutations)
# ---------------------------------------------------------------------------
dry_run_plan() {
  echo "[dry-run] Fatiao Agent Linux WebUI installer"
  echo "[dry-run] mode: $MODE"
  echo "[dry-run] requested_mode: $REQUESTED_MODE"
  echo "[dry-run] arch: $PLATFORM_TAG ($RAW_ARCH)"
  echo "[dry-run] target_platform: $DOCKER_PLATFORM"
  echo "[dry-run] install_dir: $INSTALL_DIR"
  echo "[dry-run] data_dir: $DATA_DIR"
  echo "[dry-run] port: $PORT"
  echo "[dry-run] bind: $BIND"
  echo "[dry-run] token: ${TOKEN:-<auto-generated 32-char hex>}"
  if [ "$MODE" = "docker" ]; then
    local image="${FATIAO_IMAGE:-ghcr.io/haoyiyin/fatiaoagent-linux:latest}"
    if [ -n "$SOURCE_DIR" ]; then
      image="${FATIAO_IMAGE:-fatiao-agent-linux:local}"
    fi
    echo "[dry-run] image: $image"
    echo "[dry-run] compose_file: $INSTALL_DIR/docker-compose.yml"
    echo "[dry-run] env_file: $INSTALL_DIR/.env"
    echo "[dry-run] container_name: fatiao-agent"
    echo "[dry-run] commands:"
    echo "  mkdir -p $INSTALL_DIR $DATA_DIR"
    if [ -n "$SOURCE_DIR" ]; then
      echo "  write $INSTALL_DIR/docker-compose.yml (build context: $SOURCE_DIR)"
    else
      echo "  write $INSTALL_DIR/docker-compose.yml"
    fi
    echo "  write $INSTALL_DIR/.env (mode 0600)"
    if [ -n "$SOURCE_DIR" ]; then
      echo "  (cd $INSTALL_DIR && ${COMPOSE_CMD[*]} -f docker-compose.yml up -d --build)"
    else
      echo "  (cd $INSTALL_DIR && ${COMPOSE_CMD[*]} -f docker-compose.yml pull)"
      echo "  (cd $INSTALL_DIR && ${COMPOSE_CMD[*]} -f docker-compose.yml up -d)"
    fi
    echo "  curl -fsS http://127.0.0.1:$PORT/api/health  # poll up to 45s"
  else
    echo "[dry-run] app_dir: $INSTALL_DIR/app"
    echo "[dry-run] launcher: $INSTALL_DIR/bin/fatiao-agent-web"
    echo "[dry-run] env_file: $INSTALL_DIR/env"
    echo "[dry-run] log_file: $DATA_DIR/logs/webui.log"
    echo "[dry-run] pid_file: $INSTALL_DIR/run/fatiao-agent-web.pid"
    if [ -n "$SOURCE_DIR" ]; then
      echo "[dry-run] runtime_source: local source-dir $SOURCE_DIR"
    else
      echo "[dry-run] runtime_source: $RELEASES_BASE/$TARBALL_NAME"
    fi
    echo "[dry-run] commands:"
    echo "  check Node.js >= 22 and Chromium"
    echo "  mkdir -p $INSTALL_DIR $INSTALL_DIR/bin $DATA_DIR $DATA_DIR/logs"
    if [ -n "$SOURCE_DIR" ]; then
      echo "  link $INSTALL_DIR/app -> $SOURCE_DIR (building if out/web/server.cjs is absent)"
    else
      echo "  download $RELEASES_BASE/$TARBALL_NAME and verify SHA256SUMS"
      echo "  extract into $INSTALL_DIR/app"
    fi
    echo "  write $INSTALL_DIR/env (mode 0600)"
    echo "  write $INSTALL_DIR/bin/fatiao-agent-web (chmod +x)"
    echo "  if systemd is running: install/enable fatiao-agent.service (system or --user)"
    echo "  else: $INSTALL_DIR/bin/fatiao-agent-web start  # background PID + rotating log"
    echo "  curl -fsS http://127.0.0.1:$PORT/api/health  # poll up to 45s"
    echo "  fatiao-agent-web status|stop|restart|logs|foreground"
  fi
}

if [ "$DRY_RUN" -eq 1 ]; then
  dry_run_plan
  exit 0
fi

wait_for_health() {
  local host="$BIND"
  if [ "$host" = "0.0.0.0" ] || [ "$host" = "::" ]; then
    host="127.0.0.1"
  fi
  local url="http://${host}:${PORT}/api/health"
  if ! command -v curl >/dev/null 2>&1; then
    echo "WARNING: curl not found; skipping health check at $url" >&2
    return 0
  fi
  local deadline=$((SECONDS + 45))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "ERROR: Fatiao Agent did not become healthy at $url within 45s" >&2
  return 1
}

print_access_summary() {
  local host="$BIND"
  if [ "$host" = "0.0.0.0" ] || [ "$host" = "::" ]; then
    host="127.0.0.1"
  fi
  echo
  echo "Fatiao Agent is ready."
  echo "  URL:   http://${host}:${PORT}/"
  echo "  Token: ${TOKEN}"
  if [ "$MODE" = "docker" ]; then
    echo "  Compose file: $INSTALL_DIR/docker-compose.yml"
    echo "  Logs:  (cd $INSTALL_DIR && ${COMPOSE_CMD[*]} -f docker-compose.yml logs -f)"
  else
    echo "  Launcher: $INSTALL_DIR/bin/fatiao-agent-web"
    echo "  Logs:  $DATA_DIR/logs/webui.log"
  fi
}

# ---------------------------------------------------------------------------
# Docker Compose installation
# ---------------------------------------------------------------------------
write_docker_compose() {
  local compose_file="$1"
  local build_context="${2:-}"
  local image="$3"
  {
    echo "services:"
    echo "  fatiao-agent:"
    echo "    image: \${FATIAO_IMAGE:-${image}}"
    if [ -n "$build_context" ]; then
      echo "    build:"
      echo "      context: \"${build_context}\""
      echo "      dockerfile: deploy/linux/Dockerfile"
    fi
    echo "    container_name: fatiao-agent"
    echo "    init: true"
    echo "    shm_size: 512m"
    echo "    restart: unless-stopped"
    echo "    ports:"
    echo "      - \"\${FATIAO_WEB_BIND:-127.0.0.1}:\${FATIAO_WEB_PORT:-18790}:18790\""
    echo "    environment:"
    echo "      FATIAO_DATA_ROOT: /data"
    echo "      FATIAO_WEB_HOST: 0.0.0.0"
    echo "      FATIAO_WEB_PORT: 18790"
    echo "      FATIAO_WEB_TOKEN: \${FATIAO_WEB_TOKEN:-}"
    echo "      FATIAO_MASTER_KEY: \${FATIAO_MASTER_KEY:-}"
    echo "      FATIAO_CHROMIUM_IDLE_MS: \${FATIAO_CHROMIUM_IDLE_MS:-300000}"
    echo "    volumes:"
    echo "      - \${FATIAO_DATA_DIR}:/data"
    echo "    healthcheck:"
    echo "      test: [\"CMD-SHELL\", \"curl -fsS http://127.0.0.1:18790/api/health >/dev/null || exit 1\"]"
    echo "      interval: 30s"
    echo "      timeout: 5s"
    echo "      start_period: 20s"
    echo "      retries: 3"
  } > "$compose_file"
}

install_docker() {
  [ -n "$TOKEN" ] || TOKEN="$(generate_token)"

  local compose_file="$INSTALL_DIR/docker-compose.yml"
  local env_file="$INSTALL_DIR/.env"
  local image="${FATIAO_IMAGE:-ghcr.io/haoyiyin/fatiaoagent-linux:latest}"
  local build_context=""

  if [ -n "$SOURCE_DIR" ]; then
    [ -d "$SOURCE_DIR" ] || die "--source-dir does not exist: $SOURCE_DIR"
    SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd)"
    [ -f "$SOURCE_DIR/deploy/linux/Dockerfile" ] || die "--source-dir has no deploy/linux/Dockerfile: $SOURCE_DIR"
    build_context="$SOURCE_DIR"
    image="${FATIAO_IMAGE:-fatiao-agent-linux:local}"
  fi

  mkdir -p "$INSTALL_DIR" "$DATA_DIR"
  write_docker_compose "$compose_file" "$build_context" "$image"

  {
    echo "# Fatiao Agent WebUI — Docker Compose environment (generated by install.sh)"
    printf 'FATIAO_IMAGE=%s\n' "$image"
    printf 'FATIAO_WEB_BIND=%s\n' "$BIND"
    printf 'FATIAO_WEB_PORT=%s\n' "$PORT"
    printf 'FATIAO_DATA_DIR=%s\n' "$DATA_DIR"
    printf 'FATIAO_WEB_TOKEN=%s\n' "$TOKEN"
    printf 'FATIAO_MASTER_KEY=%s\n' "${FATIAO_MASTER_KEY:-}"
    printf 'FATIAO_CHROMIUM_IDLE_MS=%s\n' "${FATIAO_CHROMIUM_IDLE_MS:-300000}"
  } > "$env_file"
  chmod 600 "$env_file"

  echo "Configured Fatiao Agent (Docker mode) in $INSTALL_DIR"

  if [ "$NO_START" -eq 1 ]; then
    echo "Skipping start (--no-start)."
    echo "Start manually with: (cd $INSTALL_DIR && ${COMPOSE_CMD[*]} -f docker-compose.yml up -d)"
    print_access_summary
    return 0
  fi

  command -v docker >/dev/null 2>&1 || die "docker is not installed (use --mode native for non-Docker installation)"
  docker info >/dev/null 2>&1 || die "Docker daemon is not reachable (start Docker, or use --mode native)"

  (
    cd "$INSTALL_DIR"
    if [ -n "$build_context" ]; then
      "${COMPOSE_CMD[@]}" -f docker-compose.yml up -d --build
    else
      "${COMPOSE_CMD[@]}" -f docker-compose.yml pull || true
      "${COMPOSE_CMD[@]}" -f docker-compose.yml up -d
    fi
  )

  if ! wait_for_health; then
    echo "Recent container logs:" >&2
    (cd "$INSTALL_DIR" && "${COMPOSE_CMD[@]}" -f docker-compose.yml logs --tail=100 >&2) || true
    exit 1
  fi

  print_access_summary
}

# ---------------------------------------------------------------------------
# Native (non-Docker) installation
# ---------------------------------------------------------------------------
print_node_instructions() {
  cat >&2 <<'EOF'
Node.js 22+ is required for Fatiao Agent native mode, but `node` was not found
or is older than 22.

Install Node.js 22+ with one of:
  Debian/Ubuntu (NodeSource):
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
    sudo apt-get install -y nodejs
  RHEL/Fedora:
    sudo dnf install -y nodejs
  Arch:
    sudo pacman -S nodejs npm
  nvm (no root required):
    curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
    . "$HOME/.nvm/nvm.sh" && nvm install 22
EOF
}

print_chromium_instructions() {
  cat >&2 <<'EOF'
Chromium was not found. Install Chromium with one of:
  Debian/Ubuntu:
    sudo apt-get update && sudo apt-get install -y chromium fonts-noto-cjk
  RHEL/Fedora:
    sudo dnf install -y chromium
  Alpine:
    sudo apk add chromium font-noto-cjk
  Arch:
    sudo pacman -S chromium
Or set FATIAO_CHROMIUM_PATH=/path/to/chromium.
EOF
}

write_native_env() {
  local env_file="$1"
  local chromium_path="$2"
  {
    echo "# Fatiao Agent WebUI — native environment (generated by install.sh)"
    printf 'FATIAO_DATA_ROOT=%s\n' "$(env_quote "$DATA_DIR")"
    printf 'FATIAO_WEB_HOST=%s\n' "$(env_quote "$BIND")"
    printf 'FATIAO_WEB_PORT=%s\n' "$(env_quote "$PORT")"
    printf 'FATIAO_WEB_TOKEN=%s\n' "$(env_quote "$TOKEN")"
    printf 'FATIAO_MASTER_KEY=%s\n' "$(env_quote "${FATIAO_MASTER_KEY:-}")"
    printf 'FATIAO_CHROMIUM_PATH=%s\n' "$(env_quote "$chromium_path")"
    printf 'FATIAO_CHROMIUM_IDLE_MS=%s\n' "$(env_quote "${FATIAO_CHROMIUM_IDLE_MS:-300000}")"
    printf 'FATIAO_CHROMIUM_NO_SANDBOX=%s\n' "$(env_quote "${FATIAO_CHROMIUM_NO_SANDBOX:-}")"
    printf 'FATIAO_WEB_PACKAGED=%s\n' "$(env_quote "1")"
    printf 'NODE_ENV=%s\n' "$(env_quote "production")"
  } > "$env_file"
  chmod 600 "$env_file"
}

write_native_launcher() {
  local launcher="$1"
  local app_dir="$2"
  local env_file="$3"
  local node_bin="$4"
  {
    echo '#!/usr/bin/env bash'
    echo '# Fatiao Agent WebUI native launcher: start|stop|restart|status|logs|foreground'
    echo 'set -euo pipefail'
    printf 'INSTALL_DIR=%s\n' "$(env_quote "$INSTALL_DIR")"
    printf 'APP_DIR=%s\n' "$(env_quote "$app_dir")"
    printf 'ENV_FILE=%s\n' "$(env_quote "$env_file")"
    printf 'DATA_DIR=%s\n' "$(env_quote "$DATA_DIR")"
    printf 'NODE_BIN=%s\n' "$(env_quote "$node_bin")"
    cat <<'LAUNCHER_BODY'
LOG_FILE="$DATA_DIR/logs/webui.log"
PID_FILE="$INSTALL_DIR/run/fatiao-agent-web.pid"

load_env() {
  if [ -f "$ENV_FILE" ]; then
    set -a
    # shellcheck disable=SC1090
    . "$ENV_FILE"
    set +a
  fi
  FATIAO_WEB_PACKAGED=1
  export FATIAO_WEB_PACKAGED
  if [ ! -x "$NODE_BIN" ]; then
    NODE_BIN="$(command -v node || true)"
  fi
  if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
    echo "ERROR: node binary not found (set PATH or reinstall Node.js >= 22)" >&2
    exit 1
  fi
  if [ ! -f "$APP_DIR/apps/desktop/out/web/server.cjs" ]; then
    echo "ERROR: server entry missing: $APP_DIR/apps/desktop/out/web/server.cjs" >&2
    exit 1
  fi
}

is_running() {
  [ -f "$PID_FILE" ] || return 1
  local pid
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  case "$pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  kill -0 "$pid" 2>/dev/null
}

rotate_log() {
  mkdir -p "$(dirname "$LOG_FILE")"
  if [ -f "$LOG_FILE" ]; then
    local size max
    size="$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)"
    max="${FATIAO_LOG_MAX_BYTES:-10485760}"
    if [ "$size" -gt "$max" ] 2>/dev/null; then
      rm -f "$LOG_FILE.1"
      mv "$LOG_FILE" "$LOG_FILE.1"
    fi
  fi
}

cmd="${1:-status}"
case "$cmd" in
  start)
    load_env
    if is_running; then
      echo "Fatiao Agent WebUI is already running (PID $(cat "$PID_FILE"))."
      exit 0
    fi
    mkdir -p "$INSTALL_DIR/run" "$DATA_DIR/logs"
    rotate_log
    cd "$APP_DIR"
    nohup "$NODE_BIN" "$APP_DIR/apps/desktop/out/web/server.cjs" >>"$LOG_FILE" 2>&1 </dev/null &
    pid=$!
    echo "$pid" > "$PID_FILE"
    sleep 1
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "ERROR: Fatiao Agent WebUI failed to start; recent log:" >&2
      tail -n 40 "$LOG_FILE" >&2 || true
      rm -f "$PID_FILE"
      exit 1
    fi
    echo "Started Fatiao Agent WebUI (PID $pid)."
    ;;
  stop)
    if is_running; then
      pid="$(cat "$PID_FILE")"
      kill "$pid" 2>/dev/null || true
      for ((i = 0; i < 20; i++)); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.5
      done
      if kill -0 "$pid" 2>/dev/null; then
        kill -9 "$pid" 2>/dev/null || true
      fi
      rm -f "$PID_FILE"
      echo "Stopped Fatiao Agent WebUI (PID $pid)."
    else
      rm -f "$PID_FILE"
      echo "Fatiao Agent WebUI is not running."
    fi
    ;;
  restart)
    "$0" stop
    exec "$0" start
    ;;
  status)
    if is_running; then
      echo "Fatiao Agent WebUI is running (PID $(cat "$PID_FILE"))."
    else
      echo "Fatiao Agent WebUI is stopped."
      exit 3
    fi
    ;;
  logs)
    mkdir -p "$DATA_DIR/logs"
    touch "$LOG_FILE"
    tail -n "${FATIAO_LOG_LINES:-200}" -f "$LOG_FILE"
    ;;
  foreground)
    load_env
    mkdir -p "$DATA_DIR/logs"
    cd "$APP_DIR"
    exec "$NODE_BIN" "$APP_DIR/apps/desktop/out/web/server.cjs"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|logs|foreground}" >&2
    exit 2
    ;;
esac
LAUNCHER_BODY
  } > "$launcher"
  chmod +x "$launcher"
}

install_native_systemd_or_background() {
  local launcher="$1"
  local app_dir="$2"
  local env_file="$3"
  local use_systemd=0
  local service_mode=""

  if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
    use_systemd=1
  fi

  if [ "$use_systemd" -eq 1 ]; then
    if [ "$IS_ROOT" -eq 1 ]; then
      local unit_dir="/etc/systemd/system"
      local unit_file="$unit_dir/fatiao-agent.service"
      mkdir -p "$unit_dir"
      cat > "$unit_file" <<EOF
[Unit]
Description=Fatiao Agent WebUI
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$env_file
ExecStart=$launcher foreground
WorkingDirectory=$app_dir
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
      systemctl daemon-reload
      if [ "$NO_START" -eq 1 ]; then
        systemctl enable fatiao-agent.service
      else
        systemctl enable --now fatiao-agent.service
      fi
      service_mode="systemd system unit (fatiao-agent.service)"
    else
      local unit_dir="$HOME/.config/systemd/user"
      local unit_file="$unit_dir/fatiao-agent.service"
      mkdir -p "$unit_dir"
      cat > "$unit_file" <<EOF
[Unit]
Description=Fatiao Agent WebUI
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$env_file
ExecStart=$launcher foreground
WorkingDirectory=$app_dir
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
      systemctl --user daemon-reload
      if [ "$NO_START" -eq 1 ]; then
        systemctl --user enable fatiao-agent.service
      else
        systemctl --user enable --now fatiao-agent.service
      fi
      service_mode="systemd user unit (fatiao-agent.service)"
    fi
  else
    service_mode="managed background process (no systemd detected)"
    if [ "$NO_START" -eq 0 ]; then
      "$launcher" start
    fi
  fi

  echo "Service mode: $service_mode"
}

install_native() {
  # Node.js >= 22
  command -v node >/dev/null 2>&1 || { print_node_instructions; die "Node.js 22+ is required"; }
  local node_bin
  node_bin="$(command -v node)"
  local node_ver
  node_ver="$(node -v 2>/dev/null || true)"
  node_ver="${node_ver#v}"
  local node_major="${node_ver%%.*}"
  case "$node_major" in
    ''|*[!0-9]*) print_node_instructions; die "could not determine Node.js version" ;;
  esac
  if [ "$node_major" -lt 22 ]; then
    echo "ERROR: Node.js 22+ is required (found $(node -v))." >&2
    print_node_instructions
    exit 1
  fi

  # Chromium
  local chromium_path="${FATIAO_CHROMIUM_PATH:-}"
  if [ -z "$chromium_path" ]; then
    local candidate
    for candidate in chromium chromium-browser google-chrome google-chrome-stable; do
      if command -v "$candidate" >/dev/null 2>&1; then
        chromium_path="$(command -v "$candidate")"
        break
      fi
    done
  fi
  if [ -z "$chromium_path" ] || [ ! -x "$chromium_path" ]; then
    print_chromium_instructions
    die "Chromium is required for native mode"
  fi

  [ -n "$TOKEN" ] || TOKEN="$(generate_token)"

  mkdir -p "$INSTALL_DIR" "$INSTALL_DIR/bin" "$DATA_DIR" "$DATA_DIR/logs"

  local app_dir="$INSTALL_DIR/app"
  if [ -n "$SOURCE_DIR" ]; then
    [ -d "$SOURCE_DIR" ] || die "--source-dir does not exist: $SOURCE_DIR"
    SOURCE_DIR="$(cd "$SOURCE_DIR" && pwd)"
    if [ ! -f "$SOURCE_DIR/apps/desktop/out/web/server.cjs" ]; then
      command -v pnpm >/dev/null 2>&1 || die "pnpm is required to build --source-dir (install pnpm 9)"
      echo "Building Fatiao Agent WebUI in $SOURCE_DIR ..."
      (
        cd "$SOURCE_DIR"
        pnpm install --frozen-lockfile
        pnpm --filter fatiao-desktop run build
        pnpm --filter fatiao-desktop run build:web-server
      )
    fi
    [ -f "$SOURCE_DIR/apps/desktop/out/web/server.cjs" ] || die "build did not produce apps/desktop/out/web/server.cjs"
    rm -rf "$app_dir"
    ln -s "$SOURCE_DIR" "$app_dir"
  else
    command -v curl >/dev/null 2>&1 || die "curl is required to download the release tarball"
    local download_dir
    download_dir="$(mktemp -d "$INSTALL_DIR/.download.XXXXXX")"
    local url="${RELEASES_BASE}/${TARBALL_NAME}"
    echo "Downloading $url ..."
    if ! curl -fsSL "$url" -o "$download_dir/$TARBALL_NAME"; then
      rm -rf "$download_dir"
      die "download failed: $url (use --source-dir for a local checkout, or check --release-tag)"
    fi

    if curl -fsSL "${RELEASES_BASE}/SHA256SUMS" -o "$download_dir/SHA256SUMS" 2>/dev/null; then
      if grep -E "[ *]${TARBALL_NAME}\$" "$download_dir/SHA256SUMS" > "$download_dir/expected.sum"; then
        if ! (cd "$download_dir" && sha256sum -c expected.sum); then
          rm -rf "$download_dir"
          die "SHA256 verification failed for $TARBALL_NAME"
        fi
      else
        echo "WARNING: $TARBALL_NAME not listed in SHA256SUMS; skipping checksum verification" >&2
      fi
    else
      echo "WARNING: SHA256SUMS not available at ${RELEASES_BASE}/SHA256SUMS; skipping checksum verification" >&2
    fi

    if ! tar -xzf "$download_dir/$TARBALL_NAME" -C "$download_dir"; then
      rm -rf "$download_dir"
      die "failed to extract $TARBALL_NAME"
    fi
    local extracted="$download_dir/fatiao-agent-${PLATFORM_TAG}"
    if [ ! -d "$extracted" ]; then
      extracted="$(find "$download_dir" -mindepth 1 -maxdepth 1 -type d -print | head -n 1)"
    fi
    [ -n "$extracted" ] && [ -d "$extracted" ] || { rm -rf "$download_dir"; die "unexpected archive layout"; }
    rm -rf "$app_dir"
    mv "$extracted" "$app_dir"
    rm -rf "$download_dir"
  fi

  [ -f "$app_dir/apps/desktop/out/web/server.cjs" ] || die "runtime missing apps/desktop/out/web/server.cjs in $app_dir"

  local env_file="$INSTALL_DIR/env"
  write_native_env "$env_file" "$chromium_path"

  local launcher="$INSTALL_DIR/bin/fatiao-agent-web"
  write_native_launcher "$launcher" "$app_dir" "$env_file" "$node_bin"

  echo "Installed Fatiao Agent runtime into $app_dir"

  if [ "$NO_START" -eq 1 ]; then
    if [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
      install_native_systemd_or_background "$launcher" "$app_dir" "$env_file"
    else
      echo "Service mode: managed background process (no systemd detected)"
    fi
    echo "Skipping start (--no-start)."
    echo "Start manually with: $launcher start"
    print_access_summary
    return 0
  fi

  install_native_systemd_or_background "$launcher" "$app_dir" "$env_file"

  if ! wait_for_health; then
    if [ -f "$DATA_DIR/logs/webui.log" ]; then
      echo "Recent log output ($DATA_DIR/logs/webui.log):" >&2
      tail -n 80 "$DATA_DIR/logs/webui.log" >&2 || true
    fi
    exit 1
  fi

  print_access_summary
}

if [ "$MODE" = "docker" ]; then
  install_docker
else
  install_native
fi
