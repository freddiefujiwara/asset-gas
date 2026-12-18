import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';
import { DUMMY_FAMILY_CONFIG_JSON } from './dummyFamilyConfig.js';

// Dummy figures only: round fictional amounts, no real
// holdings, balances or timestamps.
// Total assets 10,000,000 - liabilities 1,000,000
// = net assets 9,000,000. The same-day moves sum to
// 30,000 - 10,000 = 20,000. Like the /asset 前日比合計
// rate, deltaPercent divides by the previous day's
// risk-asset valuation total: (3,000,000 + 2,000,000)
// - 20,000 = 4,980,000, so 0.4%.
const DUMMY_DATA = {
  breakdown: [
    { category: '預金・現金', amount_yen: '4000000' },
    { category: '株式(現物)', amount_yen: '6000000' },
  ],
  'total-liability': [{ total_yen: '1000000' }],
  details__portfolio_det_eq__t0: [
    { '銘柄名': 'ダミー株式', '評価額': '3000000', '前日比': '30000' },
  ],
  details__portfolio_det_mf__t0: [
    { '銘柄名': 'ダミー投信', '評価額': '2000000', '前日比': '-10000' },
  ],
};

describe('statusboard summary', () => {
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

  it('builds net assets, the daily delta and its percent', () => {
    const summary = Code.buildStatusboardSummary_(
      DUMMY_DATA,
      Date.parse('2026-01-02T03:04:05+09:00'),
    );
    expect(summary).toEqual({
      ok: true,
      netAssets: 9000000,
      delta: 20000,
      deltaPercent: 0.4,
      asOf: '2026-01-02T03:04:05+09:00',
    });
  });

  it('includes pensions and crypto in the deltaPercent denominator only', () => {
    const summary = Code.buildStatusboardSummary_(
      {
        ...DUMMY_DATA,
        details__portfolio_det_pns__t0: [
          { '銘柄名': 'ダミー年金', '評価額': '1000000' },
        ],
        details__portfolio_det_crpt__t0: [
          { '種類・名称': 'ダミー暗号資産残高', '残高': '500000' },
        ],
      },
      Date.parse('2026-01-02T03:04:05+09:00'),
    );
    // delta stays the stock/fund move; the denominator is
    // (5,000,000 + 1,000,000 + 500,000) - 20,000 = 6,480,000.
    expect(summary.delta).toBe(20000);
    expect(summary.deltaPercent).toBe(0.31);
  });

  it('reports a null delta when no row carries a same-day move', () => {
    const summary = Code.buildStatusboardSummary_(
      {
        ...DUMMY_DATA,
        details__portfolio_det_eq__t0: [
          // The cumulative 評価損益 is never a daily move.
          { '銘柄名': 'ダミー株式', '評価額': '3000000', '評価損益': '500000' },
        ],
        details__portfolio_det_mf__t0: [],
      },
      Date.parse('2026-01-02T03:04:05+09:00'),
    );
    expect(summary.netAssets).toBe(9000000);
    expect(summary.delta).toBeNull();
    expect(summary.deltaPercent).toBeNull();
  });

  it('returns null when there is no breakdown data', () => {
    expect(Code.buildStatusboardSummary_({})).toBeNull();
    expect(Code.buildStatusboardSummary_(null)).toBeNull();
    expect(Code.buildStatusboardSummary_({ breakdown: [] })).toBeNull();
  });

  it('refuses while the token property is unset', () => {
    Code.doGet({ parameter: { action: 'statusboard_summary', token: 'anything' } });
    expect(lastPayload()).toEqual({ ok: false });
    expect(cacheMock.get).not.toHaveBeenCalled();
  });

  it('refuses when the token is missing or mismatches', () => {
    scriptProperties.STATUSBOARD_TOKEN = 'expected-token';
    Code.doGet({ parameter: { action: 'statusboard_summary' } });
    expect(lastPayload()).toEqual({ ok: false });
    Code.doGet({ parameter: { action: 'statusboard_summary', token: 'wrong-token' } });
    expect(lastPayload()).toEqual({ ok: false });
    expect(cacheMock.get).not.toHaveBeenCalled();
  });

  it('does not accept session or share tokens', () => {
    scriptProperties.STATUSBOARD_TOKEN = 'expected-token';
    Code.doGet({
      parameter: { action: 'statusboard_summary', session_token: 'expected-token' },
    });
    expect(lastPayload()).toEqual({ ok: false });
    Code.doGet({
      parameter: { action: 'statusboard_summary', share_token: 'expected-token' },
    });
    expect(lastPayload()).toEqual({ ok: false });
  });

  it('serves the summary from the aggregated cache', () => {
    scriptProperties.STATUSBOARD_TOKEN = 'expected-token';
    cacheStore.set('0', JSON.stringify(DUMMY_DATA));
    Code.doGet({ parameter: { action: 'statusboard_summary', token: 'expected-token' } });
    const payload = lastPayload();
    expect(payload.ok).toBe(true);
    expect(payload.netAssets).toBe(9000000);
    expect(payload.delta).toBe(20000);
    expect(payload.deltaPercent).toBe(0.4);
    expect(payload.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+09:00$/);
  });

  it('returns only ok:false when the cached data is empty', () => {
    scriptProperties.STATUSBOARD_TOKEN = 'expected-token';
    cacheStore.set('0', JSON.stringify({}));
    Code.doGet({ parameter: { action: 'statusboard_summary', token: 'expected-token' } });
    expect(lastPayload()).toEqual({ ok: false });
  });
});
