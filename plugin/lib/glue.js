import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import z from "@deepseek-ai/schemastery";
import { addHarnessSourceSection } from "@deepseek-ai/dsh-app-boot";
import { internals as webAppInternals, resolveLanTrust as resolveShippedLanTrust } from "@deepseek-ai/dsh-web-app";
import * as FrontendStatic from "dsh-arbitrary-host/frontend-static";
/**
* Web-runtime glue — the shipped `@deepseek-ai/dsh-web-app` apply with two
* changes, everything else identical:
*
* 1. it mounts THIS bundle's gated frontend-static (secure-context gate)
*    instead of the shipped one;
* 2. `resolveLanTrust` additionally derives a concrete non-loopback IP-literal
*    bind host (a LAN address the caller chose with `--host`) as a trusted
*    fence authority, so the browser UI works at that address without an
*    extra `--trusted-host`. Hostname binds stay caller-declared (a name is
*    exactly what DNS rebinding can forge).
*
* Dist resolution, prompt sections, the DSH_WEB_URL shell variable, and the
* URL line come from the shipped package (`webAppInternals.resolveDistIndex`,
* `addHarnessSourceSection`) or are restated here verbatim.
* @module dsh-arbitrary-host/glue
*/
/** Stable Cordis plugin name. */
const name = "web-app";
/** Runtime service that releases Web rows after bind-dependent values resolve. */
const WEB_RUNTIME_SERVICE = "webRuntime";
/** Services required before the web runtime can mount. */
const inject = ["webServer"];
const Config = z.object({
	printUrl: z.boolean().default(true),
	surfaceContext: z.boolean().default(true),
	trustedHosts: z.array(String).default([])
});
/** Environment variable naming the canonical local URL of this Web GUI. */
const DSH_WEB_URL = "DSH_WEB_URL";
const LOOPBACK_HOST = "127.0.0.1";
/** The webserver schema's all-interfaces bind literal. */
const ALL_INTERFACES_HOST = "0.0.0.0";
/**
* The dsh installation root, anchored on the SHIPPED dsh-web-app package (this
* bundle rides in the profile, whose node_modules walk resolves the shipped
* copy through the maintained flat fallback). Up three directories from
* `@deepseek-ai/dsh-web-app/package.json` lands on the installation root.
*/
const SOURCE_ROOT = fileURLToPath(new URL("../../../", pathToFileURL(requireResolve("@deepseek-ai/dsh-web-app/package.json"))));
/** `createRequire` bound to this module (bare specifiers resolve from the profile walk). */
function requireResolve(specifier) {
	return createRequire(import.meta.url).resolve(specifier);
}
/** Whether a bind host is an IP literal (IPv4 dotted quad, or a bracketed IPv6 literal). */
function isIpLiteral(host) {
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true;
	return /^\[[0-9a-fA-F:]+\]$/.test(host);
}
/** Whether an IP-literal bind host names the local loopback authority. */
function isLoopbackLiteral(host) {
	if (host === "[::1]") return true;
	const parts = host.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
/**
* Resolve one LAN-trust snapshot from the active server bind — the shipped
* derivation plus a concrete non-loopback IP-literal bind host (a LAN address
* the caller chose with `--host`) as a trusted fence authority, so the browser
* UI works at that address without an extra `--trusted-host`. Hostname binds
* stay caller-declared (a name is exactly what DNS rebinding can forge).
* @param bindHost - the active webserver bind host.
* @param extra - explicit `--trusted-host` values, in argument order.
* @returns the LAN display addresses and invocation-derived fence authorities.
*/
function resolveLanTrust(bindHost, extra) {
	const base = resolveShippedLanTrust(bindHost, extra);
	const bindLiteral = bindHost !== ALL_INTERFACES_HOST && isIpLiteral(bindHost) && !isLoopbackLiteral(bindHost) ? [bindHost] : [];
	return { ...base, trustedHosts: [...base.trustedHosts, ...bindLiteral] };
}
/** Model-visible orientation and acceptance boundary for sessions created through `dsh web`. */
function webSurfacePrompt(webUrl) {
	return `You are interacting with the user through the DeepSeek Harness Web GUI at ${webUrl}. When the user refers to "this page", "this GUI", or "this app" without naming another target, they mean this GUI. The browser provides no implicit DOM, route, or screenshot context. The client-plugin HMR receiver is active, but client-plugin changes reload without a refresh only while \`pnpm run dev:web\` is also running from this same checkout to rebuild their bundles; verify that watcher before promising automatic updates. Every other change — the apps/web shell and plain packages — requires rebuilding the affected Web artifacts and verifying this existing URL after a page refresh. Starting another server does not update this GUI. The apps/web Vite entry builds the shell but is not a standalone application because only dsh web injects window.__DSH_BOOT__. Do not start a replacement server unless the user asks; if one is needed, use a managed background job and verify its exact URL.`;
}
/** Resolve the canonical loopback URL from the active Web server. */
function localWebUrl(ctx) {
	const port = ctx.get("webServer")?.port;
	if (port === void 0) throw new Error("web-app: webServer service missing while resolving Web runtime");
	return `http://${LOOPBACK_HOST}:${String(port)}`;
}
/**
* Mount the Web runtime: dist serving behind the secure-context gate, the
* surface prompt, the bash runtime variable, and the URL line.
* @param ctx - plugin context carrying the webServer service.
* @param config - validated {@link Config}.
*/
function apply(ctx, config) {
	const runtime = resolveLanTrust(ctx.webServer.host, config.trustedHosts);
	ctx.provide(WEB_RUNTIME_SERVICE, runtime);
	ctx.plugin(FrontendStatic, { distIndex: webAppInternals.resolveDistIndex() });
	if (config.surfaceContext) {
		ctx.inject(["systemPrompt"], (promptCtx) => {
			addHarnessSourceSection(promptCtx, SOURCE_ROOT);
			promptCtx.systemPrompt.section({
				name: "app:web-surface",
				order: -98,
				text: () => webSurfacePrompt(localWebUrl(promptCtx))
			});
		});
		ctx.inject(["shellEnv"], (runtimeCtx) => {
			runtimeCtx.shellEnv.register({
				name: "web-runtime",
				variables: { [DSH_WEB_URL]: { description: "Canonical local URL of the DeepSeek Harness Web GUI serving this session." } },
				resolve: () => ({ [DSH_WEB_URL]: localWebUrl(runtimeCtx) })
			});
		});
	}
	if (config.printUrl) {
		const printUrl = () => {
			const lanCandidate = runtime.lanAddresses[0];
			const port = ctx.webServer.port;
			console.log(`dsh web: ${localWebUrl(ctx)}${lanCandidate === void 0 ? "" : ` (LAN: http://${lanCandidate}:${String(port)})`}`);
		};
		const settled = ctx.get("loader")?.await();
		if (settled === void 0) printUrl();
		else settled.then(() => {
			if (ctx.get("webServer") !== void 0) printUrl();
		}, () => {});
	}
}
export { Config, WEB_RUNTIME_SERVICE, apply, inject, name, resolveLanTrust };
