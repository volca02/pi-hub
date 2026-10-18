#!/bin/sh
# pi-hub installer (POSIX sh).
#
# Usage:
#   installer/install.sh --endpoint https://hub.example.com [--force]
#
# The token is read from stdin (pipe) or via a hidden prompt (stty -echo).
# It is NEVER accepted as a command-line argument and NEVER echoed.
#
# Source of extension files (exactly one required unless files are local):
#   PI_HUB_EXT_DIR=/path/to/extension     copy from a local checkout
#   PI_HUB_EXT_URL=https://host/raw       curl each file (index.ts, *.ts, pi-shim.d.ts)
#
# Layout installed:
#   ~/.pi/agent/extensions/pi-hub/         (pi loads dirs with an index.ts entry)
#     index.ts  config.ts  protocol.ts  outbox.ts  connection.ts  lifecycle.ts
#     events.ts  dispatch.ts  status.ts  doctor.ts  setup.ts  pi-shim.d.ts
#     package.json
#   ~/.pi/agent/pi-hub/config.json          (0600)
#   ~/.pi/agent/pi-hub/credentials.json     (0600)

set -eu

die() {
    printf 'pi-hub install: %s\n' "$1" >&2
    exit 1
}

usage() {
    cat >&2 <<'EOF'
usage: install.sh --endpoint URL [--force] [--insecure]
  --endpoint URL   hub base URL (https://..., or http://localhost/127.0.0.1)
  --force          overwrite an existing credentials.json
  --insecure       allow plaintext http to a non-localhost (trusted LAN) endpoint
Token is read from stdin or a hidden prompt; never from argv.
Env: PI_HUB_EXT_DIR=<checkout>   copy files from a local repo checkout
     PI_HUB_EXT_URL=<base-url>   download files with curl
EOF
    exit 2
}

ENDPOINT=""
FORCE=0
INSECURE=0
while [ $# -gt 0 ]; do
    case "$1" in
        --endpoint) [ $# -ge 2 ] || usage; ENDPOINT="$2"; shift 2 ;;
        --endpoint=*) ENDPOINT="${1#--endpoint=}"; shift ;;
        --force) FORCE=1; shift ;;
        --insecure) INSECURE=1; shift ;;
        -h|--help) usage ;;
        *) usage ;;
    esac
done

[ -n "$ENDPOINT" ] || usage

# --- validate endpoint (https, explicit http localhost, or --insecure) ------
CFG_EXTRA=""
case "$ENDPOINT" in
    https://*) : ;;
    http://*)
        case "$ENDPOINT" in
            http://localhost/*|http://127.0.0.1/*|http://localhost|http://127.0.0.1) : ;;
            *)
                [ "$INSECURE" -eq 1 ] || die "endpoint must be https:// (or http://localhost / http://127.0.0.1); pass --insecure to allow a plaintext LAN endpoint"
                printf 'WARNING: plaintext http endpoint; tokens and prompts travel unencrypted on the network.\n' >&2
                CFG_EXTRA=$(printf ',\n  "allow_insecure": true')
                ;;
        esac
        ;;
    *) die "endpoint must be https:// (or http://localhost / http://127.0.0.1)" ;;
esac

# --- prerequisites ----------------------------------------------------------
command -v node >/dev/null 2>&1 || die "node not found (Node.js >= 22 required)"
NODE_MAJOR=$(node -v | sed 's/^v\([0-9]*\).*/\1/')
[ "$NODE_MAJOR" -ge 22 ] 2>/dev/null || die "node >= 22 required (found $(node -v))"
command -v pi >/dev/null 2>&1 || die "pi command not found in PATH"

# --- paths ------------------------------------------------------------------
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
EXT_DEST="$AGENT_DIR/extensions/pi-hub"
CFG_DIR="$AGENT_DIR/pi-hub"

# --- read the token without argv and without echo ---------------------------
TOKEN=""
if [ -t 0 ]; then
    printf 'Paste the Pi Hub token (input hidden; empty line to abort): ' >&2
    if command -v stty >/dev/null 2>&1; then
        OLD_TTY=$(stty -g)
        stty -echo
        IFS= read -r TOKEN || true
        stty "$OLD_TTY"
        printf '\n' >&2
    else
        # No stty: warn loudly, then read visibly (documented fallback).
        printf 'WARNING: stty unavailable; input will be visible.\n' >&2
        IFS= read -r TOKEN || true
    fi
else
    IFS= read -r TOKEN || true
fi
TOKEN=$(printf '%s' "$TOKEN" | tr -d '\r\n')
[ -n "$TOKEN" ] || die "no token provided"

# --- locate the source of extension files -----------------------------------
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SRC_DIR=""
SRC_URL=""
if [ -n "${PI_HUB_EXT_DIR:-}" ] && [ -d "$PI_HUB_EXT_DIR/src" ]; then
    SRC_DIR="$PI_HUB_EXT_DIR/src"
    SRC_PKG="$PI_HUB_EXT_DIR/package.json"
elif [ -n "${PI_HUB_EXT_URL:-}" ]; then
    command -v curl >/dev/null 2>&1 || die "curl not found for PI_HUB_EXT_URL"
    SRC_URL="${PI_HUB_EXT_URL%/}"
    SRC_PKG=""
elif [ -d "$SCRIPT_DIR/../extension/src" ]; then
    SRC_DIR="$SCRIPT_DIR/../extension/src"
    SRC_PKG="$SCRIPT_DIR/../extension/package.json"
else
    # Piped/curled run with no checkout: fetch sources from the hub itself.
    command -v curl >/dev/null 2>&1 || die "curl not found for extension download"
    SRC_URL="${ENDPOINT%/}/api/v1/ext/src"
    SRC_PKG=""
fi

FILES="index.ts config.ts protocol.ts outbox.ts chain.ts connection.ts lifecycle.ts events.ts dispatch.ts status.ts doctor.ts setup.ts pi-shim.d.ts"

# When downloading from the hub, prefer its manifest: the server enumerates the
# files it actually embeds, so a module added after this script shipped is still
# installed. The list above is only the fallback (and the source-dir path).
if [ -z "${SRC_DIR:-}" ] && [ -n "${SRC_URL:-}" ]; then
    EXT_HDR=$(mktemp) || die "mktemp failed"
    EXT_MAN=$(mktemp) || die "mktemp failed"
    curl -fsSL -D "$EXT_HDR" -o "$EXT_MAN" "${SRC_URL%/src}/manifest" 2>/dev/null || true
    # the manifest's x-ext-version is the sha256 (first 12 hex) over the
    # sorted name+0+content of every served file: the install is only
    # accepted if the staged bytes recompute to it
    EXT_EXPECT=$(grep -i '^x-ext-version:' "$EXT_HDR" | tail -1 | sed 's/^[^:]*:[[:space:]]*//' | tr -d '\r\n')
    LIST=$(tr -d ' \n' < "$EXT_MAN" | sed -n 's/.*"files":\[\([^]]*\)\].*/\1/p' | tr -d '"' | tr ',' '\n' | grep -E '^[A-Za-z0-9._-]+\.ts$' | tr '\n' ' ')
    rm -f "$EXT_HDR" "$EXT_MAN"
    [ -n "$LIST" ] && FILES=$LIST
fi

# --- atomic helpers -----------------------------------------------------------
TMP_ROOT=$(mktemp -d) || die "mktemp failed"
trap 'rm -rf "$TMP_ROOT"' EXIT INT TERM

install_file_from_dir() {
    # install_file <name> <dest> <mode>
    _f=$1; _d=$2; _m=$3
    [ -f "$SRC_DIR/$_f" ] || die "missing source file $_f"
    install -m "$_m" "$SRC_DIR/$_f" "$_d"
}

install_file_from_url() {
    _f=$1; _d=$2; _m=$3
    curl -fsSL "$SRC_URL/$_f" -o "$_d" || die "download failed: $_f"
    chmod "$_m" "$_d"
}

# --- install extension files (staging dir, then atomic rename) ---------------
mkdir -p "$AGENT_DIR/extensions"
chmod 700 "$AGENT_DIR" 2>/dev/null || true
chmod 700 "$AGENT_DIR/extensions" 2>/dev/null || true
STAGE="$TMP_ROOT/pi-hub-ext"
mkdir -p "$STAGE"
chmod 700 "$STAGE"

for f in $FILES; do
    if [ -n "$SRC_DIR" ]; then
        install_file_from_dir "$f" "$STAGE/$f" 600
    else
        install_file_from_url "$f" "$STAGE/$f" 600
    fi
done

# --- pin the bytes we downloaded ---------------------------------------------
# The manifest's x-ext-version is the bundle's content digest (same function
# the extension uses to detect drift). Transport said it was the hub; this
# says the hub's OWN bytes arrived intact - a tampered proxy or a truncated
# download changes the digest and dies here, before anything is installed.
if [ -z "${SRC_DIR:-}" ] && [ -n "${SRC_URL:-}" ]; then
    command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required to verify a downloaded bundle"
    [ -n "${EXT_EXPECT:-}" ] || die "hub sent no x-ext-version; refusing an unverified download"
    BUNDLE_SUM=$(for _f in $(printf '%s\n' $FILES | LC_ALL=C sort); do
        printf '%s\0' "$_f"
        cat "$STAGE/$_f"
    done | sha256sum | cut -c1-12)
    [ "$BUNDLE_SUM" = "$EXT_EXPECT" ] || die "bundle digest mismatch (got $BUNDLE_SUM, expected $EXT_EXPECT) - refusing to install"
    echo "bundle digest verified: $BUNDLE_SUM"
fi

if [ -n "$SRC_DIR" ] && [ -f "$SRC_PKG" ]; then
    install_file_from_dir "../package.json" "$STAGE/package.json" 600 2>/dev/null || \
        { [ -f "$SRC_PKG" ] && install -m 600 "$SRC_PKG" "$STAGE/package.json"; }
else
    # minimal package.json for the URL install path
    cat > "$STAGE/package.json" <<'PKGEOF'
{
  "name": "pi-hub-extension",
  "version": "0.1.0",
  "private": true,
  "type": "module"
}
PKGEOF
    chmod 600 "$STAGE/package.json"
fi

if [ -d "$EXT_DEST" ]; then
    rm -rf "${EXT_DEST}.old"
    mv "$EXT_DEST" "${EXT_DEST}.old"
fi
mv "$STAGE" "$EXT_DEST"
rm -rf "${EXT_DEST}.old"

# --- write config (idempotent) -----------------------------------------------
mkdir -p "$CFG_DIR"
chmod 700 "$CFG_DIR"

if [ -f "$CFG_DIR/config.json" ] && [ "$FORCE" -eq 0 ]; then
    printf 'config.json already exists; keeping it (use --force to overwrite).\n' >&2
else
    CFG_TMP="$CFG_DIR/.config.json.tmp.$$"
    printf '{\n  "endpoint": "%s"%s\n}\n' "$ENDPOINT" "$CFG_EXTRA" > "$CFG_TMP"
    chmod 600 "$CFG_TMP"
    mv "$CFG_TMP" "$CFG_DIR/config.json"
fi

# --- write credentials (idempotent unless --force) ---------------------------
if [ -f "$CFG_DIR/credentials.json" ] && [ "$FORCE" -eq 0 ]; then
    printf 'credentials.json already exists; keeping existing token (use --force to replace).\n' >&2
else
    CRED_TMP="$CFG_DIR/.credentials.json.tmp.$$"
    ( umask 077; printf '{\n  "token": "%s"\n}\n' "$TOKEN" > "$CRED_TMP" )
    chmod 600 "$CRED_TMP"
    mv "$CRED_TMP" "$CFG_DIR/credentials.json"
fi
TOKEN=""

# --- done ---------------------------------------------------------------------
cat <<EOF

pi-hub installed.

Next steps:
  1. In pi, run /reload (or restart pi) to load the extension.
  2. Run /hub-doctor to verify configuration and connection state.
  3. The footer shows 'Hub: ...' status while pi runs.

Security notes:
  - The token lives only in $CFG_DIR/credentials.json (mode 600).
  - Revoking a token must be done in the Pi Hub web UI; deleting this file
    does NOT revoke the token server-side.
  - To uninstall: remove $EXT_DEST and (optionally) $CFG_DIR.
EOF
