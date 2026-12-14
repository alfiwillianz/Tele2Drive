#!/usr/bin/env bash
# Tele2Drive installer (Linux) — installs the daemon, the CLI and (optionally) the systemd service.
#
#   curl -fsSL https://raw.githubusercontent.com/alfiwillianz/Tele2Drive/main/install.sh | bash
#
# Flags:
#   --service          also install the systemd user service (starts on login)
#   --ref <ref>        branch or tag to install (default: main)
#   --prefix <dir>     install directory (default: ~/.local/share/Tele2Drive)
#   --bin <dir>        where the "tele2d" launcher goes (default: ~/.local/bin)
#
# Environment equivalents: TELEDISCO_REF, TELEDISCO_PREFIX, TELEDISCO_BIN.
# Running it from inside an existing checkout (./install.sh) installs that checkout
# instead of cloning.
set -euo pipefail

REF="${TELEDISCO_REF:-main}"
PREFIX="${TELEDISCO_PREFIX:-$HOME/.local/share/Tele2Drive}"
BIN_DIR="${TELEDISCO_BIN:-$HOME/.local/bin}"
REPO="${TELEDISCO_REPO:-alfiwillianz/Tele2Drive}"
SERVICE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --service) SERVICE=1; shift ;;
    --ref) REF="${2:?--ref needs a value}"; shift 2 ;;
    --prefix) PREFIX="${2:?--prefix needs a value}"; shift 2 ;;
    --bin) BIN_DIR="${2:?--bin needs a value}"; shift 2 ;;
    -h|--help) sed -n '2,14p' "$0"; exit 0 ;;
    *) echo "Unknown flag: $1 (try --help)" >&2; exit 1 ;;
  esac
done

say() { printf '\033[1;34m==>\033[0m %s\n' "$1"; }
die() { printf '\033[1;31merror:\033[0m %s\n' "$1" >&2; exit 1; }

# ---------- Node.js 20+ ----------
find_node() {
  command -v node 2>/dev/null && return 0
  local c
  for c in "$HOME/.local/opt/node/bin/node" /usr/local/bin/node /usr/local/node/bin/node; do
    [ -x "$c" ] && { echo "$c"; return 0; }
  done
  for c in "$HOME"/.nvm/versions/node/v*/bin/node; do
    [ -x "$c" ] && { echo "$c"; return 0; }
  done
  return 1
}
node_version_ok() {
  local v
  v=$("$1" --version 2>/dev/null | sed 's/^v//' | cut -d. -f1)
  [ "${v:-0}" -ge 20 ]
}
NODE_BIN=$(find_node || true)
if [ -n "$NODE_BIN" ] && ! node_version_ok "$NODE_BIN"; then
  NODE_BIN=""
fi
if [ -z "$NODE_BIN" ]; then
  say "Node.js 20+ is required — trying to install it via apt..."
  if command -v apt-get >/dev/null 2>&1; then
    if [ "$(id -u)" -eq 0 ]; then apt-get install -y nodejs npm
    else sudo apt-get install -y nodejs npm || die "Could not install Node.js (sudo failed?). Install Node.js 20+ from https://nodejs.org and run this script again."
    fi
    NODE_BIN=$(find_node || true)
  fi
fi
[ -n "$NODE_BIN" ] || die "Install Node.js 20+ first (https://nodejs.org), then run this script again."
node_version_ok "$NODE_BIN" || die "$NODE_BIN is older than Node.js 20. Install a newer Node and run this script again."
export PATH="$(dirname "$NODE_BIN"):$PATH"
say "Using $("$NODE_BIN" --version) at $NODE_BIN"

# ---------- where to install ----------
SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)
if [ -n "$SELF_DIR" ] && [ -f "$SELF_DIR/daemon.js" ]; then
  # running from inside a checkout: use it instead of cloning
  PREFIX="$SELF_DIR"
  say "Installing the checkout at $PREFIX"
elif [ -d "$PREFIX" ] && [ -d "$PREFIX/.git" ]; then
  say "Updating the existing checkout at $PREFIX"
elif [ -e "$PREFIX" ]; then
  die "$PREFIX exists and is not a Tele2Drive checkout. Remove it or set --prefix."
else
  say "Cloning $REPO ($REF) into $PREFIX"
  command -v git >/dev/null 2>&1 || die "git is required."
  mkdir -p "$(dirname "$PREFIX")"
  git clone --depth 1 --branch "$REF" "https://github.com/$REPO.git" "$PREFIX"
fi
cd "$PREFIX"
[ -f daemon.js ] || die "daemon.js not found in $PREFIX — is this a Tele2Drive checkout?"
if [ -d .git ]; then
  git fetch --depth 1 origin "$REF" 2>/dev/null && git checkout -q FETCH_HEAD 2>/dev/null || true
fi

# ---------- dependencies ----------
say "Installing npm dependencies..."
npm install --no-audit --no-fund

# ---------- rclone ----------
if [ ! -x vendor/rclone ]; then
  say "Downloading rclone..."
  case "$(uname -m)" in
    aarch64|arm64) RARCH=arm64 ;;
    *) RARCH=amd64 ;;
  esac
  TMP=$(mktemp -d)
  curl -fsSL -o "$TMP/rclone.zip" "https://downloads.rclone.org/rclone-current-linux-$RARCH.zip"
  if command -v unzip >/dev/null 2>&1; then
    unzip -q -o "$TMP/rclone.zip" -d "$TMP"
  else
    python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$TMP/rclone.zip" "$TMP"
  fi
  mkdir -p vendor
  cp "$(find "$TMP" -name rclone -type f | head -1)" vendor/rclone
  chmod +x vendor/rclone
  rm -rf "$TMP"
fi
say "rclone: $(vendor/rclone version | head -1)"

# ---------- tele2d launcher ----------
mkdir -p "$BIN_DIR"
cat > "$BIN_DIR/tele2d" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$PREFIX/bin/tele2d.js" "\$@"
EOF
chmod +x "$BIN_DIR/tele2d"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say "Note: $BIN_DIR is not in your PATH. Add it, or call $BIN_DIR/tele2d directly." ;;
esac

# ---------- optional systemd service ----------
if [ "$SERVICE" -eq 1 ]; then
  say "Installing the systemd user service..."
  "$BIN_DIR/tele2d" service install
fi

say "Done."
cat <<EOF

  Start now:        tele2d start          (or: $BIN_DIR/tele2d start)
  Web UI:           http://127.0.0.1:8765
  Start on login:   tele2d service install     (add --system for root/ext4 mode)
  Status:           tele2d status

First run asks for your Telegram api_id/api_hash (my.telegram.org → API
development tools), then you sign in with a QR code or phone number.
EOF