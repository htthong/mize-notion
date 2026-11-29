#!/usr/bin/env bash
set -euo pipefail

if ! command -v cargo >/dev/null 2>&1 && [[ -d "$HOME/.cargo/bin" ]]; then
  export PATH="$HOME/.cargo/bin:$PATH"
fi

if ! command -v node >/dev/null 2>&1 && [[ -d "$HOME/.nvm/versions/node" ]]; then
  NVM_NODE_BIN=""
  for pattern in "v22*" "v20*" "*"; do
    for d in "$HOME/.nvm/versions/node"/$pattern/bin; do
      if [[ -x "$d/node" ]]; then
        NVM_NODE_BIN="$d"
      fi
    done
    if [[ -n "$NVM_NODE_BIN" ]]; then
      break
    fi
  done
  if [[ -n "$NVM_NODE_BIN" ]]; then
    export PATH="$NVM_NODE_BIN:$PATH"
  fi
fi

for cmd in cargo rustc node npm pkg-config rsync; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Missing required command: $cmd" >&2
    exit 1
  fi
done

if ! pkg-config --exists webkit2gtk-4.1 gtk+-3.0 || ! command -v patchelf >/dev/null 2>&1 || ! command -v mksquashfs >/dev/null 2>&1; then
  echo "Missing Linux build dependencies. Install with:" >&2
  echo "  sudo apt-get update && sudo apt-get install -y libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf squashfs-tools libfuse2 rsync" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

if [[ "$REPO_ROOT" == /mnt/* ]]; then
  BUILD_DIR="$HOME/.cache/mize-notion-linux-build"
  mkdir -p "$BUILD_DIR"
  echo "Syncing repository to native Linux filesystem: $BUILD_DIR"
  rsync -a --delete \
    --exclude '/.git' \
    --exclude '/node_modules' \
    --exclude '/target' \
    --exclude '/src-tauri/target' \
    --exclude '/.next' \
    --exclude '/dist' \
    --exclude '/dist-linux' \
    --exclude '/pages' \
    --exclude '/.mize' \
    --exclude '/.trash' \
    --exclude '/settings.json' \
    "$REPO_ROOT/" "$BUILD_DIR/"
else
  BUILD_DIR="$REPO_ROOT"
fi

cd "$BUILD_DIR"

if [[ -f package-lock.json ]]; then
  npm ci --no-audit --no-fund || npm install --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi

export APPIMAGE_EXTRACT_AND_RUN=1
if ! npx tauri build --bundles appimage; then
  echo "Retrying AppImage build with NO_STRIP=true..."
  NO_STRIP=true APPIMAGE_EXTRACT_AND_RUN=1 npx tauri build --bundles appimage
fi

OUT_DIR="$REPO_ROOT/dist-linux"
mkdir -p "$OUT_DIR"

shopt -s nullglob
APPIMAGES=(
  "$BUILD_DIR"/target/release/bundle/appimage/*.AppImage
  "$BUILD_DIR"/src-tauri/target/release/bundle/appimage/*.AppImage
)
if [[ ${#APPIMAGES[@]} -eq 0 ]]; then
  echo "No .AppImage artifact produced under target/release/bundle/appimage/ or src-tauri/target/release/bundle/appimage/" >&2
  exit 1
fi

for img in "${APPIMAGES[@]}"; do
  dest="$OUT_DIR/$(basename "$img")"
  cp -f "$img" "$dest"
  chmod +x "$dest"
  ls -lh "$dest"
done

echo "Linux AppImage ready in: $OUT_DIR"
