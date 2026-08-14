#!/usr/bin/env node
// Node.js uninstaller — no shell script required. Same operations as
// uninstall.sh:
//
//   1. removes both packages from the profile's dependencies via the official
//      `dsh plugin --profile <name> remove` (the reconcile step drops the
//      bundle layer from dsh.profile.bundles, so the SHIPPED rows come back
//      automatically);
//   2. removes the node_modules symlinks and the client-bundle sync marker
//      created by install.sh / install.mjs. Your source files are never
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
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const profile = process.env.DSH_PROFILE ?? "web";
const pluginDir = join(here, "plugin");
const connectionDir = join(here, "connection-plugin");

const dshHome = process.env.DSH_HOME ?? join(process.env.HOME ?? "", ".dsh");
const manifest = join(dshHome, "profiles", profile, "package.json");

if (existsSync(manifest)) {
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  for (const name of ["dsh-arbitrary-host", "dsh-arbitrary-host-connection"]) {
    if (pkg.dependencies?.[name]) {
      const r = spawnSync("dsh", ["plugin", "--profile", profile, "remove", name], { stdio: "inherit" });
      if (r.error) {
        console.error(`error: cannot run dsh: ${r.error.message}`);
        process.exit(1);
      }
      if (r.status !== 0) process.exit(r.status ?? 1);
      console.log(`removed ${name} from the ${profile} profile`);
    } else {
      console.log(`skip: ${name} is not installed in the ${profile} profile`);
    }
  }
} else {
  console.log(`skip: profile ${profile} has no package.json at ${manifest} (nothing to remove)`);
}

// Remove the artifacts the installers created inside the plugin dirs — the
// node_modules entries are symlinks only, so removing them never touches the
// global installation.
for (const dir of [pluginDir, connectionDir]) {
  const link = join(dir, "node_modules");
  if (existsSync(link) && lstatSync(link).isSymbolicLink()) {
    rmSync(link);
    console.log(`removed ${link} symlink`);
  }
}
const marker = join(connectionDir, ".synced-from-version");
if (existsSync(marker)) {
  rmSync(marker);
  console.log(`removed ${marker}`);
}

console.log("\nuninstalled. verify: dsh web --dump-config | grep arbitrary-host   # should print nothing");
console.log("restart any running dsh web for the change to take effect.");
