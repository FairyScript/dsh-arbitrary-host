#!/usr/bin/env node
// Node.js installer — no shell script required. The same operations the
// former install.sh performed:
//
//   1. locates the global dsh install (the node_modules that holds the shipped
//      @deepseek-ai packages) regardless of how dsh was installed — bun global,
//      npm -g, or pnpm -g — by resolving the `dsh` binary on PATH and walking
//      up, with the standard bun / npm / pnpm global layouts as fallbacks;
//   2. symlinks the package's node_modules to that global install (needed only
//      for LOCAL `link:` development; published npm / github: installs resolve
//      through the profile's flat fallback);
//   3. syncs the client bundle from the CURRENT global install (registration
//      id restamped) and records the source version;
//   4. registers the single bundle package via the official `dsh plugin`
//      mechanism.
//
// Idempotent; run it again after a global dsh update or a moved checkout.
//
// Environment:
//   DSH_PROFILE              profile name to install into (default: web)
//   DSH_GLOBAL_NODE_MODULES  override the global node_modules that holds the
//                            shipped @deepseek-ai packages
//
// Usage: node install.mjs   (or ./install.mjs)
import { existsSync, copyFileSync, realpathSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const profile = process.env.DSH_PROFILE ?? "web";
const pluginDir = join(here, "plugin");
const shippedRel = join("@deepseek-ai", "dsh-client-connection", "lib", "client.js");

const hasShipped = (root) => existsSync(join(root, shippedRel));

/** Candidate global roots, in priority order (validated later). */
function candidates() {
  const list = [];
  if (process.env.DSH_GLOBAL_NODE_MODULES) list.push(process.env.DSH_GLOBAL_NODE_MODULES);
  // `which dsh` -> realpath -> walk up to the root
  const sh = spawnSync("sh", ["-c", "command -v dsh"], { encoding: "utf8" });
  if (sh.status === 0 && sh.stdout.trim()) {
    let real = sh.stdout.trim();
    try {
      real = realpathSync(real);
    } catch {
      /* keep the unresolved path */
    }
    let dir = dirname(real);
    while (dir !== "/") {
      list.push(dir);
      dir = dirname(dir);
    }
  }
  // standard layouts: bun global, then npm -g, then pnpm -g
  list.push(join(process.env.BUN_INSTALL ?? join(process.env.HOME ?? "", ".bun"), "install", "global", "node_modules"));
  for (const cmd of ["npm", "pnpm"]) {
    const r = spawnSync(cmd, ["root", "-g"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim()) list.push(r.stdout.trim());
  }
  return list;
}

let globalRoot = null;
for (const c of candidates()) {
  if (c && hasShipped(c)) {
    globalRoot = resolve(c);
    break;
  }
}
if (globalRoot === null) {
  console.error("error: cannot locate the global dsh install (shipped client not found)");
  console.error("  hint: set DSH_GLOBAL_NODE_MODULES to the global node_modules that");
  console.error("        contains @deepseek-ai/dsh-client-connection and re-run");
  process.exit(1);
}
const shippedClient = join(globalRoot, shippedRel);

// The pnpm link: dep keeps the plugin dir the single source of truth (live
// edits), but Node resolves the plugin's own imports from its real location,
// which has no node_modules of its own — so give it a symlink to the global
// install (only needed for local `link:` development).
const link = join(pluginDir, "node_modules");
if (!existsSync(link)) symlinkSync(globalRoot, link, "dir");

// Sync the restamped client bundle from the CURRENT global install.
const version = JSON.parse(readFileSync(join(dirname(shippedClient), "..", "package.json"), "utf8")).version;
let content = readFileSync(shippedClient, "utf8");
content = content.replaceAll('id: "@deepseek-ai/dsh-client-connection"', 'id: "dsh-arbitrary-host"');
writeFileSync(join(pluginDir, "lib", "client.js"), content);
writeFileSync(join(pluginDir, ".synced-from-version"), `${version}\n`);

// Register via the official plugin mechanism (pnpm add + reconcile).
const run = (args) => {
  const r = spawnSync("dsh", args, { stdio: "inherit" });
  if (r.error) {
    console.error(`error: cannot run dsh: ${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
};
run(["plugin", "--profile", profile, "add", pluginDir]);

console.log(`installed: dsh-arbitrary-host bundle is a layer of the ${profile} profile`);
console.log("           its connection row replaces the shipped connection row");
console.log(`           connection client bundle synced from @deepseek-ai/dsh-client-connection v${version}`);
console.log("verify:   dsh web --dump-config | grep arbitrary-host");
