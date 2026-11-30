import { describe, it, expect, vi, beforeEach } from 'vitest';

// Unit tests for buildYearlyCashOut_: the yearly "real spending"
// totals served alongside the income rows. Entries use the parsed
// mfcf shape ({date, amount, category, is_transfer}).
describe('buildYearlyCashOut_', () => {
  let Code;

  beforeEach(async () => {
    vi.resetModules();
    global.Logger = { log: vi.fn() };
    Code = await import('../src/Code.js');
  });

  it('sums real spending per year and counts the months with data', () => {
    const rows = Code.buildYearlyCashOut_([
      { date: '2025-01-15', amount: -1000, category: '食費/食料品', is_transfer: false },
      { date: '2025-01-20', amount: -2000, category: '交通費/電車', is_transfer: false },
      { date: '2025-03-01', amount: -3000, category: '特別な支出/家具・家電', is_transfer: false },
      { date: '2024-12-31', amount: -500, category: '食費/外食', is_transfer: false },
    ]);
    expect(rows).toEqual([
      { year: 2024, amount: 500, months: 1 },
      { year: 2025, amount: 6000, months: 2 },
    ]);
  });

  it('excludes transfers, double-counted flows and income', () => {
    const rows = Code.buildYearlyCashOut_([
      { date: '2025-01-01', amount: -100000, category: '', is_transfer: true },
      { date: '2025-01-02', amount: -50000, category: '現金・カード/カード引き落とし', is_transfer: false },
      { date: '2025-01-03', amount: -10000, category: '現金・カード/ATM引き出し', is_transfer: false },
      { date: '2025-01-04', amount: -5000, category: '現金・カード/電子マネー', is_transfer: false },
      { date: '2025-01-05', amount: -3000, category: '現金・カード/使途不明金', is_transfer: false },
      { date: '2025-01-06', amount: 200000, category: '収入/給料', is_transfer: false },
      { date: '2025-01-07', amount: -1500, category: '食費/食料品', is_transfer: false },
    ]);
    expect(rows).toEqual([{ year: 2025, amount: 1500, months: 1 }]);
  });

  it('excludes remittances (仕送り) as money movements', () => {
    const rows = Code.buildYearlyCashOut_([
      { date: '2023-01-01', amount: -120000, category: 'その他/仕送り', is_transfer: false },
      { date: '2023-01-02', amount: -800000, category: 'その他/仕送り', is_transfer: false },
      { date: '2023-01-03', amount: -1500, category: '食費/食料品', is_transfer: false },
    ]);
    expect(rows).toEqual([{ year: 2023, amount: 1500, months: 1 }]);
  });

  it('serves getYearlyCashOut_ from the script cache when present', async () => {
    const store = new Map([
      ['cashOutYearly', JSON.stringify([{ year: 2025, amount: 123, months: 2 }])],
    ]);
    global.CacheService = {
      getScriptCache: () => ({
        get: (key) => (store.has(key) ? store.get(key) : null),
        put: (key, value) => store.set(key, value),
        removeAll: () => {},
      }),
    };
    // No DriveApp mock on purpose: a cache hit must not touch Drive.
    expect(Code.getYearlyCashOut_()).toEqual([{ year: 2025, amount: 123, months: 2 }]);
  });

  it('tolerates missing and malformed input', () => {
    expect(Code.buildYearlyCashOut_(null)).toEqual([]);
    expect(Code.buildYearlyCashOut_([])).toEqual([]);
    expect(
      Code.buildYearlyCashOut_([
        { date: '', amount: -100, category: '食費/食料品', is_transfer: false },
        { amount: -100, category: '食費/食料品', is_transfer: false },
        null,
      ]),
    ).toEqual([]);
  });
});
