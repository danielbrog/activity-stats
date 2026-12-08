/**
 * Sign-in logic for the admin site: PKCE, the addresses of Cognito's hosted pages, reading the
 * reply on return and the token request. Nothing here touches the page, its storage or its
 * address, so jest can test it (a build test checks); main.ts does the page side.
 */

/** config.json, written by the stack at deploy. None of it is secret. */
export interface SiteConfig {
  region: string;
  clientId: string;
  /** The hosted sign-in base address, no trailing slash. */
  signInUrl: string;
  /** The site's own address with its trailing slash, exactly as registered on the client. */
  redirectUri: string;
}

/** What the page keeps for this tab. The refresh token is never kept. */
export interface Tokens {
  idToken: string;
  accessToken: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

/** Why a return from sign-in failed. Fixed kinds only: nothing from the URL is shown. */
export type CallbackError = 'denied' | 'no_code' | 'bad_state' | 'no_stored_state';

/** A sign-in started before leaving for the hosted page: kept for this tab until it returns. */
export interface Pending {
  state: string;
  verifier: string;
}

export type Callback =
  | { kind: 'none' }
  | { kind: 'code'; code: string }
  | { kind: 'error'; error: CallbackError };

/** Tokens count as expired this long before they really are, for clock drift. */
export const EXPIRY_LEEWAY_MS = 60_000;

const base64Url = (bytes: Uint8Array): string => {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/** Random bytes as base64url: 32 bytes make a 43-character PKCE verifier or state. */
export function randomBase64Url(byteCount = 32): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteCount)));
}

/** The PKCE S256 challenge for a verifier (RFC 7636). */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

/** Where Sign in goes: the hosted page, which comes back to redirectUri with a code. */
export function authorizeUrl(config: SiteConfig, state: string, challenge: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    scope: 'openid email',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  return `${config.signInUrl}/oauth2/authorize?${params}`;
}

/** Where Sign out goes: ends the hosted page's session, then comes back to the site. */
export function logoutUrl(config: SiteConfig): string {
  const params = new URLSearchParams({ client_id: config.clientId, logout_uri: config.redirectUri });
  return `${config.signInUrl}/logout?${params}`;
}

/** Whether a query looks like a reply from the hosted page (not, say, `?utm_source=…`). */
export function isCallback(query: string): boolean {
  const params = new URLSearchParams(query);
  return params.has('code') || params.has('error') || params.has('state');
}

/**
 * Reads the query the hosted page came back with. `storedState` is the state saved before
 * leaving, or null when there is none (a reload or the back button after it was used).
 */
export function parseCallback(query: string, storedState: string | null): Callback {
  if (!isCallback(query)) return { kind: 'none' };
  const params = new URLSearchParams(query);
  if (storedState === null) return { kind: 'error', error: 'no_stored_state' };
  if (params.get('state') !== storedState) return { kind: 'error', error: 'bad_state' };
  if (params.has('error')) return { kind: 'error', error: 'denied' };
  const code = params.get('code');
  if (!code) return { kind: 'error', error: 'no_code' };
  return { kind: 'code', code };
}

/**
 * The token request's form body. Sent as is, with no custom headers, so the browser makes a
 * simple cross-origin request with no preflight.
 */
export function tokenRequestBody(config: SiteConfig, code: string, verifier: string): URLSearchParams {
  return new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: config.clientId,
    code,
    redirect_uri: config.redirectUri,
    code_verifier: verifier,
  });
}

/** The token endpoint's reply as Tokens, dropping the refresh token. Throws if malformed. */
export function tokensFromResponse(body: unknown, nowMs: number): Tokens {
  const reply = body as Record<string, unknown> | null;
  const idToken = reply?.id_token;
  const accessToken = reply?.access_token;
  const expiresIn = reply?.expires_in;
  if (
    typeof idToken !== 'string' ||
    typeof accessToken !== 'string' ||
    typeof expiresIn !== 'number' ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    throw new Error('Malformed token response');
  }
  return { idToken, accessToken, expiresAt: nowMs + expiresIn * 1000 };
}

/**
 * A JWT's payload, for display only: the signature isn't checked here. The API's authorizer
 * checks it on every call.
 */
export function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const part = jwt.split('.')[1];
  if (!part) throw new Error('Not a JWT');
  const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('Not a JWT');
  }
  return payload as Record<string, unknown>;
}

export function isExpired(expiresAt: number, nowMs: number): boolean {
  return nowMs >= expiresAt - EXPIRY_LEEWAY_MS;
}

/** What the page does when it opens. */
export type StartPlan =
  | { kind: 'error'; error: CallbackError }
  | { kind: 'swap'; code: string; verifier: string }
  | { kind: 'signed-in'; tokens: Tokens }
  | { kind: 'signed-out' };

/**
 * Decides what the page does when it opens. `pending` is the sign-in taken out of storage, which
 * the page does only for a reply from the hosted page (see isCallback), so another query never
 * spends it. `tokens` are the stored ones, if any.
 *
 * A reply from the hosted page is dealt with first: its error is shown even when valid tokens
 * are stored (they stay stored).
 */
export function planStart(query: string, pending: Pending | null, tokens: Tokens | null, nowMs: number): StartPlan {
  const callback = parseCallback(query, pending?.state ?? null);
  if (callback.kind === 'error') return { kind: 'error', error: callback.error };
  // A code can only come with a pending sign-in: parseCallback refuses one without its state.
  if (callback.kind === 'code' && pending) return { kind: 'swap', code: callback.code, verifier: pending.verifier };
  return tokens && !isExpired(tokens.expiresAt, nowMs) ? { kind: 'signed-in', tokens } : { kind: 'signed-out' };
}
