import {
  authorizeUrl,
  decodeJwtPayload,
  EXPIRY_LEEWAY_MS,
  isCallback,
  isExpired,
  logoutUrl,
  parseCallback,
  pkceChallenge,
  planStart,
  randomBase64Url,
  SiteConfig,
  tokenRequestBody,
  tokensFromResponse,
} from '../admin-site/src/auth';

const config: SiteConfig = {
  region: 'us-east-2',
  clientId: 'client123',
  signInUrl: 'https://sign-in.example',
  redirectUri: 'https://d111.cloudfront.net/',
};

// RFC 7636 appendix B.
const RFC_BYTES = [
  116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77, 105, 214, 191, 240,
  91, 88, 5, 88, 83, 132, 141, 121,
];
const RFC_VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const RFC_CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

const base64Url = (text: string) => Buffer.from(text).toString('base64url');
const jwt = (payload: unknown) => `${base64Url('{"alg":"none"}')}.${base64Url(JSON.stringify(payload))}.sig`;

describe('PKCE', () => {
  afterEach(() => jest.restoreAllMocks());

  test('encodes random bytes as base64url with no padding (RFC 7636 example)', () => {
    jest.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
      (array as Uint8Array).set(RFC_BYTES);
      return array;
    });
    expect(randomBase64Url()).toBe(RFC_VERIFIER);
  });

  test('random values are 43 base64url characters and differ', () => {
    const a = randomBase64Url();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomBase64Url()).not.toBe(a);
  });

  test('S256 challenge matches the RFC 7636 example', async () => {
    expect(await pkceChallenge(RFC_VERIFIER)).toBe(RFC_CHALLENGE);
  });
});

describe('hosted page addresses', () => {
  test('authorize URL carries exactly the code flow parameters', () => {
    const url = new URL(authorizeUrl(config, 'st/ate', 'chal'));
    expect(url.origin + url.pathname).toBe(`${config.signInUrl}/oauth2/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'client123',
      redirect_uri: 'https://d111.cloudfront.net/',
      scope: 'openid email',
      state: 'st/ate',
      code_challenge: 'chal',
      code_challenge_method: 'S256',
    });
    expect(url.search).toContain('redirect_uri=https%3A%2F%2Fd111.cloudfront.net%2F&');
  });

  test('logout URL returns to the site with its trailing slash', () => {
    expect(logoutUrl(config)).toBe(
      `${config.signInUrl}/logout?client_id=client123&logout_uri=https%3A%2F%2Fd111.cloudfront.net%2F`,
    );
  });
});

describe('parseCallback', () => {
  test('a plain visit is not a callback', () => {
    expect(parseCallback('', null)).toEqual({ kind: 'none' });
    expect(parseCallback('?other=1', 'abc')).toEqual({ kind: 'none' });
  });

  test('only replies from the hosted page count as callbacks', () => {
    expect(isCallback('?utm_source=mail')).toBe(false);
    expect(isCallback('?code=c')).toBe(true);
    expect(isCallback('?error=access_denied')).toBe(true);
    expect(isCallback('?state=s')).toBe(true);
  });

  test('returns the code when the state matches', () => {
    expect(parseCallback('?code=c0de&state=abc', 'abc')).toEqual({ kind: 'code', code: 'c0de' });
  });

  test('a reply with no stored state (reload, back button, another tab) is refused', () => {
    expect(parseCallback('?code=c0de&state=abc', null)).toEqual({ kind: 'error', error: 'no_stored_state' });
  });

  test('a mismatched or missing state is refused', () => {
    expect(parseCallback('?code=c0de&state=xyz', 'abc')).toEqual({ kind: 'error', error: 'bad_state' });
    expect(parseCallback('?code=c0de', 'abc')).toEqual({ kind: 'error', error: 'bad_state' });
  });

  test('an error reply gives a fixed kind and never the URL text', () => {
    const hostile = encodeURIComponent('<img src=x onerror=alert(1)>');
    const result = parseCallback(`?error=access_denied&error_description=${hostile}&state=abc`, 'abc');
    expect(result).toEqual({ kind: 'error', error: 'denied' });
    expect(JSON.stringify(result)).not.toContain('img');
  });

  test('a reply with the right state but no code is refused', () => {
    expect(parseCallback('?state=abc', 'abc')).toEqual({ kind: 'error', error: 'no_code' });
    expect(parseCallback('?code=&state=abc', 'abc')).toEqual({ kind: 'error', error: 'no_code' });
  });
});

describe('token exchange', () => {
  test('request body is the exact form for the code grant with PKCE', () => {
    expect(Object.fromEntries(tokenRequestBody(config, 'c0de', 'verif'))).toEqual({
      grant_type: 'authorization_code',
      client_id: 'client123',
      code: 'c0de',
      redirect_uri: 'https://d111.cloudfront.net/',
      code_verifier: 'verif',
    });
  });

  test('keeps the ID and access tokens, drops the refresh token', () => {
    const tokens = tokensFromResponse(
      { id_token: 'id', access_token: 'access', refresh_token: 'refresh', expires_in: 3600, token_type: 'Bearer' },
      1_000,
    );
    expect(tokens).toEqual({ idToken: 'id', accessToken: 'access', expiresAt: 3_601_000 });
  });

  test.each([
    null,
    'text',
    {},
    { id_token: 'id', access_token: 'a' },
    { id_token: 1, access_token: 'a', expires_in: 1 },
    { id_token: 'id', access_token: 'a', expires_in: 0 },
    { id_token: 'id', access_token: 'a', expires_in: -5 },
    { id_token: 'id', access_token: 'a', expires_in: Infinity },
  ])(
    'a malformed reply throws: %p',
    (body) => expect(() => tokensFromResponse(body, 0)).toThrow('Malformed token response'),
  );
});

describe('decodeJwtPayload', () => {
  test('decodes base64url with - and _ and no padding, including non-ASCII text', () => {
    // '?>?' encodes with '/' and '+' in plain base64; 'é' is two UTF-8 bytes.
    const payload = { email: 'renée@example.com', note: '?>?>' };
    const token = jwt(payload);
    expect(token.split('.')[1]).toMatch(/[-_]/);
    expect(token).not.toContain('=');
    expect(decodeJwtPayload(token)).toEqual(payload);
  });

  test.each(['', 'nodots', `a.${base64Url('[1]')}.c`, `a.${base64Url('null')}.c`, 'a.%%%.c'])(
    'rejects a token that is not a JWT: %p',
    (token) => expect(() => decodeJwtPayload(token)).toThrow(),
  );
});

describe('isExpired', () => {
  const expiresAt = 10 * 60_000;

  test('counts as expired from the leeway before expiry', () => {
    expect(isExpired(expiresAt, expiresAt - EXPIRY_LEEWAY_MS - 1)).toBe(false);
    expect(isExpired(expiresAt, expiresAt - EXPIRY_LEEWAY_MS)).toBe(true);
    expect(isExpired(expiresAt, expiresAt + 1)).toBe(true);
  });
});

describe('planStart', () => {
  const NOW = 1_000_000;
  const pending = { state: 'st', verifier: 'ver' };
  const valid = { idToken: 'id', accessToken: 'acc', expiresAt: NOW + 10 * 60_000 };
  const expired = { ...valid, expiresAt: NOW };

  test('a reply from the hosted page with its pending sign-in swaps the code', () => {
    expect(planStart('?code=c1&state=st', pending, null, NOW)).toEqual({ kind: 'swap', code: 'c1', verifier: 'ver' });
  });

  // parseCallback's own tests cover every kind of failed reply.
  test('a failed reply is an error', () => {
    expect(planStart('?code=c1&state=other', pending, null, NOW)).toEqual({ kind: 'error', error: 'bad_state' });
  });

  test('without a reply, stored tokens decide', () => {
    expect(planStart('', null, valid, NOW)).toEqual({ kind: 'signed-in', tokens: valid });
    expect(planStart('', null, expired, NOW)).toEqual({ kind: 'signed-out' });
    expect(planStart('', null, null, NOW)).toEqual({ kind: 'signed-out' });
  });

  test('another query ignores a pending sign-in', () => {
    expect(planStart('?utm_source=x', pending, null, NOW)).toEqual({ kind: 'signed-out' });
    expect(planStart('?utm_source=x', pending, valid, NOW)).toEqual({ kind: 'signed-in', tokens: valid });
  });

  // Current behaviour, not a promise: the reply's error is shown, and the tokens stay stored.
  test('a failed reply is shown even when valid tokens are stored', () => {
    expect(planStart('?code=c1&state=other', pending, valid, NOW)).toEqual({ kind: 'error', error: 'bad_state' });
  });
});
