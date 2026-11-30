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

  it('counts an exact duplicate import only once in the cash-out total', () => {
    const rows = Code.buildYearlyCashOut_([
      { date: '2025-01-18', amount: -50210, category: '特別な支出/家具・家電', is_transfer: false, name: 'ダイワサイクル - 川口鳩ヶ谷店' },
      { date: '2025-01-18', amount: -50210, category: '特別な支出/その他特別な支出', is_transfer: false, name: 'ダイワサイクル - 川口鳩ヶ谷店' },
    ]);
    expect(rows).toEqual([{ year: 2025, amount: 50210, months: 1 }]);
  });

  it('leaves investments out of the cash-out total', () => {
    const rows = Code.buildYearlyCashOut_([
      { date: '2023-03-06', amount: -501215, category: 'その他/事業投資', is_transfer: false, name: 'PBタカタ マサアキ' },
      { date: '2020-08-04', amount: -100000, category: 'その他/雑費', is_transfer: false, name: 'ラクテンウォレットカブシキガイシャ 現物取引' },
      { date: '2020-08-10', amount: -2000, category: '食費/食料品', is_transfer: false, name: 'スーパー' },
    ]);
    expect(rows).toEqual([{ year: 2020, amount: 2000, months: 1 }]);
  });

  it('counts a marketplace/card duplicate pair only once', () => {
    const rows = Code.buildYearlyCashOut_([
      { date: '2025-01-09', amount: -400000, category: '税・社会保障/その他税・社会保障', is_transfer: false, name: '熊本県菊陽町' },
      { date: '2025-01-01', amount: -400000, category: '税・社会保障/その他税・社会保障', is_transfer: false, name: '熊本県菊陽町 【ふるさと納税】カメラ' },
      { date: '2025-01-15', amount: -1500, category: '食費/食料品', is_transfer: false, name: 'スーパー' },
    ]);
    expect(rows).toEqual([{ year: 2025, amount: 401500, months: 1 }]);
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
    expect(Code.dedupeDuplicateImports_(null)).toEqual([]);
    expect(Code.dedupeDuplicateImports_([])).toEqual([]);
  });

  it('drops only the short-named row of a duplicate pair', () => {
    const kept = Code.dedupeDuplicateImports_([
      { date: '2024-01-03', amount: -450000, category: '税・社会保障/所得税・住民税', is_transfer: false, name: '長野県飯山市' },
      { date: '2024-01-01', amount: -450000, category: '税・社会保障/所得税・住民税', is_transfer: false, name: '長野県飯山市 【ふるさと納税】パソコン' },
    ]);
    expect(kept).toHaveLength(1);
    expect(kept[0].name).toContain('【ふるさと納税】');
  });

  it('keeps exact-name duplicates, other months and other amounts', () => {
    const entries = [
      // exact same name twice in one month: a genuine repeat purchase
      { date: '2025-03-01', amount: -3000, category: '交通費/電車', is_transfer: false, name: 'PASMO オートチャージ' },
      { date: '2025-03-02', amount: -3000, category: '交通費/電車', is_transfer: false, name: 'PASMO オートチャージ' },
      // prefix pair more than 31 days apart: not a duplicate import
      { date: '2025-01-05', amount: -5000, category: '食費/食料品', is_transfer: false, name: '店舗名' },
      { date: '2025-04-01', amount: -5000, category: '食費/食料品', is_transfer: false, name: '店舗名 商品名' },
      // prefix pair with different amounts in one month: not a pair
      { date: '2025-04-02', amount: -7000, category: '食費/食料品', is_transfer: false, name: '店舗名' },
      { date: '2025-04-03', amount: -8000, category: '食費/食料品', is_transfer: false, name: '店舗名 商品名' },
      // a real duplicate pair in one month: the short row drops
      { date: '2025-04-04', amount: -9000, category: '食費/食料品', is_transfer: false, name: '店舗名' },
      { date: '2025-04-05', amount: -9000, category: '食費/食料品', is_transfer: false, name: '店舗名 商品名' },
    ];
    const kept = Code.dedupeDuplicateImports_(entries);
    expect(kept).toHaveLength(7);
    expect(kept.filter((e) => e.amount === -3000)).toHaveLength(2);
    expect(kept.filter((e) => e.amount === -5000)).toHaveLength(2);
    expect(kept.filter((e) => e.amount === -9000)).toHaveLength(1);
    expect(kept.find((e) => e.amount === -9000).name).toBe('店舗名 商品名');
  });

  it('drops the short row of a pair that straddles a month boundary', () => {
    const kept = Code.dedupeDuplicateImports_([
      { date: '2025-03-30', amount: -13014, category: '食費/食料品', is_transfer: false, name: '新宿高野楽天市場店' },
      { date: '2025-04-02', amount: -13014, category: '食費/食料品', is_transfer: false, name: '新宿高野楽天市場店 【公式】果実ピュアゼリー' },
    ]);
    expect(kept).toHaveLength(1);
    expect(kept[0].name).toContain('【公式】');
  });

  it('drops exact rows whose categories disagree, keeping the classified one', () => {
    const kept = Code.dedupeDuplicateImports_([
      { date: '2025-01-18', amount: -50210, category: '特別な支出/その他特別な支出', is_transfer: false, name: 'ダイワサイクル - 川口鳩ヶ谷店' },
      { date: '2025-01-18', amount: -50210, category: '特別な支出/家具・家電', is_transfer: false, name: 'ダイワサイクル - 川口鳩ヶ谷店' },
      { date: '2025-01-25', amount: -3705, category: '未分類/未分類', is_transfer: false, name: 'かっぱ寿司 - かっぱ寿司 草加店' },
      { date: '2025-01-25', amount: -3705, category: '食費/食費', is_transfer: false, name: 'かっぱ寿司 - かっぱ寿司 草加店' },
    ]);
    expect(kept).toHaveLength(2);
    expect(kept.find((e) => e.amount === -3705).category).toBe('食費/食費');
  });

  it('keeps exact rows whose categories agree (genuine repeat purchases)', () => {
    const kept = Code.dedupeDuplicateImports_([
      { date: '2019-03-11', amount: -18920, category: '交通費/電車', is_transfer: false, name: 'スマ-トイ-エツクス ジエイア' },
      { date: '2019-03-11', amount: -18920, category: '交通費/電車', is_transfer: false, name: 'スマ-トイ-エツクス ジエイア' },
      { date: '2019-03-11', amount: -18920, category: '交通費/電車', is_transfer: false, name: 'スマ-トイ-エツクス ジエイア' },
    ]);
    expect(kept).toHaveLength(3);
  });

  it('matches pairs one-to-one when short rows outnumber long rows', () => {
    const kept = Code.dedupeDuplicateImports_([
      { date: '2025-05-01', amount: -10000, category: '日用品/日用品', is_transfer: false, name: 'ドラッグストア' },
      { date: '2025-05-02', amount: -10000, category: '日用品/日用品', is_transfer: false, name: 'ドラッグストア' },
      { date: '2025-05-03', amount: -10000, category: '日用品/日用品', is_transfer: false, name: 'ドラッグストア 日用品セット' },
    ]);
    expect(kept).toHaveLength(2);
  });

  it('ignores income, transfers and rows without a usable month', () => {
    const entries = [
      { date: '2025-06-01', amount: 10000, category: '収入/給与', is_transfer: false, name: '会社' },
      { date: '2025-06-01', amount: 10000, category: '収入/給与', is_transfer: false, name: '会社 振込' },
      { date: '2025-06-01', amount: -10000, category: '振替', is_transfer: true, name: '口座' },
      { date: '2025-06-01', amount: -10000, category: '振替', is_transfer: true, name: '口座 移動' },
      { date: '', amount: -10000, category: '食費/食料品', is_transfer: false, name: '店舗' },
      { date: '', amount: -10000, category: '食費/食料品', is_transfer: false, name: '店舗 商品' },
      null,
    ];
    expect(Code.dedupeDuplicateImports_(entries)).toHaveLength(7);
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
