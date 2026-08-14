#!/usr/bin/env bash
# Uninstall the dsh-arbitrary-host bundle + connection replacement from a dsh
# profile — the exact inverse of install.sh:
#
#   1. removes both packages from the profile's dependencies via `dsh plugin`
#      (pnpm remove); the reconcile step drops the bundle layer from
#      dsh.profile.bundles, so the SHIPPED rows come back automatically;
#   2. removes the node_modules symlinks and the client-bundle sync marker
#      that install.sh created inside the plugin dirs (a later install.sh run
#      recreates them). Your source files are never touched.
#
# Idempotent: packages that are not installed are skipped. Restart any running
# `dsh web` for the change to take effect.
#
# Works regardless of how dsh itself was installed (bun / npm / pnpm global):
# it only talks to `dsh plugin --profile <name> remove` and cleans the plugin
# dirs; no global path of the dsh installation is referenced.
#
# Environment:
#   DSH_PROFILE   profile name to uninstall from (default: web)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
plugin="${here}/plugin"
connection="${here}/connection-plugin"
profile="${DSH_PROFILE:-web}"

command -v dsh >/dev/null 2>&1 || { echo "error: dsh not found on PATH (is dsh installed?)" >&2; exit 1; }

profile_dir="${DSH_HOME:-${HOME}/.dsh}/profiles/${profile}"
manifest="${profile_dir}/package.json"

if [ -f "${manifest}" ]; then
  for package in dsh-arbitrary-host dsh-arbitrary-host-connection; do
    if grep -q "\"${package}\"" "${manifest}"; then
      dsh plugin --profile "${profile}" remove "${package}"
      echo "removed ${package} from the ${profile} profile"
    else
      echo "skip: ${package} is not installed in the ${profile} profile"
    fi
  done
else
  echo "skip: profile ${profile} has no package.json at ${profile_dir} (nothing to remove)"
fi

# Remove the artifacts install.sh created inside the plugin dirs — the
# node_modules entries are symlinks only, so removing them never touches the
# global installation.
for dir in "${plugin}" "${connection}"; do
  if [ -L "${dir}/node_modules" ]; then
    rm "${dir}/node_modules"
    echo "removed ${dir}/node_modules symlink"
  fi
done
if [ -f "${connection}/.synced-from-version" ]; then
  rm "${connection}/.synced-from-version"
  echo "removed ${connection}/.synced-from-version"
fi

echo
echo "uninstalled. verify: dsh web --dump-config | grep arbitrary-host   # should print nothing"
echo "restart any running dsh web for the change to take effect."
