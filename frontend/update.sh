#!/usr/bin/env bash

set -euo pipefail

GREEN='\033[0;32m'
CYAN='\033[0;36m'
RED='\033[0;31m'
BOLD='\033[1m'
NC='\033[0m'
DEFAULT_SHA256SUMS_SHA256="da84018976955bfccf4877ac67aed6a420375b4d6ad3a71982a0751dd48b5592"

ok()   { echo -e "  ${GREEN}✓${NC} $*"; }
info() { echo -e "  ${CYAN}→${NC} $*"; }
err()  { echo -e "  ${RED}✗${NC} $*" >&2; }
title(){ echo -e "\n${BOLD}$*${NC}"; }

require_https_url() {
    local name="$1" url="$2"
    if [[ ! "$url" =~ ^https://[^/?#[:space:]]+([/?#][^[:space:]]*)?$ ]]; then
        err "${name} 必须使用 HTTPS: ${url}"
        exit 1
    fi
}

download_to() {
    local url="$1" out="$2"
    require_https_url "下载地址" "$url"
    if command -v curl >/dev/null 2>&1; then
        curl -fsSL --proto '=https' --proto-redir '=https' "$url" -o "$out"
    elif command -v wget >/dev/null 2>&1; then
        if wget --help 2>&1 | grep -q -- '--https-only'; then
            wget -q --https-only "$url" -O "$out"
        else
            wget -q "$url" -O "$out"
        fi
    else err "需要 curl 或 wget"; exit 1; fi
}

sha256_file() {
    local file="$1"
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$file" | awk '{print $1}'
    elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$file" | awk '{print $1}'
    elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 "$file" | awk '{print $NF}'
    else err "需要 sha256sum、shasum 或 openssl 用于校验"; exit 1; fi
}

verify_binary_checksum() {
    local file="$1" name="$2" sums="$3" expected="${NIE_SLA_EXPECTED_SHA256:-${NSTATUS_EXPECTED_SHA256:-}}"
    if [[ -n "$expected" ]]; then
        if [[ ! "$expected" =~ ^[0-9A-Fa-f]{64}$ ]]; then
            err "NIE_SLA_EXPECTED_SHA256 不是有效的 SHA-256"
            exit 1
        fi
    else
        local sums_expected="${NIE_SLA_SHA256SUMS_SHA256:-${NSTATUS_SHA256SUMS_SHA256:-$DEFAULT_SHA256SUMS_SHA256}}" sums_actual
        # Never trust SHA256SUMS downloaded from the same server without a
        # pinned anchor: an empty pin makes binary and manifest self-consistent
        # for any attacker who controls the download path.
        if ! [[ -n "$sums_expected" && "$sums_expected" =~ ^[0-9A-Fa-f]{64}$ ]]; then
            err "缺少有效的 SHA256SUMS 校验锚点（NIE_SLA_SHA256SUMS_SHA256）"
            exit 1
        fi
        download_to "$CHECKSUM_URL" "$sums"
        sums_actual="$(sha256_file "$sums")"
        if [[ "${sums_actual,,}" != "${sums_expected,,}" ]]; then
            err "校验清单验证失败"
            err "期望: $sums_expected"
            err "实际: $sums_actual"
            exit 1
        fi
        expected="$(awk -v name="${name}" '$2 == name || $2 == "bin/" name { print $1; exit }' "$sums")"
    fi
    if [[ -z "$expected" ]]; then err "未找到 ${name} 的校验值"; exit 1; fi
    if [[ ! "$expected" =~ ^[0-9A-Fa-f]{64}$ ]]; then err "${name} 的校验值格式无效"; exit 1; fi
    local actual
    actual="$(sha256_file "$file")"
    if [[ "${actual,,}" != "${expected,,}" ]]; then
        err "${name} 校验失败"
        err "期望: $expected"
        err "实际: $actual"
        exit 1
    fi
    ok "SHA256 校验通过"
}

version_is_newer() {
    local candidate="${1#v}" current="${2#v}"
    local candidate_major candidate_minor candidate_patch current_major current_minor current_patch
    [[ "$candidate" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && "$current" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 2
    IFS=. read -r candidate_major candidate_minor candidate_patch <<< "$candidate"
    IFS=. read -r current_major current_minor current_patch <<< "$current"
    (( 10#$candidate_major > 10#$current_major )) && return 0
    (( 10#$candidate_major < 10#$current_major )) && return 1
    (( 10#$candidate_minor > 10#$current_minor )) && return 0
    (( 10#$candidate_minor < 10#$current_minor )) && return 1
    (( 10#$candidate_patch > 10#$current_patch ))
}

# Allow the release tests to source the pure validation helpers without
# running the root-only updater.
if [[ "${NIE_SLA_UPDATE_LIB_ONLY:-}" == "1" ]]; then
    return 0 2>/dev/null || exit 0
fi


if [[ $EUID -ne 0 ]]; then
   err "需要 root 权限，请使用 sudo"
   exit 1
fi

title "NIE-SLA Agent 更新"


case "$(uname -m)" in
    x86_64|amd64) ARCH="amd64" ;;
    i386|i486|i586|i686) ARCH="386" ;;
    aarch64|arm64) ARCH="arm64" ;;
    armv6*) ARCH="armv6" ;;
    armv7l|armv7*|armhf) ARCH="arm" ;;
    *) err "unsupported architecture: $(uname -m)"; exit 1 ;;
esac

DOWNLOAD_BASE="${DOWNLOAD_BASE:-https://status.example.com}"

# ---------- 品牌横幅：仅交互终端输出；环境变量 NIE_SLA_BANNER=nie-sla|qq.sg|as218834 选择品牌 ----------
print_brand_banner() {
    local suffix="${1:-}"
    if [ ! -t 1 ] || [ -n "${NO_COLOR:-}" ]; then return 0; fi
    local esc reset bold dim NEU pad
    esc='\033['
    reset='\033[0m'
    bold='\033[1;37m'
    dim='\033[2m'
    NEU="${esc}38;5;245m"
    printf '\n'
    printf '%b\n' "${esc}38;5;245m╔═══════════════════════════════════════════════════════╦═══════════════════════════════════════════════════════╗${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;51m█${esc}38;5;22m▓    ${esc}38;5;51m█${esc}38;5;22m▓ ${esc}38;5;51m█████${esc}38;5;22m▓ ${esc}38;5;51m██████${esc}38;5;22m▓        ${esc}38;5;51m██████${esc}38;5;22m▓ ${esc}38;5;51m█${esc}38;5;22m▓       ${esc}38;5;51m█████${esc}38;5;22m▓ ${reset}${esc}38;5;245m║${reset} ${esc}38;5;213m██████${esc}38;5;53m▓   ${esc}38;5;213m██████${esc}38;5;53m▓       ${esc}38;5;213m██████${esc}38;5;53m▓  ${esc}38;5;213m██████${esc}38;5;53m▓              ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;50m██${esc}38;5;22m▓   ${esc}38;5;50m█${esc}38;5;22m▓ ${esc}38;5;22m▓▓${esc}38;5;50m█${esc}38;5;22m▓▓  ${esc}38;5;50m█${esc}38;5;22m▓▓▓▓▓         ${esc}38;5;50m█${esc}38;5;22m▓▓▓▓▓  ${esc}38;5;50m█${esc}38;5;22m▓      ${esc}38;5;50m█${esc}38;5;22m▓▓▓▓▓${esc}38;5;50m█${esc}38;5;22m▓${reset}${esc}38;5;245m║${reset}${esc}38;5;207m██${esc}38;5;53m▓▓▓▓${esc}38;5;207m██${esc}38;5;53m▓ ${esc}38;5;207m██${esc}38;5;53m▓▓▓▓${esc}38;5;207m██${esc}38;5;53m▓      ${esc}38;5;207m█${esc}38;5;53m▓▓▓▓▓  ${esc}38;5;207m██${esc}38;5;53m▓▓▓▓▓               ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;49m█${esc}38;5;22m▓${esc}38;5;49m█${esc}38;5;22m▓  ${esc}38;5;49m█${esc}38;5;22m▓   ${esc}38;5;49m█${esc}38;5;22m▓   ${esc}38;5;49m█${esc}38;5;22m▓             ${esc}38;5;49m██████${esc}38;5;22m▓ ${esc}38;5;49m█${esc}38;5;22m▓      ${esc}38;5;49m███████${esc}38;5;22m▓${reset}${esc}38;5;245m║${reset}${esc}38;5;201m██${esc}38;5;53m▓   ${esc}38;5;201m██${esc}38;5;53m▓ ${esc}38;5;201m██${esc}38;5;53m▓   ${esc}38;5;201m██${esc}38;5;53m▓      ${esc}38;5;201m██████${esc}38;5;53m▓ ${esc}38;5;201m██${esc}38;5;53m▓  ${esc}38;5;201m███${esc}38;5;53m▓             ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;48m█${esc}38;5;22m▓▓${esc}38;5;48m█${esc}38;5;22m▓ ${esc}38;5;48m█${esc}38;5;22m▓   ${esc}38;5;48m█${esc}38;5;22m▓   ${esc}38;5;48m█████${esc}38;5;22m▓  ${esc}38;5;48m█████${esc}38;5;22m▓ ${esc}38;5;22m▓▓▓▓▓${esc}38;5;48m█${esc}38;5;22m▓ ${esc}38;5;48m█${esc}38;5;22m▓      ${esc}38;5;48m█${esc}38;5;22m▓▓▓▓▓${esc}38;5;48m█${esc}38;5;22m▓${reset}${esc}38;5;245m║${reset}${esc}38;5;176m██${esc}38;5;53m▓   ${esc}38;5;176m██${esc}38;5;53m▓ ${esc}38;5;176m██${esc}38;5;53m▓   ${esc}38;5;176m██${esc}38;5;53m▓      ${esc}38;5;53m▓▓▓▓▓${esc}38;5;176m█${esc}38;5;53m▓ ${esc}38;5;176m██${esc}38;5;53m▓  ${esc}38;5;53m▓${esc}38;5;176m██${esc}38;5;53m▓             ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;47m█${esc}38;5;22m▓ ${esc}38;5;22m▓${esc}38;5;47m█${esc}38;5;22m▓${esc}38;5;47m█${esc}38;5;22m▓   ${esc}38;5;47m█${esc}38;5;22m▓   ${esc}38;5;47m█${esc}38;5;22m▓▓▓▓   ${esc}38;5;22m▓▓▓▓▓  ${esc}38;5;47m██████${esc}38;5;22m▓ ${esc}38;5;47m█${esc}38;5;22m▓      ${esc}38;5;47m█${esc}38;5;22m▓    ${esc}38;5;47m█${esc}38;5;22m▓${reset}${esc}38;5;245m║${reset}${esc}38;5;171m██${esc}38;5;53m▓   ${esc}38;5;171m██${esc}38;5;53m▓ ${esc}38;5;171m██${esc}38;5;53m▓   ${esc}38;5;171m██${esc}38;5;53m▓  ${esc}38;5;171m█${esc}38;5;53m▓  ${esc}38;5;171m██████${esc}38;5;53m▓ ${esc}38;5;171m██${esc}38;5;53m▓   ${esc}38;5;171m██${esc}38;5;53m▓             ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;46m█${esc}38;5;22m▓  ${esc}38;5;22m▓${esc}38;5;46m██${esc}38;5;22m▓ ${esc}38;5;46m█████${esc}38;5;22m▓ ${esc}38;5;46m██████${esc}38;5;22m▓        ${esc}38;5;22m▓▓▓▓▓${esc}38;5;46m█${esc}38;5;22m▓ ${esc}38;5;46m██████${esc}38;5;22m▓ ${esc}38;5;46m█${esc}38;5;22m▓    ${esc}38;5;46m█${esc}38;5;22m▓${reset}${esc}38;5;245m║${reset}${esc}38;5;53m▓${esc}38;5;165m███████${esc}38;5;53m▓ ${esc}38;5;53m▓${esc}38;5;165m███████${esc}38;5;53m▓ ${esc}38;5;165m███${esc}38;5;53m▓ ${esc}38;5;53m▓▓▓▓▓${esc}38;5;165m█${esc}38;5;53m▓ ${esc}38;5;53m▓${esc}38;5;165m██████${esc}38;5;53m▓              ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;22m▓    ${esc}38;5;22m▓▓  ${esc}38;5;22m▓▓▓▓▓  ${esc}38;5;22m▓▓▓▓▓▓              ${esc}38;5;22m▓  ${esc}38;5;22m▓▓▓▓▓▓  ${esc}38;5;22m▓     ${esc}38;5;22m▓ ${reset}${esc}38;5;245m║${reset} ${esc}38;5;53m▓▓▓▓▓▓▓   ${esc}38;5;53m▓▓▓▓▓▓▓  ${esc}38;5;53m▓▓▓       ${esc}38;5;53m▓   ${esc}38;5;53m▓▓▓▓▓▓               ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}1;37m                        NIE-SLA                        ${reset}${esc}38;5;245m║${reset}${esc}1;37m                         QQ.SG                         ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m╠═══════════════════════════════════════════════════════╬═══════════════════════════════════════════════════════╣${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset} ${esc}38;5;220m█████${esc}38;5;52m▓  ${esc}38;5;220m██████${esc}38;5;52m▓ ${esc}38;5;220m██████${esc}38;5;52m▓    ${esc}38;5;220m█${esc}38;5;52m▓   ${esc}38;5;220m██████${esc}38;5;52m▓ ${esc}38;5;220m██████${esc}38;5;52m▓ ${esc}38;5;220m██████${esc}38;5;52m▓ ${esc}38;5;220m█${esc}38;5;52m▓    ${esc}38;5;220m█${esc}38;5;52m▓                                              ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;214m█${esc}38;5;52m▓▓▓▓▓${esc}38;5;214m█${esc}38;5;52m▓ ${esc}38;5;214m█${esc}38;5;52m▓▓▓▓▓  ${esc}38;5;52m▓▓▓▓▓${esc}38;5;214m██${esc}38;5;52m▓  ${esc}38;5;214m██${esc}38;5;52m▓   ${esc}38;5;214m█${esc}38;5;52m▓▓▓▓${esc}38;5;214m█${esc}38;5;52m▓ ${esc}38;5;214m█${esc}38;5;52m▓▓▓▓${esc}38;5;214m█${esc}38;5;52m▓ ${esc}38;5;52m▓▓▓▓▓${esc}38;5;214m█${esc}38;5;52m▓ ${esc}38;5;214m█${esc}38;5;52m▓    ${esc}38;5;214m█${esc}38;5;52m▓                                              ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;208m███████${esc}38;5;52m▓ ${esc}38;5;208m██████${esc}38;5;52m▓   ${esc}38;5;208m███${esc}38;5;52m▓▓  ${esc}38;5;208m█████${esc}38;5;52m▓ ${esc}38;5;208m██████${esc}38;5;52m▓ ${esc}38;5;208m██████${esc}38;5;52m▓ ${esc}38;5;208m██████${esc}38;5;52m▓ ${esc}38;5;208m█${esc}38;5;52m▓    ${esc}38;5;208m█${esc}38;5;52m▓                                              ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;202m█${esc}38;5;52m▓▓▓▓▓${esc}38;5;202m█${esc}38;5;52m▓ ${esc}38;5;52m▓▓▓▓▓${esc}38;5;202m█${esc}38;5;52m▓ ${esc}38;5;202m██${esc}38;5;52m▓▓▓    ${esc}38;5;52m▓▓${esc}38;5;202m█${esc}38;5;52m▓▓  ${esc}38;5;202m█${esc}38;5;52m▓▓▓▓${esc}38;5;202m█${esc}38;5;52m▓ ${esc}38;5;202m█${esc}38;5;52m▓▓▓▓${esc}38;5;202m█${esc}38;5;52m▓ ${esc}38;5;52m▓▓▓▓▓${esc}38;5;202m█${esc}38;5;52m▓ ${esc}38;5;202m███████${esc}38;5;52m▓                                              ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;196m█${esc}38;5;52m▓    ${esc}38;5;196m█${esc}38;5;52m▓ ${esc}38;5;196m██████${esc}38;5;52m▓ ${esc}38;5;196m██${esc}38;5;52m▓        ${esc}38;5;196m█${esc}38;5;52m▓   ${esc}38;5;196m█${esc}38;5;52m▓   ${esc}38;5;196m█${esc}38;5;52m▓ ${esc}38;5;196m█${esc}38;5;52m▓   ${esc}38;5;196m█${esc}38;5;52m▓      ${esc}38;5;196m█${esc}38;5;52m▓ ${esc}38;5;52m▓▓▓▓▓▓${esc}38;5;196m█${esc}38;5;52m▓                                              ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;202m█${esc}38;5;52m▓    ${esc}38;5;202m█${esc}38;5;52m▓ ${esc}38;5;52m▓▓▓▓▓${esc}38;5;202m█${esc}38;5;52m▓ ${esc}38;5;202m██████${esc}38;5;52m▓  ${esc}38;5;202m█████${esc}38;5;52m▓ ${esc}38;5;202m██████${esc}38;5;52m▓ ${esc}38;5;202m██████${esc}38;5;52m▓ ${esc}38;5;202m██████${esc}38;5;52m▓       ${esc}38;5;202m█${esc}38;5;52m▓                                              ${reset}${esc}38;5;245m║${reset}"
    printf '%b\n' "${esc}38;5;245m║${reset}${esc}38;5;52m▓     ${esc}38;5;52m▓       ${esc}38;5;52m▓  ${esc}38;5;52m▓▓▓▓▓▓   ${esc}38;5;52m▓▓▓▓▓  ${esc}38;5;52m▓▓▓▓▓▓  ${esc}38;5;52m▓▓▓▓▓▓  ${esc}38;5;52m▓▓▓▓▓▓        ${esc}38;5;52m▓                                               ${reset}${esc}38;5;245m║${reset}"
    pad=$(( 111 - 12 - ${#suffix} ))
    (( pad < 0 )) && pad=0
    printf '%b║%b AS218834 · %b%s%*s%b%b║%b\n' "${NEU}" "${bold}" "${dim}" "${suffix}" "$pad" "" "${reset}" "${NEU}" "${reset}"
    printf '%b\n' "${esc}38;5;245m╚═══════════════════════════════════════════════════════════════════════════════════════════════════════════════╝${reset}"
    printf '\n'
}

DOWNLOAD_URL="${DOWNLOAD_URL:-${DOWNLOAD_BASE%/}/bin/nie-sla-agent-linux-${ARCH}}"
CHECKSUM_URL="${CHECKSUM_URL:-${DOWNLOAD_BASE%/}/bin/SHA256SUMS}"
# Manual updates must never fetch over plain HTTP or follow a downgrade.
require_https_url "DOWNLOAD_URL" "$DOWNLOAD_URL"
require_https_url "CHECKSUM_URL" "$CHECKSUM_URL"
BINARY_NAME="nie-sla-agent-linux-${ARCH}"
BINARY_PATH="${NIE_SLA_BINARY_PATH:-${NSTATUS_BINARY_PATH:-/opt/nie-sla-agent/nie-sla-agent}}"
if [[ ! -f "$BINARY_PATH" && -f "/opt/nstatus-metrics/nstatus-metrics" && ! -L "/opt/nstatus-metrics/nstatus-metrics" ]]; then
    BINARY_PATH="/opt/nstatus-metrics/nstatus-metrics"
fi
if [[ ! -f "$BINARY_PATH" && -f "/usr/local/bin/nstatus-metrics" && ! -L "/usr/local/bin/nstatus-metrics" ]]; then
    BINARY_PATH="/usr/local/bin/nstatus-metrics"
fi
BACKUP_PATH="${BINARY_PATH}.bak"

secure_binary_permissions() {
    chown root:root "$BINARY_PATH"
    chmod 0755 "$BINARY_PATH"
}

restart_service() {
    if command -v systemctl &>/dev/null; then
        systemctl restart nie-sla-agent
    elif command -v rc-service &>/dev/null; then
        rc-service nie-sla-agent restart
    fi
}

service_is_healthy() {
    if command -v systemctl &>/dev/null; then
        systemctl is-active --quiet nie-sla-agent
    elif command -v rc-service &>/dev/null; then
        rc-service nie-sla-agent status >/dev/null 2>&1
    else
        "$BINARY_PATH" --version >/dev/null 2>&1
    fi
}

rollback_update() {
    local reason="$1"
    err "$reason"
    if [[ -f "$BACKUP_PATH" ]]; then
        mv -f "$BACKUP_PATH" "$BINARY_PATH"
        secure_binary_permissions
        restart_service || true
        ok "已恢复旧版本"
    fi
    exit 1
}


if [[ -f "$BINARY_PATH" ]]; then
    CURRENT_VERSION=$("$BINARY_PATH" --version 2>&1 || echo "unknown")
    info "当前版本: $CURRENT_VERSION"
else
    info "未检测到已安装的 Agent"
fi


if [[ -f "$BINARY_PATH" ]]; then
    cp "$BINARY_PATH" "$BACKUP_PATH"
    chown root:root "$BACKUP_PATH"
    chmod 0755 "$BACKUP_PATH"
    ok "已备份当前版本"
fi


info "正在下载最新版本..."
mkdir -p "$(dirname "$BINARY_PATH")"
SUMS_TMP="$(mktemp)"
trap 'rm -f "${BINARY_PATH}.tmp" "$SUMS_TMP"' EXIT INT TERM
if download_to "$DOWNLOAD_URL" "${BINARY_PATH}.tmp"; then
    verify_binary_checksum "${BINARY_PATH}.tmp" "$BINARY_NAME" "$SUMS_TMP"
    chown root:root "${BINARY_PATH}.tmp"
    chmod 0755 "${BINARY_PATH}.tmp"
    if ! CANDIDATE_VERSION="$("${BINARY_PATH}.tmp" --version 2>&1)"; then
        err "新版本二进制自检失败"
        exit 1
    fi
    # The existing installation has not been replaced yet; refuse an older
    # release before stopping or touching the live binary/service.
    if [[ "$CURRENT_VERSION" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ && "$CANDIDATE_VERSION" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
        if version_is_newer "$CURRENT_VERSION" "$CANDIDATE_VERSION"; then
            err "拒绝降级: 当前 ${CURRENT_VERSION}，下载版本 ${CANDIDATE_VERSION}"
            exit 1
        fi
    fi
    mv "${BINARY_PATH}.tmp" "$BINARY_PATH"
    secure_binary_permissions
    ln -sf "$BINARY_PATH" /usr/local/bin/nie-sla-agent 2>/dev/null || true
    ln -sf "$BINARY_PATH" /usr/local/bin/nstatus-metrics 2>/dev/null || true
    ok "下载完成"
else
    err "下载失败"
    if [[ -f "$BACKUP_PATH" ]]; then
        mv "$BACKUP_PATH" "$BINARY_PATH"
        secure_binary_permissions
        ok "已恢复备份"
    fi
    exit 1
fi


info "重启服务..."
restart_service || rollback_update "新版本服务重启失败"


sleep 2
service_is_healthy || rollback_update "新版本服务未能保持运行"
NEW_VERSION=$("$BINARY_PATH" --version 2>&1) || rollback_update "新版本二进制自检失败"
ok "新版本: $NEW_VERSION"


rm -f "$BACKUP_PATH"

title "更新完成！"
echo ""
info "查看服务状态:"
if command -v systemctl &>/dev/null; then
    systemctl status nie-sla-agent --no-pager || true
else
    rc-service nie-sla-agent status || true
fi

echo ""
echo -e "${GREEN}${BOLD}✅ Agent 已更新并运行${NC}"
echo ""

print_brand_banner "Agent ${NEW_VERSION} · ${DOWNLOAD_BASE}"
