#!/usr/bin/env node
// Node.js installer — pure Node, cross-platform (no `sh`, no `npm`/`pnpm`
// CLI probes, no POSIX-only commands). The same operations the former
// install.sh performed:
//
//   1. locates the global dsh install (the node_modules that holds the shipped
//      @deepseek-ai packages) — the SAME deployment that runs the profile —
//      using only node:fs / node:path / process.execPath / PATH scanning, with
//      the standard bun / npm global layouts as a last-resort fallback;
//   2. links the package's node_modules to that install (needed only for
//      LOCAL `link:` development; published npm / github: installs resolve
//      through the profile's flat fallback);
//   3. syncs the client bundle from the CURRENT global install (registration
//      id restamped) and records the source version;
//   4. registers the single bundle package as a profile bundle layer: via the
//      official `dsh plugin` mechanism when pnpm is available, or through an
//      equivalent pure-Node registration (manifest + node_modules link) when
//      it is not — so installing never requires pnpm.
//
// Why the root matters (and how a wrong one breaks the boot): the loader
// imports this bundle's rows from the plugin dir, and Node resolves the
// plugin's own bare imports (`@deepseek-ai/*`, `zod`, `ws`, ...) through this
// `plugin/node_modules` symlink. A root that merely CONTAINS some
// `@deepseek-ai` packages is not necessarily the deployment — unrelated
// tools' global installs can carry the harness packages as transitive
// dependencies with a DIFFERENT (incompatible) `zod` (observed: a bun-global
// tree whose `zod@3.25.76` lacks `z.looseObject`, which the shipped
// `dsh-host-apiproxy` calls — boot then dies with
// `z$1.looseObject is not a function`). The candidates below therefore prefer
// the deployment the user actually invokes (`dsh` on PATH) and the global
// root of the node running this installer (mise / nvm / npm layouts), and a
// consistency probe rejects an incompatible root up front.
//
// Idempotent; run it again after a global dsh update or a moved checkout.
//
// Environment:
//   DSH_PROFILE              profile name to install into (default: web)
//   DSH_GLOBAL_NODE_MODULES  override the global node_modules that holds the
//                            shipped @deepseek-ai packages
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const profile = process.env.DSH_PROFILE ?? "web";
const pluginDir = join(here, "plugin");
const shippedRel = join("@deepseek-ai", "dsh-client-connection", "lib", "client.js");

/** Whether a directory is a global install holding the shipped client bundle. */
const hasShipped = (root) => existsSync(join(root, shippedRel));

/** Every directory on PATH, cross-platform. */
function pathEntries() {
  return (process.env.PATH ?? "").split(delimiter).filter(Boolean);
}

/** Executable spellings for the `dsh` binary, cross-platform (PATHEXT on win32). */
function dshExecutableNames() {
  if (process.platform !== "win32") return ["dsh"];
  const pathext = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean);
  const names = ["dsh"];
  for (const ext of pathext) {
    const lower = ext.toLowerCase();
    if (!names.includes(`dsh${lower}`)) names.push(`dsh${lower}`);
    if (!names.includes(`dsh${ext}`)) names.push(`dsh${ext}`);
  }
  return names;
}

/** The real location of the `dsh` binary on PATH, if any (pure fs, no shell). */
function findDshOnPath() {
  for (const dir of pathEntries()) {
    for (const name of dshExecutableNames()) {
      const candidate = join(dir, name);
      if (!existsSync(candidate)) continue;
      try {
        return realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return void 0;
}

/**
 * Candidate roots along the walk up from a binary: every enclosing directory,
 * plus each one's `node_modules`. The second probe is what finds a dsh
 * package installed as a single package with its own dependency tree (mise /
 * pnpm / monorepo layouts: `.../@deepseek-ai/dsh/node_modules`), which a
 * plain parent-walk would skip right past — the failure mode that once made
 * the installer fall through to an unrelated global install.
 */
function rootsFromBinary(bin) {
  const out = [];
  let dir = dirname(bin);
  while (dir !== dirname(dir)) {
    out.push(dir, join(dir, "node_modules"));
    dir = dirname(dir);
  }
  return out;
}

/**
 * Candidate roots around the node running this installer (mise / nvm / npm /
 * pnpm layouts): the prefix's global node_modules plus, when an
 * `@deepseek-ai/dsh` package sits there, that package's own node_modules.
 */
function rootsFromThisNode() {
  const binDir = dirname(process.execPath);
  const roots = [join(binDir, "..", "node_modules"), join(binDir, "..", "lib", "node_modules")];
  for (const root of [...roots]) {
    roots.push(join(root, "@deepseek-ai", "dsh", "node_modules"));
  }
  return roots;
}

/** Best-effort standard global layouts (checked only after the anchors above). */
function knownGlobalLayouts() {
  const roots = [];
  const bun = process.env.BUN_INSTALL ?? join(process.env.HOME ?? "", ".bun");
  roots.push(join(bun, "install", "global", "node_modules"));
  return roots;
}

/** The Harness home (mirrors `dsh`'s own resolution). */
function resolveDshHome() {
  return process.env.DSH_HOME ?? join(process.env.HOME ?? "", ".dsh");
}

/** Shipped profile templates for a fresh profile (mirrors @deepseek-ai/dsh-app-boot). */
const PROFILE_TEMPLATES = {
  web: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"],
  headless: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless"]
};
const PROFILE_PATCH_TEMPLATE = `# Your patch layer for this dsh profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`;
const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`;

/** Ensure `link` is a symlink to `target`, replacing a wrong or dangling link (junction on win32). */
function ensureSymlink(link, target) {
  let existing;
  try {
    existing = lstatSync(link);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    existing = void 0;
  }
  if (existing !== void 0) {
    if (!existing.isSymbolicLink()) {
      throw new Error(`${link} exists and is not a symlink; remove it so the installer can manage it`);
    }
    if (resolve(readlinkSync(link)) === resolve(target)) return;
    rmSync(link);
  }
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

/**
 * Register the bundle without pnpm: write exactly what `dsh plugin add`
 * (pnpm add + reconcilePlugins) would leave behind — the profile manifest
 * (dependency + bundle layer), the hoisted node_modules link, and the
 * initProfile template files on a fresh profile. The pnpm lockfile is left
 * untouched: the loader never reads it, and the next `dsh plugin`/`pnpm`
 * run in the profile reconciles it from the manifest automatically.
 */
function registerWithoutPnpm(profile, pluginDir) {
  const profileDir = join(resolveDshHome(), "profiles", profile);
  const manifestPath = join(profileDir, "package.json");
  const pkgName = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8")).name;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(pkgName)) throw new Error(`invalid bundle package name ${JSON.stringify(pkgName)}`);
  let manifest;
  if (!existsSync(manifestPath)) {
    mkdirSync(profileDir, { recursive: true });
    manifest = {
      name: `dsh-profile-${profile}`,
      private: true,
      dependencies: {},
      dsh: { profile: { bundles: [...(PROFILE_TEMPLATES[profile] ?? ["@deepseek-ai/dsh-base"])] } }
    };
  } else {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  }
  manifest.dependencies = manifest.dependencies ?? {};
  manifest.dependencies[pkgName] = `link:${pluginDir}`;
  const bundles = manifest.dsh?.profile?.bundles ?? [];
  if (!bundles.includes(pkgName)) bundles.push(pkgName);
  manifest.dsh = { ...manifest.dsh, profile: { ...manifest.dsh?.profile, bundles } };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  const patchPath = join(profileDir, "cordis.patch.yml");
  if (!existsSync(patchPath)) writeFileSync(patchPath, PROFILE_PATCH_TEMPLATE);
  const workspacePath = join(profileDir, "pnpm-workspace.yaml");
  if (!existsSync(workspacePath)) writeFileSync(workspacePath, PROFILE_PNPM_WORKSPACE);
  mkdirSync(join(profileDir, "node_modules"), { recursive: true });
  ensureSymlink(join(profileDir, "node_modules", pkgName), pluginDir);
  console.log(`registered ${pkgName} in the ${profile} profile without pnpm (manifest + node_modules link)`);
}

/** Whether the `pnpm` CLI is usable on PATH (cross-platform). */
function pnpmAvailable() {
  const r = spawnSync("pnpm", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
  return r.error === void 0 && r.status === 0;
}

/**
 * Reject a global root whose own packages are internally incompatible with
 * this bundle — the exact failure seen in the wild: the root's
 * `@deepseek-ai/dsh-host-apiproxy` calls `z.looseObject`, but the `zod` it
 * resolves from that root does not export it, so the very first boot that
 * imports the connection row dies with `z$1.looseObject is not a function`.
 * The probe only runs when the root's own apiproxy actually references
 * `looseObject`, so it cannot false-positive on deployments that dropped it.
 */
async function verifyRootConsistency(root) {
  const apiproxyEntry = join(root, "@deepseek-ai", "dsh-host-apiproxy", "lib", "index.js");
  if (!existsSync(apiproxyEntry) || !readFileSync(apiproxyEntry, "utf8").includes("looseObject")) return;
  let zodPath;
  try {
    zodPath = createRequire(join(root, "@deepseek-ai", "dsh-host-apiproxy", "package.json")).resolve("zod");
  } catch {
    return; // zod unresolvable from the root — the boot will surface the real error
  }
  let z;
  try {
    const mod = await import(pathToFileURL(zodPath).href);
    z = mod.z ?? mod.default?.z ?? mod.default;
  } catch {
    return; // unreadable zod build — let the boot surface the real error
  }
  if (typeof z?.looseObject !== "function") {
    throw new Error(
      [
        `incompatible global install at ${root}`,
        `  @deepseek-ai/dsh-host-apiproxy calls z.looseObject, but the zod it resolves`,
        `  from that root (${zodPath}) does not export it (typeof z.looseObject: ${typeof z?.looseObject}).`,
        `  This bundle must resolve its imports against the SAME dsh deployment that runs the profile;`,
        `  a root that merely contains @deepseek-ai packages (e.g. as another tool's transitive`,
        `  dependency) is not usable. Set DSH_GLOBAL_NODE_MODULES to the correct global`,
        `  node_modules and re-run.`,
      ].join("\n")
    );
  }
}

/**
 * Locate the global node_modules to sync from and link against, in priority
 * order: explicit override, the deployment `dsh` on PATH resolves to, the
 * deployment this installer's own node belongs to, then standard layouts.
 */
async function locateGlobalRoot() {
  const seen = new Set();
  const consider = (root) => {
    if (root === void 0 || root === null || root === "") return void 0;
    const key = resolve(root);
    if (seen.has(key)) return void 0;
    seen.add(key);
    if (!hasShipped(key)) return void 0;
    return key;
  };

  const ordered = [];
  if (process.env.DSH_GLOBAL_NODE_MODULES) ordered.push({ root: process.env.DSH_GLOBAL_NODE_MODULES, label: "DSH_GLOBAL_NODE_MODULES" });
  const dshBin = findDshOnPath();
  if (dshBin !== void 0) {
    for (const root of rootsFromBinary(dshBin)) ordered.push({ root, label: `dsh on PATH (${dshBin})` });
  }
  for (const root of rootsFromThisNode()) ordered.push({ root, label: `global root of node ${process.execPath}` });
  for (const layout of knownGlobalLayouts()) ordered.push({ root: layout, label: "standard global layout" });

  const looked = [];
  for (const { root, label } of ordered) {
    if (root === void 0) continue;
    looked.push(root);
    const chosen = consider(root);
    if (chosen !== void 0) {
      console.log(`found global install: ${chosen}  (${label})`);
      await verifyRootConsistency(chosen);
      return chosen;
    }
  }
  throw new Error(
    [
      "cannot locate the global dsh install (shipped client not found).",
      "  searched:",
      ...(looked.length > 0 ? looked.map((root) => `    ${root}`) : ["    (no candidates)"]),
      "  hint: set DSH_GLOBAL_NODE_MODULES to the global node_modules that",
      "        contains @deepseek-ai/dsh-client-connection and re-run",
    ].join("\n")
  );
}

/** Link plugin/node_modules to the global install, replacing a wrong or dangling link. */
function ensurePluginLink(globalRoot) {
  const link = join(pluginDir, "node_modules");
  let before;
  try {
    before = readlinkSync(link);
  } catch {
    before = void 0;
  }
  ensureSymlink(link, globalRoot);
  if (readlinkSync(link) !== before) console.log(`linked ${link} -> ${globalRoot}`);
}

// --- locate the deployment ------------------------------------------------

const globalRoot = await locateGlobalRoot();

// --- make the plugin's own imports resolve (local link: development) ------

ensurePluginLink(globalRoot);

// --- sync the restamped client bundle from the CURRENT global install -----

const version = JSON.parse(readFileSync(join(dirname(join(globalRoot, shippedRel)), "..", "package.json"), "utf8")).version;
let content = readFileSync(join(globalRoot, shippedRel), "utf8");
content = content.replaceAll('id: "@deepseek-ai/dsh-client-connection"', 'id: "dsh-arbitrary-host"');
writeFileSync(join(pluginDir, "lib", "client.js"), content);
writeFileSync(join(pluginDir, ".synced-from-version"), `${version}\n`);

// --- register via the official mechanism; pure-Node fallback without pnpm --

const run = (args) => {
  const r = spawnSync("dsh", args, { stdio: "inherit", shell: process.platform === "win32" });
  if (r.error) {
    console.error(`error: cannot run dsh: ${r.error.message}`);
    process.exit(1);
  }
  if (r.status !== 0) process.exit(r.status ?? 1);
};
if (pnpmAvailable()) {
  run(["plugin", "--profile", profile, "add", pluginDir]);
} else {
  console.log("pnpm not found on PATH — registering via the pure-Node fallback");
  console.log("(official `dsh plugin` still preferred when pnpm is available; a later");
  console.log(" `dsh plugin` run reconciles the pnpm lockfile from the manifest)");
  registerWithoutPnpm(profile, pluginDir);
}

console.log(`installed: dsh-arbitrary-host bundle is a layer of the ${profile} profile`);
console.log("           its connection row replaces the shipped connection row");
console.log(`           connection client bundle synced from @deepseek-ai/dsh-client-connection v${version}`);
console.log("           plugin/node_modules -> " + globalRoot);
console.log("verify:   dsh web --dump-config | grep arbitrary-host");
