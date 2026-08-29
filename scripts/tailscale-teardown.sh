#!/usr/bin/env bash
# Production AIO — Tailscale venue teardown
#
# Takes a venue box off the PAIO tailnet. Use this for a clean uninstall, or
# when transferring a box from one customer to another — logging out is what
# guarantees the next customer's install gets a fresh node identity instead of
# inheriting the previous church's ACL scope.
#
# Usage:
#   bash scripts/tailscale-teardown.sh                 # down + logout
#   bash scripts/tailscale-teardown.sh --remove        # also remove the package
#   bash scripts/tailscale-teardown.sh --yes           # no confirmation prompt
#   bash scripts/tailscale-teardown.sh --dry-run
#
# Options:
#   --remove     Also stop/disable tailscaled and uninstall the Tailscale
#                package (apt purge / brew uninstall). Without this the binary
#                stays installed and the box is simply logged out.
#   --yes | -y   Skip the confirmation prompt (for scripted re-imaging).
#   --dry-run    Print what would run; change nothing.
#   -h | --help  This help.
#
# Idempotent: safe to re-run. A box that is already down, already logged out, or
# has no Tailscale installed at all exits 0 with a note.
#
# NOTE: after transferring a box, also delete the old node from the Tailscale
# admin console (Machines -> ... -> Remove). Ephemeral nodes clean themselves up
# a few minutes after going offline; reusable-key nodes do not.

set -euo pipefail

readonly PAIO_DIR="${HOME}/.productionaio"
readonly LOG_FILE="${PAIO_DIR}/tailscale-install.log"

REMOVE_PKG=0
ASSUME_YES=0
DRY_RUN=0
OS_KIND=""
TS_BIN=""
SUDO=""

log() {
    local ts
    ts="$(date '+%Y-%m-%d %H:%M:%S')"
    printf '[%s] %s\n' "$ts" "$*" >> "$LOG_FILE"
}

say() {
    printf '%s\n' "$*"
    log "$*"
}

step() {
    printf '\n==> %s\n' "$*"
    log "STEP: $*"
}

warn() {
    printf 'WARNING: %s\n' "$*" >&2
    log "WARN: $*"
}

die() {
    printf 'ERROR: %s\n' "$*" >&2
    log "FATAL: $*"
    exit 1
}

usage() {
    sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --remove)   REMOVE_PKG=1; shift ;;
            --yes|-y)   ASSUME_YES=1; shift ;;
            --dry-run)  DRY_RUN=1; shift ;;
            -h|--help)  usage ;;
            *)          die "Unknown option: $1  (try --help)" ;;
        esac
    done
}

need_sudo() {
    if [[ "$(id -u)" -eq 0 ]]; then
        SUDO=""
    elif command -v sudo >/dev/null 2>&1; then
        SUDO="sudo"
    else
        die "Not running as root and 'sudo' is not available. Re-run as root."
    fi
}

detect_os() {
    case "$(uname -s)" in
        Linux)  OS_KIND="linux" ;;
        Darwin) OS_KIND="macos" ;;
        MINGW*|MSYS*|CYGWIN*)
            die "Windows detected. Uninstall Tailscale from Settings -> Apps instead." ;;
        *) die "Unsupported OS: $(uname -s)" ;;
    esac
}

find_tailscale_bin() {
    local candidate
    for candidate in \
        "$(command -v tailscale 2>/dev/null || true)" \
        /usr/bin/tailscale \
        /usr/local/bin/tailscale \
        /opt/homebrew/bin/tailscale \
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
    do
        if [[ -n "$candidate" && -x "$candidate" ]]; then
            TS_BIN="$candidate"
            return 0
        fi
    done
    return 1
}

confirm() {
    [[ "$ASSUME_YES" -eq 1 || "$DRY_RUN" -eq 1 ]] && return 0

    local current_ip
    current_ip="$("$TS_BIN" ip -4 2>/dev/null | head -1 || true)"

    printf '\n'
    printf 'This will disconnect and LOG OUT this machine from the PAIO tailnet.\n'
    printf '  Machine    : %s\n' "$(hostname 2>/dev/null || echo unknown)"
    printf '  Tailnet IP : %s\n' "${current_ip:-not currently connected}"
    if [[ "$REMOVE_PKG" -eq 1 ]]; then
        printf '  Also       : stop/disable tailscaled and UNINSTALL the package\n'
    fi
    printf '\nThe operator will lose console access until a new install is run.\n'
    printf 'Continue? [y/N] '

    local reply
    read -r reply || reply=""
    case "$reply" in
        y|Y|yes|YES) return 0 ;;
        *) say "Aborted by operator."; exit 0 ;;
    esac
}

bring_down() {
    step "Disconnecting (tailscale down)"
    if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '  [dry-run] tailscale down\n'
        return 0
    fi
    # `down` on an already-down node is a no-op that still exits 0 on current
    # Tailscale; tolerate a non-zero exit anyway so teardown stays idempotent.
    if ${SUDO} "$TS_BIN" down >>"$LOG_FILE" 2>&1; then
        say "  Disconnected."
    else
        say "  Already disconnected (or the daemon is not running)."
    fi
}

log_out() {
    step "Logging out (tailscale logout)"
    if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '  [dry-run] tailscale logout\n'
        return 0
    fi
    if ${SUDO} "$TS_BIN" logout >>"$LOG_FILE" 2>&1; then
        say "  Logged out. The node key is gone; this box can be handed to a new customer."
    else
        say "  Already logged out (no stored node key)."
    fi
}

remove_service_and_package() {
    step "Removing tailscaled service and package"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        if [[ "$OS_KIND" == "linux" ]]; then
            printf '  [dry-run] systemctl disable --now tailscaled\n'
            printf '  [dry-run] apt-get purge -y tailscale\n'
        else
            printf '  [dry-run] brew services stop tailscale\n'
            printf '  [dry-run] brew uninstall tailscale\n'
        fi
        return 0
    fi

    if [[ "$OS_KIND" == "linux" ]]; then
        if command -v systemctl >/dev/null 2>&1; then
            ${SUDO} systemctl disable --now tailscaled >>"$LOG_FILE" 2>&1 \
                && say "  tailscaled stopped and disabled." \
                || say "  tailscaled service was not active."
        fi

        if command -v apt-get >/dev/null 2>&1; then
            if ${SUDO} apt-get purge -y tailscale >>"$LOG_FILE" 2>&1; then
                say "  Package purged (apt)."
                # Leaves /var/lib/tailscale behind on some versions; clear it so
                # a re-install cannot resurrect the old node state.
                ${SUDO} rm -rf /var/lib/tailscale >>"$LOG_FILE" 2>&1 || true
            else
                warn "apt-get purge failed or the package was already absent. See ${LOG_FILE}."
            fi
        else
            warn "apt-get not found. Remove the Tailscale package with this distro's package manager manually."
        fi
    else
        brew services stop tailscale >>"$LOG_FILE" 2>&1 \
            && say "  tailscaled stopped (brew services)." \
            || say "  tailscaled service was not running."

        if command -v brew >/dev/null 2>&1; then
            brew uninstall tailscale >>"$LOG_FILE" 2>&1 \
                && say "  Package uninstalled (brew)." \
                || warn "brew uninstall failed or the formula was already absent. See ${LOG_FILE}."
        fi
    fi
}

report() {
    cat <<EOF

========================================================================
  TEARDOWN COMPLETE
========================================================================
  Machine       : $(hostname 2>/dev/null || echo unknown)
  Package       : $( [[ "$REMOVE_PKG" -eq 1 ]] && echo "removed" || echo "left installed (logged out)" )
  Log           : ${LOG_FILE}
========================================================================

REMAINING MANUAL STEP — in the Tailscale admin console:
  * Machines -> find this node -> Remove, so the stale entry does not sit in
    the tailnet. (Ephemeral nodes disappear on their own within a few minutes.)
  * If this box is going to a different customer, also remove that customer's
    ACL grant for its old Tailscale IP.

EOF
}

main() {
    parse_args "$@"

    mkdir -p "$PAIO_DIR"
    touch "$LOG_FILE"
    chmod 600 "$LOG_FILE" 2>/dev/null || true

    log "=============================================================="
    log "Production AIO Tailscale teardown starting (remove=${REMOVE_PKG})"

    printf 'Production AIO — Tailscale venue teardown\n'
    printf '=========================================\n'
    [[ "$DRY_RUN" -eq 1 ]] && printf '(dry run — nothing will be changed)\n'

    detect_os
    need_sudo

    if ! find_tailscale_bin; then
        say "Tailscale is not installed on this machine — nothing to tear down."
        log "No tailscale binary; exiting 0."
        exit 0
    fi

    confirm
    bring_down
    log_out
    [[ "$REMOVE_PKG" -eq 1 ]] && remove_service_and_package

    report
    log "Teardown completed."
}

main "$@"
