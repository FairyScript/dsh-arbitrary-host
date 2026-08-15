#!/usr/bin/env node
// Node.js uninstaller — no shell script required. The exact inverse of
// install.mjs:
//
//   1. removes the package from the profile's dependencies via the official
//      `dsh plugin --profile <name> remove` (the reconcile step drops the
//      bundle layer from dsh.profile.bundles, so the SHIPPED rows come back
//      automatically);
//   2. removes the node_modules symlink and the client-bundle sync marker
//      created by install.mjs. Your source files are never
//      touched.
//
// Idempotent: packages that are not installed are skipped. Restart any
// running `dsh web` for the change to take effect. Works regardless of how
// dsh itself was installed (bun / npm / pnpm global).
//
// Environment:
//   DSH_PROFILE   profile name to uninstall from (default: web)
//
// Usage: node uninstall.mjs   (or ./uninstall.mjs)
import { existsSync, lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const profile = process.env.DSH_PROFILE ?? "web";
const pluginDir = join(here, "plugin");

const dshHome = process.env.DSH_HOME ?? join(process.env.HOME ?? "", ".dsh");
const manifest = join(dshHome, "profiles", profile, "package.json");

/** Whether the `pnpm` CLI is usable on PATH (cross-platform). */
function pnpmAvailable() {
  const r = spawnSync("pnpm", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
  return r.error === void 0 && r.status === 0;
}

/** Remove the bundle without pnpm: manifest dependency + bundle layer + node_modules link. */
function removeWithoutPnpm(profile, pkgName) {
  const profileDir = join(dshHome, "profiles", profile);
  const manifestPath = join(profileDir, "package.json");
  const pkg = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (pkg.dependencies) delete pkg.dependencies[pkgName];
  if (Array.isArray(pkg.dsh?.profile?.bundles)) {
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((name) => name !== pkgName);
  }
  writeFileSync(manifestPath, JSON.stringify(pkg, null, 2) + "\n");
  const link = join(profileDir, "node_modules", pkgName);
  if (existsSync(link) && lstatSync(link).isSymbolicLink()) rmSync(link);
  console.log(`removed ${pkgName} from the ${profile} profile (manifest + node_modules link)`);
}

if (existsSync(manifest)) {
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (pkg.dependencies?.["dsh-arbitrary-host"]) {
    if (pnpmAvailable()) {
      const r = spawnSync("dsh", ["plugin", "--profile", profile, "remove", "dsh-arbitrary-host"], { stdio: "inherit", shell: process.platform === "win32" });
      if (r.error) {
        console.error(`error: cannot run dsh: ${r.error.message}`);
        process.exit(1);
      }
      if (r.status !== 0) process.exit(r.status ?? 1);
      console.log(`removed dsh-arbitrary-host from the ${profile} profile`);
    } else {
      console.log("pnpm not found on PATH — removing via the pure-Node fallback");
      removeWithoutPnpm(profile, "dsh-arbitrary-host");
    }
  } else {
    console.log(`skip: dsh-arbitrary-host is not installed in the ${profile} profile`);
  }
} else {
  console.log(`skip: profile ${profile} has no package.json at ${manifest} (nothing to remove)`);
}

// Remove the artifacts the installers created inside the plugin dir — the
// node_modules entry is a symlink only, so removing it never touches the
// global installation.
const link = join(pluginDir, "node_modules");
if (existsSync(link) && lstatSync(link).isSymbolicLink()) {
  rmSync(link);
  console.log(`removed ${link} symlink`);
}
const marker = join(pluginDir, ".synced-from-version");
if (existsSync(marker)) {
  rmSync(marker);
  console.log(`removed ${marker}`);
}

console.log("\nuninstalled. verify: dsh web --dump-config | grep arbitrary-host   # should print nothing");
console.log("restart any running dsh web for the change to take effect.");
