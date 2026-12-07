import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

// A minimal fault proxy for end-to-end tests, following the header protocol
// the real proxy implements: it reads X-Lab-Fault, strips it, and injects
// the fault around forwarding the request to the API.

const faultKinds = new Set([
  "none",
  "drop_response_after_commit",
  "delay_response_after_commit",
  "temporary_unavailable",
  "reset_before_forward",
]);

// Hop-by-hop headers and the fault headers never reach the upstream.
const strippedRequestHeaders = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "x-lab-fault",
  "x-lab-fault-delay-ms",
]);
const strippedResponseHeaders = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
]);

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function invalidFault(res: ServerResponse, message: string) {
  sendJson(res, 400, { error: { code: "INVALID_FAULT", message } });
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

export class FaultProxy {
  // Set once the API is listening: the API needs the proxy URL first.
  upstreamUrl = "";
  private readonly server = createServer((req, res) => {
    this.handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 502, { error: { code: "BAD_GATEWAY", message: "" } });
      }
      console.error("Fault proxy error:", error);
    });
  });

  static async start(): Promise<FaultProxy> {
    const proxy = new FaultProxy();
    await new Promise<void>((resolve) =>
      proxy.server.listen(0, "127.0.0.1", resolve),
    );
    return proxy;
  }

  get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return "http://127.0.0.1:" + port;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      this.server.close((error) => (error ? reject(error) : resolve())),
    );
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    if (req.url === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    const fault = req.headers["x-lab-fault"] ?? "none";
    if (typeof fault !== "string" || !faultKinds.has(fault)) {
      invalidFault(res, "Unknown X-Lab-Fault value.");
      return;
    }
    let delayMs = 0;
    if (fault === "delay_response_after_commit") {
      delayMs = Number(req.headers["x-lab-fault-delay-ms"]);
      if (!Number.isInteger(delayMs) || delayMs < 1 || delayMs > 10_000) {
        invalidFault(res, "X-Lab-Fault-Delay-Ms must be 1-10000.");
        return;
      }
    }

    if (fault === "temporary_unavailable") {
      res.setHeader("Retry-After", "1");
      sendJson(res, 503, {
        error: {
          code: "TEMPORARILY_UNAVAILABLE",
          message: "Injected by fault proxy.",
        },
      });
      return;
    }
    if (fault === "reset_before_forward") {
      req.socket.resetAndDestroy();
      return;
    }

    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (strippedRequestHeaders.has(name) || value === undefined) continue;
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
    const body = await readBody(req);
    const upstream = await fetch(new URL(req.url ?? "/", this.upstreamUrl), {
      method: req.method,
      headers,
      body: body.length > 0 ? body : undefined,
    });
    // The complete response has arrived, so the API has committed.
    const responseBody = Buffer.from(await upstream.arrayBuffer());

    if (fault === "drop_response_after_commit") {
      req.socket.resetAndDestroy();
      return;
    }
    if (fault === "delay_response_after_commit") {
      const clientGone = new AbortController();
      res.once("close", () => clientGone.abort());
      try {
        await delay(delayMs, undefined, { signal: clientGone.signal });
      } catch {
        return;
      }
    }

    const responseHeaders: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
      if (!strippedResponseHeaders.has(name)) responseHeaders[name] = value;
    });
    res.writeHead(upstream.status, responseHeaders);
    res.end(responseBody);
  }
}
