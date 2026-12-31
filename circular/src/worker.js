import { DurableObject } from "cloudflare:workers";
import wasmModule from "../build/circular.wasm";
import { loadBlood } from "./blood.js";

const MAX_REQUEST_BYTES = 65536;
const MAX_ATTACH_REQUEST_BYTES = 8 * 1024 * 1024;
const REFUSED = Symbol("refused");

export class Circular extends DurableObject {
  blood = null;

  async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const body = await request.text();
    const length = byteLength(body);
    if (length > MAX_ATTACH_REQUEST_BYTES) return tooLarge();
    const envelope = parseJson(body);
    const tool = envelope?.method === "tools/call" ? envelope.params?.name : undefined;
    if (length > MAX_REQUEST_BYTES && tool !== "attach_file") return tooLarge();
    const caller = decodeCaller(request.headers.get("X-Circular-Caller"));
    if (caller === null) return failure(envelope?.id ?? null, "internal error: the caller could not be read");
    try {
      if (tool === "attach_file") return await this.attach(envelope, caller);
      const reply = this.handle(envelope?.method === "tools/call" ? JSON.stringify(envelope) : body, caller);
      if (tool === "get_attachment") return await this.withContent(reply);
      if (tool === "delete_attachment") return await this.withoutContent(reply);
      return respond(reply);
    } catch (error) {
      console.error("request failed:", error.message);
      return failure(envelope?.id ?? null, "internal error: wasm trap");
    }
  }

  handle(body, caller) {
    let reply;
    try {
      return this.transact(blood => {
        reply = blood.handle(body, caller);
        if (refused(reply)) throw REFUSED;
        return reply;
      });
    } catch (error) {
      if (error !== REFUSED) throw error;
      return reply;
    }
  }

  transact(run) {
    try {
      const sql = this.ctx.storage.sql;
      this.blood ??= loadBlood(wasmModule, (statement, params) => sql.exec(statement, ...params).raw().toArray());
      return this.ctx.storage.transactionSync(() => run(this.blood));
    } catch (error) {
      if (error !== REFUSED) this.blood = null;
      throw error;
    }
  }

  async attach(envelope, caller) {
    const { content_base64: encoded, ...metadata } = envelope.params.arguments ?? {};
    const bytes = decodeBase64(encoded);
    if (!bytes) return refusal(envelope.id, "content_base64 must be standard base64 with padding");
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
    const params = { ...envelope.params, arguments: { ...metadata, size: bytes.length, sha256 } };
    const forwarded = JSON.stringify({ ...envelope, params });
    if (byteLength(forwarded) > MAX_REQUEST_BYTES) return tooLarge();
    const reply = this.handle(forwarded, caller);
    const record = accepted(reply);
    if (!record) return respond(reply);
    try {
      await this.env.ATTACHMENTS.put(record.key, bytes);
    } catch (error) {
      console.error("r2 put failed:", error.message);
      this.transact(blood => blood.discardUpload(JSON.stringify({ id: record.id })));
      return refusal(envelope.id, "the file content could not be stored");
    }
    return respond(reply);
  }

  async withContent(reply) {
    const record = accepted(reply);
    if (!record) return respond(reply);
    const message = JSON.parse(reply);
    try {
      const object = await this.env.ATTACHMENTS.get(record.key);
      if (!object) return refusal(message.id, `the content of attachment ${record.id} is missing`);
      message.result.structuredContent.content_base64 = encodeBase64(new Uint8Array(await object.arrayBuffer()));
    } catch (error) {
      console.error("r2 get failed:", error.message);
      return refusal(message.id, `the content of attachment ${record.id} could not be read`);
    }
    return Response.json(message);
  }

  async withoutContent(reply) {
    const record = accepted(reply);
    if (!record) return respond(reply);
    try {
      await this.env.ATTACHMENTS.delete(record.key);
    } catch (error) {
      console.error("r2 delete failed:", record.key, error.message);
      return refusal(JSON.parse(reply).id, `attachment ${record.id} was deleted but its content could not be removed`);
    }
    return respond(reply);
  }
}

function decodeCaller(header) {
  try {
    return decodeURIComponent(header ?? "");
  } catch {
    return null;
  }
}

function byteLength(text) {
  return new TextEncoder().encode(text).length;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function refused(reply) {
  const message = reply ? JSON.parse(reply) : undefined;
  return Boolean(message?.error || message?.result?.isError);
}

function accepted(reply) {
  const result = reply ? JSON.parse(reply).result : undefined;
  return result && !result.isError ? result.structuredContent : null;
}

function decodeBase64(text) {
  if (typeof text !== "string") return null;
  try {
    const binary = atob(text);
    if (btoa(binary) !== text) return null;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function encodeBase64(bytes) {
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 32768) chunks.push(String.fromCharCode(...bytes.subarray(i, i + 32768)));
  return btoa(chunks.join(""));
}

function respond(reply) {
  if (!reply) return new Response(null, { status: 202 });
  return new Response(reply, { headers: { "content-type": "application/json" } });
}

function refusal(id, message) {
  return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: message }], isError: true } });
}

function tooLarge() {
  return failure(null, "request is too large", 413);
}

function failure(id, message, status = 200) {
  return Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message } }, { status });
}

export { default } from "./adapter.js";
