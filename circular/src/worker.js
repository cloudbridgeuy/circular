import { DurableObject } from "cloudflare:workers";
import wasmModule from "../build/circular.wasm";
import { loadBlood } from "./blood.js";

const MAX_REQUEST_BYTES = 65536;

export class Circular extends DurableObject {
  blood = null;

  async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const body = await request.text();
    if (new TextEncoder().encode(body).length > MAX_REQUEST_BYTES) {
      return failure(null, "request is too large", 413);
    }
    try {
      const sql = this.ctx.storage.sql;
      this.blood ??= loadBlood(wasmModule, (statement, params) => sql.exec(statement, ...params).raw().toArray());
      const reply = this.ctx.storage.transactionSync(() => this.blood.handle(body));
      if (!reply) return new Response(null, { status: 202 });
      return new Response(reply, { headers: { "content-type": "application/json" } });
    } catch (error) {
      console.error("wasm trapped:", error.message);
      this.blood = null;
      return failure(requestId(body), "internal error: wasm trap");
    }
  }
}

function failure(id, message, status = 200) {
  return Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message } }, { status });
}

function requestId(body) {
  try {
    return JSON.parse(body).id ?? null;
  } catch {
    return null;
  }
}

export default {
  fetch(request, env) {
    if (new URL(request.url).pathname !== "/mcp") return new Response(null, { status: 404 });
    const origin = request.headers.get("origin");
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return new Response(null, { status: 403 });
    return env.CIRCULAR.get(env.CIRCULAR.idFromName("default")).fetch(request);
  },
};
