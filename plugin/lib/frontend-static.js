import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import z from "@deepseek-ai/schemastery";
import { serveStatic } from "@deepseek-ai/dsh-host-frontend-static";
/**
* SPA dist server over the webserver fallback seat — the shipped
* `@deepseek-ai/dsh-host-frontend-static` behavior (its own `serveStatic`
* does the traversal-safe file serving and SPA fallback) plus a
* secure-context gate in front of the whole surface.
*
* The Web shell depends on `crypto.randomUUID`, which browsers expose only in
* secure contexts (HTTPS, or localhost). Over plain HTTP on a LAN IP or
* hostname the page is NOT a secure context, so the app would boot
* half-broken: list RPCs fail and flows like "add workspace" throw
* `crypto.randomUUID is not a function`. This fallback therefore refuses to
* serve the app on such an origin and shows a self-contained guidance page
* instead. An HTTPS reverse proxy keeps the browser in a secure context; it
* signals that through `X-Forwarded-Proto: https`, which passes the gate.
* @module dsh-arbitrary-host/frontend-static
*/
/** Stable Cordis plugin name. */
const name = "frontend-static";
/** Service required before the fallback seat can be claimed. */
const inject = ["webServer"];
const Config = z.object({ distIndex: z.string().required() });
/** Whether a URL hostname names the local loopback authority (localhost, [::1], or 127/8). */
function isLoopbackHostname(hostname) {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	const parts = hostname.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
/**
* Whether a request arrives from a browser origin that cannot be a secure
* context. See the module doc for the rationale.
* @param req - the node:http request being considered for index rendering.
* @returns true when the browser-side origin is insecure and the app would break.
*/
function insecureBrowserOrigin(req) {
	const host = req.headers["host"];
	if (typeof host !== "string") return false;
	let hostUrl;
	try {
		hostUrl = new URL(`http://${host}`);
	} catch {
		return false;
	}
	if (isLoopbackHostname(hostUrl.hostname)) return false;
	const forwarded = req.headers["x-forwarded-proto"];
	if (typeof forwarded === "string" && forwarded.split(",")[0].trim().toLowerCase() === "https") return false;
	return true;
}
/** Minimal HTML escaping for the reflected authority. */
function escapeHtml(value) {
	return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}
/** Render the insecure-context guidance page (self-contained; no external assets). */
function serveSecureContextPage(req, res) {
	const host = req.headers["host"];
	let authority = typeof host === "string" ? host : "unknown";
	let loopbackUrl = "http://127.0.0.1";
	try {
		const parsed = new URL(`http://${authority}`);
		loopbackUrl = `http://127.0.0.1${parsed.port === "" ? "" : `:${parsed.port}`}`;
	} catch {
		/* keep the defaults */
	}
	const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>需要安全上下文 · Secure context required</title>
<style>
	body { font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; background: #f6f7f9; color: #1f2328; margin: 0; padding: 48px 20px; }
	main { max-width: 680px; margin: 0 auto; background: #fff; border: 1px solid #e2e5e9; border-radius: 12px; padding: 28px 32px; }
	h1 { font-size: 20px; margin: 0 0 12px; }
	h2 { font-size: 15px; margin: 20px 0 8px; }
	p { line-height: 1.7; margin: 8px 0; }
	code { background: #eef1f4; border-radius: 4px; padding: 1px 6px; font-size: 90%; }
	ol { padding-left: 20px; line-height: 1.9; margin: 8px 0; }
	.en { color: #57606a; font-size: 13px; }
</style>
</head>
<body>
<main>
<h1>无法在此地址加载 DeepSeek Harness Web</h1>
<p class="en">This address is not a browser secure context, so the app cannot run here.</p>
<p>当前来源 <code>http://${escapeHtml(authority)}</code> 不是浏览器的安全上下文（secure context）。本应用依赖 <code>crypto.randomUUID</code> 等仅在安全上下文可用的 Web API；通过局域网 IP 或主机名的明文 HTTP 访问时这些 API 不存在，应用会带病运行（会话/工作区列表加载失败、<code>crypto.randomUUID is not a function</code> 等）。为避免这种状态，此处直接拒绝加载。</p>
<h2>请通过以下任一方式访问：</h2>
<ol>
<li>在本机使用回环地址 <code>${loopbackUrl}</code> —— localhost 在浏览器中被视为安全上下文；</li>
<li>为 dsh web 配置 HTTPS 反向代理，并确保转发时设置 <code>X-Forwarded-Proto: https</code>；</li>
<li>在浏览器中将该来源加入「不安全来源视为安全」列表（如 Chrome 的 <code>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>），自行承担风险。</li>
</ol>
</main>
</body>
</html>`;
	res.writeHead(403, { "content-type": "text/html; charset=utf-8" });
	res.end(html);
}
/**
* Claim the webserver fallback seat and serve the dist behind the
* secure-context gate.
* @param ctx - plugin context carrying the webServer service.
* @param config - validated {@link Config}.
*/
function apply(ctx, config) {
	const distIndex = config.distIndex;
	const distRoot = dirname(distIndex);
	const renderIndex = async () => ctx.webServer.applyIndexTaps(await readFile(distIndex, "utf8"));
	ctx.effect(() => ctx.webServer.registerFallback(async (req, res) => {
		if (req.method !== "GET" && req.method !== "HEAD") {
			res.writeHead(405);
			res.end();
			return;
		}
		if (insecureBrowserOrigin(req)) {
			serveSecureContextPage(req, res);
			return;
		}
		const rawPath = new URL(req.url ?? "/", "http://x").pathname;
		await serveStatic(decodeURIComponent(rawPath), res, distRoot, distIndex, renderIndex);
	}), "frontend-static: fallback seat");
}
export { Config, apply, inject, name, serveSecureContextPage };
