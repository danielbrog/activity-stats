import {
  authorizeUrl,
  CallbackError,
  decodeJwtPayload,
  isCallback,
  logoutUrl,
  Pending,
  pkceChallenge,
  planStart,
  randomBase64Url,
  SiteConfig,
  tokenRequestBody,
  Tokens,
  tokensFromResponse,
} from './auth';
import { el } from './el';

// Only sessionStorage (this tab, gone when it closes), never storage that outlives the tab.
// Nothing is logged. A build test enforces both.
const PENDING_KEY = 'signIn.pending'; // { state, verifier } while away on the hosted page
const TOKENS_KEY = 'signIn.tokens';

const MESSAGES: Record<CallbackError | 'token' | 'signIn', string> = {
  denied: 'Sign-in was cancelled or refused.',
  no_code: "Sign-in didn't finish.",
  bad_state: "That sign-in reply wasn't for this page.",
  no_stored_state: 'That sign-in reply was already used or has expired.',
  token: "Couldn't finish signing in.",
  signIn: "Couldn't start signing in.",
};
const CONFIG_MESSAGE = "Couldn't load the site's settings. Reload the page.";

const isString = (value: unknown): value is string => typeof value === 'string';

/** Reads a JSON value from sessionStorage, or null if missing or unreadable. */
function readStored(key: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The pending sign-in, removed as it is read so a reply can only be used once. */
function takePending(): Pending | null {
  const value = readStored(PENDING_KEY);
  sessionStorage.removeItem(PENDING_KEY);
  return value && isString(value.state) && isString(value.verifier)
    ? { state: value.state, verifier: value.verifier }
    : null;
}

function readTokens(): Tokens | null {
  const value = readStored(TOKENS_KEY);
  return value && isString(value.idToken) && isString(value.accessToken) && typeof value.expiresAt === 'number'
    ? { idToken: value.idToken, accessToken: value.accessToken, expiresAt: value.expiresAt }
    : null;
}

async function loadConfig(): Promise<SiteConfig> {
  const response = await fetch('/config.json', { cache: 'no-store' });
  if (!response.ok) throw new Error('No config');
  const value = (await response.json()) as Record<string, unknown> | null;
  const { region, clientId, signInUrl, redirectUri } = value ?? {};
  const https = (value: unknown): value is string => isString(value) && value.startsWith('https://');
  if (!isString(region) || !isString(clientId) || !https(signInUrl) || !https(redirectUri)) {
    throw new Error('Bad config');
  }
  return { region, clientId, signInUrl, redirectUri };
}

async function swapCode(config: SiteConfig, code: string, verifier: string): Promise<Tokens> {
  const response = await fetch(`${config.signInUrl}/oauth2/token`, {
    method: 'POST',
    body: tokenRequestBody(config, code, verifier),
    cache: 'no-store',
    credentials: 'omit',
  });
  if (!response.ok) throw new Error('Token request failed');
  return tokensFromResponse(await response.json(), Date.now());
}

function button(text: string, onClick: (node: HTMLButtonElement) => void): HTMLButtonElement {
  const node = el('button', text);
  node.type = 'button';
  node.addEventListener('click', () => onClick(node));
  return node;
}

async function signIn(config: SiteConfig): Promise<void> {
  const pending: Pending = { state: randomBase64Url(), verifier: randomBase64Url() };
  const challenge = await pkceChallenge(pending.verifier);
  sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  location.assign(authorizeUrl(config, pending.state, challenge));
}

function signOut(config: SiteConfig): void {
  sessionStorage.removeItem(TOKENS_KEY);
  sessionStorage.removeItem(PENDING_KEY);
  location.assign(logoutUrl(config));
}

function showSignedOut(app: HTMLElement, config: SiteConfig, message?: string): void {
  const parts: HTMLElement[] = message ? [el('p', message)] : [];
  parts.push(
    button('Sign in', (node) => {
      node.disabled = true; // one sign-in at a time
      signIn(config).catch(() => showSignedOut(app, config, MESSAGES.signIn));
    }),
  );
  app.replaceChildren(...parts);
}

function showSignedIn(app: HTMLElement, config: SiteConfig, tokens: Tokens): void {
  let email = 'an admin';
  try {
    const claim = decodeJwtPayload(tokens.idToken).email;
    if (isString(claim)) email = claim;
  } catch {
    // Display only: keep the fallback.
  }
  app.replaceChildren(el('p', `Signed in as ${email}`), button('Sign out', () => signOut(config)));
}

async function start(app: HTMLElement): Promise<void> {
  // Take a sign-in reply out of the address bar before anything else, and its pending sign-in
  // out of storage, so a reload or the back button never sends the same code again. Any other
  // query (say ?utm_source=) is dropped too, but leaves a pending sign-in alone.
  const query = location.search;
  const pending = isCallback(query) ? takePending() : null;
  if (query) history.replaceState(null, '', location.pathname);

  let config: SiteConfig;
  try {
    config = await loadConfig();
  } catch {
    app.replaceChildren(el('p', CONFIG_MESSAGE));
    return;
  }

  const plan = planStart(query, pending, readTokens(), Date.now());
  switch (plan.kind) {
    case 'error':
      return showSignedOut(app, config, MESSAGES[plan.error]);
    case 'swap': {
      app.replaceChildren(el('p', 'Signing in…'));
      let tokens: Tokens;
      try {
        tokens = await swapCode(config, plan.code, plan.verifier);
        sessionStorage.setItem(TOKENS_KEY, JSON.stringify(tokens));
      } catch {
        return showSignedOut(app, config, MESSAGES.token);
      }
      return showSignedIn(app, config, tokens);
    }
    case 'signed-in':
      return showSignedIn(app, config, plan.tokens);
    case 'signed-out':
      sessionStorage.removeItem(TOKENS_KEY);
      return showSignedOut(app, config);
  }
}

const app = document.getElementById('app');
if (app) void start(app);
