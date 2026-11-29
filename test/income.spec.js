import { describe, it, expect, vi, beforeEach } from 'vitest';
import { DUMMY_FAMILY_CONFIG_JSON } from './dummyFamilyConfig.js';

// Tests for action=income and parseIncomeValues_.
// The income figures live in a Google Sheets file named "income"
// in the data folder; SpreadsheetApp is mocked with fixed values.
describe('income', () => {
  let scriptProperties;
  let sheetValues;
  let incomeFilePresent;
  let uuidCounter;

  const lastJson = () => JSON.parse(global.ContentService.createTextOutput.mock.calls.at(-1)[0]);

  const importCode = async () => {
    vi.resetModules();
    return import('../src/Code.js');
  };

  const HEADER = [
    'year',
    'year_label',
    'payment',
    'after_deduction',
    'deductions_total',
    'withholding_tax',
    'social_insurance',
    'life_insurance_deduction',
    'housing_loan_deduction',
    'payer',
    'note',
  ];

  beforeEach(() => {
    vi.resetAllMocks();
    uuidCounter = 0;
    incomeFilePresent = true;
    sheetValues = [
      HEADER,
      [2025, '令和7年', 17720836, 15770836, 1981448, 3077600, 1981448, 0, 0, '楽天グループ株式会社', ''],
      [2010, '平成22年', '6582285', '4724000', '1577839', '8200', '817839', '0', '208900', '楽天株式会社', '入社の年'],
      ['', '', '', '', '', '', '', '', '', '', ''],
    ];

    scriptProperties = {
      DEBUG: 'false',
      NO_CACHE: 'false',
      AVAILABLE_GMAILS: 'allowed@example.com',
      GOOGLE_OAUTH_CLIENT_ID: 'client-id',
      FAMILY_CONFIG_JSON: DUMMY_FAMILY_CONFIG_JSON,
    };

    global.PropertiesService = {
      getScriptProperties: vi.fn(() => ({
        getProperty: vi.fn((key) => scriptProperties[key] ?? ''),
        setProperty: vi.fn((key, value) => {
          scriptProperties[key] = String(value);
        }),
      })),
    };

    global.UrlFetchApp = {
      fetch: vi.fn(() => ({
        getResponseCode: () => 200,
        getContentText: () =>
          JSON.stringify({
            iss: 'accounts.google.com',
            aud: 'client-id',
            exp: `${Math.floor(Date.now() / 1000) + 3600}`,
            email_verified: 'true',
            email: 'allowed@example.com',
            sub: 'sub-id',
          }),
      })),
    };

    global.MimeType = { CSV: 'text/csv' };

    const mockTextOutput = {
      setMimeType: vi.fn().mockReturnThis(),
      getContent: vi.fn(),
    };
    global.ContentService = {
      MimeType: { JSON: 'application/json' },
      createTextOutput: vi.fn().mockReturnValue(mockTextOutput),
    };

    const mockCache = { get: vi.fn(() => null), removeAll: vi.fn(), put: vi.fn() };
    global.CacheService = { getScriptCache: vi.fn(() => mockCache) };

    global.Utilities = {
      parseCsv: vi.fn((csv) => {
        if (!csv) return [[]];
        return csv
          .split('\n')
          .filter((line) => line.trim() !== '')
          .map((line) => line.split(','));
      }),
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      computeDigest: vi.fn((algo, str) =>
        Array.from({ length: 32 }, (_, i) => String(str).charCodeAt(i % String(str).length) % 128)),
      getUuid: vi.fn(() => `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`),
    };

    global.Logger = { log: vi.fn() };

    const iteratorOf = (files) => {
      let index = 0;
      return { hasNext: () => index < files.length, next: () => files[index++] };
    };
    const incomeFile = { getId: vi.fn(() => 'income-file-id'), getName: vi.fn(() => 'income') };
    const mockFolder = {
      getFiles: vi.fn(() => iteratorOf([])),
      getFilesByName: vi.fn((name) =>
        iteratorOf(name === 'income' && incomeFilePresent ? [incomeFile] : [])),
      createFile: vi.fn(),
    };
    global.DriveApp = { getFolderById: vi.fn(() => mockFolder) };

    global.SpreadsheetApp = {
      openById: vi.fn(() => ({
        getSheets: vi.fn(() => [
          { getDataRange: vi.fn(() => ({ getValues: vi.fn(() => sheetValues) })) },
        ]),
      })),
    };
  });

  it('returns the sheet rows, sorted by year with numbers parsed, to an authorized caller', async () => {
    const Code = await importCode();
    Code.doGet({
      parameter: { action: 'income' },
      headers: { Authorization: 'Bearer <redacted>' },
    });
    expect(lastJson()).toEqual({
      income: [
        {
          year: 2010,
          year_label: '平成22年',
          payment: 6582285,
          after_deduction: 4724000,
          deductions_total: 1577839,
          withholding_tax: 8200,
          social_insurance: 817839,
          life_insurance_deduction: 0,
          housing_loan_deduction: 208900,
          payer: '楽天株式会社',
          note: '入社の年',
        },
        {
          year: 2025,
          year_label: '令和7年',
          payment: 17720836,
          after_deduction: 15770836,
          deductions_total: 1981448,
          withholding_tax: 3077600,
          social_insurance: 1981448,
          life_insurance_deduction: 0,
          housing_loan_deduction: 0,
          payer: '楽天グループ株式会社',
          note: '',
        },
      ],
    });
  });

  it('returns an empty list when the income file does not exist', async () => {
    incomeFilePresent = false;
    const Code = await importCode();
    Code.doGet({
      parameter: { action: 'income' },
      headers: { Authorization: 'Bearer <redacted>' },
    });
    expect(lastJson()).toEqual({ income: [] });
  });

  it('rejects a caller with no credentials', async () => {
    const Code = await importCode();
    Code.doGet({ parameter: { action: 'income' }, headers: {} });
    expect(lastJson()).toEqual({ status: 401, error: 'missing id token' });
  });

  it('parseIncomeValues_ returns [] for missing or header-only values', async () => {
    const Code = await importCode();
    expect(Code.parseIncomeValues_(null)).toEqual([]);
    expect(Code.parseIncomeValues_([HEADER])).toEqual([]);
  });
});
