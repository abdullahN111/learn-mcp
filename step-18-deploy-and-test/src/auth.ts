/**
 * Step 18 Better Auth Identity & Authorization (`src/auth.ts`)
 *
 * Uses Better Auth (`better-auth@1.7.30`) with `emailAndPassword` and the
 * `organization()` plugin backed by Cloudflare D1 (`learn-mcp-step-18-auth`).
 *
 * Security guarantees:
 * - ZERO hardcoded static test tokens in production code
 * - ZERO passwordless company/role pickers
 * - Real password authentication via Better Auth (`auth.api.signInEmail` / `signUpEmail`)
 * - Real PKCE S256 verification on OAuth 2.1 Authorization Code exchange
 * - Users may ONLY authorize organizations they genuinely belong to in D1 `member`
 */
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { defaultScopesForRole, signAccessToken } from "./security.js";

export interface AuthEnv {
  DB?: D1Database;
  BETTER_AUTH_SECRET?: string;
  BETTER_AUTH_URL?: string;
}

export function createBetterAuth(env: AuthEnv, origin: string) {
  if (!env.DB) {
    throw new Error("D1 auth database binding (DB) is required.");
  }
  const secret = (env.BETTER_AUTH_SECRET || "").trim().replace(/^["']|["']$/g, "");
  if (secret.length < 16) {
    throw new Error("BETTER_AUTH_SECRET must be configured (at least 16 characters).");
  }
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

function escapeHtml(raw: string): string {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function computePkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  let bin = "";
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function renderAuthPage(params: {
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
  <title>Sign in — Stockroom Sales Assistant (Step 18)</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;margin:0;padding:32px 16px;">
  <main style="max-width:440px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;box-shadow:0 4px 16px rgba(15,23,42,.06);">
    <h1 style="margin:0 0 6px;font-size:20px;">Stockroom Sales Assistant (Step 18)</h1>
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

function renderOrgChooserPage(params: {
  userEmail: string;
  orgs: Array<{ id: string; name: string; role: string }>;
  pendingToken: string;
}): Response {
  const options = params.orgs
    .map(
      (o, idx) => `
      <label style="display:block;padding:10px;border:1px solid #cbd5e1;border-radius:8px;margin-bottom:8px;cursor:pointer;">
        <input type="radio" name="org_id" value="${escapeHtml(o.id)}" ${idx === 0 ? "checked" : ""} />
        <strong>${escapeHtml(o.name)}</strong> <span style="color:#475569;font-size:12px;">(${escapeHtml(o.role)})</span>
      </label>`
    )
    .join("");
  const html = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Select Company — Stockroom Sales Assistant (Step 18)</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;padding:32px 16px;">
  <main style="max-width:440px;margin:0 auto;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px;">
    <h1 style="margin:0 0 6px;font-size:19px;">Choose Company Workspace</h1>
    <p style="margin:0 0 16px;font-size:13px;color:#475569;">Signed in as <strong>${escapeHtml(params.userEmail)}</strong>. Select one of your verified organizations:</p>
    <form method="POST">
      <input type="hidden" name="action" value="select_org" />
      <input type="hidden" name="pending_token" value="${escapeHtml(params.pendingToken)}" />
      ${options}
      <button type="submit" style="margin-top:8px;width:100%;padding:10px;background:#2563eb;color:#fff;border:none;border-radius:8px;font-weight:600;cursor:pointer;">Continue &amp; Authorize</button>
    </form>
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

/**
 * Handles GET and POST /api/auth/oauth2/authorize using real Better Auth password sign-in
 * and Better Auth organization membership lookups.
 */
export async function handleOAuthAuthorize(
  request: Request,
  env: AuthEnv,
  origin: string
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

  // Step B: Multi-org user choosing among THEIR OWN verified D1 organizations
  if (action === "select_org") {
    const pendingToken = String(form.get("pending_token") || "");
    const chosenOrgId = String(form.get("org_id") || "");
    const row = await env.DB.prepare("SELECT value, expiresAt FROM verification WHERE id = ? LIMIT 1")
      .bind(pendingToken)
      .first<{ value: string; expiresAt: string }>();
    if (!row || new Date(row.expiresAt).getTime() < Date.now()) {
      return new Response("Authorization session expired. Please restart sign-in from your MCP client.", { status: 400 });
    }
    await env.DB.prepare("DELETE FROM verification WHERE id = ?").bind(pendingToken).run();
    const pending = JSON.parse(row.value) as {
      userId: string;
      redirectUri: string;
      state: string;
      codeChallenge: string;
      codeChallengeMethod: string;
      clientId: string;
    };
    const membership = await env.DB.prepare(
      "SELECT organizationId, role FROM member WHERE userId = ? AND organizationId = ? LIMIT 1"
    )
      .bind(pending.userId, chosenOrgId)
      .first<{ organizationId: string; role: string }>();
    if (!membership) {
      return new Response("Forbidden: you are not a member of the selected organization.", { status: 403 });
    }
    return issueAuthCodeRedirect(env.DB, {
      userId: pending.userId,
      orgId: membership.organizationId,
      role: membership.role,
      redirectUri: pending.redirectUri,
      state: pending.state,
      codeChallenge: pending.codeChallenge,
      codeChallengeMethod: pending.codeChallengeMethod,
      clientId: pending.clientId,
    });
  }

  // Step A: Real Email + Password authentication (or Sign Up) via Better Auth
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
  let authenticatedEmail = email;

  try {
    if (action === "signup") {
      const name = String(form.get("name") || "").trim();
      const companyName = String(form.get("company_name") || "").trim();
      if (name.length < 2 || companyName.length < 2) {
        return renderAuthPage({
          redirectUri,
          state,
          codeChallenge,
          codeChallengeMethod,
          clientId,
          mode: "signup",
          error: "Please enter your name and company name.",
        });
      }
      const created = await auth.api.signUpEmail({
        body: { name, email, password },
      });
      if (!created?.user?.id) {
        throw new Error("Could not create account.");
      }
      authenticatedUserId = created.user.id;
      authenticatedEmail = created.user.email;

      // Create the user's own organization + owner membership in D1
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
      const signedIn = await auth.api.signInEmail({
        body: { email, password },
      });
      if (!signedIn?.user?.id) {
        throw new Error("Invalid email or password.");
      }
      authenticatedUserId = signedIn.user.id;
      authenticatedEmail = signedIn.user.email;
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Authentication failed.";
    return renderAuthPage({
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      clientId,
      mode: action === "signup" ? "signup" : "signin",
      error: msg.includes("Invalid") || msg.includes("exists") ? msg : "Invalid email or password.",
    });
  }

  // Look up ONLY organizations this authenticated user genuinely belongs to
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
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
      clientId,
      error: "Your account is not assigned to any organization. Contact your company administrator.",
    });
  }

  if (orgs.length === 1) {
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

  // Multiple verified memberships -> let the user pick among THEIR OWN companies only
  const pendingToken = `pend_${crypto.randomUUID().replaceAll("-", "")}`;
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO verification (id, identifier, value, expiresAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?)"
  )
    .bind(
      pendingToken,
      `oauth_pending:${pendingToken}`,
      JSON.stringify({
        userId: authenticatedUserId,
        redirectUri,
        state,
        codeChallenge,
        codeChallengeMethod,
        clientId,
      }),
      expIso,
      nowIso,
      nowIso
    )
    .run();

  return renderOrgChooserPage({ userEmail: authenticatedEmail, orgs, pendingToken });
}

/**
 * Handles POST /api/auth/oauth2/token with real single-use code consumption,
 * PKCE S256 verification, and live D1 membership verification.
 */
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

  // Consume single-use code immediately (prevents replay)
  await env.DB.prepare("DELETE FROM verification WHERE id = ?").bind(code).run();

  const stored = JSON.parse(row.value) as {
    userId: string;
    orgId: string;
    role: string;
    redirectUri?: string;
    codeChallenge?: string;
    codeChallengeMethod?: string;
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

  // Re-check live membership & role in D1 before minting token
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
    exp: Math.floor(Date.now() / 1000) + 3600,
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
