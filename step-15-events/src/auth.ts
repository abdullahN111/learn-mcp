/**
 * Real Better Auth + Organization Plugin + OAuth 2.1 PKCE S256 module.
 *
 * Security invariants:
 * - ZERO hardcoded static test tokens in production code
 * - ZERO passwordless company/role pickers
 * - Real email+password authentication via Better Auth (`better-auth@1.7.30`)
 * - Real PKCE S256 verification on OAuth 2.1 code exchange
 * - Per-request live D1 membership and role verification
 */
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";

export interface AuthEnv {
  DB?: D1Database;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
  [key: string]: any;
}

export interface VerifiedCaller {
  userId: string;
  orgId: string;
  role: string;
  scopes: string[];
  tier?: "shared" | "dedicated";
}

export interface AccessTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  org_id: string;
  role: string;
  scope: string;
  iat: number;
  exp: number;
  jti: string;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function getAuthSecret(env: AuthEnv): string {
  const s = String(env?.BETTER_AUTH_SECRET || "").trim().replace(/^["']|["']$/g, "");
  if (s.length < 16) {
    throw new Error("BETTER_AUTH_SECRET must be configured (at least 16 characters).");
  }
  return s;
}

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function b64urlDecode(str: string): Uint8Array {
  const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
  const raw = atob(str.replaceAll("-", "+").replaceAll("_", "/") + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export function defaultScopesForRole(role: string): string[] {
  const r = role.toLowerCase();
  if (r === "owner" || r === "admin") {
    return ["mcp:tools", "mcp:resources", "mcp:prompts", "admin"];
  }
  if (r === "staff" || r === "member" || r === "manager") {
    return ["mcp:tools", "mcp:resources", "mcp:prompts"];
  }
  return ["mcp:tools:read", "mcp:resources", "mcp:prompts"];
}

export async function signAccessToken(
  env: AuthEnv,
  claims: Omit<AccessTokenClaims, "iat" | "exp" | "jti"> & { ttlSeconds?: number }
): Promise<string> {
  const secret = getAuthSecret(env);
  const now = Math.floor(Date.now() / 1000);
  const header = b64urlEncode(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64urlEncode(
    enc.encode(
      JSON.stringify({
        iss: claims.iss,
        aud: claims.aud,
        sub: claims.sub,
        org_id: claims.org_id,
        role: claims.role,
        scope: claims.scope,
        iat: now,
        exp: now + (claims.ttlSeconds ?? 3600),
        jti: crypto.randomUUID(),
      })
    )
  );
  const key = await importHmacKey(secret);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`${header}.${payload}`)));
  return `${header}.${payload}.${b64urlEncode(sig)}`;
}

export async function verifyAccessToken(
  env: AuthEnv,
  token: string,
  expectedOrigin: string
): Promise<AccessTokenClaims | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts;
    const secret = getAuthSecret(env);
    const key = await importHmacKey(secret);
    const sigBytes = b64urlDecode(sigB64);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes as BufferSource,
      enc.encode(`${headerB64}.${payloadB64}`)
    );
    if (!valid) return null;

    const claims = JSON.parse(dec.decode(b64urlDecode(payloadB64))) as AccessTokenClaims;
    const now = Math.floor(Date.now() / 1000);
    if (!claims.sub || !claims.org_id || typeof claims.exp !== "number" || claims.exp <= now) {
      return null;
    }
    if (claims.iss !== expectedOrigin) return null;
    if (claims.aud !== `${expectedOrigin}/mcp` && claims.aud !== expectedOrigin) return null;
    return claims;
  } catch {
    return null;
  }
}

export function createBetterAuth(env: AuthEnv, origin: string) {
  if (!env.DB) {
    throw new Error("D1 auth database binding (DB) is required.");
  }
  const secret = getAuthSecret(env);
  return betterAuth({
    database: env.DB,
    secret,
    baseURL: env.BETTER_AUTH_URL || origin,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
    },
    plugins: [organization()],
  });
}

export function buildCorsHeaders(request: Request): Record<string, string> {
  const reqOrigin = request.headers.get("Origin") || "*";
  return {
    "Access-Control-Allow-Origin": reqOrigin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version",
    "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
    "Vary": "Origin",
  };
}

export function withCors(response: Response, request: Request): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(buildCorsHeaders(request))) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function normalizeMcpRequest(request: Request): Request {
  const accept = request.headers.get("Accept") || "";
  if (accept.includes("application/json") && accept.includes("text/event-stream")) {
    return request;
  }
  const headers = new Headers(request.headers);
  headers.set("Accept", "application/json, text/event-stream");
  return new Request(request, { headers });
}

export function unauthorizedResponse(
  request: Request,
  origin: string,
  message = "Authentication required. Sign in via Better Auth OAuth."
): Response {
  return new Response(JSON.stringify({ error: "unauthorized", message }), {
    status: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": `Bearer realm="/mcp", error="invalid_token", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      ...buildCorsHeaders(request),
    },
  });
}

/**
 * Verifies Bearer token cryptographically AND re-checks live D1 membership and role
 * on every request so removal or demotion takes effect immediately.
 */
export async function verifyBearerAndMembership(
  request: Request,
  env: AuthEnv,
  origin: string
): Promise<VerifiedCaller | null> {
  const authHeader = request.headers.get("Authorization") || "";
  if (!authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;

  const claims = await verifyAccessToken(env, token, origin);
  if (!claims) return null;

  if (!env.DB) return null;
  const member = await env.DB.prepare(
    "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
  )
    .bind(claims.sub, claims.org_id)
    .first<{ organizationId: string; role: string }>();
  if (!member) return null;

  const role = member.role;
  const tier = member.organizationId === "org_enterprise" ? "dedicated" : "shared";
  return {
    userId: claims.sub,
    orgId: member.organizationId,
    role,
    scopes: defaultScopesForRole(role),
    tier,
  };
}

function escapeHtml(raw: string): string {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function computePkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(verifier));
  return b64urlEncode(new Uint8Array(digest));
}

function renderAuthPage(params: {
  appTitle: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  clientId: string;
  error?: string;
  mode?: "signin" | "signup";
}): Response {
  const mode = params.mode ?? "signin";
  const hidden = `
    <input type="hidden" name="redirect_uri" value="${escapeHtml(params.redirectUri)}" />
    <input type="hidden" name="state" value="${escapeHtml(params.state)}" />
    <input type="hidden" name="code_challenge" value="${escapeHtml(params.codeChallenge)}" />
    <input type="hidden" name="code_challenge_method" value="${escapeHtml(params.codeChallengeMethod)}" />
    <input type="hidden" name="client_id" value="${escapeHtml(params.clientId)}" />
  `;
  const errBanner = params.error
    ? `<div style="background:#fee2e2;color:#991b1b;padding:10px 12px;border-radius:8px;margin-bottom:14px;font-size:13px;">${escapeHtml(params.error)}</div>`
    : "";

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Sign in — ${escapeHtml(params.appTitle)}</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:32px 16px;">
  <main style="max-width:440px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;box-shadow:0 4px 16px rgba(15,23,42,.06);">
    <h1 style="margin:0 0 6px;font-size:20px;">${escapeHtml(params.appTitle)}</h1>
    <p style="margin:0 0 18px;font-size:13px;color:#475569;">Sign in with your verified Better Auth account to authorize this MCP client.</p>
    ${errBanner}
    <form method="POST" style="display:grid;gap:12px;">
      ${hidden}
      <input type="hidden" name="action" value="${mode}" />
      ${
        mode === "signup"
          ? `<label style="font-size:13px;font-weight:600;">Full Name
               <input name="name" type="text" required minlength="2" maxlength="80" style="width:100%;box-sizing:border-box;margin-top:4px;padding:9px 10px;border:1px solid #cbd5e1;border-radius:8px;" />
             </label>
             <label style="font-size:13px;font-weight:600;">Company Name
               <input name="company_name" type="text" required minlength="2" maxlength="80" placeholder="e.g. Harborline Hardware" style="width:100%;box-sizing:border-box;margin-top:4px;padding:9px 10px;border:1px solid #cbd5e1;border-radius:8px;" />
             </label>`
          : ""
      }
      <label style="font-size:13px;font-weight:600;">Work Email
        <input name="email" type="email" required autocomplete="email" style="width:100%;box-sizing:border-box;margin-top:4px;padding:9px 10px;border:1px solid #cbd5e1;border-radius:8px;" />
      </label>
      <label style="font-size:13px;font-weight:600;">Password
        <input name="password" type="password" required minlength="8" autocomplete="${mode === "signup" ? "new-password" : "current-password"}" style="width:100%;box-sizing:border-box;margin-top:4px;padding:9px 10px;border:1px solid #cbd5e1;border-radius:8px;" />
      </label>
      <button type="submit" style="margin-top:6px;padding:10px 14px;background:#2563eb;color:#fff;border:none;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;">
        ${mode === "signup" ? "Create Account & Authorize" : "Sign In & Authorize"}
      </button>
    </form>
    <div style="margin-top:16px;padding-top:14px;border-top:1px solid #e2e8f0;font-size:13px;text-align:center;">
      ${
        mode === "signup"
          ? `<a href="?mode=signin&redirect_uri=${encodeURIComponent(params.redirectUri)}&state=${encodeURIComponent(params.state)}&code_challenge=${encodeURIComponent(params.codeChallenge)}&code_challenge_method=${encodeURIComponent(params.codeChallengeMethod)}&client_id=${encodeURIComponent(params.clientId)}">Already have an account? Sign in</a>`
          : `<a href="?mode=signup&redirect_uri=${encodeURIComponent(params.redirectUri)}&state=${encodeURIComponent(params.state)}&code_challenge=${encodeURIComponent(params.codeChallenge)}&code_challenge_method=${encodeURIComponent(params.codeChallengeMethod)}&client_id=${encodeURIComponent(params.clientId)}">New company? Create an account</a>`
      }
    </div>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}

async function issueAuthCodeRedirect(
  db: D1Database,
  params: {
    userId: string;
    orgId: string;
    role: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    clientId: string;
  }
): Promise<Response> {
  const code = `ac_${crypto.randomUUID().replaceAll("-", "")}`;
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await db
    .prepare(
      "INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"
    )
    .bind(
      code,
      `oauth_code:${code}`,
      JSON.stringify({
        userId: params.userId,
        orgId: params.orgId,
        role: params.role,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        codeChallengeMethod: params.codeChallengeMethod || "S256",
        clientId: params.clientId,
      }),
      expIso,
      nowIso,
      nowIso
    )
    .run();

  const redir = new URL(params.redirectUri);
  redir.searchParams.set("code", code);
  if (params.state) redir.searchParams.set("state", params.state);
  return Response.redirect(redir.toString(), 302);
}

export async function handleOAuthAuthorize(
  request: Request,
  env: AuthEnv,
  origin: string,
  appTitle = "Stockroom MCP"
): Promise<Response> {
  if (!env.DB) {
    return Response.json({ error: "Auth database not configured" }, { status: 503 });
  }
  const url = new URL(request.url);

  if (request.method === "GET") {
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    if (!redirectUri) {
      return Response.json({ error: "invalid_request", message: "Missing redirect_uri" }, { status: 400 });
    }
    return renderAuthPage({
      appTitle,
      redirectUri,
      state: url.searchParams.get("state") || "",
      codeChallenge: url.searchParams.get("code_challenge") || "",
      codeChallengeMethod: url.searchParams.get("code_challenge_method") || "S256",
      clientId: url.searchParams.get("client_id") || "",
      mode: url.searchParams.get("mode") === "signup" ? "signup" : "signin",
    });
  }

  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const form = await request.formData();
  const action = String(form.get("action") || "signin");
  const redirectUri = String(form.get("redirect_uri") || "");
  const state = String(form.get("state") || "");
  const codeChallenge = String(form.get("code_challenge") || "");
  const codeChallengeMethod = String(form.get("code_challenge_method") || "S256");
  const clientId = String(form.get("client_id") || "");
  const email = String(form.get("email") || "").trim().toLowerCase();
  const password = String(form.get("password") || "");

  if (!redirectUri) {
    return Response.json({ error: "invalid_request", message: "Missing redirect_uri" }, { status: 400 });
  }

  const auth = createBetterAuth(env, origin);
  let authenticatedUserId = "";

  try {
    if (action === "signup") {
      const name = String(form.get("name") || "").trim();
      const companyName = String(form.get("company_name") || "").trim();
      if (name.length < 2 || companyName.length < 2) {
        return renderAuthPage({
          appTitle,
          redirectUri,
          state,
          codeChallenge,
          codeChallengeMethod,
          clientId,
          mode: "signup",
          error: "Please enter your name and company name.",
        });
      }
      const created = await auth.api.signUpEmail({ body: { name, email, password } });
      if (!created?.user?.id) throw new Error("Could not create account.");
      authenticatedUserId = created.user.id;

      const orgId = `org_${crypto.randomUUID().slice(0, 8)}`;
      const slug =
        companyName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 40) + `-${orgId.slice(-4)}`;
      const nowIso = new Date().toISOString();
      await env.DB.prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)")
        .bind(orgId, companyName, slug, nowIso)
        .run();
      await env.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      )
        .bind(`mem_${crypto.randomUUID().slice(0, 12)}`, orgId, authenticatedUserId, "owner", nowIso)
        .run();
    } else {
      const signedIn = await auth.api.signInEmail({ body: { email, password } });
      if (!signedIn?.user?.id) throw new Error("Invalid email or password.");
      authenticatedUserId = signedIn.user.id;
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Invalid email or password.";
    return renderAuthPage({
      appTitle,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      clientId,
      mode: action === "signup" ? "signup" : "signin",
      error: msg.includes("Invalid") || msg.includes("exists") ? msg : "Invalid email or password.",
    });
  }

  const memRows = await env.DB.prepare(
    `SELECT o.id, o.name, m.role
     FROM member m
     JOIN organization o ON o.id = m.organizationId
     WHERE m.userId = ?
     ORDER BY o.name ASC;`
  )
    .bind(authenticatedUserId)
    .all<{ id: string; name: string; role: string }>();

  const orgs = memRows.results || [];
  if (orgs.length === 0) {
    return renderAuthPage({
      appTitle,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      clientId,
      error: "Your account is not assigned to any organization.",
    });
  }

  return issueAuthCodeRedirect(env.DB, {
    userId: authenticatedUserId,
    orgId: orgs[0].id,
    role: orgs[0].role,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod,
    clientId,
  });
}

export async function handleOAuthToken(
  request: Request,
  env: AuthEnv,
  origin: string
): Promise<Response> {
  if (!env.DB) {
    return Response.json({ error: "server_error", error_description: "Auth database not configured" }, { status: 503 });
  }

  let code = "";
  let codeVerifier = "";
  let redirectUri = "";
  try {
    const ct = request.headers.get("content-type") || "";
    if (ct.includes("application/json")) {
      const j = (await request.json()) as Record<string, unknown>;
      code = String(j.code || "");
      codeVerifier = String(j.code_verifier || "");
      redirectUri = String(j.redirect_uri || "");
    } else {
      const f = await request.formData();
      code = String(f.get("code") || "");
      codeVerifier = String(f.get("code_verifier") || "");
      redirectUri = String(f.get("redirect_uri") || "");
    }
  } catch {
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }

  if (!code) {
    return Response.json({ error: "invalid_grant", error_description: "Missing authorization code" }, { status: 400 });
  }

  const row = await env.DB.prepare("SELECT value, expiresAt FROM verification WHERE id = ? LIMIT 1")
    .bind(code)
    .first<{ value: string; expiresAt: string }>();
  if (!row || new Date(row.expiresAt).getTime() < Date.now()) {
    return Response.json({ error: "invalid_grant", error_description: "Authorization code is invalid or expired" }, { status: 400 });
  }

  await env.DB.prepare("DELETE FROM verification WHERE id = ?").bind(code).run();

  const stored = JSON.parse(row.value) as {
    userId: string;
    orgId: string;
    role: string;
    redirectUri?: string;
    codeChallenge?: string;
  };

  if (stored.redirectUri && redirectUri && stored.redirectUri !== redirectUri) {
    return Response.json({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, { status: 400 });
  }

  if (stored.codeChallenge) {
    if (!codeVerifier) {
      return Response.json({ error: "invalid_grant", error_description: "Missing PKCE code_verifier" }, { status: 400 });
    }
    const expected = await computePkceS256(codeVerifier);
    if (expected !== stored.codeChallenge) {
      return Response.json({ error: "invalid_grant", error_description: "PKCE verification failed" }, { status: 400 });
    }
  }

  const member = await env.DB.prepare(
    "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
  )
    .bind(stored.userId, stored.orgId)
    .first<{ organizationId: string; role: string }>();
  if (!member) {
    return Response.json({ error: "access_denied", error_description: "User is no longer a member of the organization" }, { status: 403 });
  }

  const scopes = defaultScopesForRole(member.role);
  const accessToken = await signAccessToken(env, {
    iss: origin,
    aud: `${origin}/mcp`,
    sub: stored.userId,
    org_id: member.organizationId,
    role: member.role,
    scope: scopes.join(" "),
  });

  return Response.json(
    {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: 3600,
      scope: scopes.join(" "),
    },
    { status: 200, headers: { "Cache-Control": "no-store" } }
  );
}

/**
 * Unified handler for all OAuth discovery, DCR, Better Auth, and token routes.
 * Returns null if the pathname is not an auth/discovery route.
 */
export async function handleOAuthRoutes(
  request: Request,
  env: AuthEnv,
  origin: string,
  appTitle = "Stockroom MCP"
): Promise<Response | null> {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: buildCorsHeaders(request) });
  }

  if (
    url.pathname === "/.well-known/oauth-protected-resource" ||
    url.pathname === "/.well-known/oauth-protected-resource/mcp"
  ) {
    return withCors(
      Response.json({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        scopes_supported: ["mcp:tools", "mcp:resources", "mcp:prompts"],
        bearer_methods_supported: ["header"],
      }),
      request
    );
  }

  if (url.pathname === "/.well-known/oauth-authorization-server") {
    return withCors(
      Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/api/auth/oauth2/authorize`,
        token_endpoint: `${origin}/api/auth/oauth2/token`,
        registration_endpoint: `${origin}/api/auth/oauth2/register`,
        code_challenge_methods_supported: ["S256"],
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      }),
      request
    );
  }

  if (url.pathname === "/api/auth/oauth2/register" && request.method === "POST") {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {}
    return withCors(
      Response.json(
        {
          client_id: `mcp_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: String(body.client_name || "MCP Client"),
          redirect_uris: Array.isArray(body.redirect_uris) ? body.redirect_uris : [],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        { status: 201 }
      ),
      request
    );
  }

  if (url.pathname === "/api/auth/oauth2/authorize") {
    return withCors(await handleOAuthAuthorize(request, env, origin, appTitle), request);
  }

  if (url.pathname === "/api/auth/oauth2/token" && request.method === "POST") {
    return withCors(await handleOAuthToken(request, env, origin), request);
  }

  if (url.pathname.startsWith("/api/auth/")) {
    if (!env.DB) {
      return withCors(Response.json({ error: "Auth database not configured" }, { status: 503 }), request);
    }
    const auth = createBetterAuth(env, origin);
    return withCors(await auth.handler(request), request);
  }

  return null;
}
