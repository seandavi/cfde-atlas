/**
 * Optional sign-in through Authentik (OIDC, id.cancerdatasci.org), #81.
 * Anonymous use stays open; signing in adds saved history. Ported from the
 * curriculum playground Worker (medschool-curriculum-atlas deploy/playground/src/oidc.js),
 * minus its group check.
 */
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTPayload } from "jose";

export const SESSION_COOKIE = "atlas_session";
export const LOGIN_COOKIE = "atlas_login";
const SESSION_TTL_S = 30 * 24 * 3600;
const LOGIN_TTL_S = 600;

export type User = { sub: string; name: string | null; email: string | null };

type AuthEnv = {
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
};

type Config = { issuer: string; clientId: string; clientSecret: string; sessionSecret: string };

export function configFrom(env: AuthEnv): Config | null {
  const { OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, SESSION_SECRET } = env;
  if (!OIDC_ISSUER || !OIDC_CLIENT_ID || !OIDC_CLIENT_SECRET || !SESSION_SECRET) return null;
  return { issuer: OIDC_ISSUER, clientId: OIDC_CLIENT_ID, clientSecret: OIDC_CLIENT_SECRET, sessionSecret: SESSION_SECRET };
}

type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; end_session_endpoint?: string };
const discoveryCache = new Map<string, Discovery>();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

async function discover(issuer: string): Promise<Discovery> {
  let doc = discoveryCache.get(issuer);
  if (!doc) {
    const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
    if (!res.ok) throw new Error(`discovery failed: ${res.status}`);
    doc = (await res.json()) as Discovery;
    if (doc.issuer !== issuer) throw new Error("discovery issuer mismatch");
    discoveryCache.set(issuer, doc);
  }
  return doc;
}

function jwks(uri: string) {
  let set = jwksCache.get(uri);
  if (!set) jwksCache.set(uri, (set = createRemoteJWKSet(new URL(uri))));
  return set;
}

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const randomToken = (n = 32) => b64url(crypto.getRandomValues(new Uint8Array(n)));
async function pkceChallenge(verifier: string) {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

/** Only same-site paths survive the round trip. */
export function safeNext(next: string | null): string {
  return next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
}

const key = (secret: string) => new TextEncoder().encode(secret);
async function sign(claims: JWTPayload, secret: string, ttlS: number) {
  return new SignJWT(claims).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime(`${ttlS}s`).sign(key(secret));
}
async function verify(token: string | undefined, secret: string): Promise<JWTPayload | null> {
  if (!token) return null;
  try {
    return (await jwtVerify(token, key(secret), { algorithms: ["HS256"] })).payload;
  } catch {
    return null;
  }
}

function cookie(name: string, value: string, maxAge: number) {
  return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

export function getCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(/;\s*/)) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return undefined;
}

/** The signed-in user, or null (anonymous, or sign-in not configured). */
export async function currentUser(request: Request, env: AuthEnv): Promise<User | null> {
  const cfg = configFrom(env);
  if (!cfg) return null;
  const p = await verify(getCookie(request, SESSION_COOKIE), cfg.sessionSecret);
  if (!p || p.typ !== "session" || typeof p.sub !== "string") return null;
  return { sub: p.sub, name: (p.name as string) ?? null, email: (p.email as string) ?? null };
}

const NO_STORE = { "cache-control": "no-store" };

/** Handles /auth/*; returns null for other paths. */
export async function handleAuth(request: Request, env: AuthEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/auth/")) return null;
  const cfg = configFrom(env);
  if (!cfg) return new Response("Sign-in is not configured", { status: 503 });
  const redirectUri = `${url.origin}/auth/callback`;

  if (url.pathname === "/auth/login") {
    const doc = await discover(cfg.issuer);
    const state = randomToken();
    const nonce = randomToken();
    const verifier = randomToken(48);
    const auth = new URL(doc.authorization_endpoint);
    auth.search = new URLSearchParams({
      response_type: "code",
      client_id: cfg.clientId,
      redirect_uri: redirectUri,
      scope: "openid profile email",
      state,
      nonce,
      code_challenge: await pkceChallenge(verifier),
      code_challenge_method: "S256"
    }).toString();
    const login = await sign({ typ: "login", state, nonce, verifier, next: safeNext(url.searchParams.get("next")) }, cfg.sessionSecret, LOGIN_TTL_S);
    return new Response(null, { status: 302, headers: { location: auth.toString(), "set-cookie": cookie(LOGIN_COOKIE, login, LOGIN_TTL_S), ...NO_STORE } });
  }

  if (url.pathname === "/auth/callback") {
    const st = await verify(getCookie(request, LOGIN_COOKIE), cfg.sessionSecret);
    if (!st || st.typ !== "login" || st.state !== url.searchParams.get("state"))
      return new Response("Sign-in expired or invalid; please try again.", { status: 400, headers: NO_STORE });
    const code = url.searchParams.get("code");
    if (!code) return new Response(`Sign-in failed: ${url.searchParams.get("error") ?? "no code"}`, { status: 400, headers: NO_STORE });
    const doc = await discover(cfg.issuer);
    const tokenRes = await fetch(doc.token_endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${btoa(`${cfg.clientId}:${cfg.clientSecret}`)}`
      },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: String(st.verifier) })
    });
    if (!tokenRes.ok) return new Response(`Token exchange failed (${tokenRes.status})`, { status: 502, headers: NO_STORE });
    const { id_token } = (await tokenRes.json()) as { id_token?: string };
    if (!id_token) return new Response("No ID token", { status: 502, headers: NO_STORE });
    let claims: JWTPayload;
    try {
      claims = (await jwtVerify(id_token, jwks(doc.jwks_uri), { issuer: cfg.issuer, audience: cfg.clientId })).payload;
    } catch (error) {
      return new Response(`Invalid ID token: ${(error as Error).message}`, { status: 400, headers: NO_STORE });
    }
    if (claims.nonce !== st.nonce) return new Response("Nonce mismatch", { status: 400, headers: NO_STORE });
    const user = {
      typ: "session",
      sub: claims.sub,
      name: (claims.name as string) ?? (claims.preferred_username as string) ?? null,
      email: (claims.email as string) ?? null
    };
    const headers = new Headers({ location: String(st.next ?? "/"), ...NO_STORE });
    headers.append("set-cookie", cookie(SESSION_COOKIE, await sign(user, cfg.sessionSecret, SESSION_TTL_S), SESSION_TTL_S));
    headers.append("set-cookie", cookie(LOGIN_COOKIE, "", 0));
    return new Response(null, { status: 302, headers });
  }

  if (url.pathname === "/auth/logout") {
    const headers = new Headers({ location: "/", ...NO_STORE });
    headers.append("set-cookie", cookie(SESSION_COOKIE, "", 0));
    return new Response(null, { status: 302, headers });
  }
  return new Response("Not found", { status: 404 });
}
