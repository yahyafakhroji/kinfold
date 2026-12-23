#!/usr/bin/env bash
# The macOS runner's setup and cleanup around tools/smoke.ts. setup installs
# the agent CLIs and switches to a throwaway keychain; cleanup puts the
# runner's own keychains back.
#
# Usage: bash .github/smoke/macos.sh setup|cleanup
set -eo pipefail
# shellcheck source=.github/smoke/claude-code.sh
source "$(dirname "${BASH_SOURCE[0]}")/claude-code.sh"

OPENCODE_VERSION=2.6.7

install_claude_code() {
  npm_install_retrying --global "$CLAUDE_CODE_PACKAGE"
  echo "$(npm prefix --global)/bin" >> "$GITHUB_PATH"
  check_claude_runs "$(npm prefix --global)/bin/claude" "$(npm root --global)/@anthropic-ai/claude-code"
}

# npm's opencode-ai reports 1.x, and Kinfold refuses anything below 2.0. These
# are the archives and sums the author's tap formula pins for 2.6.7. Homebrew
# has no bottles for Intel Macs, so there the formula builds LLVM and Rust.
install_opencode() {
  local asset sum dir
  case "${RUNNER_ARCH:-}" in
    X64)
      asset=opencode-darwin-x64-baseline.zip
      sum=f903b6fc3554c1531b8425da925681b14f29a489ca35858851731ed85d7754f1
      ;;
    ARM64)
      asset=opencode-darwin-arm64.zip
      sum=d9e33dc8611784f98bfdf290a43fa3cd08c6c3da81e241bea583fe09c728ce51
      ;;
    *)
      echo "no OpenCode archive for RUNNER_ARCH=${RUNNER_ARCH:-unset}"
      exit 1
      ;;
  esac
  dir="$RUNNER_TEMP/opencode"
  mkdir -p "$dir/bin"
  curl -fsSL --retry 3 -o "$dir/$asset" "https://opencode.ai/files/bin/$OPENCODE_VERSION/$asset"
  (cd "$dir" && echo "$sum  $asset" | shasum -a 256 --check --strict)
  unzip -q "$dir/$asset" -d "$dir/bin"
  chmod +x "$dir/bin/opencode"
  echo "$dir/bin" >> "$GITHUB_PATH"
  "$dir/bin/opencode" --version | tee "$RUNNER_TEMP/opencode-version.txt"
}

check_agent_clis() {
  if ! grep -Eq '(^|[^0-9])2\.[0-9]+\.[0-9]+' "$RUNNER_TEMP/opencode-version.txt"; then
    echo "opencode did not report a 2.x version; Kinfold will not wire it"
    cat "$RUNNER_TEMP/opencode-version.txt"
    exit 1
  fi
}

# A real LaunchAgent with a probe label: the child the daemon would start as
# its updater must still run after launchctl bootout. The test opens no store,
# so a placeholder satisfies the preload that wants a sqlite3mc build.
run_live_detach_test() {
  local log="$RUNNER_TEMP/detach-live.log"
  KINFOLD_SQLITE3MC_LIB=not-opened-by-the-live-tests KINFOLD_TEST_DETACH=1 \
    bun test ./src/controllers/tests/update/detach.live.test.ts 2>&1 | tee "$log"
  if grep -q '(skip)' "$log" || ! grep -q '(pass)' "$log"; then
    echo "the live detach test skipped or passed nothing"
    exit 1
  fi
}

# The commands write their keys to the default keychain. A throwaway one
# keeps the runner's login keychain untouched and goes away afterwards.
create_keychain() {
  keychain="$RUNNER_TEMP/kinfold-smoke.keychain-db"
  original="$(security default-keychain -d user | tr -d '"' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  security list-keychains -d user | tr -d '"' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' > "$RUNNER_TEMP/kinfold-original-keychains.txt"
  password="$(openssl rand -hex 24)"
  echo "::add-mask::$password"
  {
    echo "KINFOLD_SMOKE_KEYCHAIN=$keychain"
    echo "KINFOLD_SMOKE_ORIGINAL_KEYCHAIN=$original"
  } >> "$GITHUB_ENV"
  security create-keychain -p "$password" "$keychain"
  security set-keychain-settings -lut 21600 "$keychain"
  security unlock-keychain -p "$password" "$keychain"
  security default-keychain -s "$keychain"
  security list-keychains -d user -s "$keychain"
}

restore_keychain() {
  if [ -n "${KINFOLD_SMOKE_ORIGINAL_KEYCHAIN:-}" ]; then
    security default-keychain -s "$KINFOLD_SMOKE_ORIGINAL_KEYCHAIN" || true
  fi
  if [ -f "$RUNNER_TEMP/kinfold-original-keychains.txt" ]; then
    set --
    while IFS= read -r keychain; do
      if [ -n "$keychain" ]; then
        set -- "$@" "$keychain"
      fi
    done < "$RUNNER_TEMP/kinfold-original-keychains.txt"
    if [ "$#" -gt 0 ]; then
      security list-keychains -d user -s "$@" || true
    fi
  fi
  if [ -n "${KINFOLD_SMOKE_KEYCHAIN:-}" ] && [ -f "$KINFOLD_SMOKE_KEYCHAIN" ]; then
    security delete-keychain "$KINFOLD_SMOKE_KEYCHAIN" || true
  fi
}

case "${1:-}" in
  setup)
    run_live_detach_test
    install_claude_code
    install_opencode
    check_agent_clis
    create_keychain
    ;;
  cleanup)
    restore_keychain
    ;;
  *)
    echo "usage: bash .github/smoke/macos.sh setup|cleanup" >&2
    exit 2
    ;;
esac
