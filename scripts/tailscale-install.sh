#!/usr/bin/env bash
# Production AIO — Tailscale venue bootstrap
#
# Installs Tailscale on a venue-side box (Beelink SER8 / mini-PC) and joins it
# to the PAIO tailnet tagged `tag:paio-venue`, so a remote operator tagged
# `tag:paio-operator` can reach the audio console through the tailnet for the
# vendor-app workflows (X32-Edit, TF Editor, CL/QL Editor, SQ4You, Qu-Pad).
#
# The ACL — not this script — is what restricts the operator to
# console-IP:port. This box only ever *is* reached; it does not route out.
#
# Usage:
#   TAILSCALE_AUTHKEY=tskey-auth-... bash scripts/tailscale-install.sh
#
#   TAILSCALE_AUTHKEY=tskey-auth-... bash scripts/tailscale-install.sh \
#       --hostname firstbaptist-booth \
#       --advertise-routes 192.168.10.0/24
#
# Options:
#   --hostname NAME            Tailnet machine name (default: this box's OS hostname)
#   --advertise-routes CIDR    Opt-in: advertise a LAN subnet, for when the
#                              console is NOT on the same subnet as this box.
#                              Comma-separated CIDRs. Requires approval in the
#                              Tailscale admin console after this runs.
#   --tags TAGS                Override tags (default: tag:paio-venue)
#   --dry-run                  Print what would run; change nothing.
#   -h | --help                This help.
#
# Environment:
#   TAILSCALE_AUTHKEY   (required) Pre-authorized key, tagged tag:paio-venue.
#                       Never passed on the command line, never logged.
#
# Idempotent: safe to re-run. Re-running on an already-joined box re-applies the
# desired state and reports the current IP without tearing anything down.

set -euo pipefail

# ---------------------------------------------------------------------------
# Constants / defaults
# ---------------------------------------------------------------------------

readonly PAIO_DIR="${HOME}/.productionaio"
readonly LOG_FILE="${PAIO_DIR}/tailscale-install.log"
readonly DEFAULT_TAGS="tag:paio-venue"
readonly TS_INSTALL_URL="https://tailscale.com/install.sh"

TAGS="${DEFAULT_TAGS}"
ADVERTISE_ROUTES=""
TS_HOSTNAME=""
DRY_RUN=0
OS_KIND=""
TS_BIN=""
KEYFILE=""

# The auth key is handed to tailscale via a 0600 file rather than on the command
# line, so it never appears in `ps` output on a box other people may share.
cleanup() {
    [[ -n "$KEYFILE" && -f "$KEYFILE" ]] && rm -f "$KEYFILE"
    return 0
}
trap cleanup EXIT INT TERM

# ---------------------------------------------------------------------------
# Logging
#
# Everything goes to the log; stdout gets the human-facing version. The auth key
# is never passed to log(), never echoed, and never appears in a command we
# print — `tailscale up` reads it from the environment via --auth-key="$VAR"
# which is expanded by the shell, not by us.
# ---------------------------------------------------------------------------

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
    printf '\nInstall log: %s\n' "$LOG_FILE" >&2
    exit 1
}

# `sudo` only when we are not already root. Some venue boxes run the installer
# as root over SSH; others are a desktop user with sudo.
SUDO=""
need_sudo() {
    if [[ "$(id -u)" -eq 0 ]]; then
        SUDO=""
    elif command -v sudo >/dev/null 2>&1; then
        SUDO="sudo"
    else
        die "Not running as root and 'sudo' is not available. Re-run as root."
    fi
}

run() {
    log "RUN: $*"
    if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '  [dry-run] %s\n' "$*"
        return 0
    fi
    "$@"
}

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------

usage() {
    sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
}

parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --hostname)
                [[ $# -ge 2 ]] || die "--hostname needs a value"
                TS_HOSTNAME="$2"; shift 2 ;;
            --hostname=*)
                TS_HOSTNAME="${1#*=}"; shift ;;
            --advertise-routes)
                [[ $# -ge 2 ]] || die "--advertise-routes needs a value"
                ADVERTISE_ROUTES="$2"; shift 2 ;;
            --advertise-routes=*)
                ADVERTISE_ROUTES="${1#*=}"; shift ;;
            --tags)
                [[ $# -ge 2 ]] || die "--tags needs a value"
                TAGS="$2"; shift 2 ;;
            --tags=*)
                TAGS="${1#*=}"; shift ;;
            --dry-run)
                DRY_RUN=1; shift ;;
            -h|--help)
                usage ;;
            *)
                die "Unknown option: $1  (try --help)" ;;
        esac
    done
}

# ---------------------------------------------------------------------------
# Preflight
# ---------------------------------------------------------------------------

detect_os() {
    case "$(uname -s)" in
        Linux)
            OS_KIND="linux"
            if [[ -r /etc/os-release ]]; then
                # shellcheck disable=SC1091
                . /etc/os-release
                log "Distro: ${PRETTY_NAME:-unknown} (ID=${ID:-?})"
                case "${ID:-}:${ID_LIKE:-}" in
                    *ubuntu*|*debian*) : ;;
                    *) warn "Distro '${ID:-unknown}' is not Ubuntu/Debian. The official Tailscale installer covers many distros, so continuing — but this is outside the tested path." ;;
                esac
            fi
            ;;
        Darwin)
            OS_KIND="macos" ;;
        MINGW*|MSYS*|CYGWIN*)
            die "Windows detected. Use scripts/tailscale-install.ps1 from an elevated PowerShell instead." ;;
        *)
            die "Unsupported OS: $(uname -s)" ;;
    esac
    log "OS kind: ${OS_KIND}"
}

check_authkey() {
    if [[ -z "${TAILSCALE_AUTHKEY:-}" ]]; then
        cat >&2 <<'EOF'
ERROR: TAILSCALE_AUTHKEY is not set.

Generate a pre-authorized, ephemeral key tagged tag:paio-venue in the PAIO
Tailscale admin console (Settings -> Keys -> Generate auth key), then:

    TAILSCALE_AUTHKEY=tskey-auth-... bash scripts/tailscale-install.sh

See docs/install/tailscale-runbook.md, Step 1.
EOF
        log "FATAL: TAILSCALE_AUTHKEY unset"
        exit 1
    fi

    # Shape check only. We never print the key, not even a prefix of the secret
    # portion — the log records the shape verdict, nothing more.
    case "${TAILSCALE_AUTHKEY}" in
        tskey-auth-*|tskey-*) log "Auth key present; shape looks like a Tailscale key." ;;
        *) warn "TAILSCALE_AUTHKEY does not start with 'tskey-'. If 'tailscale up' fails to authenticate, check that you copied the whole key."
           log "Auth key present; shape unexpected." ;;
    esac
}

check_internet() {
    step "Checking internet reachability"
    if curl -fsS --max-time 10 -o /dev/null "https://tailscale.com/"; then
        say "  Internet OK (reached tailscale.com)."
    else
        die "Cannot reach tailscale.com. The venue box needs outbound internet (HTTPS 443, plus UDP 41641 for direct connections) before Tailscale can be installed or can join the tailnet."
    fi
}

# ---------------------------------------------------------------------------
# Install
# ---------------------------------------------------------------------------

find_tailscale_bin() {
    # macOS Homebrew installs land outside a plain login PATH often enough that
    # we look explicitly rather than trusting `command -v` alone.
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

install_tailscale_linux() {
    if find_tailscale_bin; then
        say "  Tailscale already installed at ${TS_BIN} ($("$TS_BIN" version 2>/dev/null | head -1 || echo 'version unknown')). Skipping install."
        return 0
    fi

    say "  Installing Tailscale via the official installer (${TS_INSTALL_URL})."
    if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '  [dry-run] curl -fsSL %s | %s sh\n' "$TS_INSTALL_URL" "$SUDO"
        return 0
    fi

    # The official one-liner. Piped through the log so a failed install leaves a
    # trace onsite instead of scrolling away.
    if ! curl -fsSL "$TS_INSTALL_URL" | ${SUDO} sh >>"$LOG_FILE" 2>&1; then
        die "Tailscale install failed. See ${LOG_FILE} for the installer output."
    fi

    find_tailscale_bin || die "Installer reported success but no 'tailscale' binary was found on PATH."
    say "  Installed: $("$TS_BIN" version 2>/dev/null | head -1 || echo 'version unknown')"
}

install_tailscale_macos() {
    if find_tailscale_bin; then
        say "  Tailscale already installed at ${TS_BIN}. Skipping install."
        return 0
    fi

    command -v brew >/dev/null 2>&1 || die "Homebrew not found. Install Homebrew (https://brew.sh) or install the Tailscale app from the Mac App Store, then re-run."

    say "  Installing Tailscale via Homebrew."
    if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '  [dry-run] brew install tailscale\n'
        return 0
    fi

    if ! brew install tailscale >>"$LOG_FILE" 2>&1; then
        die "'brew install tailscale' failed. See ${LOG_FILE}."
    fi

    find_tailscale_bin || die "brew reported success but no 'tailscale' binary was found."
    say "  Installed: $("$TS_BIN" version 2>/dev/null | head -1 || echo 'version unknown')"
}

ensure_daemon() {
    step "Ensuring the Tailscale daemon is running"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '  [dry-run] start/enable tailscaled\n'
        return 0
    fi

    if [[ "$OS_KIND" == "linux" ]]; then
        if command -v systemctl >/dev/null 2>&1; then
            # `enable --now` is idempotent: already-enabled and already-running
            # are both no-ops.
            ${SUDO} systemctl enable --now tailscaled >>"$LOG_FILE" 2>&1 \
                || die "Could not start the tailscaled service. See ${LOG_FILE}."
            say "  tailscaled enabled and running (systemd)."
        else
            warn "systemctl not found; assuming tailscaled is managed another way."
        fi
    else
        # Homebrew's tailscaled runs as a background service.
        if brew services list 2>/dev/null | grep -q '^tailscale .*started'; then
            say "  tailscaled already running (brew services)."
        else
            ${SUDO} brew services start tailscale >>"$LOG_FILE" 2>&1 \
                || brew services start tailscale >>"$LOG_FILE" 2>&1 \
                || warn "Could not start tailscaled via brew services. If 'tailscale up' fails below, start the daemon manually."
            say "  tailscaled start requested (brew services)."
        fi
    fi

    # Give the daemon a moment to open its socket before `tailscale up`.
    local i
    for i in 1 2 3 4 5 6 7 8 9 10; do
        if "$TS_BIN" status --json >/dev/null 2>&1; then
            log "Daemon socket responsive after ${i} attempt(s)."
            return 0
        fi
        sleep 1
    done
    log "Daemon socket not responsive after 10s; continuing anyway — 'tailscale up' will report the real error."
}

# ---------------------------------------------------------------------------
# Join the tailnet
# ---------------------------------------------------------------------------

already_joined() {
    # BackendState == "Running" means we are up and authenticated.
    "$TS_BIN" status --json 2>/dev/null | grep -q '"BackendState"[[:space:]]*:[[:space:]]*"Running"'
}

bring_up() {
    step "Joining the PAIO tailnet"

    # Write the key to a private file in the user's own directory. mktemp under
    # $HOME rather than /tmp so a world-readable /tmp cannot expose it even for
    # the instant before chmod lands.
    if [[ "$DRY_RUN" -eq 0 ]]; then
        KEYFILE="$(mktemp "${PAIO_DIR}/.authkey.XXXXXX")"
        chmod 600 "$KEYFILE"
        printf '%s' "${TAILSCALE_AUTHKEY}" > "$KEYFILE"
    fi

    local -a up_args=(
        up
        --auth-key="file:${KEYFILE}"
        --advertise-tags="${TAGS}"
        # The venue box is reached; it does not consume routes from the tailnet.
        --accept-routes=false
        # Do not let a venue box become an exit node by accident.
        --advertise-exit-node=false
        # Re-runs must converge on the desired state rather than erroring out on
        # a flag that differs from the previous run.
        --reset
    )

    [[ -n "$TS_HOSTNAME" ]] && up_args+=( --hostname="${TS_HOSTNAME}" )

    if [[ -n "$ADVERTISE_ROUTES" ]]; then
        up_args+=( --advertise-routes="${ADVERTISE_ROUTES}" )
        say "  Advertising subnet route(s): ${ADVERTISE_ROUTES}"
        say "  NOTE: subnet routes must be APPROVED in the Tailscale admin console"
        say "        (Machines -> this machine -> Edit route settings) before the"
        say "        operator can reach anything through them."
    fi

    # Log the command with the key redacted. Never log up_args verbatim.
    local printable="tailscale up --auth-key=file:*** --advertise-tags=${TAGS} --accept-routes=false --advertise-exit-node=false --reset"
    [[ -n "$TS_HOSTNAME" ]] && printable="${printable} --hostname=${TS_HOSTNAME}"
    [[ -n "$ADVERTISE_ROUTES" ]] && printable="${printable} --advertise-routes=${ADVERTISE_ROUTES}"
    log "RUN: ${printable}"
    printf '  %s\n' "${printable}"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '  [dry-run] not executing\n'
        return 0
    fi

    if already_joined; then
        say "  Machine is already up on a tailnet — re-applying desired state."
    fi

    # Capture stderr so a failure can be explained, but scrub anything that
    # looks like a key before it reaches the log or the screen.
    local out rc=0
    out="$(${SUDO} "$TS_BIN" "${up_args[@]}" 2>&1)" || rc=$?
    rm -f "$KEYFILE"; KEYFILE=""
    out="$(printf '%s' "$out" | sed -E 's/tskey-[A-Za-z0-9_-]+/tskey-***REDACTED***/g')"
    [[ -n "$out" ]] && log "tailscale up output: ${out}"

    if [[ $rc -ne 0 ]]; then
        printf '%s\n' "$out" >&2
        case "$out" in
            *"key is invalid"*|*"invalid key"*|*"expired"*|*"not found"*)
                die "The auth key was rejected. Keys are single-use unless marked reusable, and expire (90 days max). Generate a fresh pre-authorized key tagged ${TAGS} and re-run. See runbook Step 1 / Troubleshooting." ;;
            *"tag"*)
                die "Tag assignment was rejected. The auth key itself must be created with tag ${TAGS}, and that tag must have a tagOwner in the ACL. See docs/install/tailscale-acl-template.hujson." ;;
            *)
                die "'tailscale up' failed (exit ${rc}). See ${LOG_FILE}." ;;
        esac
    fi

    say "  Joined."
}

# ---------------------------------------------------------------------------
# Verify + report
# ---------------------------------------------------------------------------

verify_and_report() {
    step "Verifying"

    if [[ "$DRY_RUN" -eq 1 ]]; then
        printf '  [dry-run] tailscale status\n'
        return 0
    fi

    local status_out
    status_out="$("$TS_BIN" status 2>&1 || true)"
    log "tailscale status:"
    log "${status_out}"
    printf '%s\n' "$status_out"

    local ts_ip4 ts_ip6 dns_name tag_list
    ts_ip4="$("$TS_BIN" ip -4 2>/dev/null | head -1 || true)"
    ts_ip6="$("$TS_BIN" ip -6 2>/dev/null | head -1 || true)"

    # Read the *Self* record only. A bare venue box has no jq, so when jq is
    # missing we slice the "Self" object out with awk first — grepping the whole
    # document would happily return a peer's DNSName or a peer's tags.
    local self_block
    if command -v jq >/dev/null 2>&1; then
        self_block="$("$TS_BIN" status --json 2>/dev/null | jq -r '.Self | "DNSName=\(.DNSName)\nTags=\((.Tags // []) | join(\",\"))"' 2>/dev/null || true)"
        dns_name="$(printf '%s' "$self_block" | sed -n 's/^DNSName=//p')"
        tag_list="$(printf '%s' "$self_block" | sed -n 's/^Tags=//p')"
    else
        self_block="$("$TS_BIN" status --json 2>/dev/null \
            | awk '/^  "Self": \{/{f=1} f{print} f && /^  \},?$/{exit}' || true)"
        dns_name="$(printf '%s\n' "$self_block" | sed -n 's/.*"DNSName"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
        tag_list="$(printf '%s\n' "$self_block" | grep -o 'tag:[A-Za-z0-9_-]*' | paste -sd ',' - || true)"
    fi

    dns_name="${dns_name%.}"   # strip the trailing dot Tailscale puts on DNSName
    if [[ -z "$tag_list" || "$tag_list" == "null" ]]; then
        # No tags on the Self record means the key was not a tagged key. That is
        # a real misconfiguration: the ACL grants access by tag, so an untagged
        # venue box will not be reachable by the operator.
        warn "This machine reports NO tags. The auth key must be created with '${TAGS}' applied, otherwise the operator ACL will not match it. Re-issue a tagged key and re-run, or set the tag on the machine in the admin console."
        tag_list="(none — see warning above; expected ${TAGS})"
    fi

    if [[ -z "$ts_ip4" ]]; then
        die "No Tailscale IPv4 address assigned. The machine did not fully come up — check 'tailscale status' output above and ${LOG_FILE}."
    fi

    cat <<EOF

========================================================================
  RECORD THIS IN THE CUSTOMER RECORD
========================================================================
  Machine name (tailnet) : ${dns_name:-unknown}
  Tailscale IPv4         : ${ts_ip4}
  Tailscale IPv6         : ${ts_ip6:-n/a}
  Tags                   : ${tag_list}
  Local hostname         : $(hostname 2>/dev/null || echo unknown)
  Advertised routes      : ${ADVERTISE_ROUTES:-none}
  Install log            : ${LOG_FILE}
========================================================================

NEXT (runbook Steps 4-5):
  1. Find the console IP on the venue LAN:   ping <console-ip>
  2. Add the ACL rule in the Tailscale admin console so tag:paio-operator
     can reach ${ts_ip4}:<console-port> and nothing else.
     Template: docs/install/tailscale-acl-template.hujson

EOF

    log "Reported: ip4=${ts_ip4} dns=${dns_name:-unknown} tags=${tag_list}"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

main() {
    parse_args "$@"

    mkdir -p "$PAIO_DIR"
    touch "$LOG_FILE"
    chmod 600 "$LOG_FILE" 2>/dev/null || true

    log "=============================================================="
    log "Production AIO Tailscale venue install starting"
    log "Args: $(printf '%s ' "$@")"
    log "User: $(id -un 2>/dev/null || echo unknown)  Host: $(hostname 2>/dev/null || echo unknown)"

    printf 'Production AIO — Tailscale venue bootstrap\n'
    printf '==========================================\n'
    [[ "$DRY_RUN" -eq 1 ]] && printf '(dry run — nothing will be changed)\n'

    step "Preflight"
    detect_os
    check_authkey
    need_sudo
    say "  OS: ${OS_KIND}   tags: ${TAGS}"

    check_internet

    step "Installing Tailscale"
    if [[ "$OS_KIND" == "linux" ]]; then
        install_tailscale_linux
    else
        install_tailscale_macos
    fi
    if ! find_tailscale_bin; then
        # In a dry run nothing was actually installed, so fall back to the bare
        # name for the printouts below.
        if [[ "$DRY_RUN" -eq 1 ]]; then
            TS_BIN="tailscale"
        else
            die "No 'tailscale' binary found after install."
        fi
    fi

    ensure_daemon
    bring_up
    verify_and_report

    log "Install completed successfully."
    printf 'Done.\n'
}

main "$@"
