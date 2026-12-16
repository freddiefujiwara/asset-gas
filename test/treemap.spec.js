import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';
import { DUMMY_FAMILY_CONFIG_JSON } from './dummyFamilyConfig.js';

// Dummy holdings only: fictional codes and quantities.
const DUMMY_ROWS = [
  { '銘柄コード': '1234', '保有数': '100', '保有金融機関': 'ダミー証券' },
  { '銘柄コード': '56789', '保有数': '2,000', '保有金融機関': 'ダミー証券' },
  { '銘柄コード': 'ABCD', '数量': '3', '保有金融機関': 'ダミー証券' },
  // Wife's and daughter's rows (dummy suffixes) are excluded.
  { '銘柄コード': '9999', '保有数': '50', '保有金融機関': 'ダミー証券@spouse.test' },
  { '銘柄コード': '8888', '保有数': '10', '保有金融機関': 'ダミー証券@child.test' },
  // Explicit owner wins over the suffix rules.
  { '銘柄コード': '7777', '保有数': '10', Owner: 'wife', '保有金融機関': 'ダミー証券' },
  // Zero / missing quantity and missing code are dropped.
  { '銘柄コード': '6666', '保有数': '0', '保有金融機関': 'ダミー証券' },
  { '銘柄コード': '', '保有数': '10', '保有金融機関': 'ダミー証券' },
];

describe('treemap link', () => {
  let scriptProperties;
  let cacheStore;
  let cacheMock;

  beforeEach(() => {
    vi.resetAllMocks();
    scriptProperties = {
      FAMILY_CONFIG_JSON: DUMMY_FAMILY_CONFIG_JSON,
    };
    global.PropertiesService = {
      getScriptProperties: vi.fn(() => ({
        getProperty: vi.fn((key) => scriptProperties[key] ?? ''),
        setProperty: vi.fn((key, value) => { scriptProperties[key] = value; }),
      })),
    };
    cacheStore = new Map();
    cacheMock = {
      get: vi.fn((key) => (cacheStore.has(key) ? cacheStore.get(key) : null)),
      put: vi.fn((key, value) => { cacheStore.set(key, value); }),
      removeAll: vi.fn((keys) => { keys.forEach((key) => cacheStore.delete(key)); }),
    };
    global.CacheService = { getScriptCache: vi.fn(() => cacheMock) };
    global.ContentService = {
      MimeType: { JSON: 'application/json' },
      createTextOutput: vi.fn((text) => ({
        text,
        setMimeType: vi.fn().mockReturnThis(),
      })),
    };
    global.Logger = { log: vi.fn() };
  });

  const lastPayload = () => JSON.parse(global.ContentService.createTextOutput.mock.calls.at(-1)[0]);

  it('maps codes to Yahoo symbols like the front end', () => {
    expect(Code.treemapYahooSymbol_('1234')).toBe('1234.T');
    expect(Code.treemapYahooSymbol_('56789')).toBe('5678.T');
    expect(Code.treemapYahooSymbol_('ABCD')).toBe('ABCD');
    expect(Code.treemapYahooSymbol_('12')).toBeNull();
    expect(Code.treemapYahooSymbol_('')).toBeNull();
  });

  it('keeps only the owner\'s holdings with symbol and quantity', () => {
    expect(Code.buildTreemapStocks_(DUMMY_ROWS)).toEqual([
      { symbol: '1234.T', quantity: 100 },
      { symbol: '5678.T', quantity: 2000 },
      { symbol: 'ABCD', quantity: 3 },
    ]);
  });

  it('builds a treemap URL in the front-end format', () => {
    const url = Code.buildTreemapUrl_(DUMMY_ROWS);
    expect(url.startsWith('https://freddiefujiwara.com/portfolio-treemap/')).toBe(true);
    const encoded = url.slice('https://freddiefujiwara.com/portfolio-treemap/'.length);
    expect(encoded.length).toBeGreaterThan(0);
    // '+' is replaced by '_' for the path, as on the front end.
    expect(encoded).not.toContain('+');
  });

  it('returns an empty URL when there are no holdings', () => {
    expect(Code.buildTreemapUrl_([])).toBe('');
    expect(Code.buildTreemapUrl_(null)).toBe('');
  });

  it('refuses while the token property is unset', () => {
    Code.doGet({ parameter: { action: 'treemap_url', token: 'anything' } });
    expect(lastPayload()).toEqual({ ok: false, status: 403, error: 'invalid token' });
  });

  it('refuses when the token mismatches', () => {
    scriptProperties.TREEMAP_LINK_TOKEN = 'expected-token';
    Code.doGet({ parameter: { action: 'treemap_url', token: 'wrong-token' } });
    expect(lastPayload()).toEqual({ ok: false, status: 403, error: 'invalid token' });
  });

  it('serves the cached URL without regenerating', () => {
    scriptProperties.TREEMAP_LINK_TOKEN = 'expected-token';
    cacheStore.set('treemap-url:me', 'https://freddiefujiwara.com/portfolio-treemap/DUMMY');
    Code.doGet({ parameter: { action: 'treemap_url', token: 'expected-token' } });
    expect(lastPayload()).toEqual({
      ok: true,
      url: 'https://freddiefujiwara.com/portfolio-treemap/DUMMY',
      cached: true,
    });
  });

  it('generates from the aggregated cache and caches for six hours', () => {
    scriptProperties.TREEMAP_LINK_TOKEN = 'expected-token';
    cacheStore.set('0', JSON.stringify({ details__portfolio_det_eq__t0: DUMMY_ROWS }));
    Code.doGet({ parameter: { action: 'treemap_url', token: 'expected-token' } });
    const payload = lastPayload();
    expect(payload.ok).toBe(true);
    expect(payload.cached).toBe(false);
    expect(payload.url).toBe(Code.buildTreemapUrl_(DUMMY_ROWS));
    expect(cacheMock.put).toHaveBeenCalledWith('treemap-url:me', payload.url, 21600);
  });
});
