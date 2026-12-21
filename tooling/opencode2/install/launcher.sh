#!/bin/sh
set -eu
umask 077
app="$HOME/.local/share/opencode2"
if [ -e "$app/migration.lock" ] || [ ! -x "$app/current/host/bin/opencode" ]; then
  printf '%s\n' 'opencode2 installation is not ready; migration must finish before starting.' >&2
  exit 75
fi
unset OPENCODE_CONFIG OPENCODE_CONFIG_CONTENT OPENCODE_CLI_CONFIG_CONTENT OPENCODE_TEST_HOME
unset OPENCODE_CONFIG_PROJECT_DISABLE OPENCODE_DISABLE_PROJECT_CONFIG OPENCODE_DISABLE_CLAUDE_CODE
if [ -n "${OCP_OPENCODE_CONFIG:-}" ]; then
  export OPENCODE_CONFIG="$OCP_OPENCODE_CONFIG"
  unset OCP_OPENCODE_CONFIG
else
  default_variant="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("default_variant",""))' "${OCP_CONFIG_DIR:-$HOME/.config/opencode-profiles}/profiles.json" 2>/dev/null || true)"
  if [ -n "$default_variant" ]; then
    overlay="${OCP_HOME:-$HOME/projects/home}/variants/$default_variant.json"
    if [ -f "$overlay" ]; then
      export OPENCODE_CONFIG="$overlay"
      if [ "$default_variant" = "smarter-compact" ]; then
        unset CONTEXT_TRIM_AT_TOKENS CONTEXT_TRIM_TO_TOKENS CONTEXT_TRIM_AT_OVERRIDES
        export SMARTER_COMPACT_AUTO_PROXY=0
      fi
    fi
  fi
fi
export OPENCODE_CONFIG_DIR="$HOME/.config/opencode2"
export OPENCODE_DATA_DIR="$app/data/opencode"
export OPENCODE_STATE_DIR="$HOME/.local/state/opencode2/opencode"
export OPENCODE_CACHE_DIR="$HOME/.cache/opencode2/opencode"
export TMPDIR="$HOME/.cache/opencode2/tmp"
export OPENCODE_DB="$OPENCODE_DATA_DIR/opencode.db"
export OPENCODE_VIBEGUARD_CONFIG="$OPENCODE_CONFIG_DIR/vibeguard.config.json"
export OPENCODE_TUI_CHANNEL=local
export AGTERM_STATUS_WRAPPER="$app/current/plugins/agterm/agterm-agent-status.sh"
export BUN_INSTALL_CACHE_DIR="$HOME/.cache/opencode2/bun"
export BUN_RUNTIME_TRANSPILER_CACHE_PATH="$HOME/.cache/opencode2/transpiler"
mkdir -p "$TMPDIR"
exec -a "${0##*/}" "$app/current/host/bin/opencode" "$@"
