import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';
import {
  TEST_JWKS_JSON, mintIdToken, tamperIdToken, sha256Digest,
} from './jwtTestHelper.js';

// Local RS256 JWT verification of Google ID tokens, exercised
// through the owner-only action=urlfetch_stats gate: a known kid
// verifies with no UrlFetch at all (the old tokeninfo call is
// gone), and only an unknown kid spends one metered JWKS fetch.
describe('local JWT ID-token verification', () => {
  let props;

  beforeEach(() => {
    props = {
      AVAILABLE_GMAILS: 'allowed@example.com',
      GOOGLE_OAUTH_CLIENT_ID: 'client-id',
      GOOGLE_JWKS_JSON: TEST_JWKS_JSON,
    };
    global.PropertiesService = {
      getScriptProperties: () => ({
        getProperty: (k) => props[k] ?? null,
        setProperty: (k, v) => { props[k] = String(v); },
        getProperties: () => ({ ...props }),
        deleteProperty: (k) => { delete props[k]; },
      }),
    };
    global.Utilities = {
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      computeDigest: sha256Digest,
      parseCsv: (csv) => csv.split('\n').map((line) => line.split(',')),
    };
    global.Logger = { log: vi.fn() };
    global.ContentService = {
      MimeType: { JSON: 'JSON' },
      createTextOutput: (text) => {
        const out = { text, setMimeType: () => out };
        return out;
      },
    };
    global.UrlFetchApp = {
      fetch: vi.fn(() => { throw new Error('UrlFetch must not be called'); }),
    };
  });

  const mint = (claims = {}, header = {}) => mintIdToken(
    { aud: 'client-id', email: 'allowed@example.com', ...claims }, header,
  );
  const stats = (idToken) => JSON.parse(
    Code.doGet({ parameter: { action: 'urlfetch_stats', id_token: idToken } }).text,
  );

  it('verifies a known-kid token with no UrlFetch call', () => {
    expect(stats(mint()).ok).toBe(true);
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('rejects tampered, wrong-audience, expired, and non-allowlisted tokens', () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    expect(stats(tamperIdToken(mint())))
      .toEqual({ status: 401, error: 'token verification failed' });
    expect(stats(mint({ aud: 'another-client' })))
      .toEqual({ status: 401, error: 'invalid aud' });
    expect(stats(mint({ exp: nowSeconds - 3600 })))
      .toEqual({ status: 401, error: 'token expired' });
    expect(stats(mint({ email: 'other@example.com' })))
      .toEqual({ status: 403, error: 'forbidden email' });
    expect(stats(mint({ email_verified: false })))
      .toEqual({ status: 401, error: 'email not verified' });
    expect(stats(mint({ iss: 'https://example.com' })))
      .toEqual({ status: 401, error: 'invalid iss' });
    expect(stats(mint({}, { alg: 'none' })))
      .toEqual({ status: 401, error: 'token verification failed' });
    expect(stats(mint({ nbf: nowSeconds + 3600 })))
      .toEqual({ status: 401, error: 'token verification failed' });
    expect(stats(mint({ iat: nowSeconds + 3600 })))
      .toEqual({ status: 401, error: 'token verification failed' });
    expect(stats('not-a-jwt'))
      .toEqual({ status: 401, error: 'token verification failed' });
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('fetches and caches the JWKS once on an unknown kid (key rotation)', () => {
    delete props.GOOGLE_JWKS_JSON;
    global.UrlFetchApp.fetch = vi.fn(() => ({
      getResponseCode: () => 200,
      getContentText: () => TEST_JWKS_JSON,
    }));
    expect(stats(mint()).ok).toBe(true);
    expect(global.UrlFetchApp.fetch).toHaveBeenCalledTimes(1);
    expect(global.UrlFetchApp.fetch.mock.calls[0][0])
      .toBe('https://www.googleapis.com/oauth2/v3/certs');
    expect(props.GOOGLE_JWKS_JSON).toBe(TEST_JWKS_JSON);
    global.UrlFetchApp.fetch = vi.fn(() => { throw new Error('must not fetch'); });
    expect(stats(mint()).ok).toBe(true);
    expect(global.UrlFetchApp.fetch).not.toHaveBeenCalled();
  });

  it('fails closed when the JWKS fetch cannot supply the kid', () => {
    const rotated = mint({}, { kid: 'unknown-kid' });
    global.UrlFetchApp.fetch = vi.fn(() => ({
      getResponseCode: () => 503, getContentText: () => 'unavailable',
    }));
    expect(stats(rotated)).toEqual({ status: 401, error: 'token verification failed' });
    global.UrlFetchApp.fetch = vi.fn(() => ({
      getResponseCode: () => 200, getContentText: () => TEST_JWKS_JSON,
    }));
    expect(stats(rotated)).toEqual({ status: 401, error: 'token verification failed' });
  });

  it('propagates a JWKS fetch exception, as the tokeninfo failure did', () => {
    const rotated = mint({}, { kid: 'unknown-kid' });
    global.UrlFetchApp.fetch = vi.fn(() => { throw new Error('quota exhausted'); });
    expect(stats(rotated)).toEqual({ status: 401, error: 'quota exhausted' });
  });
});
