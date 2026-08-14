#!/usr/bin/env bash
# Install the dsh-arbitrary-host bundle + connection replacement into a dsh
# web profile through the OFFICIAL plugin mechanism — no shipped
# @deepseek-ai file is modified.
#
#   1. syncs the connection plugin's client bundle from the CURRENT global
#      install (id restamped), so the browser half always tracks the shipped
#      version;
#   2. registers both plugin dirs as profile dependencies via `dsh plugin`
#      (pnpm); the bundle package is appended to dsh.profile.bundles, the
#      connection package stays a plain dependency referenced by the patch;
#   3. ensures each plugin's own imports resolve (node_modules symlinks
#      pointing at the global installation).
#
# Re-running is idempotent; run it again after moving the plugin dirs, after a
# global dsh update (re-syncs the client bundle), or if the global install
# path changed.
#
# Environment:
#   DSH_PROFILE              profile name to install into (default: web)
#   DSH_GLOBAL_NODE_MODULES  override the bun global node_modules path
#                            (default: $BUN_INSTALL/install/global/node_modules,
#                            else derived from the `dsh` binary)
#
# Requires write access to $DSH_HOME/profiles (usually ~/.dsh) and pnpm.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="${here}/plugin"
connection="${here}/connection-plugin"
profile="${DSH_PROFILE:-web}"

# --- locate the global node_modules holding the shipped @deepseek-ai packages
# (the "dsh installation root"). Tried in order:
#   1. DSH_GLOBAL_NODE_MODULES (explicit override)
#   2. the bun layout: ${BUN_INSTALL:-~/.bun}/install/global/node_modules
#   3. walk up from the resolved `dsh` binary until the shipped package is found
global_node_modules="${DSH_GLOBAL_NODE_MODULES:-}"
if [ -z "${global_node_modules}" ]; then
  candidate="${BUN_INSTALL:-${HOME}/.bun}/install/global/node_modules"
  if [ -f "${candidate}/@deepseek-ai/dsh-client-connection/lib/client.js" ]; then
    global_node_modules="${candidate}"
  fi
fi
if [ -z "${global_node_modules}" ]; then
  dsh_bin="$(command -v dsh 2>/dev/null || true)"
  if [ -n "${dsh_bin}" ]; then
    dsh_real="$(readlink -f "${dsh_bin}" 2>/dev/null || printf '%s' "${dsh_bin}")"
    candidate="$(dirname "${dsh_real}")"
    while [ "${candidate}" != "/" ]; do
      if [ -f "${candidate}/@deepseek-ai/dsh-client-connection/lib/client.js" ]; then
        global_node_modules="${candidate}"
        break
      fi
      candidate="$(dirname "${candidate}")"
    done
  fi
fi
shipped_connection_client="${global_node_modules}/@deepseek-ai/dsh-client-connection/lib/client.js"
if [ ! -f "${shipped_connection_client}" ]; then
  echo "error: cannot locate the global dsh install (shipped client not found)" >&2
  echo "  looked at: ${global_node_modules:-<none yet>}" >&2
  echo "  hint: set DSH_GLOBAL_NODE_MODULES to your bun global node_modules" >&2
  echo "        (usually \$BUN_INSTALL/install/global/node_modules) and re-run" >&2
  exit 1
fi

# Each pnpm link: dep keeps the plugin dir the single source of truth (live
# edits), but Node resolves the plugin's own imports from its real location,
# which has no node_modules of its own — so give each one a symlink to the
# global install (same place the flat fallback resolves shipped packages).
for dir in "${plugin}" "${connection}"; do
  if [ ! -e "${dir}/node_modules" ]; then
    ln -s "${global_node_modules}" "${dir}/node_modules"
  fi
done

# The connection client bundle is a copy of the shipped one with only the
# registration id restamped (the row name must match the bundle id). Sync it
# from the CURRENT global install so it tracks shipped updates, and record
# the source version so a later run can report whether a global update
# changed it.
shipped_version="$(node -p "require(process.argv[1]).version" "${shipped_connection_client}/../../package.json")"
cp "${shipped_connection_client}" "${connection}/lib/client.js"
sed -i 's|id: "@deepseek-ai/dsh-client-connection"|id: "dsh-arbitrary-host-connection"|' "${connection}/lib/client.js"
echo "${shipped_version}" > "${connection}/.synced-from-version"

# Register the bundle layer (pnpm add + dsh.profile.bundles reconcile) and the
# plain connection dependency (warns "declares no dsh.bundle" — expected; it
# is a row implementation, not a bundle layer).
dsh plugin --profile "${profile}" add "${plugin}"
dsh plugin --profile "${profile}" add "${connection}"

echo "installed: dsh-arbitrary-host bundle is a layer of the ${profile} profile"
echo "           dsh-arbitrary-host-connection replaces the connection row"
echo "           connection client bundle synced from @deepseek-ai/dsh-client-connection v${shipped_version}"
echo "verify:   dsh web --dump-config | grep arbitrary-host"
