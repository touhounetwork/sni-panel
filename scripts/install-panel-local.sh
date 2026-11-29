#!/bin/bash
set -euo pipefail

# A terminal is usable only if it can actually be opened: /dev/tty keeps its
# permissions even without a controlling terminal (cron, systemd, cloud-init).
tty_usable() { { : < /dev/tty > /dev/tty; } 2>/dev/null; }

ACTION="install"
APP_DIR="${FORWARDX_PANEL_DIR:-/opt/forwardx-panel}"
SERVICE_NAME="${FORWARDX_SERVICE_NAME:-forwardx-panel}"
PORT="${PORT:-9810}"
REPO_SLUG="${FORWARDX_GITHUB_REPO:-touhounetwork/sni-panel}"
PANEL_BUNDLE_PREFIX="${FORWARDX_PANEL_BUNDLE_PREFIX:-forwardx-panel-v}"
PNPM_VERSION="${FORWARDX_PNPM_VERSION:-10.28.1}"
ASSETS_PENDING_EXIT_CODE=12
ENABLE_ADMIN_ACCOUNT="false"
SETUP_LANGUAGE="${FORWARDX_SETUP_LANGUAGE:-}"
GITHUB_ACCELERATOR_URL=""
GITHUB_ACCELERATOR_EXPLICIT="false"
if [ "${FORWARDX_GITHUB_ACCELERATOR_URL+x}" = "x" ]; then
  GITHUB_ACCELERATOR_URL="$FORWARDX_GITHUB_ACCELERATOR_URL"
  GITHUB_ACCELERATOR_EXPLICIT="true"
fi

usage() {
  cat <<EOF
Usage: $0 install|upgrade|uninstall|reset-admin|reset-password [--language zh-CN|en|auto] [--github-accelerator URL] [--enable-account]

Options:
  --language zh-CN|en|auto    Initial setup UI language; manual browser selection takes priority.
  --github-accelerator URL   Prefix GitHub API/raw/release URLs with this HTTP(S) accelerator.
  --enable-account           With reset-admin, enable the selected administrator account.

Environment:
  FORWARDX_SETUP_LANGUAGE          Same as --language; saved for the initial setup wizard.
  FORWARDX_GITHUB_ACCELERATOR_URL   Same as --github-accelerator; an explicit empty value disables it.
EOF
}

parse_args() {
  local action_seen="false"
  local value=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      install|upgrade|update|uninstall|remove|reset-admin|reset-password)
        if [ "$action_seen" = "true" ]; then
          echo "[ERROR] Multiple actions were provided: $1" >&2
          usage >&2
          exit 1
        fi
        ACTION="$1"
        action_seen="true"
        shift
        ;;
      --github-accelerator)
        if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
          echo "[ERROR] --github-accelerator requires an HTTP(S) URL" >&2
          usage >&2
          exit 1
        fi
        GITHUB_ACCELERATOR_URL="$2"
        GITHUB_ACCELERATOR_EXPLICIT="true"
        shift 2
        ;;
      --github-accelerator=*)
        value="${1#*=}"
        if [ -z "$value" ]; then
          echo "[ERROR] --github-accelerator requires an HTTP(S) URL" >&2
          usage >&2
          exit 1
        fi
        GITHUB_ACCELERATOR_URL="$value"
        GITHUB_ACCELERATOR_EXPLICIT="true"
        shift
        ;;
      --enable-account)
        ENABLE_ADMIN_ACCOUNT="true"
        shift
        ;;
      --language)
        if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
          echo "[ERROR] --language requires zh-CN, en or auto" >&2
          exit 1
        fi
        SETUP_LANGUAGE="$2"
        shift 2
        ;;
      --language=*)
        SETUP_LANGUAGE="${1#*=}"
        if [ -z "$SETUP_LANGUAGE" ]; then
          echo "[ERROR] --language requires zh-CN, en or auto" >&2
          exit 1
        fi
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        echo "[ERROR] Unknown argument: $1" >&2
        usage >&2
        exit 1
        ;;
    esac
  done
}

parse_args "$@"

validate_setup_language() {
  case "$SETUP_LANGUAGE" in
    ""|zh-CN|en|auto) ;;
    *)
      echo "[ERROR] Invalid setup language: use zh-CN, en or auto" >&2
      exit 1
      ;;
  esac
}

resolve_setup_language() {
  if [ -z "$SETUP_LANGUAGE" ]; then
    SETUP_LANGUAGE="$(get_env_value FORWARDX_SETUP_LANGUAGE || true)"
  fi
  validate_setup_language
}

validate_setup_language

if [ "$ENABLE_ADMIN_ACCOUNT" = "true" ] && [ "$ACTION" != "reset-admin" ] && [ "$ACTION" != "reset-password" ]; then
  echo "[ERROR] --enable-account is only valid with reset-admin" >&2
  exit 1
fi

valid_port() {
  local port="$1"
  [[ "$port" =~ ^[0-9]+$ ]] && [ "$port" -ge 1 ] && [ "$port" -le 65535 ]
}

# Optional listen address (IPv4, IPv6 or hostname); empty listens on every address.
valid_listen_host() {
  [ -z "$1" ] || [[ "$1" =~ ^[0-9A-Za-z._:%-]+$|^\[[0-9A-Fa-f:.%]+\]$ ]]
}

resolve_listen_host() {
  if [ -z "${FORWARDX_LISTEN_HOST+x}" ]; then
    FORWARDX_LISTEN_HOST="$(get_env_value FORWARDX_LISTEN_HOST || true)"
  fi
  if ! valid_listen_host "$FORWARDX_LISTEN_HOST"; then
    echo "[ERROR] Invalid FORWARDX_LISTEN_HOST: $FORWARDX_LISTEN_HOST" >&2
    exit 1
  fi
}

normalize_version() {
  local raw="${1:-}"
  raw="${raw#v}"
  printf "%s\n" "$raw"
}

get_env_value() {
  local key="$1"
  local file="$APP_DIR/.env"
  if [ ! -f "$file" ]; then
    return 0
  fi
  grep -E "^${key}=" "$file" | tail -1 | sed -E "s/^${key}=//; s/^\"//; s/\"$//"
}

normalize_github_accelerator_url() {
  local value="${1:-}"
  local pattern='^https?://[^/?#[:space:]]+(/[^?#[:space:]]*)?$'
  value="$(printf "%s" "$value" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s#/*$##')"
  if [[ ! "$value" =~ $pattern ]]; then
    return 1
  fi
  case "$value" in
    *'$'*|*'`'*|*'\'*|*'"'*) return 1 ;;
  esac
  if [ -z "$value" ]; then
    return 1
  fi
  printf "%s\n" "$value"
}

resolve_github_accelerator() {
  local existing=""
  local normalized=""
  if [ "$GITHUB_ACCELERATOR_EXPLICIT" != "true" ]; then
    existing="$(get_env_value FORWARDX_GITHUB_ACCELERATOR_URL || true)"
    if [ -n "$existing" ]; then
      GITHUB_ACCELERATOR_URL="$existing"
    fi
  fi
  if [ -z "$GITHUB_ACCELERATOR_URL" ]; then
    export FORWARDX_GITHUB_ACCELERATOR_URL=""
    return
  fi
  if ! normalized="$(normalize_github_accelerator_url "$GITHUB_ACCELERATOR_URL")"; then
    echo "[ERROR] Invalid GitHub accelerator URL: $GITHUB_ACCELERATOR_URL" >&2
    echo "[INFO] Use an HTTP(S) base URL, for example: https://mirror.example.com" >&2
    exit 1
  fi
  GITHUB_ACCELERATOR_URL="$normalized"
  export FORWARDX_GITHUB_ACCELERATOR_URL="$GITHUB_ACCELERATOR_URL"
}

is_github_url() {
  local url="${1:-}"
  [[ "$url" =~ ^https?://([^/]+\.)?github\.com(/|$) ]] \
    || [[ "$url" =~ ^https?://raw\.githubusercontent\.com(/|$) ]] \
    || [[ "$url" =~ ^https?://([^/]+\.)?githubusercontent\.com(/|$) ]]
}

accelerated_github_url() {
  local url="$1"
  if [ -n "$GITHUB_ACCELERATOR_URL" ] && is_github_url "$url"; then
    printf "%s/%s\n" "$GITHUB_ACCELERATOR_URL" "$url"
  else
    printf "%s\n" "$url"
  fi
}

release_tag_from_url() {
  local url="$1"
  curl -fsSL --retry 3 --connect-timeout 10 "$url" \
    | sed -nE 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v?([^"]+)".*/\1/p' \
    | head -1 || true
}

download_url_to_file() {
  local url="$1"
  local output="$2"
  local partial="${output}.part"
  local http_code=""
  rm -f "$partial"
  http_code="$(curl -fsSL --retry 3 --connect-timeout 10 --write-out "%{http_code}" --output "$partial" "$url" 2>/dev/null || true)"
  if [ "$http_code" = "200" ]; then
    mv -f "$partial" "$output"
  else
    rm -f "$partial"
  fi
  printf "%s\n" "$http_code"
}

download_github_archive() {
  local url="$1"
  local output="$2"
  local accelerated=""
  local http_code=""
  accelerated="$(accelerated_github_url "$url")"
  if [ "$accelerated" != "$url" ]; then
    echo "[INFO] Trying GitHub accelerator: $accelerated" >&2
    http_code="$(download_url_to_file "$accelerated" "$output")"
    if [ "$http_code" = "200" ] && tar -tzf "$output" >/dev/null 2>&1; then
      printf "%s\n" "$http_code"
      return
    fi
    if [ "$http_code" = "200" ]; then
      http_code="invalid-archive"
      rm -f "$output"
    fi
    echo "[WARN] GitHub accelerator request failed (HTTP ${http_code:-unknown}); falling back to GitHub." >&2
  fi
  http_code="$(download_url_to_file "$url" "$output")"
  if [ "$http_code" = "200" ] && ! tar -tzf "$output" >/dev/null 2>&1; then
    rm -f "$output"
    http_code="invalid-archive"
  fi
  printf "%s\n" "$http_code"
}

read_install_port() {
  local default_port="${PORT:-9810}"
  local input=""

  if ! valid_port "$default_port"; then
    default_port="9810"
  fi

  if ! tty_usable; then
    PORT="$default_port"
    echo "[INFO] Non-interactive environment, use default web port: $PORT"
    return
  fi

  while true; do
    printf "Enter web listen port [default %s]: " "$default_port" > /dev/tty
    IFS= read -r input < /dev/tty || input=""
    input="${input//[[:space:]]/}"
    if [ -z "$input" ]; then
      PORT="$default_port"
      return
    fi
    if valid_port "$input"; then
      PORT="$input"
      return
    fi
    echo "[ERROR] Port must be a number in 1-65535, please retry." > /dev/tty
  done
}

json_escape() {
  printf "%s" "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

read_secret() {
  local prompt="$1"
  local value=""
  if tty_usable; then
    printf "%s" "$prompt" > /dev/tty
    stty -echo < /dev/tty 2>/dev/null || true
    IFS= read -r value < /dev/tty || value=""
    stty echo < /dev/tty 2>/dev/null || true
    printf "\n" > /dev/tty
  fi
  printf "%s" "$value"
}

read_database_port() {
  local prompt="$1"
  local default_port="$2"
  local value=""
  while true; do
    printf "%s [%s]: " "$prompt" "$default_port" > /dev/tty
    IFS= read -r value < /dev/tty || value=""
    value="${value//[[:space:]]/}"
    [ -z "$value" ] && value="$default_port"
    if valid_port "$value"; then
      printf "%s" "$value"
      return
    fi
    echo "[ERROR] Port must be a number in 1-65535, please retry." > /dev/tty
  done
}

read_database_config() {
  local config_file="$APP_DIR/data/database.json"
  local choice host port user password database ssl
  if [ "$ACTION" != "install" ] || [ -f "$config_file" ]; then
    return
  fi
  if ! tty_usable; then
    echo "[INFO] Non-interactive environment, database can be selected on first panel visit."
    return
  fi

  echo "Select database type:" > /dev/tty
  echo "  1) SQLite local database (default)" > /dev/tty
  echo "  2) MySQL external database" > /dev/tty
  echo "  3) PostgreSQL external database" > /dev/tty
  printf "Enter choice [1]: " > /dev/tty
  IFS= read -r choice < /dev/tty || choice=""
  choice="${choice//[[:space:]]/}"
  [ -z "$choice" ] && choice="1"
  if [ "$choice" = "1" ]; then
    mkdir -p "$APP_DIR/data"
    cat > "$config_file" <<EOF
{
  "type": "sqlite",
  "setupPending": true,
  "sqlite": {
    "path": "$(json_escape "$APP_DIR/data/forwardx.db")"
  }
}
EOF
    chmod 600 "$config_file" 2>/dev/null || true
    return
  fi
  if [ "$choice" != "2" ] && [ "$choice" != "3" ]; then
    echo "[INFO] Unknown database choice, database can be selected on first panel visit." > /dev/tty
    return
  fi

  if [ "$choice" = "2" ]; then
    printf "MySQL host [127.0.0.1]: " > /dev/tty
    IFS= read -r host < /dev/tty || host=""
    host="${host:-127.0.0.1}"
    port="$(read_database_port "MySQL port" "3306")"
  else
    printf "PostgreSQL host [127.0.0.1]: " > /dev/tty
    IFS= read -r host < /dev/tty || host=""
    host="${host:-127.0.0.1}"
    port="$(read_database_port "PostgreSQL port" "5432")"
  fi
  printf "Database name [forwardx]: " > /dev/tty
  IFS= read -r database < /dev/tty || database=""
  database="${database:-forwardx}"
  printf "Database user [forwardx]: " > /dev/tty
  IFS= read -r user < /dev/tty || user=""
  user="${user:-forwardx}"
  password="$(read_secret "Database password: ")"
  printf "Enable SSL? [y/N]: " > /dev/tty
  IFS= read -r ssl < /dev/tty || ssl=""
  case "$ssl" in y|Y|yes|YES) ssl="true" ;; *) ssl="false" ;; esac

  mkdir -p "$APP_DIR/data"
  if [ "$choice" = "2" ]; then
    cat > "$config_file" <<EOF
{
  "type": "mysql",
  "setupPending": true,
  "mysql": {
    "host": "$(json_escape "$host")",
    "port": $port,
    "user": "$(json_escape "$user")",
    "password": "$(json_escape "$password")",
    "database": "$(json_escape "$database")",
    "ssl": $ssl
  }
}
EOF
  else
    cat > "$config_file" <<EOF
{
  "type": "postgresql",
  "setupPending": true,
  "postgresql": {
    "host": "$(json_escape "$host")",
    "port": $port,
    "user": "$(json_escape "$user")",
    "password": "$(json_escape "$password")",
    "database": "$(json_escape "$database")",
    "ssl": $ssl
  }
}
EOF
  fi
  chmod 600 "$config_file" 2>/dev/null || true
}

resolve_runtime_env() {
  resolve_setup_language
  local existing_port existing_jwt
  existing_port="$(get_env_value PORT || true)"
  existing_jwt="$(get_env_value JWT_SECRET || true)"

  if [ -n "$existing_port" ] && valid_port "$existing_port"; then
    PORT="$existing_port"
  elif ! valid_port "$PORT"; then
    PORT="9810"
  fi

  if [ -z "${JWT_SECRET:-}" ] && [ -n "$existing_jwt" ]; then
    JWT_SECRET="$existing_jwt"
  fi
  resolve_listen_host
  resolve_github_accelerator
}

require_root() {
  if [ "$(id -u)" != "0" ]; then
    echo "[ERROR] Please run as root"
    exit 1
  fi
}

shell_quote() {
  printf "'%s'" "$(printf "%s" "$1" | sed "s/'/'\\\\''/g")"
}

is_systemd_host() {
  command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]
}

write_openrc_service() {
  local node_bin="$1"
  cat > "/etc/init.d/$SERVICE_NAME" <<EOF
#!/sbin/openrc-run
name="$SERVICE_NAME"
description="ForwardX Panel"
command="/bin/sh"
# The Node entrypoint loads .env through dotenv/config; do not source it in a shell.
command_args="-lc $(shell_quote "cd \"$APP_DIR\" && exec env DOTENV_CONFIG_PATH=\"$APP_DIR/.env\" DOTENV_CONFIG_OVERRIDE=true \"$node_bin\" dist/index.js")"
command_background=true
pidfile="/run/\${RC_SVCNAME}.pid"
output_log="$APP_DIR/data/panel.log"
error_log="$APP_DIR/data/panel.log"
depend() {
  need net
}
EOF
  chmod 755 "/etc/init.d/$SERVICE_NAME"
}

write_sysv_service() {
  local node_bin="$1"
  cat > "/etc/init.d/$SERVICE_NAME" <<EOF
#!/bin/sh
### BEGIN INIT INFO
# Provides:          $SERVICE_NAME
# Required-Start:    \$network
# Required-Stop:     \$network
# Default-Start:     2 3 4 5
# Default-Stop:      0 1 6
# Short-Description: ForwardX Panel
### END INIT INFO
PIDFILE=/run/$SERVICE_NAME.pid
LOGFILE=$APP_DIR/data/panel.log
# The Node entrypoint loads .env through dotenv/config; do not source it in a shell.
CMD=$(shell_quote "cd \"$APP_DIR\" && exec env DOTENV_CONFIG_PATH=\"$APP_DIR/.env\" DOTENV_CONFIG_OVERRIDE=true \"$node_bin\" dist/index.js")
start() {
  mkdir -p /run "$APP_DIR/data"
  if [ -s "\$PIDFILE" ] && kill -0 "\$(cat "\$PIDFILE")" 2>/dev/null; then return 0; fi
  nohup sh -lc "\$CMD" >> "\$LOGFILE" 2>&1 &
  echo \$! > "\$PIDFILE"
}
stop() {
  if [ -s "\$PIDFILE" ]; then kill "\$(cat "\$PIDFILE")" 2>/dev/null || true; rm -f "\$PIDFILE"; fi
}
case "\$1" in
  start) start ;;
  stop) stop ;;
  restart) stop; sleep 1; start ;;
  status) [ -s "\$PIDFILE" ] && kill -0 "\$(cat "\$PIDFILE")" 2>/dev/null ;;
  *) echo "Usage: \$0 {start|stop|restart|status}"; exit 1 ;;
esac
EOF
  chmod 755 "/etc/init.d/$SERVICE_NAME"
}

write_service() {
  local node_bin
  node_bin="$(command -v node)"
  mkdir -p "$APP_DIR/data"
  if is_systemd_host; then
    cat > "/etc/systemd/system/$SERVICE_NAME.service" <<EOF
[Unit]
Description=ForwardX Panel
After=network.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env
ExecStart=$node_bin dist/index.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
    systemctl daemon-reload
    systemctl enable "$SERVICE_NAME"
  elif command -v rc-service >/dev/null 2>&1 && command -v rc-update >/dev/null 2>&1; then
    write_openrc_service "$node_bin"
    rc-update add "$SERVICE_NAME" default >/dev/null 2>&1 || true
  elif [ -d /etc/init.d ]; then
    write_sysv_service "$node_bin"
    command -v update-rc.d >/dev/null 2>&1 && update-rc.d "$SERVICE_NAME" defaults >/dev/null 2>&1 || true
    command -v chkconfig >/dev/null 2>&1 && chkconfig "$SERVICE_NAME" on >/dev/null 2>&1 || true
  else
    echo "[ERROR] Unsupported init system, please install systemd/OpenRC/SysV init support"
    exit 1
  fi
}

restart_service() {
  if is_systemd_host; then
    systemctl restart "$SERVICE_NAME"
  elif command -v rc-service >/dev/null 2>&1; then
    rc-service "$SERVICE_NAME" restart
  elif [ -x "/etc/init.d/$SERVICE_NAME" ]; then
    "/etc/init.d/$SERVICE_NAME" restart
  else
    echo "[ERROR] Service manager not found for $SERVICE_NAME"
    exit 1
  fi
}

remove_service() {
  if is_systemd_host; then
    systemctl stop "$SERVICE_NAME" 2>/dev/null || true
    systemctl disable "$SERVICE_NAME" 2>/dev/null || true
    rm -f "/etc/systemd/system/$SERVICE_NAME.service"
    systemctl daemon-reload 2>/dev/null || true
  fi
  if command -v rc-service >/dev/null 2>&1; then
    rc-service "$SERVICE_NAME" stop 2>/dev/null || true
  fi
  if command -v rc-update >/dev/null 2>&1; then
    rc-update del "$SERVICE_NAME" default 2>/dev/null || true
  fi
  if [ -x "/etc/init.d/$SERVICE_NAME" ]; then
    "/etc/init.d/$SERVICE_NAME" stop 2>/dev/null || true
  fi
  command -v update-rc.d >/dev/null 2>&1 && update-rc.d -f "$SERVICE_NAME" remove >/dev/null 2>&1 || true
  command -v chkconfig >/dev/null 2>&1 && chkconfig "$SERVICE_NAME" off >/dev/null 2>&1 || true
  rm -f "/etc/init.d/$SERVICE_NAME"
}

confirm_yes() {
  local prompt="$1"
  local answer=""

  if tty_usable; then
    printf "%s" "$prompt" > /dev/tty
    IFS= read -r answer < /dev/tty || answer=""
  else
    echo "[INFO] Non-interactive environment, defaulting to N: $prompt"
  fi

  case "$answer" in
    y|Y|yes|YES) return 0 ;;
    *) return 1 ;;
  esac
}

latest_release_version() {
  local api_url="${FORWARDX_GITHUB_API_URL:-https://api.github.com/repos/${REPO_SLUG}/releases/latest}"
  local accelerated_url=""
  local tag=""
  accelerated_url="$(accelerated_github_url "$api_url")"
  if [ "$accelerated_url" != "$api_url" ]; then
    tag="$(release_tag_from_url "$accelerated_url")"
    if [ -n "$tag" ]; then
      printf "%s\n" "$tag"
      return
    fi
    echo "[WARN] GitHub accelerator version check failed; falling back to GitHub." >&2
  fi
  tag="$(release_tag_from_url "$api_url")"

  if [ -z "$tag" ]; then
    echo "[ERROR] Failed to resolve latest release version from GitHub API: $api_url"
    return 1
  fi
  printf "%s\n" "$tag"
}

resolve_release_version() {
  local requested="${FORWARDX_TARGET_VERSION:-}"
  local normalized=""

  if [ -n "$requested" ]; then
    normalized="$(normalize_version "$requested")"
  else
    normalized="$(latest_release_version)"
  fi

  if [[ ! "$normalized" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "[ERROR] Invalid release version: ${normalized:-<empty>}"
    return 1
  fi
  printf "%s\n" "$normalized"
}

panel_bundle_url() {
  local version="$1"
  local filename="${PANEL_BUNDLE_PREFIX}${version}.tar.gz"
  printf "https://github.com/%s/releases/download/v%s/%s\n" "$REPO_SLUG" "$version" "$filename"
}

node_major_version() {
  if ! command -v node >/dev/null 2>&1; then
    echo "0"
    return
  fi
  node -p "Number(process.versions.node.split('.')[0] || 0)" 2>/dev/null || echo "0"
}

has_local_base_deps() {
  command -v curl >/dev/null 2>&1 \
    && command -v tar >/dev/null 2>&1 \
    && command -v openssl >/dev/null 2>&1 \
    && { command -v xz >/dev/null 2>&1 || command -v unxz >/dev/null 2>&1; }
}

PANEL_OWNED_LIST="${PANEL_OWNED_LIST:-/var/lib/forwardx-panel/owned.list}"

# >>> panel ownership helpers (identical in install-panel-local.sh and install-panel-docker.sh)
# Ownership lists: "pkg <apt|rpm|apk|pacman> <name>", "file <path>", "dir <path>",
# plus component-specific lines. Uninstall offers to remove only these.
# Shared system tools are never claimed, even when an install added them.
PANEL_PROTECTED_PKG_RE='^(ca-certificates|curl|openssl|tar|xz|xz-utils|gnupg|gnupg2|apt-transport-https|iproute2?|procps(-ng)?|systemd|openrc|coreutils|python3.*|iptables.*|nftables|linux-image.*|linux-modules.*|kernel.*)$'

panel_own() { # list, entry words...
  local list="$1"; shift
  mkdir -p "${list%/*}" 2>/dev/null || return 0
  grep -qxF "$*" "$list" 2>/dev/null || printf "%s\n" "$*" >> "$list" 2>/dev/null || true
  return 0
}

panel_pkg_snapshot() {
  if command -v dpkg-query >/dev/null 2>&1; then
    dpkg-query -W -f='${db:Status-Abbrev} ${Package}\n' 2>/dev/null | awk '$1 ~ /^.i/ {print "pkg apt " $2}'
  elif command -v rpm >/dev/null 2>&1; then
    rpm -qa --qf 'pkg rpm %{NAME}\n' 2>/dev/null
  elif command -v apk >/dev/null 2>&1; then
    apk info 2>/dev/null | sed 's/^/pkg apk /'
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Qq 2>/dev/null | sed 's/^/pkg pacman /'
  fi | LC_ALL=C sort -u || true
}

# Records packages present now but not in the snapshot file, then deletes it.
panel_record_new_packages() { # snapshot-file, list
  local before="$1" list="$2" after kind manager name
  [ -f "$before" ] || return 0
  after="$(mktemp /tmp/forwardx-panel-pkgs.XXXXXX 2>/dev/null || true)"
  if [ -n "$after" ]; then
    panel_pkg_snapshot > "$after" 2>/dev/null || true
    while read -r kind manager name; do
      printf "%s\n" "$name" | grep -qE "$PANEL_PROTECTED_PKG_RE" || panel_own "$list" "$kind" "$manager" "$name"
    done < <(LC_ALL=C comm -13 "$before" "$after")
    rm -f "$after"
  fi
  rm -f "$before"
}

panel_package_installed() {
  case "$1" in
    apt) [ "$(dpkg-query -W -f='${db:Status-Abbrev}' "$2" 2>/dev/null | cut -c2)" = "i" ] ;;
    rpm) rpm -q "$2" >/dev/null 2>&1 ;;
    apk) apk info -e "$2" >/dev/null 2>&1 ;;
    pacman) pacman -Q "$2" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

# Owned packages still installed, one "manager name" per line.
panel_owned_packages() { # list
  local kind manager name
  [ -f "$1" ] || return 0
  while read -r kind manager name; do
    [ "$kind" = "pkg" ] && [ -n "$name" ] || continue
    printf "%s\n" "$name" | grep -qE "$PANEL_PROTECTED_PKG_RE" && continue
    if panel_package_installed "$manager" "$name" < /dev/null; then printf "%s %s\n" "$manager" "$name"; fi
  done < "$1"
  return 0
}

# Packages whose purge would take nothing outside the owned set. Each one is
# tried on its own when the whole set would remove other software.
panel_safe_purge_set() {
  local manager="$1"; shift
  local owned=" $* " name removed
  panel_removes_only_owned() {
    case "$manager" in
      apt) removed="$(apt-get -s -q purge "$@" < /dev/null 2>/dev/null | sed -n 's/^\(Purg\|Remv\) \([^ :]*\).*/\2/p')" || return 1 ;;
      rpm) rpm -e --test "$@" < /dev/null >/dev/null 2>&1 || return 1; removed="$*" ;;
      *) removed="$*" ;;
    esac
    for name in $removed; do case "$owned" in *" $name "*) ;; *) return 1 ;; esac; done
  }
  if panel_removes_only_owned "$@"; then printf "%s\n" "$@"; return; fi
  for name in "$@"; do if panel_removes_only_owned "$name"; then printf "%s\n" "$name"; fi; done
  return 0
}

# Purges the given "manager name" lines, keeping any package whose removal
# would take other software with it. Tools never read stdin: it may hold the
# caller's list, and must not eat answers typed for later prompts.
panel_purge_packages() { # lines
  local manager names targets kept b
  for manager in apt rpm apk pacman; do
    names="$(printf "%s\n" "$1" | awk -v m="$manager" '$1 == m {print $2}' | tr '\n' ' ')"
    [ -n "${names// /}" ] || continue
    # shellcheck disable=SC2086
    targets="$(panel_safe_purge_set "$manager" $names | tr '\n' ' ')"
    kept=0
    for b in $names; do case " $targets " in *" $b "*) ;; *) kept=$((kept + 1)) ;; esac; done
    if [ -n "${targets// /}" ]; then
      echo "[INFO] Removing packages installed by ForwardX ($manager): $targets"
      # shellcheck disable=SC2086
      case "$manager" in
        apt) DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l apt-get purge -y -q $targets < /dev/null >/dev/null 2>&1 || echo "[WARN] Package removal did not complete" ;;
        rpm) rpm -e $targets < /dev/null >/dev/null 2>&1 || echo "[WARN] Package removal did not complete" ;;
        apk) apk del --purge $targets < /dev/null >/dev/null 2>&1 || echo "[WARN] Package removal did not complete" ;;
        pacman) pacman -Rns --noconfirm $targets < /dev/null >/dev/null 2>&1 || for b in $targets; do pacman -Rns --noconfirm "$b" < /dev/null >/dev/null 2>&1 || true; done ;;
      esac
    fi
    if [ "$kept" -gt 0 ]; then echo "[INFO] Kept $kept package(s) other software still depends on"; fi
  done
  return 0
}

# Removes recorded files/dirs, but only paths matching the caller's pattern:
# a damaged list can never make uninstall delete anything else.
panel_remove_owned_paths() { # list, allowed-path ERE
  local kind path rest
  [ -f "$1" ] || return 0
  while read -r kind path rest; do
    case "$kind" in file|dir) ;; *) continue ;; esac
    printf "%s\n" "$path" | grep -qE "$2" || continue
    [ -e "$path" ] || continue
    rm -rf -- "$path" && echo "[INFO] Removed $path"
  done < "$1"
  return 0
}

# Asks one question; Enter takes the default. Without a usable terminal the
# default applies silently. Returns 0 for yes.
panel_ask() { # prompt, default (Y|N)
  local answer="" hint="[Y/n]"
  [ "$2" = "Y" ] || hint="[y/N]"
  if tty_usable; then
    printf "%s %s " "$1" "$hint" > /dev/tty
    IFS= read -r answer < /dev/tty || answer=""
  fi
  case "${answer:-$2}" in y|Y|yes|YES|Yes) return 0 ;; *) return 1 ;; esac
}
# <<< panel ownership helpers

# NodeSource repository and key files its setup script may create.
NODESOURCE_FILES="/etc/apt/sources.list.d/nodesource.list /etc/apt/sources.list.d/nodesource.sources /etc/apt/keyrings/nodesource.gpg /usr/share/keyrings/nodesource.gpg /etc/yum.repos.d/nodesource-nodejs.repo /etc/yum.repos.d/nodesource-nsolid.repo /etc/yum.repos.d/nodesource-el.repo /etc/yum.repos.d/nodesource-fc.repo"

ensure_node_runtime() {
  local major="0" before="" path=""
  major="$(node_major_version)"
  if [ "$major" -ge 22 ]; then
    return
  fi

  # Record exactly what this install adds: new packages and NodeSource files.
  before="$(mktemp /tmp/forwardx-panel-pkgs.XXXXXX 2>/dev/null || true)"
  if [ -n "$before" ]; then panel_pkg_snapshot > "$before" 2>/dev/null || true; fi
  local missing_files=""
  for path in $NODESOURCE_FILES; do [ -e "$path" ] || missing_files="$missing_files $path"; done

  echo "[INFO] Installing Node.js 22+ ..."
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y -qq nodejs >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
    dnf install -y -q nodejs
  elif command -v yum >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
    yum install -y -q nodejs
  elif command -v zypper >/dev/null 2>&1; then
    zypper -n install nodejs22 npm22 || zypper -n install nodejs npm
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache nodejs npm
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm nodejs npm
  else
    echo "[ERROR] Unsupported package manager, please install Node.js 22+ manually"
    exit 1
  fi

  for path in $missing_files; do if [ -e "$path" ]; then panel_own "$PANEL_OWNED_LIST" file "$path"; fi; done
  panel_record_new_packages "$before" "$PANEL_OWNED_LIST"

  major="$(node_major_version)"
  if [ "$major" -lt 22 ]; then
    echo "[ERROR] Node.js 22+ is required, current major version is $major"
    exit 1
  fi
}

install_deps() {
  if has_local_base_deps; then
    echo "[INFO] Runtime base dependencies are already installed, skip package manager update."
  elif command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq
    apt-get install -y -qq curl ca-certificates tar xz-utils openssl >/dev/null
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q curl ca-certificates tar xz openssl
  elif command -v yum >/dev/null 2>&1; then
    yum install -y -q curl ca-certificates tar xz openssl
  elif command -v zypper >/dev/null 2>&1; then
    zypper -n install curl ca-certificates tar xz openssl
  elif command -v apk >/dev/null 2>&1; then
    apk add --no-cache curl ca-certificates tar xz openssl
  elif command -v pacman >/dev/null 2>&1; then
    pacman -Sy --noconfirm curl ca-certificates tar xz openssl
  fi

  ensure_node_runtime

  local had_pnpm="false"
  command -v pnpm >/dev/null 2>&1 && had_pnpm="true"
  if command -v corepack >/dev/null 2>&1 && corepack enable >/dev/null 2>&1 \
    && corepack prepare "pnpm@${PNPM_VERSION}" --activate >/dev/null 2>&1; then
    [ "$had_pnpm" = "true" ] || panel_own "$PANEL_OWNED_LIST" pnpm corepack
  else
    npm install -g "pnpm@${PNPM_VERSION}"
    [ "$had_pnpm" = "true" ] || panel_own "$PANEL_OWNED_LIST" pnpm npm
  fi
}

# NodeSource files the uninstaller may delete, whatever the list says.
NODESOURCE_PATH_RE='^(/etc/apt/sources\.list\.d/nodesource\.(list|sources)|/etc/apt/keyrings/nodesource\.gpg|/usr/share/keyrings/nodesource\.gpg|/etc/yum\.repos\.d/nodesource-[a-z]+\.repo)$'

# Global npm packages besides npm/corepack/pnpm; the package manager cannot
# see that they need Node.js, so Node.js is then kept.
extra_global_npm_packages() {
  command -v npm >/dev/null 2>&1 || return 0
  npm ls -g --depth=0 --parseable < /dev/null 2>/dev/null | sed 1d | awk -F/ '{print $NF}' | grep -vxE 'npm|corepack|pnpm' | tr '\n' ' ' || true
}

# Asks which runtime components ForwardX installed to remove (Enter = yes).
# Sets REMOVE_NODE / REMOVE_PNPM; nothing is removed here.
choose_owned_runtime_removal() {
  REMOVE_NODE="false"; REMOVE_PNPM="false"
  [ -f "$PANEL_OWNED_LIST" ] || return 0
  local packages names files="" kind path rest globals
  packages="$(panel_owned_packages "$PANEL_OWNED_LIST")"
  names="$(printf "%s\n" "$packages" | awk 'NF {print $2}' | tr '\n' ' ')"
  while read -r kind path rest; do
    if [ "$kind" = file ] && [ -e "$path" ] && printf "%s\n" "$path" | grep -qE "$NODESOURCE_PATH_RE"; then files="yes"; fi
  done < "$PANEL_OWNED_LIST"
  if [ -n "${names// /}" ] || [ -n "$files" ]; then
    globals="$(extra_global_npm_packages)"
    if [ -n "${globals// /}" ]; then
      echo "[INFO] Node.js installed by ForwardX will be kept: global npm packages are installed (${globals% })"
    elif panel_ask "Remove the Node.js runtime installed by ForwardX (${names:+packages: ${names% }}${names:+${files:+; }}${files:+NodeSource repository})?" Y; then
      REMOVE_NODE="true"
    fi
  fi
  if grep -q '^pnpm ' "$PANEL_OWNED_LIST" 2>/dev/null && panel_ask "Remove pnpm installed by ForwardX?" Y; then
    REMOVE_PNPM="true"
  fi
}

# Removes what choose_owned_runtime_removal selected, then the list itself.
remove_owned_runtime() {
  [ -f "$PANEL_OWNED_LIST" ] || return 0
  local kind how rest
  if [ "$REMOVE_PNPM" = "true" ]; then
    while read -r kind how rest; do
      [ "$kind" = "pnpm" ] || continue
      if [ "$how" = "corepack" ] && command -v corepack >/dev/null 2>&1; then
        corepack disable pnpm pnpx < /dev/null >/dev/null 2>&1 || true
      elif [ "$how" = "npm" ] && command -v npm >/dev/null 2>&1; then
        npm uninstall -g pnpm < /dev/null >/dev/null 2>&1 || true
      fi
      echo "[INFO] Removed pnpm installed by ForwardX"
    done < "$PANEL_OWNED_LIST"
  fi
  if [ "$REMOVE_NODE" = "true" ]; then
    panel_purge_packages "$(panel_owned_packages "$PANEL_OWNED_LIST")"
    panel_remove_owned_paths "$PANEL_OWNED_LIST" "$NODESOURCE_PATH_RE"
    if ! command -v node >/dev/null 2>&1; then rm -rf /root/.cache/node/corepack 2>/dev/null || true; fi
  fi
  rm -f "$PANEL_OWNED_LIST"
  rmdir "${PANEL_OWNED_LIST%/*}" 2>/dev/null || true
}

download_panel_bundle() {
  local version="$1"
  local tmp_dir url archive http_code
  tmp_dir="$(mktemp -d)"
  archive="$tmp_dir/panel.tar.gz"
  url="$(panel_bundle_url "$version")"

  echo "[INFO] Downloading panel bundle: $url"
  http_code="$(download_github_archive "$url" "$archive")"
  if [ "$http_code" = "404" ]; then
    rm -rf "$tmp_dir"
    echo "[INFO] Panel bundle for v$version is not available yet."
    echo "[INFO] GitHub Actions may still be building or uploading release assets. Please retry later."
    exit "$ASSETS_PENDING_EXIT_CODE"
  fi
  if [ "$http_code" != "200" ]; then
    rm -rf "$tmp_dir"
    if [ "$http_code" = "invalid-archive" ]; then
      echo "[ERROR] Downloaded panel bundle is not a valid tar.gz archive"
    else
      echo "[ERROR] Failed to download panel bundle from GitHub release (HTTP ${http_code:-unknown})"
    fi
    exit 1
  fi

  mkdir -p "$APP_DIR"
  rm -rf "$APP_DIR/dist" "$APP_DIR/client" "$APP_DIR/drizzle" "$APP_DIR/plugins" "$APP_DIR/scripts"
  rm -f "$APP_DIR/package.json" "$APP_DIR/pnpm-lock.yaml" "$APP_DIR/pnpm-workspace.yaml"

  if ! tar -xzf "$archive" -C "$APP_DIR"; then
    rm -rf "$tmp_dir"
    echo "[ERROR] Failed to extract panel bundle"
    exit 1
  fi
  rm -rf "$tmp_dir"
}

install_runtime_dependencies() {
  cd "$APP_DIR"
  rm -rf node_modules
  if [ -f pnpm-lock.yaml ]; then
    pnpm install --prod --frozen-lockfile
  else
    npm install --omit=dev
  fi
}

write_env() {
  local jwt_secret="${JWT_SECRET:-}"
  if [ -z "$jwt_secret" ]; then
    if ! jwt_secret="$(openssl rand -hex 32 2>/dev/null)" || [[ ! "$jwt_secret" =~ ^[0-9a-fA-F]{64}$ ]]; then
      echo "[ERROR] Unable to generate a cryptographically secure JWT secret; existing configuration was not changed." >&2
      return 1
    fi
  fi
  mkdir -p "$APP_DIR/data"
  (umask 077
  : >> "$APP_DIR/.env"
  chmod 600 "$APP_DIR/.env"
  cat > "$APP_DIR/.env" <<EOF
NODE_ENV=production
PORT=$PORT
DATABASE_CONFIG_PATH=$APP_DIR/data/database.json
SQLITE_PATH=$APP_DIR/data/forwardx.db
MYSQL_CONFIG_PATH=$APP_DIR/data/mysql.json
JWT_SECRET=$jwt_secret
FORWARDX_PORT_CONFIG_PATH=$APP_DIR/.env
FORWARDX_PORT_MANAGEMENT=local
FORWARDX_GITHUB_ACCELERATOR_URL="$GITHUB_ACCELERATOR_URL"
FORWARDX_SETUP_LANGUAGE=$SETUP_LANGUAGE
FORWARDX_UPGRADE_COMMAND="/bin/bash $APP_DIR/scripts/install-panel-local.sh upgrade"
EOF
  if [ -n "${FORWARDX_LISTEN_HOST:-}" ]; then
    printf 'FORWARDX_LISTEN_HOST=%s\n' "${FORWARDX_LISTEN_HOST:-}" >> "$APP_DIR/.env"
  fi
  )
}

register_management_command() {
  local assets="$APP_DIR/dist/management"
  if [ -s "$assets/install-management.sh" ]; then
    source "$assets/install-management.sh"
    install_panel_management local "$assets" || echo '[WARN] fwxm setup failed; panel remains available.' >&2
  else echo '[WARN] Management assets unavailable in this release.' >&2; fi
}

install_panel() {
  local release_version
  require_root
  resolve_runtime_env
  read_install_port
  install_deps
  release_version="$(resolve_release_version)"
  download_panel_bundle "$release_version"
  install_runtime_dependencies
  write_env
  read_database_config
  write_service
  restart_service
  register_management_command
  echo "[DONE] ForwardX panel started (release v$release_version): http://SERVER_IP:$PORT"
}

upgrade_panel() {
  local release_version
  require_root
  resolve_runtime_env
  install_deps
  release_version="$(resolve_release_version)"
  download_panel_bundle "$release_version"
  install_runtime_dependencies
  write_env
  write_service
  restart_service
  register_management_command
  echo "[DONE] ForwardX panel upgraded to release v$release_version and restarted"
}

# fwxm is shared with an Agent on the same host: remove only the panel's part,
# and the command itself once neither a panel nor an Agent remains.
unregister_panel_management() {
  local dir=/etc/forwardx/manage
  rm -f "$dir/panel-kind" "$dir/panel-dir" "$dir/panel-service" "$dir/panel-container" "$dir/panel-project" "$dir/panel-proxy" \
    "$dir/install-panel-local.sh" "$dir/install-panel-docker.sh" "$dir"/.panel-proxy.* || true
  if [ ! -f /etc/forwardx/agent/config.json ] && [ ! -f /etc/forwardx-agent/config.json ]; then
    rm -rf "$dir" || true
    rm -f /usr/local/bin/fwxm /usr/local/bin/fwxm.new || true
  fi
  rmdir /etc/forwardx 2>/dev/null || true
}

uninstall_panel() {
  require_root
  if ! confirm_yes "Confirm uninstall ForwardX local panel and remove service files? [y/N] "; then
    echo "[INFO] Uninstall cancelled"
    return
  fi
  # Every question first; nothing is removed until all are answered.
  local remove_dir="false"
  choose_owned_runtime_removal
  if confirm_yes "Remove panel directory $APP_DIR ? [y/N] "; then remove_dir="true"; fi

  remove_service
  unregister_panel_management
  remove_owned_runtime
  if [ "$remove_dir" = "true" ]; then
    rm -rf "$APP_DIR"
    echo "[DONE] Removed $APP_DIR"
  else
    echo "[DONE] Service uninstalled, kept $APP_DIR"
  fi
}

reset_admin_password() {
  require_root
  local node_bin password confirmation selector status
  node_bin="$(command -v node || true)"
  if [ -z "$node_bin" ]; then
    echo "[ERROR] Node.js is not installed on this host."
    return 1
  fi
  if [ ! -f "$APP_DIR/dist/reset-admin-password.js" ]; then
    echo "[ERROR] Password reset CLI is missing from $APP_DIR. Upgrade the panel first."
    return 1
  fi
  if [ ! -f "$APP_DIR/.env" ]; then
    echo "[ERROR] Panel environment file not found: $APP_DIR/.env"
    return 1
  fi
  if ! tty_usable; then
    echo "[ERROR] reset-admin requires an interactive SSH terminal."
    return 1
  fi

  echo "[WARN] This revokes all existing administrator sessions. Back up the database first."
  printf "Administrator username or email (blank if only one): " > /dev/tty
  IFS= read -r selector < /dev/tty || selector=""
  password="$(read_secret "New administrator password: ")"
  confirmation="$(read_secret "Confirm administrator password: ")"
  if [ "$password" != "$confirmation" ]; then
    echo "[ERROR] Password confirmation does not match."
    unset password confirmation selector
    return 1
  fi

  set +e
  (
    cd "$APP_DIR" || exit 1
    cli_args=(--stdin)
    if [ "$ENABLE_ADMIN_ACCOUNT" = "true" ]; then cli_args+=(--enable-account); fi
    printf '%s\n%s\n%s\n' "$selector" "$password" "$confirmation" \
      | env DOTENV_CONFIG_PATH="$APP_DIR/.env" DOTENV_CONFIG_OVERRIDE=true \
        "$node_bin" dist/reset-admin-password.js "${cli_args[@]}"
  )
  status=$?
  set -e
  unset password confirmation selector
  return "$status"
}

case "$ACTION" in
  install) install_panel ;;
  upgrade|update) upgrade_panel ;;
  uninstall|remove) uninstall_panel ;;
  reset-admin|reset-password) reset_admin_password ;;
  *)
    usage
    exit 1
    ;;
esac
