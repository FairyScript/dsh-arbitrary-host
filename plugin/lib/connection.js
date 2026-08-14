import z from "@deepseek-ai/schemastery";
import { toFetchHandler } from "@deepseek-ai/dsh-host-apiproxy";
import { Service } from "@deepseek-ai/cordis";
import { RpcId } from "@deepseek-ai/dsh-host-apiproxy/api";
import { randomUUID } from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import { API_PATH, HostConnectionService, HOST_EVENTS_PATH, MUX_EVENTS_PATH } from "@deepseek-ai/dsh-client-connection";
/**
* Replacement for the shipped `@deepseek-ai/dsh-client-connection` row.
*
* The transport is byte-for-byte the shipped design — the shared `/api`
* prefix with the browser-trust fence and `bridge`, the 
* `HostConnectionService` shared-channel dispatch (including the api-gateway
* interceptor slot), and the two WebSocket downlinks — reusing the shipped
* `HostConnectionService`, `API_PATH`, `MUX_EVENTS_PATH`, `HOST_EVENTS_PATH`
* and the shipped `toFetchHandler`. The ONLY change: the loopback-only
* privileged-method gate is driven by the row config
* (`privilegedMethods`, default `[]`), so a deployment that serves the GUI
* through a declared `--trusted-host` domain can also use the
* settings/credentials/agentPreset plane there. With `privilegedMethods: []`
* (the default) every method still passes the outer DNS-rebinding fence
* (`isTrustedApiRequest` with the deployment's `trustedHosts`), so only
* loopback or a caller-declared authority reaches them; nothing is exposed to
* un-declared hosts. The shipped default pins these methods to loopback
* because `trustedHosts` is explicitly not authentication — relaxing it is
* the deployment's deliberate choice, mirrored here.
* @module dsh-arbitrary-host-connection
*/
/** Default carrier cap for all HTTP RPC bodies (shipped value). */
const DEFAULT_MAX_REQUEST_BODY_BYTES = 160 * 1024 * 1024;
/** Headroom for RPC JSON fields around aggregate base64 image payloads. */
const REQUEST_ENVELOPE_HEADROOM_BYTES = 1024 * 1024;
/**
* Bridge one node:http request to the fetch-shaped handler (client close
* aborts; SSE bodies stream out chunk by chunk). Shipped verbatim.
*/
async function bridge(req, res, apiHandler, maxRequestBodyBytes = DEFAULT_MAX_REQUEST_BODY_BYTES) {
	const abort = new AbortController();
	res.on("close", () => {
		if (!res.writableEnded) abort.abort();
	});
	const declaredLength = req.headers["content-length"];
	if (declaredLength !== void 0 && Number(declaredLength) > maxRequestBodyBytes) {
		res.writeHead(413, { connection: "close" });
		res.end();
		req.destroy();
		return;
	}
	const chunks = [];
	let received = 0;
	for await (const chunk of req) {
		const buffer = chunk;
		received += buffer.byteLength;
		if (received > maxRequestBodyBytes) {
			res.writeHead(413, { connection: "close" });
			res.end();
			req.destroy();
			return;
		}
		chunks.push(buffer);
	}
	/* v8 ignore next 3 -- `??` arms: node:http always sets url/method on server
	requests; the fields are only optional on the client-side IncomingMessage type */
	const request = new Request(new URL(req.url ?? "/", "http://dsh.internal"), {
		method: req.method ?? "GET",
		headers: Object.fromEntries(Object.entries(req.headers).filter(([, v]) => typeof v === "string")),
		...chunks.length > 0 ? { body: Buffer.concat(chunks) } : {},
		signal: abort.signal
	});
	const response = await apiHandler.fetch(request);
	res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
	if (response.body === null) {
		res.end();
		return;
	}
	for await (const chunk of response.body) if (!res.write(chunk)) await new Promise((resolve) => {
		const done = () => {
			res.off("drain", done);
			res.off("close", done);
			resolve();
		};
		res.once("drain", done);
		res.once("close", done);
	});
	res.end();
}
/** Whether a URL hostname names the local loopback authority (shipped verbatim). */
function isLoopbackHostname(hostname) {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	const parts = hostname.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}
/** Shipped verbatim: normalize a Host-header authority, or undefined when unparsable. */
function parseAuthority(authority) {
	try {
		return new URL(`http://${authority}`);
	} catch {
		return;
	}
}
/** Shipped verbatim: canonical `host` or `host:port` form of an authority. */
function canonicalAuthority(entry, entryUrl) {
	const port = entryUrl.port !== "" ? entryUrl.port : new URL(`https://${entry}`).port;
	return port === "" ? entryUrl.hostname : `${entryUrl.hostname}:${port}`;
}
/** Shipped verbatim: whether a trustedHosts entry is a bare host[:port] authority. */
function assertTrustedAuthority(entry) {
	const entryUrl = parseAuthority(entry);
	if (entryUrl !== void 0 && canonicalAuthority(entry, entryUrl) === entry.toLowerCase()) return;
	throw new Error(`client-connection: trustedHosts entry ${JSON.stringify(entry)} is not a bare host[:port] authority`);
}
/** Shipped verbatim: whether a request authority matches a trustedHosts entry. */
function isTrustedAuthority(hostUrl, trustedHosts) {
	return trustedHosts.some((entry) => {
		const entryUrl = parseAuthority(entry);
		if (entryUrl === void 0) return false;
		return canonicalAuthority(entry, entryUrl) === entryUrl.hostname ? entryUrl.hostname === hostUrl.hostname : entryUrl.host === hostUrl.host;
	});
}
/** Shipped verbatim: read one header from a Headers object or a plain header map. */
function header(headers, name) {
	if (headers instanceof Headers) return headers.get(name) ?? void 0;
	const value = headers[name];
	return typeof value === "string" ? value : void 0;
}
/** Shipped verbatim: the browser-trust fence every /api request must pass. */
function isTrustedApiRequest(request, trustedHosts) {
	const host = header(request.headers, "host");
	if (host === void 0) return false;
	const hostUrl = parseAuthority(host);
	if (hostUrl === void 0) return false;
	if (!isLoopbackHostname(hostUrl.hostname) && !isTrustedAuthority(hostUrl, trustedHosts)) return false;
	if (header(request.headers, "sec-fetch-site") === "cross-site") return false;
	const origin = header(request.headers, "origin");
	if (origin === void 0) return true;
	try {
		return new URL(origin).host === hostUrl.host;
	} catch {
		return false;
	}
}
function assertImageBodyCapacity(ctx, maxRequestBodyBytes) {
	const attachments = ctx.get("attachments");
	if (attachments === void 0) return;
	const requiredImageBodyBytes = Math.ceil(attachments.imageLimits.maxMessageImageBytes * 4 / 3) + REQUEST_ENVELOPE_HEADROOM_BYTES;
	if (maxRequestBodyBytes < requiredImageBodyBytes) throw new Error(`client-connection maxRequestBodyBytes (${String(maxRequestBodyBytes)}) must be at least ${String(requiredImageBodyBytes)} for the configured aggregate image limit`);
}
/** Shipped verbatim: host-side WebSocket carrier for the two server-to-browser event streams. */
function serverRequest(frame) {
	return {
		type: "server-request",
		rpcId: frame.rpcId,
		method: frame.payload.type,
		payload: frame.payload
	};
}
function send(socket, frame) {
	return new Promise((resolve, reject) => {
		if (socket.readyState !== WebSocket.OPEN) {
			reject(new Error("websocket downlink closed before frame delivery"));
			return;
		}
		socket.send(JSON.stringify(serverRequest(frame)), (error) => {
			if (error) reject(error);
			else resolve();
		});
	});
}
function failureFrame(error) {
	return {
		rpcId: RpcId(randomUUID()),
		payload: {
			type: "stream/error",
			error: {
				code: "internal",
				message: String(error),
				details: {}
			}
		}
	};
}
/** Shipped verbatim: owns WebSocket negotiation and frame pumping for the two downlinks. */
var WebSocketDownlinks = class {
	api;
	server = new WebSocketServer({ noServer: true });
	pumps = /* @__PURE__ */ new Set();
	constructor(api) {
		this.api = api;
	}
	handleMux(req, socket, head) {
		this.upgrade(req, socket, head, (signal) => this.api.events.mux({
			rpcId: RpcId(randomUUID()),
			payload: {}
		}, signal));
	}
	handleHost(req, socket, head) {
		this.upgrade(req, socket, head, (signal) => this.api.events.host({
			rpcId: RpcId(randomUUID()),
			payload: {}
		}, signal));
	}
	async close() {
		for (const socket of this.server.clients) socket.terminate();
		await new Promise((resolve, reject) => {
			this.server.close((error) => {
				if (error === void 0) resolve();
				else reject(error);
			});
		});
		await Promise.all(this.pumps);
	}
	upgrade(req, socket, head, open) {
		this.server.handleUpgrade(req, socket, head, (websocket) => {
			const abort = new AbortController();
			websocket.once("close", () => {
				abort.abort();
			});
			websocket.once("error", () => {
				abort.abort();
			});
			websocket.once("message", () => {
				websocket.close(1008, "downlink only");
			});
			const pump = this.pump(websocket, open(abort.signal), abort);
			this.pumps.add(pump);
			pump.then(() => {
				this.pumps.delete(pump);
			});
		});
	}
	async pump(socket, frames, abort) {
		try {
			for await (const frame of frames) await send(socket, frame);
		} catch (error) {
			if (!abort.signal.aborted) try {
				await send(socket, failureFrame(error));
			} catch {}
		} finally {
			abort.abort();
			if (socket.readyState === WebSocket.OPEN) socket.close();
		}
	}
};
/** Shipped verbatim: reject an untrusted upgrade before protocol negotiation. */
function rejectWebSocketUpgrade(socket) {
	socket.end([
		"HTTP/1.1 403 Forbidden",
		"Connection: close",
		"Content-Type: text/plain; charset=utf-8",
		"Content-Length: 9",
		"",
		"forbidden"
	].join("\r\n"));
}
/** Stable Cordis plugin name (same identity as the shipped row). */
const name = "client-connection";
/** Services required before providing Connection; API Proxy is an optional `/api` fallback. */
const inject = ["webServer"];
const Config = z.object({
	trustedHosts: z.array(String).default([]),
	maxRequestBodyBytes: z.natural().min(1).default(DEFAULT_MAX_REQUEST_BODY_BYTES),
	/**
	* Methods that stay loopback-only even on a trusted-host deployment.
	* The shipped default pins settings/credentials/agentPreset/host/openPath
	* and llm.discoverModels to loopback because `trustedHosts` is a
	* DNS-rebinding fence, not authentication. Default `[]` here means a
	* declared `--trusted-host` authority (the deployment's own domain) may
	* also use them — the deployment's explicit choice.
	*/
	privilegedMethods: z.array(String).default([])
});
/**
* Mounts the API gateway under the browser transport prefix. Identical to the
* shipped apply except the privileged-method gate reads `config.privilegedMethods`
* instead of a hardcoded set; the outer fence (trustedHosts) still binds every
* request first.
*/
function apply(ctx, config) {
	const trustedHosts = config?.trustedHosts ?? [];
	const maxRequestBodyBytes = config?.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
	const privilegedMethods = new Set(config?.privilegedMethods ?? []);
	for (const entry of trustedHosts) assertTrustedAuthority(entry);
	if (ctx.get("apiProxy") !== void 0) assertImageBodyCapacity(ctx, maxRequestBodyBytes);
	const fetchHandler = new HostConnectionService(ctx, trustedHosts).createSharedFetchHandler(API_PATH, { async fetch(request) {
		const pathname = new URL(request.url).pathname;
		const method = pathname.startsWith(`/api/`) ? pathname.slice(5) : void 0;
		if (method !== void 0 && privilegedMethods.has(method) && !isTrustedApiRequest(request, [])) return new Response("forbidden", { status: 403 });
		if (request.method === "GET" && (pathname === MUX_EVENTS_PATH || pathname === HOST_EVENTS_PATH)) return new Response("upgrade required", {
			status: 426,
			headers: {
				connection: "Upgrade",
				upgrade: "websocket"
			}
		});
		const apiProxy = ctx.get("apiProxy");
		if (apiProxy === void 0) return new Response("not found", { status: 404 });
		return toFetchHandler(apiProxy).fetch(request);
	} });
	const route = {
		kind: "prefix",
		path: API_PATH,
		handler: async (req, res) => {
			if (!isTrustedApiRequest(req, trustedHosts)) {
				res.writeHead(403);
				res.end("forbidden");
				return;
			}
			await bridge(req, res, fetchHandler, maxRequestBodyBytes);
		}
	};
	ctx.effect(() => ctx.webServer.register(route), "client-connection: /api route");
	ctx.inject(["apiProxy"], (apiCtx) => {
		assertImageBodyCapacity(apiCtx, maxRequestBodyBytes);
		const downlinks = new WebSocketDownlinks(apiCtx.apiProxy);
		const registerDownlink = (path, handle) => {
			apiCtx.effect(() => apiCtx.webServer.registerUpgrade({
				path,
				handler: (req, socket, head) => {
					if (!isTrustedApiRequest(req, trustedHosts)) {
						rejectWebSocketUpgrade(socket);
						return;
					}
					return handle(req, socket, head);
				}
			}), `client-connection: ${path} WebSocket`);
		};
		apiCtx.effect(() => () => downlinks.close(), "client-connection: WebSocket downlinks");
		registerDownlink(MUX_EVENTS_PATH, (req, socket, head) => {
			downlinks.handleMux(req, socket, head);
		});
		registerDownlink(HOST_EVENTS_PATH, (req, socket, head) => {
			downlinks.handleHost(req, socket, head);
		});
	});
}
export { Config, apply, inject, name };
