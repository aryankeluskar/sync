#!/usr/bin/env bash
set -euo pipefail

# Build a release Sync.app bundle and drag-to-Applications .dmg on macOS.
#
# Environment variables:
#   APPLE_SIGNING_IDENTITY  Optional codesign identity (SHA-1 or common name).
#                           Defaults to ad-hoc signing ("-") for local builds.
#   SYNC_VERSION            Bundle version string (default: 0.1.0).
#   CARGO_BUILD_JOBS        Parallel cargo jobs (optional).
#   SKIP_DMG                Set to 1 to only build dist/Sync.app.

# Prefer rustup's toolchain (~/.cargo/bin) over any older Homebrew rustc on PATH.
if [[ -d "$HOME/.cargo/bin" ]]; then
  export PATH="$HOME/.cargo/bin:$PATH"
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GPUI_DIR="$REPO_ROOT/apps/desktop-gpui"
DIST_DIR="$REPO_ROOT/dist"
VERSION="${SYNC_VERSION:-0.1.0}"
ARCH="$(uname -m)"
SIGN_IDENTITY="${APPLE_SIGNING_IDENTITY:--}"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "error: build-macos-app.sh only runs on macOS" >&2
  exit 1
fi

if [[ ! -d "$REPO_ROOT/../zed-cap" ]]; then
  echo "==> Preparing patched GPUI dependency (../zed-cap)..."
  bash "$REPO_ROOT/scripts/prepare-gpui-dependency.sh"
fi

if [[ ! -d "$REPO_ROOT/target/native-deps/Spacedrive.framework" ]]; then
  echo "==> Fetching native dependencies (FFmpeg + ONNX Runtime)..."
  node "$REPO_ROOT/scripts/setup.js"
fi

echo "==> Building release binary (cap-gpui)..."
(
  cd "$GPUI_DIR"
  MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-12.3}" \
    cargo build --release --bin cap-gpui
)

BIN_SRC="$GPUI_DIR/target/release/cap-gpui"
if [[ ! -x "$BIN_SRC" ]]; then
  echo "error: release binary missing at $BIN_SRC" >&2
  exit 1
fi

APP_DIR="$DIST_DIR/Sync.app"
CONTENTS="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS/MacOS"
FRAMEWORKS_DIR="$CONTENTS/Frameworks"
RESOURCES_DIR="$CONTENTS/Resources"

echo "==> Assembling $APP_DIR..."
rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$FRAMEWORKS_DIR" "$RESOURCES_DIR"

cp "$BIN_SRC" "$MACOS_DIR/Sync"
strip -x "$MACOS_DIR/Sync" 2>/dev/null || true
chmod 755 "$MACOS_DIR/Sync"

# Ensure @executable_path/../Frameworks is on the binary's rpath so
# Spacedrive.framework resolves cleanly from anywhere on disk.
if ! otool -l "$MACOS_DIR/Sync" | grep -q "@executable_path/../Frameworks"; then
  install_name_tool -add_rpath "@executable_path/../Frameworks" "$MACOS_DIR/Sync"
fi

# Generate bundle Info.plist from apps/desktop-gpui/Info.plist with bundle metadata filled in.
cp "$GPUI_DIR/Info.plist" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleExecutable string Sync" "$CONTENTS/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :CFBundleExecutable Sync" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleIdentifier string so.sync.desktop" "$CONTENTS/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier so.sync.desktop" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleName string Sync" "$CONTENTS/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :CFBundleName Sync" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleDisplayName string Sync" "$CONTENTS/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName Sync" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundlePackageType string APPL" "$CONTENTS/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :CFBundlePackageType APPL" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleShortVersionString string $VERSION" "$CONTENTS/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $VERSION" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleVersion string $VERSION" "$CONTENTS/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $VERSION" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Add :CFBundleIconFile string icon.icns" "$CONTENTS/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :CFBundleIconFile icon.icns" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Add :LSMinimumSystemVersion string 12.3" "$CONTENTS/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :LSMinimumSystemVersion 12.3" "$CONTENTS/Info.plist"
/usr/libexec/PlistBuddy -c "Add :NSHighResolutionCapable bool true" "$CONTENTS/Info.plist" 2>/dev/null || \
  /usr/libexec/PlistBuddy -c "Set :NSHighResolutionCapable true" "$CONTENTS/Info.plist"

# Frameworks & native dylibs
cp -R "$REPO_ROOT/target/native-deps/Spacedrive.framework" "$FRAMEWORKS_DIR/"
if [[ -f "$REPO_ROOT/target/native-deps/onnxruntime/lib/libonnxruntime.dylib" ]]; then
  mkdir -p "$RESOURCES_DIR/onnxruntime/lib"
  cp "$REPO_ROOT/target/native-deps/onnxruntime/lib/libonnxruntime.dylib" "$RESOURCES_DIR/onnxruntime/lib/"
fi

# Icons, localizations, backgrounds, music, licenses
cp "$GPUI_DIR/icons/macos/icon.icns" "$RESOURCES_DIR/icon.icns"
for lproj in "$GPUI_DIR"/macos/*.lproj; do
  [[ -d "$lproj" ]] && cp -R "$lproj" "$RESOURCES_DIR/"
done
if [[ -d "$GPUI_DIR/assets/backgrounds" ]]; then
  mkdir -p "$RESOURCES_DIR/assets"
  cp -R "$GPUI_DIR/assets/backgrounds" "$RESOURCES_DIR/assets/"
fi
if [[ -d "$GPUI_DIR/assets/music" ]]; then
  mkdir -p "$RESOURCES_DIR/assets"
  cp -R "$GPUI_DIR/assets/music" "$RESOURCES_DIR/assets/"
fi
mkdir -p "$RESOURCES_DIR/licenses"
cp "$REPO_ROOT/LICENSE" "$RESOURCES_DIR/licenses/LICENSE-AGPLv3.txt"
cp "$REPO_ROOT/NOTICE.md" "$RESOURCES_DIR/licenses/NOTICE-SYNC.md" 2>/dev/null || true
cp -R "$REPO_ROOT/packaging/licenses/." "$RESOURCES_DIR/licenses/" 2>/dev/null || true

# Code signing
ENTITLEMENTS="$GPUI_DIR/packaging/macos/Entitlements.plist"
echo "==> Signing $APP_DIR with identity: $SIGN_IDENTITY"
if [[ "$SIGN_IDENTITY" == "-" ]]; then
  codesign --force --deep --entitlements "$ENTITLEMENTS" --sign - "$APP_DIR"
else
  codesign --force --deep --options runtime --timestamp --entitlements "$ENTITLEMENTS" --sign "$SIGN_IDENTITY" "$APP_DIR"
fi
codesign --verify --deep --strict --verbose=2 "$APP_DIR"

echo "==> Built $APP_DIR ($(du -sh "$APP_DIR" | awk '{print $1}'))"

if [[ "${SKIP_DMG:-0}" == "1" ]]; then
  exit 0
fi

DMG_STAGE="$DIST_DIR/.dmg-stage"
DMG_PATH="$DIST_DIR/Sync-${VERSION}-${ARCH}.dmg"
rm -rf "$DMG_STAGE" "$DMG_PATH"
mkdir -p "$DMG_STAGE"
cp -R "$APP_DIR" "$DMG_STAGE/Sync.app"
ln -s /Applications "$DMG_STAGE/Applications"

echo "==> Creating $DMG_PATH..."
hdiutil create \
  -volname "Sync ${VERSION}" \
  -srcfolder "$DMG_STAGE" \
  -ov \
  -format UDZO \
  -imagekey zlib-level=9 \
  "$DMG_PATH"
rm -rf "$DMG_STAGE"

if [[ "$SIGN_IDENTITY" != "-" ]]; then
  codesign --force --timestamp --sign "$SIGN_IDENTITY" "$DMG_PATH" || true
fi

(cd "$DIST_DIR" && shasum -a 256 "$(basename "$DMG_PATH")" > "$(basename "$DMG_PATH").sha256")
echo "==> Done:"
ls -lh "$DMG_PATH" "${DMG_PATH}.sha256"
cat "${DMG_PATH}.sha256"
