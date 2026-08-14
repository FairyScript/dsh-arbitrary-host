import z from "@deepseek-ai/schemastery";
import { WebServer } from "@deepseek-ai/dsh-host-webserver";
/**
* The shipped browser HTTP carrier subclassed with a relaxed bind-host
* schema.
*
* The shipped `@deepseek-ai/dsh-host-webserver` validates `host` against the
* literals `127.0.0.1` / `0.0.0.0` only. This subclass keeps everything else
* (route registries, upgrades, fallback seat, index taps, listen lifecycle)
* inherited from the CURRENT shipped package — so upstream fixes keep flowing
* in on update — and only widens the schema to any host string, letting the
* caller's `--host` reach `node:http` `server.listen` verbatim.
* @module dsh-arbitrary-host/webserver
*/
class ArbitraryHostWebServer extends WebServer {
	static Config = z.object({
		host: z.string().required(),
		port: z.natural().max(65535).required()
	});
}
export { ArbitraryHostWebServer, ArbitraryHostWebServer as default };
