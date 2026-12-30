const CALLER_HEADER = "X-Circular-Caller";

function decodePart(part) {
  if (!/^[A-Za-z0-9_-]+$/.test(part) || part.length % 4 === 1) throw new Error("invalid encoding");
  const binary = atob(part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - part.length % 4) % 4));
  if (btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") !== part) throw new Error("invalid encoding");
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function identify({ email, common_name: clientId }, ownerEmail) {
  const present = claim => claim !== undefined && claim !== "";
  if (present(email) === present(clientId)) return null;
  if (present(clientId)) {
    return typeof clientId === "string" && clientId.trim() ? { type: "token", client_id: clientId, owner: ownerEmail } : null;
  }
  return typeof email === "string" && email.trim().toLowerCase() === ownerEmail ? { type: "user", name: ownerEmail } : null;
}

async function verifyAccess(request, env) {
  try {
    const hostname = new URL(request.url).hostname;
    if (env.LOCAL_ACCESS_BYPASS === "1" && (hostname === "localhost" || hostname === "127.0.0.1")) return "";
    const team = env.ACCESS_TEAM_DOMAIN?.trim() ?? "";
    const audience = env.ACCESS_AUD?.trim() ?? "";
    const ownerEmail = env.OWNER_EMAIL?.trim().toLowerCase() ?? "";
    if (!team || !audience || !ownerEmail || team.length > 253) return null;
    const labels = team.split(".");
    if (!labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
    const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!assertion) return null;
    const parts = assertion.split(".");
    if (parts.length !== 3) return null;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const header = JSON.parse(decoder.decode(decodePart(parts[0])));
    const claims = JSON.parse(decoder.decode(decodePart(parts[1])));
    const signature = decodePart(parts[2]);
    if (!header || header.alg !== "RS256") return null;
    if (typeof header.kid !== "string" || !header.kid.trim()) return null;
    if (!claims || claims.iss !== `https://${team}`) return null;
    const identity = identify(claims, ownerEmail);
    if (!identity) return null;
    const audiences = typeof claims.aud === "string" ? [claims.aud] : claims.aud;
    if (!Array.isArray(audiences) || !audiences.every(value => typeof value === "string")) return null;
    if (!audiences.includes(audience)) return null;
    const now = Date.now() / 1000;
    if (!Number.isFinite(claims.exp) || claims.exp <= now) return null;
    if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now)) return null;
    const response = await fetch(`https://${team}/cdn-cgi/access/certs`, { redirect: "manual" });
    if (response.status !== 200) return null;
    const jwks = await response.json();
    if (!jwks || !Array.isArray(jwks.keys)) return null;
    const key = jwks.keys.find(key =>
      key &&
      key.kid === header.kid &&
      key.kty === "RSA" &&
      (key.use === undefined || key.use === "sig") &&
      (key.alg === undefined || key.alg === "RS256") &&
      (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes("verify")))
    );
    if (!key) return null;
    const publicKey = await crypto.subtle.importKey(
      "jwk", key, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
    );
    const verified = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", publicKey, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
    return verified ? encodeURIComponent(JSON.stringify(identity)) : null;
  } catch {
    return null;
  }
}

export default {
  async fetch(request, env) {
    const pathname = new URL(request.url).pathname;
    const isRead = request.method === "GET" || request.method === "HEAD";
    if (isRead && pathname !== "/mcp" && !pathname.startsWith("/mcp/") && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    const caller = await verifyAccess(request, env);
    if (caller === null) return new Response(null, { status: 403 });
    if (pathname !== "/mcp") return new Response(null, { status: 404 });
    const origin = request.headers.get("origin");
    if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return new Response(null, { status: 403 });
    const headers = new Headers(request.headers);
    headers.delete(CALLER_HEADER);
    if (caller) headers.set(CALLER_HEADER, caller);
    return env.CIRCULAR.get(env.CIRCULAR.idFromName("default")).fetch(new Request(request, { headers }));
  },
};
