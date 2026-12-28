const FOLDER_ID = '19PDxxar-38XMlBiYC02lDb1bJh3wJRkh';

// Environment separation (staging): when the DATA_FOLDER_ID script
// property is set, all data and share-session files are read from that
// folder instead of the production folder above. When the property is
// unset, behavior is identical to production.
const dataFolderId_ = () => getScriptProperty_('DATA_FOLDER_ID') || FOLDER_ID;
const MAX_CACHE_DURATION_SECONDS = 21600;

// --- UrlFetch consumption metering ---
// Counts UrlFetchApp calls per Pacific-Time day (the daily UrlFetch
// quota resets at midnight Pacific Time) in script properties under
// urlfetch_count_YYYY-MM-DD, keeping the most recent 14 days. Read
// back via action=urlfetch_stats (owner authentication, or the
// dedicated URLFETCH_STATS_TOKEN stats-only token; see doGet).
// Metering is best-effort: a failure
// here must never break the main flow, and it uses no UrlFetch itself.
export const URLFETCH_COUNT_PREFIX_ = 'urlfetch_count_';

export const urlFetchPacificDate_ = (nowMs) => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const byType = {};
  parts.forEach((part) => { byType[part.type] = part.value; });
  return `${byType.year}-${byType.month}-${byType.day}`;
};

// Counts are buffered in execution memory and written to script
// properties only on flush: when 50 or more are pending, when the
// next fetch happens 10+ seconds after the first pending count and
// 20 or more are pending, when stats are read (any pending count),
// and at the exit of the main entry points (doGet/doPost and the
// main triggers) when 20 or more are pending. Below 20 pending at
// exit (or on the 10-second check) the counts are discarded without
// touching properties, so a one-fetch execution does no property
// read/write at all. Metering is therefore best-effort and
// under-counts small executions; it must never break the main flow.
// A flush is one getProperty + one setProperty per pending day
// (normally one day), held under the script lock so concurrent
// executions cannot overwrite each other's increments.
let urlFetchPending_ = {};
let urlFetchPendingTotal_ = 0;
let urlFetchPendingSinceMs_ = 0;
let urlFetchPrunedDate_ = '';

// Flush minimum is 1 (2026-12-28): with a minimum of 20, small
// executions dropped their counts, so recorded totals could not
// explain account-wide UrlFetch quota exhaustion (ai-gas #64).
const URLFETCH_FLUSH_MIN_PENDING_ = 1;

const discardUrlFetchPending_ = () => {
  urlFetchPending_ = {};
  urlFetchPendingTotal_ = 0;
  urlFetchPendingSinceMs_ = 0;
};

export const flushUrlFetchCount_ = () => {
  let lock = null;
  let lockAcquired = false;
  try {
    if (!urlFetchPendingTotal_) return true;
    if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) return false;
    // Serialize the get+set below under the script lock so concurrent
    // executions cannot read the same current value and overwrite
    // each other's increments. If this execution already holds the
    // script lock, the flush is already serialized and must not
    // release the outer lock. If the lock cannot be obtained
    // quickly, discard the pending counts (best-effort under-count)
    // rather than block the main flow or write unlocked. Where
    // LockService is unavailable (tests, other environments), flush
    // without it instead of breaking.
    try {
      if (typeof LockService !== 'undefined' && LockService && LockService.getScriptLock) {
        lock = LockService.getScriptLock();
      }
    } catch (err) { lock = null; }
    if (lock && typeof lock.tryLock === 'function') {
      let alreadyHeld = false;
      try {
        alreadyHeld = typeof lock.hasLock === 'function' && lock.hasLock();
      } catch (err) { alreadyHeld = false; }
      if (!alreadyHeld) {
        let obtained = false;
        try { obtained = lock.tryLock(1000); } catch (err) { obtained = false; }
        if (!obtained) {
          discardUrlFetchPending_();
          return false;
        }
        lockAcquired = true;
      }
    }
    const properties = PropertiesService.getScriptProperties();
    Object.keys(urlFetchPending_).sort().forEach((date) => {
      const key = 'urlfetch_count_' + date;
      const current = parseInt(properties.getProperty(key) || '0', 10);
      properties.setProperty(key, String((Number.isNaN(current) ? 0 : current) + urlFetchPending_[date]));
      urlFetchPendingTotal_ -= urlFetchPending_[date];
      delete urlFetchPending_[date];
    });
    if (!urlFetchPendingTotal_) urlFetchPendingSinceMs_ = 0;
    // Prune keys older than the most recent 14 days (today + 13),
    // at most once per Pacific day per execution.
    const today = urlFetchPacificDate_(Date.now());
    if (urlFetchPrunedDate_ !== today && properties.getProperties && properties.deleteProperty) {
      urlFetchPrunedDate_ = today;
      const cutoffMs = Date.parse(`${today}T00:00:00Z`) - 13 * 24 * 60 * 60 * 1000;
      Object.keys(properties.getProperties() || {}).forEach((k) => {
        const match = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
        if (match && Date.parse(`${match[1]}T00:00:00Z`) < cutoffMs) {
          properties.deleteProperty(k);
        }
      });
    }
    return !urlFetchPendingTotal_;
  } catch (err) { /* metering must never break the main flow */ return false; } finally {
    if (lockAcquired && lock && typeof lock.releaseLock === 'function') {
      try { lock.releaseLock(); } catch (err) { /* ignore */ }
    }
  }
};

// Entry-point exit flush: only write properties when at least 20
// counts are pending. Smaller pending counts are discarded, so a
// one-fetch execution does no property read/write at all; metering
// is best-effort and under-counts such small executions.
export const flushUrlFetchCountAtExit_ = () => {
  if (urlFetchPendingTotal_ < URLFETCH_FLUSH_MIN_PENDING_) {
    discardUrlFetchPending_();
    return true;
  }
  return flushUrlFetchCount_();
};

export const meterUrlFetch_ = (count) => {
  try {
    const n = Math.floor(Number(count));
    if (!Number.isFinite(n) || n < 1) return;
    const nowMs = Date.now();
    if (urlFetchPendingTotal_ >= URLFETCH_FLUSH_MIN_PENDING_ && urlFetchPendingSinceMs_
      && nowMs - urlFetchPendingSinceMs_ >= 10000
      && !flushUrlFetchCount_()) {
      // Back off after a failed flush instead of retrying the
      // property write on every following fetch.
      urlFetchPendingSinceMs_ = nowMs;
    }
    if (!urlFetchPendingTotal_) urlFetchPendingSinceMs_ = nowMs;
    const date = urlFetchPacificDate_(nowMs);
    urlFetchPending_[date] = (urlFetchPending_[date] || 0) + n;
    urlFetchPendingTotal_ += n;
    if (urlFetchPendingTotal_ >= 50) flushUrlFetchCount_();
  } catch (err) { /* metering must never break the main flow */ }
};

export const urlFetchStats_ = () => {
  flushUrlFetchCount_();
  const counts = {};
  try {
    if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) return counts;
    const all = PropertiesService.getScriptProperties().getProperties() || {};
    Object.keys(all).sort().forEach((k) => {
      const match = k.match(/^urlfetch_count_(\d{4}-\d{2}-\d{2})$/);
      if (match) {
        const n = parseInt(all[k], 10);
        counts[match[1]] = Number.isNaN(n) ? 0 : n;
      }
    });
  } catch (err) { /* return whatever was collected */ }
  return counts;
};

export const fetchMetered_ = (...args) => {
  meterUrlFetch_(1);
  return UrlFetchApp.fetch(...args);
};

const FORMAT_RULES = [
  {
    match: (typeName) => typeName === 'breakdown-liability' || typeName === 'breakdown',
    remove: ['timestamp', 'amount_text_num', 'percentage_text_num'],
  },
  {
    match: (typeName) => typeName.startsWith('details__liability'),
    remove: ['timestamp', 'detail_id', 'table_index', '残高_yen'],
  },
  {
    match: (typeName) => typeName === 'total-liability',
    remove: ['timestamp', 'total_text_num'],
  },
  {
    match: (typeName) => typeName === 'assetClassRatio',
    remove: ['timestamp'],
    transform: (item) => {
      if (Object.prototype.hasOwnProperty.call(item, 'y')) {
        item.amount_yen = item.y;
        delete item.y;
      }
    },
  },
  {
    match: (typeName) => typeName.startsWith('details__portfolio'),
    remove: ['timestamp', 'detail_id', 'table_index'],
  },
];

// --- Temporary share sessions (temporary access links) ---
// A logged-in owner can issue a URL token that grants read-only access for
// SHARE_TTL_SECONDS without a Google account. Sessions are stored as JSON
// records in a file kept in the same Drive folder as the data files
// (token hashes only, never raw tokens), which doubles as an audit log.
// The share file is never exposed as data.

const SHARE_FILE_NAME = 'asset-share-sessions.json';
// One month, so the owner can hand out a link well before it is needed.
const SHARE_TTL_SECONDS = 30 * 24 * 60 * 60;

const findDataFile_ = fileName => {
  const folder = DriveApp.getFolderById(dataFolderId_());
  const files = folder.getFilesByName(fileName);
  return files.hasNext() ? files.next() : null;
};

const readSessionRecords_ = fileName => {
  const file = findDataFile_(fileName);
  if (!file) {
    return [];
  }
  try {
    const records = JSON.parse(file.getBlob().getDataAsString());
    return Array.isArray(records) ? records : [];
  } catch (e) {
    // A corrupt session file is treated as having no sessions.
    return [];
  }
};

const writeSessionRecords_ = (fileName, records) => {
  const content = JSON.stringify(records);
  const file = findDataFile_(fileName);
  if (file) {
    file.setContent(content);
    return;
  }
  DriveApp.getFolderById(dataFolderId_()).createFile(fileName, content, 'application/json');
};

const hashShareToken_ = token =>
  Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(token))
    .map(byte => ((byte % 256) + 256) % 256)
    .map(byte => byte.toString(16).padStart(2, '0'))
    .join('');

const revokeActiveSessions_ = (records, nowIso) => {
  records.forEach(record => {
    if (!record.revoked_at && record.expires_at && record.expires_at > nowIso) {
      record.revoked_at = nowIso;
    }
  });
};

const issueSession_ = (fileName, tokenKey, { revokePrevious = true } = {}) => {
  const now = new Date();
  const nowIso = now.toISOString();
  const expiresIso = new Date(now.getTime() + SHARE_TTL_SECONDS * 1000).toISOString();
  const records = readSessionRecords_(fileName);
  if (revokePrevious) {
    revokeActiveSessions_(records, nowIso);
  }
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  records.push({
    token_hash: hashShareToken_(token),
    issued_at: nowIso,
    expires_at: expiresIso,
    revoked_at: '',
    access_count: 0,
    last_accessed_at: '',
  });
  writeSessionRecords_(fileName, records);
  return {
    [tokenKey]: token,
    issued_at: nowIso,
    expires_at: expiresIso,
    ttl_seconds: SHARE_TTL_SECONDS,
  };
};

const issueShareSession_ = () => issueSession_(SHARE_FILE_NAME, 'share_token');

const revokeShareSession_ = () => {
  const records = readSessionRecords_(SHARE_FILE_NAME);
  revokeActiveSessions_(records, new Date().toISOString());
  writeSessionRecords_(SHARE_FILE_NAME, records);
  return { revoked: true };
};

// The access bookkeeping (access_count / last_accessed_at) is
// refreshed at most once per this interval per session. Writing the
// session file back to Drive on every validated request costs
// seconds in Apps Script, and nothing reads those fields for
// decisions, so an approximate count is fine.
const SESSION_ACCESS_WRITE_INTERVAL_MS = 60 * 60 * 1000;

const validateSessionToken_ = (fileName, token) => {
  if (!token) {
    return null;
  }
  const hash = hashShareToken_(token);
  const records = readSessionRecords_(fileName);
  const now = new Date();
  const nowIso = now.toISOString();
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.token_hash !== hash) {
      continue;
    }
    if (record.revoked_at) {
      return null;
    }
    if (!record.expires_at || record.expires_at <= nowIso) {
      return null;
    }
    const lastAccessMs = Date.parse(record.last_accessed_at || '');
    if (
      !Number.isFinite(lastAccessMs)
      || now.getTime() - lastAccessMs >= SESSION_ACCESS_WRITE_INTERVAL_MS
    ) {
      record.access_count = Number(record.access_count || 0) + 1;
      record.last_accessed_at = nowIso;
      writeSessionRecords_(fileName, records);
    }
    return { expires_at: record.expires_at };
  }
  return null;
};

const validateShareToken_ = token => validateSessionToken_(SHARE_FILE_NAME, token);

// --- Owner sessions (long-lived sign-in) ---
// Google ID tokens expire after about an hour, which used to drop the
// owner back at the sign-in gate. After a Google sign-in the frontend
// exchanges the ID token for one of these 30-day owner sessions (same
// storage scheme as share sessions, separate file) and uses it for all
// later calls. Owner sessions coexist across devices: issuing a new
// one does not revoke the previous ones, and the frontend revokes its
// own session on logout.

const OWNER_FILE_NAME = 'asset-owner-sessions.json';

const issueOwnerSession_ = () =>
  issueSession_(OWNER_FILE_NAME, 'session_token', { revokePrevious: false });

const validateOwnerToken_ = token => validateSessionToken_(OWNER_FILE_NAME, token);

const revokeOwnerSession_ = token => {
  if (token) {
    const hash = hashShareToken_(token);
    const records = readSessionRecords_(OWNER_FILE_NAME);
    const nowIso = new Date().toISOString();
    let changed = false;
    records.forEach(record => {
      if (record.token_hash === hash && !record.revoked_at) {
        record.revoked_at = nowIso;
        changed = true;
      }
    });
    if (changed) {
      writeSessionRecords_(OWNER_FILE_NAME, records);
    }
  }
  return { revoked: true };
};

// Owner proof for owner-only actions: a valid Google ID token, or a
// live owner session token (the post-sign-in steady state).
const requireOwnerAuth_ = e => {
  const sessionToken = e?.parameter?.session_token;
  if (sessionToken && validateOwnerToken_(sessionToken)) {
    return;
  }
  verifyGoogleIdTokenOrThrow_(extractIdToken_(e));
};

// --- Monthly snapshots ---
// Once a month, the headline figures (total assets, total liabilities,
// net assets, cash, risk assets, and the trailing-12-month averages of
// living cost and income) are recorded as one row in snapshots.csv in
// the same data folder. Because the file is a CSV in the data folder,
// the generic CSV pipeline already returns it in the API response under
// the "snapshots" key, so no response plumbing is needed. Rows are
// upserted by month: re-running for an existing month replaces its row
// instead of appending a duplicate.

const SNAPSHOT_FILE_NAME = 'snapshots.csv';
const SNAPSHOT_HEADERS = [
  'month',
  'total_assets',
  'total_liabilities',
  'net_assets',
  'cash',
  'risk_assets',
  'living_cost_12m_avg',
  'income_12m_avg',
];
// Category names in breakdown.csv are the ones Money Forward emits,
// which differ from the labels the client displays (the front end
// shows '現金・預金' for what the data calls '預金・現金'). The
// matching below is against the names in the data.
const SNAPSHOT_CASH_CATEGORY = '預金・現金';
// Risk assets are summed from exact category names, plus a prefix
// match for equities so that variants such as '株式(現物)' and a
// future '株式(信用)' are all included.
const SNAPSHOT_RISK_CATEGORIES = ['投資信託', '年金', '暗号資産'];
const SNAPSHOT_RISK_CATEGORY_PREFIX = '株式';

const isSnapshotRiskCategory_ = (category) =>
  category.startsWith(SNAPSHOT_RISK_CATEGORY_PREFIX)
  || SNAPSHOT_RISK_CATEGORIES.includes(category);

// Expense classification keywords. These mirror the client-side rules
// in freddiefujiwara/asset (src/domain/cashFlow/classifiers.js and
// constants.js) so the averages recorded here match the figures the
// cash-flow screen displays. The dashboard RSS builders further
// below classify with the same two lists.
const SNAPSHOT_FIXED_CATEGORY_KEYWORDS = [
  '住宅/ローン返済',
  '住宅/管理費',
  '水道・光熱費',
  '教養・教育/学費',
  '保険/',
  '通信費/',
  '健康・医療/',
  '食費/食費',
  '食費/食料品',
  '日用品/',
  '衣服・美容/美容院・理髪',
];
const SNAPSHOT_EXCLUDE_CATEGORY_KEYWORDS = [
  'カード引き落とし',
  'ATM引き出し',
  '電子マネー',
  '使途不明金',
  '収入/',
];

// Text read from an outside value (a CSV field, a feed entry, a
// cached JSON field): strings pass through and numbers /
// booleans stringify as String() always did; anything else —
// objects, arrays, and values whose toString is not callable
// (producible via JSON, e.g. {"toString": []}), for which
// String() throws — reads as empty instead of killing the
// whole payload or leaking "[object Object]".
const outsideText_ = (value) =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : '';

const parseYenValue_ = (value) => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value !== 'string') {
    return 0;
  }
  const number = Number(value.replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(number) ? number : 0;
};

// A transaction amount read from an entry: finite numbers and
// numeric strings count; anything else (booleans, arrays,
// objects) reads as 0 instead of being coerced into an
// invented amount by a bare Number().
const snapshotAmountValue_ = (value) => {
  const number =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : 0;
  return Number.isFinite(number) ? number : 0;
};

// Investments are not spending: business investments (the 事業投資
// category) and crypto spot purchases (現物取引 in the entry name —
// Rakuten Wallet's wording) are money placed, not money consumed.
// Both the cash-out total and the living-cost classification leave
// them out so the two views agree.
const isInvestmentEntry_ = (item) => {
  if (outsideText_(item?.category).includes('事業投資')) {
    return true;
  }
  return outsideText_(item?.name).includes('現物取引');
};

export function classifySnapshotExpenseType_(item) {
  // The exclusion rules live in the cash-out definition
  // (isExcludedFromCashOut_); this classification only adds the
  // living-cost split on top of it. Special expenses are real
  // spending, so the cash-out total keeps them, but they are not
  // living cost and stay out here.
  if (isExcludedFromCashOut_(item)) return 'exclude';
  const category = outsideText_(item?.category);
  if (category.startsWith('特別な支出')) return 'exclude';
  if (SNAPSHOT_FIXED_CATEGORY_KEYWORDS.some((keyword) => category.includes(keyword))) {
    return 'fixed';
  }
  return 'variable';
}

const snapshotMonthWindow_ = (monthKey) => {
  const months = [];
  for (let offset = 11; offset >= 0; offset -= 1) {
    months.push(dashboardAddMonthsToMonthKey_(monthKey, -offset));
  }
  return months;
};

/**
 * Trailing-12-month averages of income and living cost (fixed +
 * variable expenses), over the 12 months ending at monthKey
 * ('YYYY-MM'). Months without any non-transfer entries do not count
 * toward the divisor, mirroring the client-side aggregation.
 */
export function computeSnapshotAverages_(mfcfEntries, monthKey) {
  const windowMonths = new Set(snapshotMonthWindow_(monthKey));
  const monthly = {};

  dedupeDuplicateImports_(mfcfEntries).forEach((item) => {
    if (item?.is_transfer) {
      return;
    }
    const month = outsideText_(item?.date).slice(0, 7);
    if (!windowMonths.has(month)) {
      return;
    }
    if (!monthly[month]) {
      monthly[month] = { income: 0, livingCost: 0 };
    }
    const amount = snapshotAmountValue_(item?.amount);
    if (amount > 0) {
      monthly[month].income += amount;
    } else if (amount < 0) {
      const type = classifySnapshotExpenseType_(item);
      if (type === 'fixed' || type === 'variable') {
        monthly[month].livingCost += Math.abs(amount);
      }
    }
  });

  const months = Object.keys(monthly);
  if (months.length === 0) {
    return { livingCostAverage: 0, incomeAverage: 0, monthCount: 0 };
  }

  const incomeTotal = months.reduce((sum, month) => sum + monthly[month].income, 0);
  const livingCostTotal = months.reduce((sum, month) => sum + monthly[month].livingCost, 0);

  return {
    livingCostAverage: Math.round(livingCostTotal / months.length),
    incomeAverage: Math.round(incomeTotal / months.length),
    monthCount: months.length,
  };
}

/**
 * Build one snapshot row for monthKey ('YYYY-MM') from the same data
 * the API serves: total assets is the sum of the breakdown rows (the
 * same total the balance sheet shows), and total liabilities is the
 * total-liability figure.
 */
export function computeSnapshotRow_(allData, mfcfEntries, monthKey) {
  const breakdown = Array.isArray(allData?.breakdown) ? allData.breakdown : [];
  let totalAssets = 0;
  let cash = 0;
  let riskAssets = 0;

  breakdown.forEach((row) => {
    const amount = parseYenValue_(row?.amount_yen);
    totalAssets += amount;
    const category = outsideText_(row?.category);
    if (category === SNAPSHOT_CASH_CATEGORY) {
      cash += amount;
    }
    if (isSnapshotRiskCategory_(category)) {
      riskAssets += amount;
    }
  });

  const liabilityRows = Array.isArray(allData?.['total-liability'])
    ? allData['total-liability']
    : [];
  const totalLiabilities = liabilityRows.length > 0
    ? parseYenValue_(liabilityRows[0]?.total_yen)
    : 0;

  const averages = computeSnapshotAverages_(mfcfEntries, monthKey);

  return {
    month: monthKey,
    total_assets: totalAssets,
    total_liabilities: totalLiabilities,
    net_assets: totalAssets - totalLiabilities,
    cash,
    risk_assets: riskAssets,
    living_cost_12m_avg: averages.livingCostAverage,
    income_12m_avg: averages.incomeAverage,
  };
}

const snapshotRowToCsvLine_ = (row) =>
  SNAPSHOT_HEADERS.map((header) => String(row[header] ?? '')).join(',');

/**
 * Insert the row into snapshots.csv, replacing the existing row for
 * the same month when present. Data lines are kept sorted by month.
 */
export function upsertSnapshotRow_(row) {
  const file = findDataFile_(SNAPSHOT_FILE_NAME);
  const existingLines = file
    ? file.getBlob().getDataAsString('UTF-8').split('\n').filter((line) => line.trim() !== '')
    : [];
  const dataLines = existingLines.filter(
    (line, index) => !(index === 0 && line.startsWith('month,')),
  );

  const monthPrefix = `${row.month},`;
  const existingIndex = dataLines.findIndex((line) => line.startsWith(monthPrefix));
  if (existingIndex >= 0) {
    dataLines[existingIndex] = snapshotRowToCsvLine_(row);
  } else {
    dataLines.push(snapshotRowToCsvLine_(row));
  }
  dataLines.sort();

  const content = `${[SNAPSHOT_HEADERS.join(','), ...dataLines].join('\n')}\n`;
  if (file) {
    file.setContent(content);
  } else {
    DriveApp.getFolderById(dataFolderId_()).createFile(SNAPSHOT_FILE_NAME, content, 'text/csv');
  }
  return row;
}

const formatMonthKey_ = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

const normalizeSnapshotMonthKey_ = (monthKey) => {
  if (monthKey === undefined || monthKey === null || monthKey === '') {
    return formatMonthKey_(new Date());
  }
  const normalized = String(monthKey).trim();
  const dashed = normalized.match(/^(\d{4})-(\d{2})$/);
  if (dashed && Number(dashed[2]) >= 1 && Number(dashed[2]) <= 12) {
    return normalized;
  }
  const compact = normalized.match(/^(\d{4})(\d{2})$/);
  if (compact && Number(compact[2]) >= 1 && Number(compact[2]) <= 12) {
    return `${compact[1]}-${compact[2]}`;
  }
  throw new Error(`invalid month key: ${monthKey}`);
};

/**
 * Create (or refresh) the snapshot row for the given month. Accepts
 * 'YYYY-MM' or 'YYYYMM'; with no argument it targets the current
 * month, which is how the first row is created manually from the
 * Apps Script editor.
 */
export function createSnapshotForMonth(monthKey) {
  const targetMonth = normalizeSnapshotMonthKey_(monthKey);
  const allData = getAllCsvDataInFolder_();
  const mfcfEntries = getAllXmlDataEntries_();
  const row = computeSnapshotRow_(allData, mfcfEntries, targetMonth);
  upsertSnapshotRow_(row);
  return row;
}

/**
 * Monthly trigger entry point: records the previous month's snapshot.
 * Run on the 1st of each month, after the source data files have been
 * refreshed for the new month.
 */
export function createMonthlySnapshot() {
  try {
    const now = new Date();
    const previousMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    return createSnapshotForMonth(formatMonthKey_(previousMonth));
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

/**
 * One-time setup helper: run this once from the Apps Script editor to
 * (re)install the monthly time-driven trigger for createMonthlySnapshot
 * (1st of each month, 07:00-08:00, project time zone). Existing
 * triggers for the same handler are removed first.
 */
export function installMonthlySnapshotTrigger() {
  return installMonthlyTrigger_('createMonthlySnapshot', 1);
}

// Shared installer for the monthly time-driven triggers:
// removes existing triggers for the handler, then installs a
// fresh one on the given day of month at 07:00-08:00 (project
// time zone).
const installMonthlyTrigger_ = (handler, monthDay) => {
  ScriptApp.getProjectTriggers()
    .filter((trigger) => trigger.getHandlerFunction() === handler)
    .forEach((trigger) => ScriptApp.deleteTrigger(trigger));

  const trigger = ScriptApp.newTrigger(handler)
    .timeBased()
    .onMonthDay(monthDay)
    .atHour(7)
    .create();

  return {
    installed: true,
    handler,
    triggerId: trigger.getUniqueId(),
  };
};

// Only one rebuild runs at a time: the 15-minute poller, the
// monthly snapshot, the region-weights updater and the manual
// endpoints can all reach preCacheAll in the same minute, and
// concurrent rebuilds just multiply the Drive reads. A caller
// that finds the lock taken gets { status: false, skipped: true }
// and leaves the warming to the run already in progress.
function getScriptLock_() {
  if (typeof LockService === 'undefined' || !LockService.getScriptLock) {
    return null;
  }
  return LockService.getScriptLock();
}

// Like blog-gas, stop starting work at five minutes. Leave a short
// window to publish finished results and a reserve for in-flight GAS calls.
const PRE_CACHE_WORK_MS = 300000;
const PRE_CACHE_PUBLISH_MS = 330000;
class PreCacheDeadline_ extends Error {}

export function preCacheAll() {
  const start = Date.now();
  const lock = getScriptLock_();
  if (lock && !lock.tryLock(0)) {
    return { status: false, skipped: true };
  }
  const cachedKeys = [];
  const checkTime = (limit) => {
    if (Date.now() - start >= limit) throw new PreCacheDeadline_();
  };
  const checkWork = () => checkTime(PRE_CACHE_WORK_MS);
  const checkPublish = () => checkTime(PRE_CACHE_PUBLISH_MS);
  let stage = 'CSV';
  try {
    checkWork();
    const allData = entriesToObject_(getAllCsvDataEntries_(checkWork));
    checkWork();
    stage = 'XML';
    const xmlDataByMonth = getAllXmlDataEntriesByMonth_(checkWork);
    const mfcfKeys = xmlDataByMonth.map((item) => item.key);
    const allXmlEntries = xmlDataByMonth.flatMap((item) => item.entries);
    checkWork();
    stage = 'aggregation';
    const monthlyLiving = buildMfcfMonthlyLiving_(allXmlEntries);
    checkWork();
    const fullPayload = attachMfcfEntries_(allData, allXmlEntries, 'full', monthlyLiving);
    const cache = CacheService.getScriptCache();

    // The two scopes are independent publication units. Both need all
    // source files: even recent includes the full monthly totals.
    for (const scope of ['recent', 'full']) {
      stage = scope;
      if (scope === 'recent') checkPublish();
      else checkWork();
      const payload = scope === 'recent'
        ? { ...fullPayload, mfcf: filterRecentMfcfEntries_(fullPayload.mfcf), mfcfScope: 'recent' }
        : fullPayload;
      const json = JSON.stringify(payload);
      cacheAssembledPayload_(cache, scope, String(start), json, checkPublish, cachedKeys);
    }

    stage = 'part caches';
    checkWork();
    const cashOut = buildYearlyCashOut_(allXmlEntries);
    const parts = {
      '0': JSON.stringify(allData),
      mfcf: JSON.stringify(mfcfKeys),
      mfcfMonthlyLiving: JSON.stringify(monthlyLiving),
      ...Object.fromEntries(xmlDataByMonth.map(({ key, entries }) => [key, JSON.stringify(entries)])),
    };
    // Oversize values can't be written to Script Cache. Don't publish a
    // part set with holes; the assembled JSON and Drive copies still work.
    const writableParts = Object.values(parts).every(fitsScriptCache_) ? parts : {};
    writableParts[CASH_OUT_CACHE_KEY] = JSON.stringify(cashOut);
    if (!fitsScriptCache_(writableParts[CASH_OUT_CACHE_KEY])) delete writableParts[CASH_OUT_CACHE_KEY];
    checkPublish();
    if (Object.keys(writableParts).length) {
      cache.putAll(writableParts, MAX_CACHE_DURATION_SECONDS);
      cachedKeys.push(...Object.keys(writableParts));
    }
    checkPublish();
    cache.removeAll([TREEMAP_URL_CACHE_KEY]);
    checkPublish();
    setScriptProperty_(CACHE_WARMED_AT_PROPERTY, String(Date.now()));
    return { status: true, cachedKeys };
  } catch (e) {
    if (!(e instanceof PreCacheDeadline_)) throw e;
    Logger.log(`preCacheAll deferred at ${stage}; elapsed=${Date.now() - start}ms; cache keys written=${cachedKeys.length}`);
    // Don't mark the cache or poller's source batch warm. The next run
    // retries; anything not fully assembled keeps its last-good value.
    return { status: false, deferred: true, cachedKeys };
  } finally {
    if (lock) lock.releaseLock();
    flushUrlFetchCountAtExit_();
  }
}

const fitsScriptCache_ = (value) => value.length <= 30000
  || encodeURIComponent(value).replace(/%[0-9A-F]{2}/g, 'x').length <= 100000;

// --- Assembled payload cache ---
// On top of the per-part caches above, the two response bodies
// (full / recent) are cached as ready-made JSON strings, split
// into chunks because CacheService caps one value at 100KB.
// doGet then only concatenates the chunks and injects the
// request-dependent flags (no_cache / _share) instead of parsing
// and re-stringifying hundreds of KB per request. Chunk size is
// in characters; even at 3 bytes per character a chunk stays
// under the 100KB cap.
const PAYLOAD_CHUNK_CHARS = 30000;
const PAYLOAD_META_KEY = 'payload:meta';
const payloadScopeMetaKey_ = (scope) => `payload:${scope}:meta`;
const payloadChunkKey_ = (scope, index, generation) => generation
  ? `payload:${scope}:${generation}:${index}` : `payload:${scope}:${index}`;

// Last-good copies of the assembled payloads, kept as plain
// files in the data folder. Script Cache dies of old age after
// six hours; when a request then finds the cache cold, serving
// the Drive copy (one file read, seconds) beats rebuilding
// everything from the source files on the request path
// (minutes). The copies are refreshed by every preCacheAll, so
// they are at most one warm-up behind.
const PAYLOAD_SNAPSHOT_FILE_NAMES_ = {
  full: 'payload-cache-full.json',
  recent: 'payload-cache-recent.json',
};

// Best-effort: the Drive copy is only a fallback, so a write
// failure must never fail the warm-up itself.
function writePayloadSnapshot_(scope, json, checkPublish) {
  try {
    const fileName = PAYLOAD_SNAPSHOT_FILE_NAMES_[scope];
    if (!fileName) {
      return;
    }
    const file = findDataFile_(fileName);
    checkPublish();
    if (file) {
      file.setContent(json);
      return;
    }
    DriveApp.getFolderById(dataFolderId_()).createFile(fileName, json, 'application/json');
  } catch (e) {
    if (e instanceof PreCacheDeadline_) throw e;
    Logger.log(`writePayloadSnapshot_ failed (${scope}): ${e.message}`);
  }
}

function getPayloadSnapshotJson_(scope) {
  try {
    const fileName = PAYLOAD_SNAPSHOT_FILE_NAMES_[scope];
    if (!fileName) {
      return null;
    }
    const file = findDataFile_(fileName);
    if (!file) {
      return null;
    }
    const json = file.getBlob().getDataAsString('UTF-8');
    return json && json.startsWith('{') ? json : null;
  } catch (e) {
    return null;
  }
}

export function splitPayloadChunks_(json) {
  const chunks = [];
  for (let start = 0; start < json.length; start += PAYLOAD_CHUNK_CHARS) {
    chunks.push(json.slice(start, start + PAYLOAD_CHUNK_CHARS));
  }
  return chunks.length > 0 ? chunks : [''];
}

function cacheAssembledPayload_(cache, scope, generation, json, checkPublish, writtenKeys) {
  const chunks = splitPayloadChunks_(json);
  const values = Object.fromEntries(chunks.map((chunk, index) => [payloadChunkKey_(scope, index, generation), chunk]));
  checkPublish();
  // Write new chunks under a separate generation before switching this
  // scope's pointer. A stopped write cannot mix old and new chunks.
  cache.putAll(values, MAX_CACHE_DURATION_SECONDS);
  checkPublish();
  const metaKey = payloadScopeMetaKey_(scope);
  cache.put(metaKey, JSON.stringify({ count: chunks.length, generation }), MAX_CACHE_DURATION_SECONDS);
  writtenKeys.push(metaKey, ...Object.keys(values));
  checkPublish();
  writePayloadSnapshot_(scope, json, checkPublish);
}

// The assembled response JSON for the scope, or null when the
// payload cache is incomplete (caller falls back to the parts).
function getAssembledPayloadJson_(scope) {
  try {
    const scoped = getCacheValue_(payloadScopeMetaKey_(scope));
    const meta = scoped === null ? null : JSON.parse(scoped);
    // Allow the cache produced by the previous deployment to expire
    // naturally; existing cached responses work immediately after deploy.
    const legacy = meta ? null : JSON.parse(getCacheValue_(PAYLOAD_META_KEY));
    const count = Number(meta?.count ?? legacy?.[scope]) || 0;
    if (count <= 0) {
      return null;
    }
    let json = '';
    for (let index = 0; index < count; index += 1) {
      const chunk = getCacheValue_(payloadChunkKey_(scope, index, meta?.generation));
      if (chunk === null) {
        return null;
      }
      json += chunk;
    }
    return json;
  } catch (e) {
    return null;
  }
}

// Inject the request-dependent flags into an assembled payload
// string: the cached body deliberately omits no_cache and _share
// (compare withNoCacheFlag_ / withShareFlag_ on the object path).
function injectResponseFlags_(json, shareSession) {
  const flags = shareSession
    ? `,"no_cache":false,"_share":{"expires_at":${JSON.stringify(shareSession.expires_at)}}`
    : ',"no_cache":false';
  return `${json.slice(0, -1)}${flags}}`;
}

export function doGet(e) {
  try {
    const parameters = e?.parameter;

    let shareSession = null;

    const action = parameters?.action;

    // The dashboard RSS has its own token gate (it carries real
    // amounts) and sits outside the session / ID-token auth.
    if (action === 'dashboard_rss') {
      return serveDashboardRss_(parameters);
    }

    // Cache warming for the data-refresh job has its own token
    // gate too: the job runs outside any user session, so it
    // cannot use the ID-token auth that guards f=preCacheAll.
    if (action === 'warm_cache') {
      return serveWarmCache_(parameters);
    }

    // The treemap link for reader-gas has its own token gate
    // too (service-to-service, no user session).
    if (action === 'treemap_url') {
      return serveTreemapUrl_(parameters);
    }

    if (action === 'exchange_session') {
      verifyGoogleIdTokenOrThrow_(extractIdToken_(e));
      return createJsonResponse_(JSON.stringify(issueOwnerSession_()));
    }

    if (action === 'revoke_session') {
      return createJsonResponse_(
        JSON.stringify(revokeOwnerSession_(parameters?.session_token || '')),
      );
    }

    if (action === 'issue_share' || action === 'revoke_share') {
      requireOwnerAuth_(e);
      return createJsonResponse_(
        JSON.stringify(action === 'issue_share' ? issueShareSession_() : revokeShareSession_()),
      );
    }

    // UrlFetch consumption counts: owner authentication (session
    // token or ID token, like issue_share; share tokens do not
    // qualify), or the dedicated stats-only token
    // (URLFETCH_STATS_TOKEN script property, same pattern as
    // statusboard-gas and the dashboard RSS / warm_cache gates
    // above) so a collector needs no live owner session. The
    // stats token opens nothing else and fails closed while the
    // property is unset (hasValidToken_).
    if (action === 'urlfetch_stats') {
      if (!hasValidToken_(parameters, 'URLFETCH_STATS_TOKEN')) {
        requireOwnerAuth_(e);
      }
      return createJsonResponse_(JSON.stringify({ ok: true, counts: urlFetchStats_() }));
    }

    if (parameters?.session_token) {
      if (!validateOwnerToken_(parameters.session_token)) {
        throw new Error('session expired or invalid');
      }
    } else if (parameters?.share_token) {
      shareSession = validateShareToken_(parameters.share_token);
      if (!shareSession) {
        throw new Error('share session expired or invalid');
      }
    } else {
      verifyGoogleIdTokenOrThrow_(extractIdToken_(e));
    }

    if (action === 'family_config') {
      return createJsonResponse_(JSON.stringify(getFamilyConfig_()));
    }

    if (action === 'income') {
      return createJsonResponse_(
        JSON.stringify({
          income: getIncomeRows_(),
          cash_out: getYearlyCashOut_(),
        }),
      );
    }

    // Cache warming rebuilds the whole aggregated cache from Drive;
    // it sits behind the same authentication as the data itself so an
    // anonymous caller cannot burn the script quota with it. (The
    // preCacheAll function itself stays callable from the editor and
    // from time-driven triggers, which run as the owner.)
    if (parameters?.f === 'preCacheAll') {
      return createJsonResponse_(JSON.stringify(preCacheAll()));
    }

    // scope=recent narrows the mfcf rows to the latest two months
    // (the home screen's range); the trailing-12-month living-cost
    // totals still travel in mfcfMonthlyLiving. Anything else
    // (including no scope) is the full response, as before.
    const scope = parameters?.scope === 'recent' ? 'recent' : 'full';

    if (isNoCacheMode_()) {
      return createLiveDataResponse_(shareSession, scope);
    }

    const assembledJson = getAssembledPayloadJson_(scope);
    if (assembledJson !== null) {
      return createJsonResponse_(injectResponseFlags_(assembledJson, shareSession));
    }

    const cachedData = getAggregatedCachedData_(scope);
    if (cachedData !== null) {
      return createJsonResponse_(
        JSON.stringify(withShareFlag_(withNoCacheFlag_(cachedData, false), shareSession)),
      );
    }

    // Both cache layers are cold. Serve the last-good Drive
    // copy instead of rebuilding from the source files here:
    // the live build takes minutes, and every concurrent
    // request would start its own. The 15-minute poller
    // re-warms the cache in the background.
    const snapshotJson = getPayloadSnapshotJson_(scope);
    if (snapshotJson !== null) {
      return createJsonResponse_(injectResponseFlags_(snapshotJson, shareSession));
    }

    return createLiveDataResponse_(shareSession, scope);
  } catch (error) {
    const message = error?.message || 'unauthorized';
    const status = message === 'forbidden email' ? 403 : 401;
    return createJsonResponse_(JSON.stringify({ status, error: message }));
  } finally {
    flushUrlFetchCountAtExit_();
  }
}


function createLiveDataResponse_(shareSession, scope = 'full') {
  const allData = getAllCsvDataInFolder_();
  return createJsonResponse_(
    JSON.stringify(
      withShareFlag_(
        withNoCacheFlag_(attachMfcfEntries_(allData, getAllXmlDataEntries_(), scope), true),
        shareSession,
      ),
    ),
  );
}

function getAggregatedCachedData_(scope = 'full') {
  const cachedCsvData = getCacheValue_('0');
  const cachedMfcfKeysRaw = getCacheValue_('mfcf');
  const cachedMonthlyLivingRaw = getCacheValue_('mfcfMonthlyLiving');

  if (cachedCsvData === null || cachedMfcfKeysRaw === null || cachedMonthlyLivingRaw === null) {
    return null;
  }

  try {
    const allData = JSON.parse(cachedCsvData);
    const mfcfKeys = JSON.parse(cachedMfcfKeysRaw);
    const monthlyLiving = JSON.parse(cachedMonthlyLivingRaw);

    if (!Array.isArray(mfcfKeys) || !Array.isArray(monthlyLiving)) {
      return null;
    }

    // The month keys are 'mfcf.YYYYMM'. The recent scope only reads
    // the latest two months; the older months still contribute
    // through the cached mfcfMonthlyLiving aggregate.
    let keysToRead = mfcfKeys;
    if (scope === 'recent' && mfcfKeys.length > 0) {
      const latestKey = mfcfKeys.reduce((a, b) => (a > b ? a : b));
      const latestMonth = `${latestKey.slice(5, 9)}-${latestKey.slice(9, 11)}`;
      const earliestKey = `mfcf.${dashboardAddMonthsToMonthKey_(latestMonth, -1).replace('-', '')}`;
      keysToRead = mfcfKeys.filter((key) => key >= earliestKey && key <= latestKey);
    }

    let allXmlEntries = [];

    for (const key of keysToRead) {
      const monthDataRaw = getCacheValue_(key);
      if (monthDataRaw === null) {
        return null;
      }
      allXmlEntries = allXmlEntries.concat(JSON.parse(monthDataRaw));
    }

    return attachMfcfEntries_(allData, allXmlEntries, scope, monthlyLiving);
  } catch (e) {
    // パース失敗などは無視してライブデータ取得へ
    return null;
  }
}

function attachMfcfEntries_(allData, mfcfEntries, scope = 'full', monthlyLiving = null) {
  const allEntries = Array.isArray(mfcfEntries) ? mfcfEntries : [];
  // 年次キャッシュアウトと同じ土俵に揃えるため、明細の配信時点でも
  // 二重取り込みの除去を適用する（月次・明細・FIRE計算の全てが対象になる）。
  const deduped = dedupeDuplicateImports_(allEntries);
  return {
    ...allData,
    mfcf: scope === 'recent' ? filterRecentMfcfEntries_(deduped) : deduped,
    mfcfMonthlyLiving: monthlyLiving ?? buildMfcfMonthlyLiving_(deduped),
    // 月次タブ用の月別集計はスコープによらず全期間分を渡す（明細そのもの
    // より桁違いに小さいため、recent でも月の表示と基準が完結する）。
    cashFlowMonthly: buildCashFlowMonthly_(deduped),
    mfcfScope: scope === 'recent' ? 'recent' : 'full',
    weights: buildRegionWeights_(allData ? allData[REGION_WEIGHTS_KEY] : null),
  };
}

// Keep only the entries of the latest two months present in the
// data (the home screen's range: this month and last month).
function filterRecentMfcfEntries_(entries) {
  const monthOf = (item) => outsideText_(item?.date).slice(0, 7);
  const months = entries.map(monthOf).filter((month) => /^\d{4}-\d{2}$/.test(month));
  if (months.length === 0) {
    return [];
  }
  const latest = months.reduce((a, b) => (a > b ? a : b));
  const earliest = dashboardAddMonthsToMonthKey_(latest, -1);
  return entries.filter((item) => {
    const month = monthOf(item);
    return month >= earliest && month <= latest;
  });
}

// Whether a Money Forward entry is not spending at all. This is the
// core of the yearly cash-out definition, and the exclusion rules
// live here only: the living-cost classification
// (classifySnapshotExpenseType_) builds on top of this, never the
// other way around. Transfers are out (they include moves into
// brokerage accounts, i.e. investing, as well as moves between the
// user's own accounts), investments are out, remittances (仕送り)
// are out (up to 2023 the monthly bank transfers to the user's own
// accounts and spouse were recorded as regular spending under that
// category, while from 2024 the same transfers arrive as is_transfer
// rows — excluding the category keeps the years comparable), and so
// are the flows that would double count (card settlements, cash
// withdrawals, e-money charges — the underlying purchases are
// recorded separately). Special expenses are NOT excluded here:
// they are real spending, and only the living-cost classification
// leaves them out.
const isExcludedFromCashOut_ = (item) => {
  if (item?.is_transfer) {
    return true;
  }
  if (isInvestmentEntry_(item)) {
    return true;
  }
  const category = outsideText_(item?.category);
  if (category.includes('仕送り')) {
    return true;
  }
  if (category.startsWith('現金')) {
    return true;
  }
  if (category.startsWith('カード')) {
    return true;
  }
  return SNAPSHOT_EXCLUDE_CATEGORY_KEYWORDS.some((keyword) => category.includes(keyword));
};

// Whether a Money Forward entry counts toward the yearly cash-out
// total: an outflow that is real spending per isExcludedFromCashOut_.
// This total is everything that actually left, not a living-cost view.
const isCashOutEntry_ = (item) => {
  if (snapshotAmountValue_(item?.amount) >= 0) {
    return false;
  }
  return !isExcludedFromCashOut_(item);
};

const CASH_OUT_CACHE_KEY = 'cashOutYearly';

// The yearly cash-out totals behind a cache: aggregating every
// mfcf entry is far too slow to run on each income request (tens
// of seconds once the backfilled years are in), so the result is
// cached like mfcfMonthlyLiving and refreshed by preCacheAll.
export function getYearlyCashOut_() {
  const cached = getCacheValue_(CASH_OUT_CACHE_KEY);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    } catch (e) {
      // fall through and recompute
    }
  }
  const rows = buildYearlyCashOut_(getAllXmlDataEntries_());
  const cache = getScriptCache_();
  if (cache && cache.put) {
    try {
      cache.put(CASH_OUT_CACHE_KEY, JSON.stringify(rows), MAX_CACHE_DURATION_SECONDS);
    } catch (e) {
      // caching is best-effort
    }
  }
  return rows;
}

// Double imports: the same payment can reach Money Forward twice,
// through two linked sources, and counting both inflates every
// spending total. Two shapes are recognised, neither tied to a
// particular shop or service:
//
// 1. Exact rows that disagree on category. Rows with the same
//    date, amount and name whose categories differ were classified
//    independently, which is what a second import path produces;
//    genuine repeat purchases (same train, same fare, twice in a
//    day) classify identically and are left alone. Keep one row,
//    preferring a classified one over an unclassified one.
// 2. Name-prefix pairs. One source records store name + product
//    name, the other the store name only, for the same amount and
//    within a few days of each other. Drop the short-named row and
//    keep the long-named one, which carries the product detail.
//    The window is 31 days so a month-end order whose second row
//    lands in the next month still matches. Pairs match 1:1 —
//    each long row drops at most one short row, the closest in
//    date.
export function dedupeDuplicateImports_(entries) {
  const list = Array.isArray(entries) ? entries : [];
  return dropPrefixPairDuplicates_(dropExactDuplicateImports_(list));
}

const dropExactDuplicateImports_ = (list) => {
  const groups = new Map();
  list.forEach((item, index) => {
    const amount = snapshotAmountValue_(item?.amount);
    if (amount >= 0 || item?.is_transfer) {
      return;
    }
    const name = outsideText_(item?.name);
    if (name.length < 3) {
      return;
    }
    const date = outsideText_(item?.date).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return;
    }
    const key = `${date}|${amount}|${name}`;
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(index);
  });
  const dropped = new Set();
  groups.forEach((indexes) => {
    if (indexes.length < 2) {
      return;
    }
    const categories = new Set(
      indexes.map((index) => outsideText_(list[index]?.category)),
    );
    if (categories.size < 2) {
      return;
    }
    const keeper =
      indexes.find(
        (index) => !outsideText_(list[index]?.category).startsWith('未分類'),
      ) ?? indexes[0];
    indexes.forEach((index) => {
      if (index !== keeper) {
        dropped.add(index);
      }
    });
  });
  return list.filter((_, index) => !dropped.has(index));
};

const dropPrefixPairDuplicates_ = (list) => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const groups = new Map();
  list.forEach((item, index) => {
    const amount = snapshotAmountValue_(item?.amount);
    if (amount >= 0 || item?.is_transfer) {
      return;
    }
    const time = Date.parse(outsideText_(item?.date));
    if (!Number.isFinite(time)) {
      return;
    }
    if (!groups.has(amount)) {
      groups.set(amount, []);
    }
    groups.get(amount).push({ index, time, name: outsideText_(item?.name) });
  });
  const dropped = new Set();
  groups.forEach((rows) => {
    const named = rows
      .filter((row) => row.name.length >= 3)
      .sort((a, b) => a.time - b.time);
    const usedShorts = new Set();
    named
      .filter((row) =>
        named.some(
          (other) => other.name.length < row.name.length && row.name.startsWith(other.name),
        ),
      )
      .forEach((long) => {
        let best = null;
        named.forEach((short) => {
          if (short.name.length >= long.name.length || usedShorts.has(short.index)) {
            return;
          }
          if (!long.name.startsWith(short.name)) {
            return;
          }
          const diff = Math.abs(long.time - short.time);
          if (diff > 31 * DAY_MS) {
            return;
          }
          if (!best || diff < best.diff) {
            best = { index: short.index, diff };
          }
        });
        if (best) {
          usedShorts.add(best.index);
          dropped.add(best.index);
        }
      });
  });
  return list.filter((_, index) => !dropped.has(index));
}

// Use the same month-key acceptance across all three summaries.
// The data contract only looks at the YYYY-MM prefix, not the day.
function cashFlowEntryMonth_(item) {
  const month = outsideText_(item?.date).slice(0, 7);
  return /^\d{4}-\d{2}$/.test(month) ? month : '';
}

// The monthly P/L mirrors the client's exact-row collapse on top of
// the shared duplicate-import heuristic. Other summaries intentionally
// use only the import heuristic.
function monthlyCashFlowEntries_(entries) {
  const seen = new Set();
  return dedupeDuplicateImports_(entries).filter((item) => {
    const key = [
      outsideText_(item?.date).trim(),
      snapshotAmountValue_(item?.amount),
      outsideText_(item?.currency).trim() || 'JPY',
      outsideText_(item?.name).trim(),
      outsideText_(item?.category).trim(),
      item?.is_transfer ? 1 : 0,
    ].join('::');
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function monthlyCashFlowEntry_(item) {
  if (item?.is_transfer) {
    return null;
  }
  const month = cashFlowEntryMonth_(item);
  if (!month) {
    return null;
  }
  const amount = snapshotAmountValue_(item?.amount);
  const category = outsideText_(item?.category);
  const parts = category.split('/');
  const large = parts[0] || '未分類';
  const small = parts.length > 1 ? parts[1] : '';
  const label = small ? `${large}/${small}` : large;
  if (amount > 0) {
    return { month, label, bucket: 'income', value: amount };
  }
  if (amount < 0 && isCashOutEntry_(item)) {
    const bucket = category.startsWith('特別な支出')
      ? 'special'
      : classifySnapshotExpenseType_(item);
    return { month, label, bucket, value: Math.abs(amount) };
  }
  return null;
}

function emptyMonthlyCashFlow_(month) {
  return {
    month,
    income: 0,
    fixed: 0,
    variable: 0,
    special: 0,
    categories: { income: {}, fixed: {}, variable: {}, special: {} },
  };
}

// Yearly cash-out totals (see isCashOutEntry_) for the income
// chart, with the number of months that had data in each year so
// the client can flag partial years.
export function buildYearlyCashOut_(entries) {
  const byYear = {};
  dedupeDuplicateImports_(entries).forEach((item) => {
    if (!isCashOutEntry_(item)) {
      return;
    }
    const month = cashFlowEntryMonth_(item);
    if (!month) {
      return;
    }
    const year = month.slice(0, 4);
    if (!byYear[year]) {
      byYear[year] = { amount: 0, months: new Set() };
    }
    byYear[year].amount += Math.abs(snapshotAmountValue_(item?.amount));
    byYear[year].months.add(month);
  });
  return Object.keys(byYear)
    .sort()
    .map((year) => ({
      year: Number(year),
      amount: byYear[year].amount,
      months: byYear[year].months.size,
    }));
}

// Trailing living-cost totals by month and large category, using
// the same classification as the monthly snapshots (which mirrors
// the client-side rules). Lets the client compute its 12-month
// living-cost averages without downloading every mfcf row.
export function buildMfcfMonthlyLiving_(entries) {
  const byMonth = {};
  dedupeDuplicateImports_(entries).forEach((item) => {
    const amount = snapshotAmountValue_(item?.amount);
    if (amount >= 0) {
      return;
    }
    if (classifySnapshotExpenseType_(item) === 'exclude') {
      return;
    }
    const month = cashFlowEntryMonth_(item);
    if (!month) {
      return;
    }
    const largeCategory = outsideText_(item?.category).split('/')[0] || '未分類';
    if (!byMonth[month]) {
      byMonth[month] = {};
    }
    byMonth[month][largeCategory] =
      (byMonth[month][largeCategory] || 0) + Math.abs(amount);
  });
  return Object.keys(byMonth)
    .sort()
    .map((month) => ({ month, byCategory: byMonth[month] }));
}

// Monthly cash-flow aggregates for the client's monthly tab: totals
// and per-category (大/中) sums split into the four P/L buckets
// (income / fixed / variable / special), using the same definitions
// as the yearly cash-out and the living-cost classification — income
// is every non-transfer inflow, spending is isCashOutEntry_, split
// into special first and then fixed / variable. Lets the client
// render a month and its 12-month baseline without downloading
// every mfcf row (the full payload is megabytes; this is kilobytes
// per month).
export function buildCashFlowMonthly_(entries) {
  const byMonth = {};
  monthlyCashFlowEntries_(entries).forEach((item) => {
    const entry = monthlyCashFlowEntry_(item);
    if (!entry) {
      return;
    }
    const { month, label, bucket, value } = entry;
    if (!byMonth[month]) {
      byMonth[month] = emptyMonthlyCashFlow_(month);
    }
    const row = byMonth[month];
    row[bucket] += value;
    row.categories[bucket][label] = (row.categories[bucket][label] || 0) + value;
  });
  return Object.keys(byMonth)
    .sort()
    .map((month) => byMonth[month]);
}

/**
 * CSV文字列をJSON配列に変換する補助関数
 */
export function parseCsv_(csvString) {
  const values = Utilities.parseCsv(csvString);

  if (values.length < 2) {
    return [];
  }

  const [headers, ...rows] = values;

  return rows.map((row) => mapRowToObject_(headers, row));
}

/**
 * tの値に基づいてデータを整形する
 */
export function applyFormattingRules(data, typeName) {
  if (!Array.isArray(data)) {
    return data;
  }

  // The rule matchers call string methods on the type name;
  // a non-string name matches no rule instead of throwing.
  const safeTypeName = typeof typeName === 'string' ? typeName : '';
  const activeRule = FORMAT_RULES.find((rule) => rule.match(safeTypeName));

  return data.map((item) => {
    const clonedItem = { ...item };

    if (!activeRule) {
      return clonedItem;
    }

    removeKeys_(clonedItem, activeRule.remove);

    if (activeRule.transform) {
      activeRule.transform(clonedItem);
    }

    return clonedItem;
  });
}

function getScriptCache_() {
  if (typeof CacheService === 'undefined' || !CacheService.getScriptCache) {
    return null;
  }

  return CacheService.getScriptCache();
}

function getCacheValue_(key) {
  const cache = getScriptCache_();

  if (!cache || !cache.get) {
    return null;
  }

  const value = cache.get(key);
  return value === null ? null : value;
}

function createJsonResponse_(jsonString) {
  return ContentService
    .createTextOutput(jsonString)
    .setMimeType(ContentService.MimeType.JSON);
}

function getAllCsvDataInFolder_() {
  const allEntries = getAllCsvDataEntries_();
  return entriesToObject_(allEntries);
}

function getAllCsvDataEntries_(checkDeadline) {
  logDebug_(`CSV scan start. folderId=${dataFolderId_()}`);
  const files = DriveApp.getFolderById(dataFolderId_()).getFiles();
  const entries = [];
  let scannedCount = 0;
  let csvFileCount = 0;
  let skippedNonCsvCount = 0;

  while (true) {
    checkDeadline?.();
    if (!files.hasNext()) break;
    checkDeadline?.();
    const file = files.next();
    scannedCount += 1;
    const fileName = file.getName();
    if (!/\.csv$/i.test(fileName)) {
      skippedNonCsvCount += 1;
      continue;
    }

    csvFileCount += 1;
    const typeName = fileName.replace(/\.csv$/i, '');
    checkDeadline?.();
    const csvContent = file.getBlob().getDataAsString('UTF-8');
    checkDeadline?.();
    const parsedRows = parseCsv_(csvContent);
    logDebug_(`CSV read. file=${fileName} type=${typeName} bytes=${csvContent.length} rows=${parsedRows.length}`);
    entries.push({
      typeName,
      data: applyFormattingRules(parsedRows, typeName),
    });
  }

  logDebug_(`CSV scan done. scanned=${scannedCount} csv=${csvFileCount} skipped_non_csv=${skippedNonCsvCount} keys=${entries.length}`);

  return entries;
}

function entriesToObject_(entries) {
  return entries.reduce((acc, entry) => {
    acc[entry.typeName] = entry.data;
    return acc;
  }, {});
}

/**
 * mfcf.YYYYMM.xmlファイルを読み込み、月ごとのキーとデータのリストを返す
 */
function getAllXmlDataEntriesByMonth_(checkDeadline) {
  const folder = DriveApp.getFolderById(dataFolderId_());
  const files = folder.getFiles();
  const xmlFiles = [];
  const regex = /^mfcf\.(\d{6})\.xml$/;
  let scannedCount = 0;
  let skippedCount = 0;
  logDebug_(`XML scan start. folderId=${dataFolderId_()}`);

  while (true) {
    checkDeadline?.();
    if (!files.hasNext()) break;
    checkDeadline?.();
    const file = files.next();
    scannedCount += 1;
    const fileName = file.getName();
    const match = fileName.match(regex);
    if (match) {
      logDebug_(`XML target found. file=${fileName} yyyymm=${match[1]}`);
      xmlFiles.push({
        file: file,
        yyyymm: match[1],
      });
    } else {
      skippedCount += 1;
    }
  }

  logDebug_(`XML scan done. scanned=${scannedCount} target=${xmlFiles.length} skipped=${skippedCount}`);

  // YYYYMMが大きい順（新しい順）にソート
  xmlFiles.sort((a, b) => parseInt(b.yyyymm, 10) - parseInt(a.yyyymm, 10));

  return xmlFiles.map((item) => {
    checkDeadline?.();
    try {
      const xmlContent = item.file.getBlob().getDataAsString('UTF-8');
      checkDeadline?.();
      const entries = parseMfcfXml_(xmlContent, item.yyyymm, Boolean(checkDeadline));
      logDebug_(`XML parsed. key=mfcf.${item.yyyymm} bytes=${xmlContent.length} entries=${entries.length}`);
      return {
        key: `mfcf.${item.yyyymm}`,
        entries,
      };
    } catch (e) {
      if (checkDeadline) throw e;
      Logger.log(`Failed to process file mfcf.${item.yyyymm}.xml: ${e.message}`);
      return {
        key: `mfcf.${item.yyyymm}`,
        entries: [],
      };
    }
  });
}

/**
 * mfcf.YYYYMM.xmlファイルを読み込み、全データを結合して返す
 */
export function getAllXmlDataEntries_() {
  const dataByMonth = getAllXmlDataEntriesByMonth_();
  const allEntries = dataByMonth.reduce((acc, item) => acc.concat(item.entries), []);
  logDebug_(`XML merge done. monthKeys=${dataByMonth.length} totalEntries=${allEntries.length}`);
  return allEntries;
}

/**
 * XML(RSS 2.0)をパースしてオブジェクトの配列に変換する
 */
function parseMfcfXml_(xmlContent, defaultYear, strict = false) {
  logDebug_(`XML parse start. defaultYear=${defaultYear} bytes=${String(xmlContent || '').length}`);
  const document = XmlService.parse(xmlContent);
  const root = document.getRootElement();
  const channel = root.getChild('channel');
  if (!channel) {
    if (strict) throw new Error('RSS channel missing');
    logDebug_('XML parse no channel. returning empty entries.');
    return [];
  }

  const items = channel.getChildren('item');
  logDebug_(`XML parse item count=${items.length}`);

  const parsed = items.map((item) => {
    const title = item.getChildText('title') || '';
    const pubDate = item.getChildText('pubDate') || '';
    const description = item.getChildText('description') || '';

    // titleから金額と名前を抽出
    // 形式例: "02/12(木) -¥3,000 DF.トウキユウカ-ド"
    const titleMatch = title.match(/^\d{2}\/\d{2}\(.+?\)\s+([+-]?¥[\d,]+)\s+(.+)$/);
    let amountText = '0';
    let name = title;
    if (titleMatch) {
      amountText = titleMatch[1];
      name = titleMatch[2];
    }

    const amount = parseInt(amountText.replace(/[¥,]/g, ''), 10) || 0;

    // descriptionからcategoryとis_transferを抽出
    // 形式例: " date: 02/12(木) amount: -¥3,000 category: 食費/その他食費 is_transfer: false "
    const categoryMatch = description.match(/category:\s*(.*?)\s+is_transfer:/);
    const category = categoryMatch ? categoryMatch[1].trim() : '';

    const isTransferMatch = description.match(/is_transfer:\s*(true|false)/);
    const is_transfer = isTransferMatch ? isTransferMatch[1] === 'true' : false;

    return {
      date: formatDate_(pickDateText_(description, title, pubDate), defaultYear),
      amount,
      currency: 'JPY',
      name,
      category,
      is_transfer,
    };
  });

  logDebug_(`XML parse done. parsedEntries=${parsed.length}`);
  return parsed;
}

function logDebug_(message) {
  if (typeof Logger === 'undefined' || !Logger.log) {
    return;
  }

  Logger.log(`[DEBUG] ${message}`);
}


function pickDateText_(description, title, pubDate) {
  const normalizedPubDate = String(pubDate || '').trim();

  // pubDate自体が YYYY/MM/DD or YYYY-MM-DD の場合はそれを優先する
  if (/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/.test(normalizedPubDate)) {
    return normalizedPubDate;
  }

  // 明細の取引日(date:)を優先する
  const descriptionDateMatch = String(description || '').match(/date:\s*((?:\d{4}[\/-])?\d{1,2}[\/-]\d{1,2}(?:[\/-]\d{1,2})?)/);
  if (descriptionDateMatch) {
    return descriptionDateMatch[1];
  }

  // title先頭の MM/DD などをフォールバックで使う
  const titleDateMatch = String(title || '').match(/^(\d{1,4}[\/-]\d{1,2}(?:[\/-]\d{1,2})?)/);
  if (titleDateMatch) {
    return titleDateMatch[1];
  }

  // 最後の手段としてpubDateを使う
  return normalizedPubDate;
}

// Whether (year, month, day) is a date that actually exists
// on the calendar. Shaped strings such as 2026-02-30 name no
// real day; letting one through would record a
// plausible-looking wrong date downstream, so the parsers
// below reject them instead.
const isRealCalendarDate_ = (year, month, day) => {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
};

/**
 * pubDateをYYYY-MM-DD形式に変換する
 */
function formatDate_(pubDate, defaultYear) {
  if (!pubDate) return '';

  const normalizedPubDate = String(pubDate).trim();
  if (!normalizedPubDate) return '';

  const fallbackYear = extractYearFromFileTag_(defaultYear);

  // YYYY/MM/DD 形式または YYYY-MM-DD 形式は、明示年を優先して採用する
  const explicitYmdMatch = normalizedPubDate.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/);
  if (explicitYmdMatch) {
    const yyyy = explicitYmdMatch[1];
    const mm = explicitYmdMatch[2].padStart(2, '0');
    const dd = explicitYmdMatch[3].padStart(2, '0');
    return isRealCalendarDate_(Number(yyyy), Number(mm), Number(dd))
      ? `${yyyy}-${mm}-${dd}`
      : '';
  }

  // MM/DD 形式で年が含まれていない場合、defaultYear を付加する
  const mmddMatch = normalizedPubDate.match(/(\d{1,2})\/(\d{1,2})/);
  if (mmddMatch && !/\d{4}/.test(normalizedPubDate)) {
    const year = fallbackYear || new Date().getFullYear();
    const mm = mmddMatch[1].padStart(2, '0');
    const dd = mmddMatch[2].padStart(2, '0');
    return isRealCalendarDate_(Number(year), Number(mm), Number(dd))
      ? `${year}-${mm}-${dd}`
      : '';
  }

  try {
    const d = new Date(normalizedPubDate);
    if (isNaN(d.getTime())) return '';
    const yyyy = d.getUTCFullYear();
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  } catch (e) {
    return '';
  }
}

function extractYearFromFileTag_(fileTag) {
  if (!fileTag) return '';

  const normalized = String(fileTag);
  const yyyymmMatch = normalized.match(/^(\d{4})\d{2}$/);
  if (yyyymmMatch) {
    return yyyymmMatch[1];
  }

  const yyyyMatch = normalized.match(/^(\d{4})$/);
  if (yyyyMatch) {
    return yyyyMatch[1];
  }

  return '';
}

function mapRowToObject_(headers, row) {
  return headers.reduce((acc, header, index) => {
    acc[header] = row[index];
    return acc;
  }, {});
}

function removeKeys_(object, keys = []) {
  keys.forEach((key) => {
    delete object[key];
  });
}

function getScriptProperties_() {
  if (typeof PropertiesService === 'undefined' || !PropertiesService.getScriptProperties) {
    return null;
  }

  return PropertiesService.getScriptProperties();
}

function getScriptProperty_(key) {
  const properties = getScriptProperties_();
  if (!properties || !properties.getProperty) {
    return '';
  }

  return properties.getProperty(key) || '';
}

function isNoCacheMode_() {
  return getScriptProperty_('NO_CACHE') === 'true';
}

// --- Family config (script property) ---
// Personal config (owner suffixes, birth dates and the family's
// FIRE assumptions) lives only in the FAMILY_CONFIG_JSON script
// property. It is served to the front end via action=family_config
// behind the same auth as the portfolio data. Nothing personal is
// hardcoded here; a missing or invalid property fails closed.
const FAMILY_CONFIG_PROPERTY_KEY = 'FAMILY_CONFIG_JSON';

let familyConfigCache_ = null;

export function getFamilyConfig_() {
  // Parsed once per execution: the simulation core consults the
  // config inside its monthly loops.
  if (familyConfigCache_) {
    return familyConfigCache_;
  }
  const raw = getScriptProperty_(FAMILY_CONFIG_PROPERTY_KEY);
  if (!raw) {
    throw new Error('family config is not configured');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error('family config is invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('family config is invalid');
  }
  familyConfigCache_ = parsed;
  return parsed;
}

const dashboardFamilyMilestoneMonthKey_ = (id) => {
  const milestones = getFamilyConfig_().milestones;
  const found = Array.isArray(milestones) ? milestones.find((m) => m && m.id === id) : null;
  if (!found || !found.monthKey) {
    throw new Error('family config is invalid');
  }
  return found.monthKey;
};

const dashboardUserBirthDate_ = () => getFamilyConfig_().birthDates?.user;
const dashboardUniversityFundYen_ = () => getFamilyConfig_().universityFundYen;
const dashboardSideFireAnnualIncomeYen_ = () => getFamilyConfig_().sideFireAnnualIncomeYen;
const dashboardMonthlyInvestmentStandardSelfYen_ = () => getFamilyConfig_().monthlyInvestmentSelfYen;
const dashboardMonthlyInvestmentHouseholdYen_ = () =>
  getFamilyConfig_().monthlyInvestmentSelfYen + getFamilyConfig_().monthlyInvestmentSpouseYen;

// --- Income (spreadsheet) ---
// Yearly withholding-slip figures (payment, deductions, tax) live
// in a Google Sheets file named "income" in the data folder, one
// row per year with a header row, edited by hand. They are served
// via action=income behind the same auth as the portfolio data;
// the front end only asks for them outside share mode.
// The sheet is read as a Drive CSV export over UrlFetch (the same
// idiom as convertPdfBlobToText_): the manifest pins the OAuth
// scopes and the spreadsheets scope is not among them, so
// SpreadsheetApp would throw — and adding the scope would force a
// re-authorization of the whole web app.
const INCOME_FILE_NAME = 'income';
const INCOME_NUMERIC_COLUMNS = new Set([
  'year',
  'payment',
  'after_deduction',
  'deductions_total',
  'withholding_tax',
  'social_insurance',
  'life_insurance_deduction',
  'housing_loan_deduction',
  'resident_tax',
]);

export function parseIncomeValues_(values) {
  if (!Array.isArray(values) || values.length < 2) {
    return [];
  }
  const headers = values[0].map((header) => String(header ?? '').trim());
  const rows = [];
  values.slice(1).forEach((row) => {
    const entry = {};
    headers.forEach((header, index) => {
      if (!header) {
        return;
      }
      entry[header] = INCOME_NUMERIC_COLUMNS.has(header)
        ? Number(String(row[index] ?? '').replace(/,/g, '')) || 0
        : String(row[index] ?? '');
    });
    if (entry.year) {
      rows.push(entry);
    }
  });
  return rows.sort((a, b) => a.year - b.year);
}

function getIncomeRows_() {
  const files = DriveApp.getFolderById(dataFolderId_()).getFilesByName(INCOME_FILE_NAME);
  if (!files.hasNext()) {
    return [];
  }
  const exported = fetchMetered_(
    `https://www.googleapis.com/drive/v3/files/${files.next().getId()}/export?mimeType=text%2Fcsv`,
    {
      headers: { Authorization: `Bearer ${ScriptApp.getOAuthToken()}` },
      muteHttpExceptions: true,
    },
  );
  if (exported.getResponseCode() !== 200) {
    return [];
  }
  return parseIncomeValues_(Utilities.parseCsv(exported.getContentText()));
}

function withNoCacheFlag_(payload, noCache) {
  return {
    ...payload,
    no_cache: noCache,
  };
}

function withShareFlag_(payload, shareSession) {
  if (!shareSession) {
    return payload;
  }

  return {
    ...payload,
    _share: { expires_at: shareSession.expires_at },
  };
}

function extractIdToken_(event) {
  const headers = event?.headers || {};
  const auth = headers.Authorization || headers.authorization || '';
  const bearer = auth.match(/^Bearer\s+(.+)$/i);
  if (bearer) return bearer[1];

  return event?.parameter?.id_token || '';
}

function getAllowedEmails_() {
  return getScriptProperty_('AVAILABLE_GMAILS')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}


// --- Google ID token (JWT) local verification ---
// Google recommends verifying ID tokens locally with its published
// keys instead of calling tokeninfo on every sign-in (tokeninfo is
// a debugging aid). Doing so also keeps sign-in working while the
// account-wide UrlFetch quota is exhausted: the keys come from the
// GOOGLE_JWKS_JSON script property (about 1 KB), then from the
// embedded snapshot below, and UrlFetch is spent only when a token
// arrives with an unknown kid (key rotation), in which case the
// fresh JWKS is fetched once and saved back to the property. If
// that fetch fails, verification fails closed; there is no
// tokeninfo fallback.
const GOOGLE_JWKS_URL_ = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS_ = ['accounts.google.com', 'https://accounts.google.com'];
// Public keys only (fetched 2026-12-28 JST), so a fresh deploy can
// verify sign-ins before GOOGLE_JWKS_JSON is seeded and even while
// UrlFetch is exhausted. Rotation is handled by the fetch above.
const EMBEDDED_GOOGLE_JWKS_ = {
  keys: [
    {
      kid: '943a3a5d7d919625a454e489b75c29adab57acba',
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      e: 'AQAB',
      n: 'pIpnzA2ezyEERJSxiqpLBmMeIqATH-V6iuBtKIibXEyYovujrx8niqTeO6RIyXT6uDUUv0V2kJ8V_iWYFxzXY1BqK9IfcAmjg0XUDoyTVkoyLsF0gj299LH-zw5vCvy8jmamFIZKAbKcQ5hpHvSittM1vl-6vVL-i2GxyGbMA9aY6Hq15NylS1t7ELTYfQimlnvxcb7_DM0cuS5U1SfbCZMCpKhh0nrSlYds240oxpCJOV2rBahs_Ea5c7tezS1nwVC9W_E-bR9TF6BHkC_fv-E8DcWfkI_6geaJzBhINNxBfjx-w1-WUp2Jz3YYFWEfeQjxMqu-Fg6cGxwk7V16uQ',
    },
    {
      kid: '9e7b714e8bfb4ef03bac2570eb322bfb7d686ee9',
      kty: 'RSA',
      alg: 'RS256',
      use: 'sig',
      e: 'AQAB',
      n: '7O_xgke58DhpSDJRmIMm-u4fcgxyybcqhkKLHesjVvRuhcxYWFUDkb4elTCgEZGH35JXHK0BDZzA1IDuNdum6wnHFC9emCtE0j781ZPVdpK40qBB_tCk05iJrBaeL92Ep4AznwgCUI0ETQkZHnRcHDn2u-XDlABu1a9nfi3ZNL-JYZEBioielRWvIST64Q7EADp8VglvLQTTNcIYXYSoySBlI4YLipMwJYlw49Skac2IunodvJB6z8Z8VcZKvM87uC00CZMfi6ZuIN7Qjval66BIgamM4sJ6W6aUHDFfCiDOuEQtsXo5ItWg70fItLeTpss1_pJdxkM0nzfx6ccmQQ',
    },
  ],
};

function base64UrlDecode_(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text)) return null;
  if (text.length % 4 === 1) return null;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    buffer = (buffer << 6) | alphabet.indexOf(text[i]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  return bytes;
}

function decodeJwtJson_(part) {
  const bytes = base64UrlDecode_(part);
  if (!bytes) return null;
  try {
    const escaped = bytes
      .map((byte) => '%' + ('0' + byte.toString(16)).slice(-2))
      .join('');
    const parsed = JSON.parse(decodeURIComponent(escaped));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return null;
  }
}

function parseJwks_(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return [];
    }
  }
  const keys = parsed && Array.isArray(parsed.keys) ? parsed.keys : [];
  return keys.filter((key) => key
    && key.kty === 'RSA'
    && (key.use === undefined || key.use === 'sig')
    && (key.alg === undefined || key.alg === 'RS256')
    && typeof key.kid === 'string' && key.kid
    && typeof key.n === 'string' && key.n
    && typeof key.e === 'string' && key.e);
}

function findJwk_(keys, kid) {
  return keys.find((key) => key.kid === kid) || null;
}

// Returns { key } on success. On an unknown kid whose JWKS fetch
// fails, returns { key: null, unavailable: true } plus the thrown
// error when the fetch itself threw, so each caller can keep its
// own return/throw semantics. Verification always fails closed:
// there is no tokeninfo fallback.
function googleSigningKey_(kid) {
  let props = null;
  try {
    props = PropertiesService.getScriptProperties();
  } catch (err) {
    props = null;
  }
  if (props) {
    const stored = findJwk_(parseJwks_(props.getProperty('GOOGLE_JWKS_JSON')), kid);
    if (stored) return { key: stored };
  }
  const embedded = findJwk_(parseJwks_(EMBEDDED_GOOGLE_JWKS_), kid);
  if (embedded) return { key: embedded };
  // Unknown kid: the keys have rotated. Fetch the current JWKS
  // once (the only UrlFetch this verification ever spends) and
  // cache it in the script property for later sign-ins.
  let res;
  try {
    res = fetchMetered_(GOOGLE_JWKS_URL_, { muteHttpExceptions: true });
  } catch (err) {
    return { key: null, unavailable: true, error: err };
  }
  if (!res || res.getResponseCode() !== 200) {
    return { key: null, unavailable: true };
  }
  const text = res.getContentText();
  const keys = parseJwks_(text);
  if (!keys.length) return { key: null, unavailable: true };
  if (props && typeof props.setProperty === 'function') {
    try {
      props.setProperty('GOOGLE_JWKS_JSON', text);
    } catch (err) { /* caching is best-effort; the key still verifies */ }
  }
  return { key: findJwk_(keys, kid) };
}

function bytesToBigInt_(bytes) {
  let value = BigInt(0);
  for (const byte of bytes) value = value * BigInt(256) + BigInt(byte);
  return value;
}

function bigIntToBytes_(value, length) {
  const bytes = new Array(length).fill(0);
  let rest = value;
  for (let i = length - 1; i >= 0 && rest > BigInt(0); i--) {
    bytes[i] = Number(rest % BigInt(256));
    rest /= BigInt(256);
  }
  return rest === BigInt(0) ? bytes : null;
}

function modPow_(base, exponent, modulus) {
  let result = BigInt(1);
  let factor = base % modulus;
  let exp = exponent;
  while (exp > BigInt(0)) {
    if (exp % BigInt(2) === BigInt(1)) result = (result * factor) % modulus;
    exp /= BigInt(2);
    if (exp > BigInt(0)) factor = (factor * factor) % modulus;
  }
  return result;
}

// RS256 = RSASSA-PKCS1-v1_5 with SHA-256. The expected encoded
// message is built in full and compared byte for byte, so padding
// tricks have nowhere to hide.
const SHA256_DIGEST_INFO_PREFIX_ = [
  0x30, 0x31, 0x30, 0x0d, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01,
  0x65, 0x03, 0x04, 0x02, 0x01, 0x05, 0x00, 0x04, 0x20,
];

function verifyRs256_(signingInput, signature, key) {
  const modulusBytes = base64UrlDecode_(key.n);
  const exponentBytes = base64UrlDecode_(key.e);
  if (!modulusBytes || !exponentBytes) return false;
  if (signature.length !== modulusBytes.length) return false;
  const modulus = bytesToBigInt_(modulusBytes);
  const exponent = bytesToBigInt_(exponentBytes);
  const signatureValue = bytesToBigInt_(signature);
  if (modulus <= BigInt(0) || exponent <= BigInt(0) || signatureValue >= modulus) {
    return false;
  }
  const encoded = bigIntToBytes_(
    modPow_(signatureValue, exponent, modulus),
    modulusBytes.length,
  );
  if (!encoded) return false;
  const digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    signingInput,
    Utilities.Charset.UTF_8,
  ).map((byte) => byte & 0xff);
  const tail = SHA256_DIGEST_INFO_PREFIX_.concat(digest);
  const paddingLength = modulusBytes.length - tail.length - 3;
  if (paddingLength < 8) return false;
  const expected = [0x00, 0x01]
    .concat(new Array(paddingLength).fill(0xff))
    .concat([0x00], tail);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= encoded[i] ^ expected[i];
  return diff === 0;
}

// Splits and decodes a JWT without trusting it yet. Returns null
// for anything that is not a three-part RS256 token with a kid.
function parseIdTokenJwt_(idToken) {
  if (typeof idToken !== 'string' || !idToken) return null;
  const parts = idToken.split('.');
  if (parts.length !== 3) return null;
  const header = decodeJwtJson_(parts[0]);
  const payload = decodeJwtJson_(parts[1]);
  const signature = base64UrlDecode_(parts[2]);
  if (!header || !payload || !signature || !signature.length) return null;
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    return null;
  }
  return {
    header,
    payload,
    signature,
    signingInput: parts[0] + '.' + parts[1],
  };
}

// Verifies a Google ID token locally as an RS256 JWT (see the JWKS
// notes above); no tokeninfo call is made. Throws an Error with the
// same messages as before when the token is missing, invalid, or
// not allowed.
function verifyGoogleIdTokenOrThrow_(idToken) {
  if (!idToken) {
    throw new Error('missing id token');
  }

  const oauthClientId = getScriptProperty_('GOOGLE_OAUTH_CLIENT_ID');
  if (!oauthClientId) {
    throw new Error('missing GOOGLE_OAUTH_CLIENT_ID');
  }

  const parsed = parseIdTokenJwt_(idToken);
  if (!parsed) {
    throw new Error('token verification failed');
  }
  const { header, payload, signature, signingInput } = parsed;

  if (!GOOGLE_ISSUERS_.includes(payload.iss)) {
    throw new Error('invalid iss');
  }

  if (payload.aud !== oauthClientId) {
    throw new Error('invalid aud');
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds - 60) {
    throw new Error('token expired');
  }
  if ((payload.nbf !== undefined
      && (typeof payload.nbf !== 'number' || payload.nbf > nowSeconds + 60))
    || (payload.iat !== undefined
      && (typeof payload.iat !== 'number' || payload.iat > nowSeconds + 300))) {
    throw new Error('token verification failed');
  }

  const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
  if (!emailVerified) {
    throw new Error('email not verified');
  }

  const email = String(payload.email || '').toLowerCase();
  if (!email) {
    throw new Error('missing email');
  }

  const allowed = getAllowedEmails_();
  if (!allowed.includes(email)) {
    throw new Error('forbidden email');
  }

  const found = googleSigningKey_(header.kid);
  if (found.error) throw found.error;
  if (!found.key || !verifyRs256_(signingInput, signature, found.key)) {
    throw new Error('token verification failed');
  }

  return { email, sub: payload.sub };
}

// --- Asset dashboard RSS (action=dashboard_rss) ---
// GET /exec?action=dashboard_rss&token=<redacted> returns the
// /asset top page (dashboard) as an RSS 2.0 feed for /reader,
// mirroring the /social performance highlights feed
// (action=perf_rss in social-gas): one item per day, delivered
// at 06:20 (Asia/Tokyo). The item is computed on the fly from
// the same data the JSON API serves, with the same calculations
// the front end runs for its home screen (the builders below
// are ports of freddiefujiwara/asset's home view models and
// FIRE engine), so the figures match the screen. The guid is
// the slot's date, so re-fetching never duplicates an item.
// The items carry real amounts, so the feed is token-gated by
// the DASHBOARD_RSS_TOKEN script property and fails closed:
// while the property is unset, or the token mismatches, every
// request is refused.

const DASHBOARD_RSS_TOKEN_PROPERTY = 'DASHBOARD_RSS_TOKEN';
const DASHBOARD_RSS_TIME = '06:20:00';
const DASHBOARD_RSS_CHANNEL = {
  title: '資産ダッシュボード',
  link: 'https://freddiefujiwara.com/asset/',
  description: '資産トップページのダイジェスト（毎朝6:20）',
};
const DASHBOARD_RSS_DAY_MS = 24 * 60 * 60 * 1000;
const DASHBOARD_RSS_JST_OFFSET_MS = 9 * 60 * 60 * 1000;
// The character budget of one item's summary, kept in step
// with the /social highlights feed: /reader's article cards
// clamp the summary to three lines.
const DASHBOARD_RSS_SUMMARY_CHARS = 110;

// YYYY-MM-DD of a Date, read in UTC.
const dashboardUtcDateKey_ = (date) => {
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return date.getUTCFullYear() + '-' + month + '-' + day;
};

// The JST calendar date (YYYY-MM-DD) containing the instant.
function dashboardRssJstDateKey_(ms) {
  return dashboardUtcDateKey_(new Date(ms + DASHBOARD_RSS_JST_OFFSET_MS));
}

// The current delivery slot: today's 06:20 JST once it has
// passed, otherwise yesterday's (today's item is not generated
// yet). Returns { dateKey, atMs }.
export function dashboardRssSlot_(nowMs) {
  const todayKey = dashboardRssJstDateKey_(nowMs);
  const todayAtMs = Date.parse(todayKey + 'T' + DASHBOARD_RSS_TIME + '+09:00');
  if (todayAtMs <= nowMs) {
    return { dateKey: todayKey, atMs: todayAtMs };
  }
  const yesterdayKey = dashboardRssJstDateKey_(
    Date.parse(todayKey + 'T00:00:00+09:00') - DASHBOARD_RSS_DAY_MS,
  );
  return {
    dateKey: yesterdayKey,
    atMs: Date.parse(yesterdayKey + 'T' + DASHBOARD_RSS_TIME + '+09:00'),
  };
}

// Token gate for the endpoints that sit outside the session /
// ID-token auth (dashboard RSS, cache warming): the request
// must carry the token stored in the given script property,
// and an unset property refuses every request (fails closed).
const hasValidToken_ = (parameter, property) => {
  const expected = getScriptProperty_(property);
  return Boolean(expected) && Boolean(parameter?.token) && parameter.token === expected;
};

function escapeDashboardXmlText_(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// Builds the RSS 2.0 document from dashboard items (at most
// the latest slot's item). Titles, guids and descriptions are
// escaped here.
export function buildDashboardRss_(items) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '<channel>',
    '<title>' + escapeDashboardXmlText_(DASHBOARD_RSS_CHANNEL.title) + '</title>',
    '<link>' + escapeDashboardXmlText_(DASHBOARD_RSS_CHANNEL.link) + '</link>',
    '<description>' + escapeDashboardXmlText_(DASHBOARD_RSS_CHANNEL.description) + '</description>',
  ];
  (items || []).forEach((item) => {
    if (!item || !item.guid || !item.pubDate) {
      return;
    }
    lines.push(
      '<item>',
      '<title>' + escapeDashboardXmlText_(item.title || '') + '</title>',
      '<link>' + escapeDashboardXmlText_(DASHBOARD_RSS_CHANNEL.link) + '</link>',
      '<guid isPermaLink="false">' + escapeDashboardXmlText_(item.guid) + '</guid>',
      '<pubDate>' + item.pubDate + '</pubDate>',
      '<description>' + escapeDashboardXmlText_(item.descriptionText || '') + '</description>',
      '</item>',
    );
  });
  lines.push('</channel>', '</rss>');
  return lines.join('\n');
}

// Serves action=dashboard_rss (token gate: hasValidToken_).
// The data is the same payload the JSON API serves
// (the aggregated cache when warm, live Drive reads otherwise).
function serveDashboardRss_(parameter) {
  if (!hasValidToken_(parameter, DASHBOARD_RSS_TOKEN_PROPERTY)) {
    return createJsonResponse_(JSON.stringify({ ok: false, status: 403, error: 'invalid token' }));
  }
  try {
    const cachedData = getAggregatedCachedData_();
    const allData = cachedData !== null
      ? cachedData
      : attachMfcfEntries_(getAllCsvDataInFolder_(), getAllXmlDataEntries_());
    const portfolio = dashboardNormalizePortfolio_(allData);
    const item = buildDashboardRssItem_(portfolio, Date.now());
    return ContentService.createTextOutput(buildDashboardRss_(item ? [item] : []))
      .setMimeType(ContentService.MimeType.XML);
  } catch (err) {
    return createJsonResponse_(
      JSON.stringify({
        ok: false,
        status: 502,
        error: 'feed unavailable: ' + (err && err.message ? err.message : String(err)),
      }),
    );
  }
}

// --- Cache warming endpoint (action=warm_cache) ---
// GET /exec?action=warm_cache&token=<redacted> rebuilds the
// aggregated cache by running preCacheAll(). The data-refresh
// job on the home server (playwright-mf.sh, daily 06:10) calls
// it right after exporting fresh data files, so the first
// reader of the day never pays the rebuild. The job holds no
// user session, so — like the dashboard RSS — the endpoint
// sits outside the session / ID-token auth and is gated by
// its own script property, WARM_CACHE_TOKEN, failing closed.
// (f=preCacheAll behind the ID-token auth is unchanged, and
// preCacheAll stays callable from the editor and triggers.)

const WARM_CACHE_TOKEN_PROPERTY = 'WARM_CACHE_TOKEN';

// Serves action=warm_cache (token gate: hasValidToken_).
// On success it returns preCacheAll()'s result
// ({ status: true, cachedKeys: [...] }) as JSON.
function serveWarmCache_(parameter) {
  if (!hasValidToken_(parameter, WARM_CACHE_TOKEN_PROPERTY)) {
    return createJsonResponse_(JSON.stringify({ ok: false, status: 403, error: 'invalid token' }));
  }
  return createJsonResponse_(JSON.stringify(preCacheAll()));
}


// --- Portfolio treemap link (action=treemap_url) ---
// GET /exec?action=treemap_url&token=<redacted> returns the
// portfolio-treemap URL for the owner's own stock holdings,
// generated exactly as the /asset front end generates it
// (useBalanceSheetViewModel's stockTreemapUrl: [{symbol,
// quantity}] JSON, lz-string compressToEncodedURIComponent,
// '+' replaced by '_'). The consumer is reader-gas, which
// hands the link to the owner session only; the state-bearing
// URL therefore never enters a public repository. Like the
// dashboard RSS, the endpoint sits outside the session /
// ID-token auth and is gated by its own script property,
// TREEMAP_LINK_TOKEN, failing closed.
//
// Holdings change at most a few times a year, so the
// generated URL is cached in CacheService for the maximum
// six hours (MAX_CACHE_DURATION_SECONDS, the same TTL as
// the aggregated data cache). preCacheAll() drops the
// cached URL whenever it rebuilds the data cache from
// fresh Drive files, so a data refresh invalidates it
// immediately instead of waiting out the TTL.
const TREEMAP_LINK_TOKEN_PROPERTY = 'TREEMAP_LINK_TOKEN';
const TREEMAP_URL_CACHE_KEY = 'treemap-url:me';
const TREEMAP_BASE_URL = 'https://freddiefujiwara.com/portfolio-treemap/';

// Port of the front end's getYahooSymbol
// (domain/holdings/engine): 4-digit codes are Tokyo
// listings, 5-digit codes drop the trailing check digit,
// alphabetic codes pass through, anything else is null.
export function treemapYahooSymbol_(code) {
  const sCode = String(code ?? '');
  if (/^[0-9]{4}$/.test(sCode)) {
    return `${sCode}.T`;
  }
  if (/^[0-9]{5}$/.test(sCode)) {
    return `${sCode.substring(0, 4)}.T`;
  }
  if (/^[A-Z]+$/.test(sCode)) {
    return sCode;
  }
  return null;
}

// Owner of one holding row, mirroring the front end's
// rowOwnerId: an explicit Owner/owner field wins, otherwise
// the account-suffix rules (dashboardDetectAssetOwnerId_).
const treemapRowOwnerId_ = (row) => {
  const explicitOwner = row?.Owner ?? row?.owner;
  if (explicitOwner) {
    return String(explicitOwner).toLowerCase();
  }
  return dashboardDetectAssetOwnerId_(row);
};

// The [{symbol, quantity}] list behind the treemap link
// for one owner (the owner's own holdings by default),
// mirroring stockTreemapUrl's mapping and filtering.
export function buildTreemapStocks_(rows, ownerId = 'me') {
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && typeof row === 'object' && treemapRowOwnerId_(row) === ownerId)
    .map((row) => {
      const rawCode = String(row['銘柄コード'] || '').trim();
      const symbol = treemapYahooSymbol_(rawCode) || rawCode;
      const quantity = dashboardToNumber_(row['保有数'] ?? row['数量']);
      if (!symbol || quantity <= 0) return null;
      return { symbol, quantity };
    })
    .filter(Boolean);
}

// The finished treemap URL for the given stock detail rows,
// or '' when the owner holds no stocks (the front end
// shows no link then either).
export function buildTreemapUrl_(rows, ownerId = 'me') {
  const stocks = buildTreemapStocks_(rows, ownerId);
  if (!stocks.length) return '';
  const encoded = treemapCompressToEncodedURIComponent_(JSON.stringify(stocks)).replace(/\+/g, '_');
  return TREEMAP_BASE_URL + encoded;
}

// lz-string compressToEncodedURIComponent, ported verbatim
// from freddiefujiwara/asset src/lib/lzString.js (renamed
// only), so the generated URL decodes identically.
const TREEMAP_KEY_STR_URI_SAFE = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+-$";

/**
 * Compress a string with LZ-style dictionary logic.
 */
function treemapCompress_(uncompressed, bitsPerChar, getCharFromInt) {
  if (uncompressed == null) {
    return "";
  }

  let i;
  const contextDictionary = Object.create(null);
  const contextDictionaryToCreate = Object.create(null);
  let contextC = "";
  let contextWC = "";
  let contextW = "";
  let contextEnlargeIn = 2;
  let contextDictSize = 3;
  let contextNumBits = 2;
  const contextData = [];
  let contextDataVal = 0;
  let contextDataPosition = 0;

  /**
   * Write bits into output buffer.
   */
  const writeBits = (numBits, val) => {
    for (let j = 0; j < numBits; j += 1) {
      contextDataVal = (contextDataVal << 1) | (val & 1);
      if (contextDataPosition === bitsPerChar - 1) {
        contextDataPosition = 0;
        contextData.push(getCharFromInt(contextDataVal));
        contextDataVal = 0;
      } else {
        contextDataPosition += 1;
      }
      val >>= 1;
    }
  };

  /**
   * Emit current token from dictionary state.
   */
  const produceW = () => {
    if (Object.prototype.hasOwnProperty.call(contextDictionaryToCreate, contextW)) {
      if (contextW.charCodeAt(0) < 256) {
        writeBits(contextNumBits, 0);
        writeBits(8, contextW.charCodeAt(0));
      } else {
        writeBits(contextNumBits, 1);
        writeBits(16, contextW.charCodeAt(0));
      }
      contextEnlargeIn -= 1;
      if (contextEnlargeIn === 0) {
        contextEnlargeIn = 2 ** contextNumBits;
        contextNumBits += 1;
      }
      delete contextDictionaryToCreate[contextW];
    } else {
      writeBits(contextNumBits, contextDictionary[contextW]);
    }

    contextEnlargeIn -= 1;
    if (contextEnlargeIn === 0) {
      contextEnlargeIn = 2 ** contextNumBits;
      contextNumBits += 1;
    }
  };

  for (i = 0; i < uncompressed.length; i += 1) {
    contextC = uncompressed.charAt(i);
    if (!Object.prototype.hasOwnProperty.call(contextDictionary, contextC)) {
      contextDictionary[contextC] = contextDictSize;
      contextDictSize += 1;
      contextDictionaryToCreate[contextC] = true;
    }

    contextWC = contextW + contextC;
    if (Object.prototype.hasOwnProperty.call(contextDictionary, contextWC)) {
      contextW = contextWC;
    } else {
      produceW();
      contextDictionary[contextWC] = contextDictSize;
      contextDictSize += 1;
      contextW = contextC;
    }
  }

  if (contextW !== "") {
    produceW();
  }

  writeBits(contextNumBits, 2);

  while (true) {
    contextDataVal <<= 1;
    if (contextDataPosition === bitsPerChar - 1) {
      contextData.push(getCharFromInt(contextDataVal));
      break;
    }
    contextDataPosition += 1;
  }

  return contextData.join("");
}

/**
 * Compress input and return URI-safe text.
 */
function treemapCompressToEncodedURIComponent_(input) {
  if (input == null) {
    return "";
  }

  return treemapCompress_(input, 6, (a) => TREEMAP_KEY_STR_URI_SAFE.charAt(a));
}

// Serves action=treemap_url (token gate: hasValidToken_).
// Returns { ok: true, url } with the cached or freshly
// generated link; url is '' when there are no holdings.
function serveTreemapUrl_(parameter) {
  if (!hasValidToken_(parameter, TREEMAP_LINK_TOKEN_PROPERTY)) {
    return createJsonResponse_(JSON.stringify({ ok: false, status: 403, error: 'invalid token' }));
  }
  try {
    const cached = getCacheValue_(TREEMAP_URL_CACHE_KEY);
    if (cached && cached.startsWith(TREEMAP_BASE_URL)) {
      return createJsonResponse_(JSON.stringify({ ok: true, url: cached, cached: true }));
    }
    // Same data the JSON API serves: the aggregated cache
    // when warm, live Drive reads otherwise.
    let allData = null;
    const cachedCsvData = getCacheValue_('0');
    if (cachedCsvData !== null) {
      try {
        allData = JSON.parse(cachedCsvData);
      } catch (e) {
        allData = null;
      }
    }
    if (!allData || typeof allData !== 'object') {
      allData = getAllCsvDataInFolder_();
    }
    const url = buildTreemapUrl_(allData.details__portfolio_det_eq__t0);
    if (url) {
      const cache = getScriptCache_();
      if (cache && cache.put) {
        cache.put(TREEMAP_URL_CACHE_KEY, url, MAX_CACHE_DURATION_SECONDS);
      }
    }
    return createJsonResponse_(JSON.stringify({ ok: true, url, cached: false }));
  } catch (err) {
    return createJsonResponse_(
      JSON.stringify({
        ok: false,
        status: 502,
        error: 'treemap url unavailable: ' + (err && err.message ? err.message : String(err)),
      }),
    );
  }
}

// StatusBoard reads dashboard_rss above; the dedicated
// statusboard_summary action was closed 2026-12-18 because the
// RSS item carries the same 前日比 (yen and percent).

// --- Self-service cache warming (polling) ---
// The cache used to be warmed by the ping above: the
// data-refresh job called action=warm_cache right after
// exporting the mfcf.YYYYMM.xml files. The owner retired
// that ping as needless cross-machine coupling, so the
// warming now happens here instead. Apps Script has no
// Drive change trigger, so a time-driven trigger (every 15
// minutes) polls the data folder, and once the whole
// expected set of monthly files has been refreshed today
// (JST) and the write burst has settled, preCacheAll()
// runs — at most once per batch. The warmed batch is
// remembered in the WARMED_BATCH_KEY script property, so
// repeated polls of the same batch do nothing, while a
// midday re-export (a new batch) warms again. The
// token-gated endpoint above stays in place, dormant, as
// a manual fallback.

const WARMED_BATCH_KEY_PROPERTY = 'WARMED_BATCH_KEY';
const CACHE_WARMED_AT_PROPERTY = 'CACHE_WARMED_AT';
// Script Cache lives at most six hours (MAX_CACHE_DURATION_SECONDS),
// so a cache warmed by the morning data refresh dies in the
// afternoon even though nothing is wrong. Re-warm on age alone
// well before that, so a user request never meets a cold cache.
const CACHE_REWARM_AFTER_MS = 5 * 60 * 60 * 1000;

// Pure: is a cache last warmed at `warmedAtMs` old enough at
// `nowMs` to re-warm even without new data? A cache that was
// never warmed (no timestamp) is left to the batch decision
// above and to the manual endpoints.
export function isCacheStale_(warmedAtMs, nowMs) {
  if (!Number.isFinite(warmedAtMs) || warmedAtMs <= 0) {
    return false;
  }
  return nowMs - warmedAtMs >= CACHE_REWARM_AFTER_MS;
}
// The refresh window the front end reads: this month plus
// the previous twelve.
const MFCF_REFRESH_FILE_COUNT = 13;
// A batch counts as settled when its newest file is at
// least this old, so a half-written set is never warmed.
const WARM_SETTLE_MS = 5 * 60 * 1000;

// 'YYYYMM' keys of the expected monthly files, newest
// first: the month containing `date` plus the twelve
// before it.
export const expectedMfcfMonthKeys_ = (date) => {
  const keys = [];
  for (let offset = 0; offset < MFCF_REFRESH_FILE_COUNT; offset += 1) {
    const month = new Date(date.getFullYear(), date.getMonth() - offset, 1);
    keys.push(`${month.getFullYear()}${String(month.getMonth() + 1).padStart(2, '0')}`);
  }
  return keys;
};

/**
 * Decide whether a batch of monthly files is ready to
 * warm the cache. Pure: takes the last-updated times (ms)
 * of the expected files that exist, the current time (ms)
 * and the batch key recorded for the previous warm-up,
 * and returns { shouldWarm, batchKey }. A batch is ready
 * when every expected file was updated today (JST), the
 * newest update is at least WARM_SETTLE_MS old, and the
 * batch differs from the recorded one. The batch key is
 * the JST date of the newest update plus that timestamp,
 * so any re-export (which moves the newest timestamp)
 * forms a new batch.
 */
export function decideCacheWarm_(updatedAtTimesMs, nowMs, recordedBatchKey) {
  const times = Array.isArray(updatedAtTimesMs) ? updatedAtTimesMs : [];
  if (times.length !== MFCF_REFRESH_FILE_COUNT || times.some((t) => !Number.isFinite(t))) {
    return { shouldWarm: false, batchKey: '' };
  }
  const latestMs = Math.max(...times);
  const batchKey = `${dashboardRssJstDateKey_(latestMs)}:${latestMs}`;
  const todayKey = dashboardRssJstDateKey_(nowMs);
  const allUpdatedToday = times.every((t) => dashboardRssJstDateKey_(t) === todayKey);
  const settled = nowMs - latestMs >= WARM_SETTLE_MS;
  const alreadyWarmed = batchKey === (recordedBatchKey || '');
  return { shouldWarm: allUpdatedToday && settled && !alreadyWarmed, batchKey };
}

function setScriptProperty_(key, value) {
  const properties = getScriptProperties_();
  if (!properties || !properties.setProperty) {
    return;
  }
  properties.setProperty(key, value);
}

/**
 * Polling entry point (time-driven trigger, every 15
 * minutes; install it once with installCacheWarmTrigger):
 * when the expected mfcf.YYYYMM.xml files have all been
 * refreshed today and the writes have settled, rebuild
 * the aggregated cache with preCacheAll() — the same work
 * the retired ping used to trigger — and record the batch
 * so later polls of the same batch stay no-ops. Not ready
 * (or already warmed) is a quiet no-op, never an error.
 * Independently of the data, a cache whose last warm-up is
 * older than CACHE_REWARM_AFTER_MS is rebuilt as well:
 * Script Cache expires after six hours, and the morning
 * warm-up alone would leave the evening with a cold cache.
 */
export function warmCacheWhenDataReady() {
  try {
    const now = new Date();
    const updatedAtTimes = [];
    expectedMfcfMonthKeys_(now).forEach((yyyymm) => {
      const file = findDataFile_(`mfcf.${yyyymm}.xml`);
      if (file) {
        updatedAtTimes.push(file.getLastUpdated().getTime());
      }
    });
    const decision = decideCacheWarm_(
      updatedAtTimes,
      now.getTime(),
      getScriptProperty_(WARMED_BATCH_KEY_PROPERTY),
    );
    if (!decision.shouldWarm) {
      // The data has not changed, but the cache itself ages
      // out; re-warm on age alone (the batch stays recorded
      // as-is, only the warmed-at timestamp moves).
      const warmedAtMs = Number(getScriptProperty_(CACHE_WARMED_AT_PROPERTY)) || 0;
      if (!isCacheStale_(warmedAtMs, now.getTime())) {
        return { warmed: false, batchKey: decision.batchKey };
      }
      const staleResult = preCacheAll();
      if (!staleResult?.status) {
        return { warmed: false, batchKey: decision.batchKey };
      }
      return { warmed: true, batchKey: decision.batchKey, reason: 'stale-cache' };
    }
    const result = preCacheAll();
    if (!result?.status) {
      // The lock was busy or work was deferred. Leave the batch
      // unrecorded so a later poll retries the warm-up.
      return { warmed: false, batchKey: decision.batchKey };
    }
    setScriptProperty_(WARMED_BATCH_KEY_PROPERTY, decision.batchKey);
    return { warmed: true, batchKey: decision.batchKey };
  } catch (e) {
    // Polling stays quiet: a transient Drive error is
    // retried on the next tick instead of failing the
    // trigger run.
    Logger.log(`warmCacheWhenDataReady failed: ${e.message}`);
    return { warmed: false, batchKey: '', error: e.message };
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

/**
 * One-time setup helper: run this once from the Apps
 * Script editor to (re)install the 15-minute time-driven
 * trigger for warmCacheWhenDataReady. Existing triggers
 * for the same handler are removed first. Note the
 * trigger itself must be installed from the editor —
 * merges and CI deploys do not create it.
 */
export function installCacheWarmTrigger() {
  ScriptApp.getProjectTriggers()
    .filter((trigger) => trigger.getHandlerFunction() === 'warmCacheWhenDataReady')
    .forEach((trigger) => ScriptApp.deleteTrigger(trigger));

  const trigger = ScriptApp.newTrigger('warmCacheWhenDataReady')
    .timeBased()
    .everyMinutes(15)
    .create();

  return {
    installed: true,
    handler: 'warmCacheWhenDataReady',
    triggerId: trigger.getUniqueId(),
  };
}

// --- Region weights (look-through regional allocation) ---
// The front end renders an "effective regional allocation" pie:
// index funds are split into region buckets (japan / us /
// developed_other / emerging / other) by weight sets instead of
// counting as one opaque "global" block. The weights live in
// region-weights.csv in the data folder (columns: weight_set,
// bucket, weight, effective_date) and reach the client as the
// structured "weights" key that attachMfcfEntries_ adds to every
// data payload. Because the CSV rides the generic folder scan,
// the raw rows also appear under the "region-weights" key; the
// structured form is the contract the front end consumes.
//
// updateRegionWeights (monthly, on the 2nd) refreshes the CSV
// from the official MSCI index factsheets (ACWI and World PDF).
// The first version fetched the iShares MSCI ACWI ETF holdings
// CSV, but iShares retired that endpoint in a site redesign
// (the URL now returns the product page HTML), so the source
// moved to the factsheets — the same publications the seed
// weights below were derived from. A factsheet only lists the
// top country weights, so the buckets are derived: the ACWI
// sheet gives the US and Japan weights directly, the developed
// share is the ratio of the two sheets' Japan weights (the
// World sheet is developed markets only), the emerging share
// is the remainder, and the "developed" set (MSCI Kokusai /
// World ex Japan) drops Japan and the emerging share from the
// ACWI set and renormalizes the rest to 100. The "acwi_ex_japan"
// set (all-country ex Japan) likewise drops only Japan from
// the ACWI set and renormalizes the rest to 100. Every step is
// strictly validated; on any failure the
// current weights are kept untouched, so a blocked or changed
// source can never corrupt the allocation.

const REGION_WEIGHTS_FILE_NAME = 'region-weights.csv';
const REGION_WEIGHTS_KEY = 'region-weights';
const REGION_WEIGHT_SETS = ['acwi', 'acwi_ex_japan', 'developed', 'emerging'];
const REGION_BUCKETS = ['japan', 'us', 'developed_other', 'emerging', 'other'];
const REGION_FACTSHEET_ACWI_URL =
  'https://www.msci.com/documents/10199/dad48a28-fafb-4e4a-bfff-8ff7ddf9df90';
const REGION_FACTSHEET_WORLD_URL =
  'https://www.msci.com/documents/10199/255599/msci-world-index-usd-net.pdf';

// Seed weights, used until region-weights.csv exists and as the
// buildRegionWeights_ fallback. Derived from the official MSCI
// factsheets as of 2026-10-30 (ACWI: US 64.63, Japan 5.08,
// UK 3.12, Canada 3.06, Taiwan 3.23, Other 20.88; World: US
// 72.77, Japan 5.72). The ACWI emerging share (11.19) is
// 100 - 64.63 / 72.77 * 100 (the developed share implied by the
// two factsheets; Japan cross-checks: 5.72 * 0.8881 = 5.08).
// The developed set renormalizes MSCI World ex Japan to 100.
// The acwi_ex_japan set renormalizes the ACWI set without
// Japan to 100 (US 64.63 / 94.92 = 68.09, and so on).
const REGION_WEIGHTS_SEED_DATE = '2026-10-30';
const REGION_WEIGHTS_SEED = {
  acwi: { japan: 5.08, us: 64.63, developed_other: 19.1, emerging: 11.19, other: 0 },
  acwi_ex_japan: { japan: 0, us: 68.09, developed_other: 20.12, emerging: 11.79, other: 0 },
  developed: { japan: 0, us: 77.19, developed_other: 22.81, emerging: 0, other: 0 },
  emerging: { japan: 0, us: 0, developed_other: 0, emerging: 100, other: 0 },
};

/**
 * Reshape region-weights.csv rows into the structured weights
 * object the API returns:
 *   { acwi: { japan, us, developed_other, emerging, other,
 *             effective_date }, developed: {...}, ... }
 * Returns null when no usable row is present.
 */
export function parseRegionWeightsRows_(rows) {
  if (!Array.isArray(rows)) {
    return null;
  }
  const sets = {};
  rows.forEach((row) => {
    const setName = outsideText_(row?.weight_set).trim();
    const bucket = outsideText_(row?.bucket).trim();
    // Only numbers and numeric strings carry a weight; a bare
    // Number() would invent one from booleans / arrays and
    // throw on an unstringifiable object.
    const weight =
      typeof row?.weight === 'number' || typeof row?.weight === 'string'
        ? Number(row.weight)
        : NaN;
    if (!REGION_WEIGHT_SETS.includes(setName) || !REGION_BUCKETS.includes(bucket)) {
      return;
    }
    if (!Number.isFinite(weight) || weight < 0) {
      return;
    }
    if (!sets[setName]) {
      sets[setName] = { effective_date: outsideText_(row?.effective_date).trim() };
    }
    sets[setName][bucket] = weight;
  });
  const names = Object.keys(sets);
  if (!names.length) {
    return null;
  }
  names.forEach((name) => {
    REGION_BUCKETS.forEach((bucket) => {
      if (typeof sets[name][bucket] !== 'number') {
        sets[name][bucket] = 0;
      }
    });
  });
  return sets;
}

const regionWeightsSeedSets_ = () =>
  Object.fromEntries(
    Object.entries(REGION_WEIGHTS_SEED).map(([name, buckets]) => [
      name,
      { ...buckets, effective_date: REGION_WEIGHTS_SEED_DATE },
    ]),
  );

/**
 * The weights contract for API payloads: the CSV rows when they
 * parse, the embedded seed otherwise, so the key is always
 * present and the front end rarely needs its own fallback.
 */
export function buildRegionWeights_(rows) {
  return parseRegionWeightsRows_(rows) ?? regionWeightsSeedSets_();
}

const regionWeightsRows_ = (sets, effectiveDate) => {
  const rows = [];
  REGION_WEIGHT_SETS.forEach((setName) => {
    const set = sets[setName];
    if (!set) {
      return;
    }
    REGION_BUCKETS.forEach((bucket) => {
      rows.push({
        weight_set: setName,
        bucket,
        weight: set[bucket] ?? 0,
        effective_date: effectiveDate,
      });
    });
  });
  return rows;
};

const regionWeightsCsvText_ = (rows) =>
  [
    'weight_set,bucket,weight,effective_date',
    ...rows.map((row) => `${row.weight_set},${row.bucket},${row.weight},${row.effective_date}`),
  ].join('\n') + '\n';

const writeRegionWeightsCsv_ = (sets, effectiveDate) => {
  const content = regionWeightsCsvText_(regionWeightsRows_(sets, effectiveDate));
  const file = findDataFile_(REGION_WEIGHTS_FILE_NAME);
  if (file) {
    file.setContent(content);
  } else {
    DriveApp.getFolderById(dataFolderId_()).createFile(
      REGION_WEIGHTS_FILE_NAME,
      content,
      'text/csv',
    );
  }
  return content;
};

/**
 * One-time setup helper: create region-weights.csv from the
 * embedded seed when it does not exist yet. Run once from the
 * Apps Script editor for each project (production / staging).
 * Existing files are left untouched.
 */
export function ensureRegionWeightsFile() {
  if (findDataFile_(REGION_WEIGHTS_FILE_NAME)) {
    return { created: false, reason: 'region-weights.csv already exists' };
  }
  writeRegionWeightsCsv_(regionWeightsSeedSets_(), REGION_WEIGHTS_SEED_DATE);
  return { created: true, effectiveDate: REGION_WEIGHTS_SEED_DATE };
}

const REGION_FACTSHEET_MONTHS_ = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

// The "as of" date printed on an MSCI factsheet, normalized to
// YYYY-MM-DD. Factsheets print it as "OCT 30, 2026"; the Drive
// document conversion may change the casing, so the match is
// case-insensitive and also accepts the day-first form. A sheet
// carries other dates too (index launch dates such as 1990),
// so only recent years count, and the as-of date — repeated in
// the performance / fundamentals headers and the title block —
// wins by frequency over one-off mentions.
const parseFactsheetDate_ = (text) => {
  const counts = new Map();
  const collect = (pattern, toKey) => {
    for (const match of text.matchAll(pattern)) {
      const key = toKey(match);
      if (key) {
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
    }
  };
  collect(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),\s*(\d{4})\b/gi,
    (m) => {
      const month = REGION_FACTSHEET_MONTHS_[m[1].slice(0, 3).toLowerCase()];
      return Number(m[3]) >= 2020 && isRealCalendarDate_(Number(m[3]), Number(month), Number(m[2]))
        ? `${m[3]}-${month}-${String(m[2]).padStart(2, '0')}`
        : null;
    },
  );
  collect(
    /\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{4})\b/gi,
    (m) => {
      const month = REGION_FACTSHEET_MONTHS_[m[2].slice(0, 3).toLowerCase()];
      return Number(m[3]) >= 2020 && isRealCalendarDate_(Number(m[3]), Number(month), Number(m[1]))
        ? `${m[3]}-${month}-${String(m[1]).padStart(2, '0')}`
        : null;
    },
  );
  let best = null;
  counts.forEach((count, key) => {
    if (!best || count > best.count) {
      best = { key, count };
    }
  });
  return best ? best.key : null;
};

// One "<country> <weight>%" pair from the COUNTRY WEIGHTS
// listing. Country names appear elsewhere on the sheet too
// (the market-classification footnote lists every country, the
// constituents table uses country codes), so the search is
// restricted to the text after the COUNTRY WEIGHTS heading and
// requires a number directly attached to the name.
const factsheetCountryWeight_ = (section, country) => {
  const match = section.match(new RegExp(`${country}\\s+(\\d+(?:\\.\\d+)?)\\s*%`));
  return match ? Number(match[1]) : null;
};

/**
 * Parse the plain text of an MSCI index factsheet (obtained via
 * the Drive document conversion of the PDF) into
 * { asOf: 'YYYY-MM-DD', us, japan } — the US and Japan weights
 * from the COUNTRY WEIGHTS section plus the sheet's "as of"
 * date. Returns null when any piece is missing, so a layout
 * change at MSCI can never feed wrong numbers downstream.
 */
export function parseMsciFactsheet_(text) {
  if (typeof text !== 'string' || !text) {
    return null;
  }
  const headingIndex = text.search(/COUNTRY\s+WEIGHTS/i);
  if (headingIndex < 0) {
    return null;
  }
  const section = text.slice(headingIndex, headingIndex + 3000);
  const us = factsheetCountryWeight_(section, 'United States');
  const japan = factsheetCountryWeight_(section, 'Japan');
  const asOf = parseFactsheetDate_(text);
  if (us === null || japan === null || !asOf) {
    return null;
  }
  return { asOf, us, japan };
}

const normalizeRegionBuckets_ = (buckets) => {
  const total = REGION_BUCKETS.reduce((sum, bucket) => sum + (buckets[bucket] ?? 0), 0);
  if (!(total > 0)) {
    return null;
  }
  const normalized = {};
  REGION_BUCKETS.forEach((bucket) => {
    normalized[bucket] = Math.round(((buckets[bucket] ?? 0) / total) * 100 * 100) / 100;
  });
  // Absorb the rounding residue into the largest bucket so the
  // set sums to exactly 100.
  const roundedTotal = REGION_BUCKETS.reduce((sum, bucket) => sum + normalized[bucket], 0);
  const largest = REGION_BUCKETS.reduce((a, b) => (normalized[a] >= normalized[b] ? a : b));
  normalized[largest] = Math.round((normalized[largest] + (100 - roundedTotal)) * 100) / 100;
  return normalized;
};

/**
 * Derive the region weight sets from the two factsheets'
 * US / Japan weights ({ us, japan } for each). The ACWI sheet
 * covers developed + emerging markets while the World sheet is
 * developed only, so the developed share of ACWI is the ratio
 * of the two Japan weights; the emerging share is the
 * remainder. The "developed" set drops Japan and the emerging
 * share from the ACWI set and renormalizes the rest to 100;
 * the "acwi_ex_japan" set drops only Japan from the ACWI set
 * and renormalizes the rest to 100.
 * Every input and derived share must land in its plausible
 * range; anything else returns null so the caller keeps the
 * current weights.
 */
export function deriveRegionWeightSets_(acwiFacts, worldFacts) {
  if (!acwiFacts || !worldFacts) {
    return null;
  }
  const inRange = (value, min, max) =>
    Number.isFinite(value) && value >= min && value <= max;
  if (
    !inRange(acwiFacts.us, 50, 75) ||
    !inRange(acwiFacts.japan, 3, 8) ||
    !inRange(worldFacts.us, 50, 75) ||
    !inRange(worldFacts.japan, 3, 8) ||
    !(worldFacts.japan > acwiFacts.japan)
  ) {
    return null;
  }
  const developedShare = (acwiFacts.japan / worldFacts.japan) * 100;
  const emerging = 100 - developedShare;
  if (!inRange(developedShare, 80, 95) || !inRange(emerging, 5, 20)) {
    return null;
  }
  const developedOther = developedShare - acwiFacts.us - acwiFacts.japan;
  if (developedOther < 0) {
    return null;
  }
  const acwi = normalizeRegionBuckets_({
    japan: acwiFacts.japan,
    us: acwiFacts.us,
    developed_other: developedOther,
    emerging,
    other: 0,
  });
  if (!acwi) {
    return null;
  }
  // The developed set is the ACWI developed portion (Japan and
  // emerging markets dropped) renormalized to 100.
  const developedBase = acwiFacts.us + developedOther;
  if (developedBase <= 0) {
    return null;
  }
  const developed = normalizeRegionBuckets_({
    japan: 0,
    us: (acwiFacts.us / developedBase) * 100,
    developed_other: (developedOther / developedBase) * 100,
    emerging: 0,
    other: 0,
  });
  // The acwi_ex_japan set is the ACWI set with Japan dropped,
  // renormalized to 100.
  const exJapanBase = 100 - acwi.japan;
  if (exJapanBase <= 0) {
    return null;
  }
  const acwiExJapan = normalizeRegionBuckets_({
    japan: 0,
    us: (acwi.us / exJapanBase) * 100,
    developed_other: (acwi.developed_other / exJapanBase) * 100,
    emerging: (acwi.emerging / exJapanBase) * 100,
    other: 0,
  });
  if (!developed || !acwiExJapan) {
    return null;
  }
  return {
    acwi,
    acwi_ex_japan: acwiExJapan,
    developed,
    emerging: { japan: 0, us: 0, developed_other: 0, emerging: 100, other: 0 },
  };
}

/**
 * Extract the text of a PDF through the Drive conversion:
 * upload the blob via the Drive REST API with a Google Docs
 * target mime type (which converts on upload), export the
 * converted document as text/plain, and always trash the
 * temporary file afterwards. Uses the script's own OAuth token
 * over UrlFetch — no Advanced Drive Service needed, and the
 * existing drive scope covers it. Returns null on any failure.
 */
export function convertPdfBlobToText_(pdfBlob) {
  let tempFileId = null;
  try {
    const boundary = 'region-weights-conversion-boundary';
    const metadata = {
      name: 'region-weights-factsheet.tmp',
      mimeType: 'application/vnd.google-apps.document',
      parents: [dataFolderId_()],
    };
    const payload = Utilities.newBlob(
      `--${boundary}\r\n` +
        'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
        `${JSON.stringify(metadata)}\r\n` +
        `--${boundary}\r\n` +
        'Content-Type: application/pdf\r\n\r\n',
    )
      .getBytes()
      .concat(pdfBlob.getBytes())
      .concat(Utilities.newBlob(`\r\n--${boundary}--`).getBytes());
    const headers = { Authorization: `Bearer ${ScriptApp.getOAuthToken()}` };
    const upload = fetchMetered_(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart',
      {
        method: 'post',
        contentType: `multipart/related; boundary=${boundary}`,
        headers,
        payload: Utilities.newBlob(payload),
        muteHttpExceptions: true,
      },
    );
    if (upload.getResponseCode() !== 200) {
      return null;
    }
    tempFileId = JSON.parse(upload.getContentText()).id;
    if (!tempFileId) {
      return null;
    }
    const exported = fetchMetered_(
      `https://www.googleapis.com/drive/v3/files/${tempFileId}/export?mimeType=text%2Fplain`,
      { headers, muteHttpExceptions: true },
    );
    if (exported.getResponseCode() !== 200) {
      return null;
    }
    return exported.getContentText();
  } catch (e) {
    return null;
  } finally {
    if (tempFileId) {
      try {
        DriveApp.getFileById(tempFileId).setTrashed(true);
      } catch (e) {
        // Best effort: a leftover .tmp document in the data
        // folder is ignored by the CSV / XML scans.
      }
    }
  }
}

/**
 * Fetch one MSCI factsheet PDF and return its converted plain
 * text, or null when the fetch or conversion fails (network
 * error, format change) — never throws.
 */
export function fetchFactsheetText_(url) {
  try {
    const response = fetchMetered_(url, { muteHttpExceptions: true });
    if (response.getResponseCode() !== 200) {
      return null;
    }
    return convertPdfBlobToText_(response.getBlob());
  } catch (e) {
    return null;
  }
}

// The effective_date currently recorded in region-weights.csv
// (all sets share one date), or null when the file is missing
// or unparsable.
const currentRegionWeightsEffectiveDate_ = () => {
  const file = findDataFile_(REGION_WEIGHTS_FILE_NAME);
  if (!file) {
    return null;
  }
  const sets = parseRegionWeightsRows_(parseCsv_(file.getBlob().getDataAsString('UTF-8')));
  if (!sets) {
    return null;
  }
  const dates = REGION_WEIGHT_SETS.map((name) => sets[name]?.effective_date).filter(Boolean);
  return dates.length ? dates.sort().at(-1) : null;
};

/**
 * Monthly batch entry point (trigger: 2nd of each month,
 * 07:00-08:00 JST): refresh region-weights.csv from the latest
 * MSCI ACWI / World factsheets. When a sheet cannot be fetched
 * or converted, the two sheets disagree on the "as of" date,
 * the numbers fail validation, or the sheets are older than
 * the weights on file, the current CSV is kept and the result
 * reports updated: false — the weights simply stay one month
 * older, which the front end surfaces through effective_date.
 */
function updateRegionWeightsInner_() {
  const acwiText = fetchFactsheetText_(REGION_FACTSHEET_ACWI_URL);
  const worldText = fetchFactsheetText_(REGION_FACTSHEET_WORLD_URL);
  if (!acwiText || !worldText) {
    return { updated: false, reason: 'factsheet fetch or conversion failed; keeping current weights' };
  }
  const acwiFacts = parseMsciFactsheet_(acwiText);
  const worldFacts = parseMsciFactsheet_(worldText);
  if (!acwiFacts || !worldFacts) {
    return { updated: false, reason: 'factsheet parse failed; keeping current weights' };
  }
  if (acwiFacts.asOf !== worldFacts.asOf) {
    return { updated: false, reason: 'factsheet dates differ; keeping current weights' };
  }
  const sets = deriveRegionWeightSets_(acwiFacts, worldFacts);
  if (!sets) {
    return { updated: false, reason: 'derived weights failed validation; keeping current weights' };
  }
  const effectiveDate = acwiFacts.asOf;
  const currentDate = currentRegionWeightsEffectiveDate_();
  if (currentDate && effectiveDate < currentDate) {
    return { updated: false, reason: 'factsheet is older than current weights; keeping current weights' };
  }
  writeRegionWeightsCsv_(sets, effectiveDate);
  try {
    preCacheAll();
  } catch (e) {
    // The CSV is already written; the cache picks it up on the
    // next warm-up or TTL expiry.
  }
  return { updated: true, effectiveDate, sets };
}

export function updateRegionWeights() {
  try {
    return updateRegionWeightsInner_();
  } finally {
    flushUrlFetchCountAtExit_();
  }
}

/**
 * One-time setup helper: run this once from the Apps Script
 * editor to (re)install the monthly time-driven trigger for
 * updateRegionWeights (2nd of each month, 07:00-08:00, project
 * time zone). Existing triggers for the same handler are
 * removed first. Note the trigger itself must be installed
 * from the editor — merges and CI deploys do not create it.
 */
export function installRegionWeightsTrigger() {
  return installMonthlyTrigger_('updateRegionWeights', 2);
}

// --- Formatting / parsing helpers (ports of the front end's
// format / parse / signed layers) ---

// An integer with thousands separators, sign kept.
const dashboardFormatInt_ = (value) =>
  String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

const dashboardFormatYen_ = (value) => '¥' + dashboardFormatInt_(dashboardToNumber_(value));

const dashboardFormatSignedYen_ = (value) => {
  const amount = dashboardToNumber_(value);
  const sign = amount > 0 ? '+' : amount < 0 ? '-' : '±';
  return sign + '¥' + dashboardFormatInt_(Math.abs(amount));
};

// Signed percent with the given digits; '' when not computable.
const dashboardFormatSignedPercent_ = (value, digits = 1) => {
  if (value === null || value === undefined) {
    return '';
  }
  const sign = value > 0 ? '+' : value < 0 ? '-' : '±';
  return sign + Math.abs(value).toFixed(digits) + '%';
};

// Change rate (%) = change / base * 100; null when the base
// is 0 (not computable).
const dashboardDiffRatePct_ = (diffYen, baseYen) => {
  if (baseYen === 0) {
    return null;
  }
  return (diffYen / baseYen) * 100;
};

const dashboardHasAccountingNegativeMarker_ = (raw) => {
  const normalized = String(raw ?? '').trim();
  return (normalized.startsWith('(') && normalized.endsWith(')')) || /^[▲△]/.test(normalized);
};

// Port of the front end's toNumber (parse layer).
const dashboardToNumber_ = (value) => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value !== 'string') {
    return 0;
  }
  const isNegative = dashboardHasAccountingNegativeMarker_(value);
  const normalized = value
    .replace(/[￥¥,\s]/g, '')
    .replace(/円/g, '')
    .replace(/[()▲△]/g, '')
    .replace(/[^0-9.+-]/g, '');
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  return isNegative ? -Math.abs(parsed) : parsed;
};

// Port of the front end's toPercent (parse layer).
const dashboardToPercent_ = (value) => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value !== 'string') {
    return 0;
  }
  const isNegative = dashboardHasAccountingNegativeMarker_(value);
  const normalized = value.replace(/[%()▲△]/g, '').trim();
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  return isNegative ? -Math.abs(parsed) : parsed;
};

// --- Portfolio normalization (port of the front end's
// normalizePortfolio): converts the raw API payload (CSV rows
// keyed by file name, plus the mfcf entries) into the domain
// shape the home builders consume. ---

const dashboardAsArray_ = (value) => (Array.isArray(value) ? value : []);

// Scalars stringify as String() always did; anything else
// (objects, arrays, values whose toString is not callable)
// reads as the fallback instead of throwing.
const dashboardNormalizeText_ = (value, fallback = '') => {
  const scalar =
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
  return String(scalar ? value : fallback).trim();
};

// Pension rows whose 評価損益 is missing get it derived from
// 現在価値 and 評価損益率, as on the front end.
const dashboardWithDerivedPensionProfit_ = (row) => {
  if (!row || typeof row !== 'object') {
    return row;
  }
  if (row['評価損益'] != null) {
    return row;
  }
  const currentValue = dashboardToNumber_(row['現在価値']);
  const ratePercent = dashboardToPercent_(row['評価損益率']);
  const denominator = 100 + ratePercent;
  if (!Number.isFinite(currentValue) || !Number.isFinite(ratePercent) || denominator === 0) {
    return row;
  }
  const profitYen = Math.round((currentValue * ratePercent) / denominator);
  return { ...row, 評価損益: String(profitYen) };
};

const dashboardNormalizeSnapshots_ = (rows) =>
  dashboardAsArray_(rows)
    .map((row) => ({
      month: dashboardNormalizeText_(row?.month),
      totalAssetsYen: dashboardToNumber_(row?.total_assets),
      totalLiabilitiesYen: dashboardToNumber_(row?.total_liabilities),
      netAssetsYen: dashboardToNumber_(row?.net_assets),
      cashYen: dashboardToNumber_(row?.cash),
      riskAssetsYen: dashboardToNumber_(row?.risk_assets),
      livingCost12mAvgYen: dashboardToNumber_(row?.living_cost_12m_avg),
      income12mAvgYen: dashboardToNumber_(row?.income_12m_avg),
    }))
    .filter((row) => /^\d{4}-\d{2}$/.test(row.month))
    .sort((a, b) => a.month.localeCompare(b.month));

const dashboardNormalizeCashFlowRows_ = (rows) => {
  const normalized = dashboardAsArray_(rows).map((item) => ({
    date: dashboardNormalizeText_(item?.date),
    amount: dashboardToNumber_(item?.amount),
    currency: dashboardNormalizeText_(item?.currency, 'JPY') || 'JPY',
    name: dashboardNormalizeText_(item?.name),
    category: dashboardNormalizeText_(item?.category),
    isTransfer: Boolean(item?.is_transfer),
  }));

  const seen = new Set();
  return normalized.flatMap((item) => {
    const rowKey = `${item.date}::${item.amount}::${item.currency}::${item.name}::${item.category}::${item.isTransfer ? 1 : 0}`;
    if (seen.has(rowKey)) {
      return [];
    }
    seen.add(rowKey);
    return [{ id: rowKey, ...item }];
  });
};

export function dashboardNormalizePortfolio_(api) {
  const safeApi = api ?? {};

  const assetsByClass = dashboardAsArray_(safeApi.breakdown).map((item) => ({
    name: outsideText_(item?.category),
    amountYen: dashboardToNumber_(item?.amount_yen),
    percentage: dashboardToPercent_(item?.percentage),
  }));

  const liabilitiesByCategory = dashboardAsArray_(safeApi['breakdown-liability']).map((item) => ({
    category: outsideText_(item?.category),
    amountYen: dashboardToNumber_(item?.amount_yen),
    percentage: dashboardToPercent_(item?.percentage),
  }));

  const assetsYen = assetsByClass.reduce((sum, item) => sum + item.amountYen, 0);
  const liabilitiesYen = dashboardToNumber_(safeApi['total-liability']?.[0]?.total_yen);

  return {
    totals: {
      assetsYen,
      liabilitiesYen,
      netWorthYen: assetsYen - liabilitiesYen,
    },
    summary: {
      assetsByClass,
      liabilitiesByCategory,
    },
    holdings: {
      cashLike: dashboardAsArray_(safeApi.details__portfolio_det_depo__t0),
      stocks: dashboardAsArray_(safeApi.details__portfolio_det_eq__t0),
      funds: dashboardAsArray_(safeApi.details__portfolio_det_mf__t0),
      pensions: dashboardAsArray_(safeApi.details__portfolio_det_pns__t0).map((row) =>
        dashboardWithDerivedPensionProfit_(row),
      ),
      points: dashboardAsArray_(safeApi.details__portfolio_det_po__t0),
      liabilitiesDetail: dashboardAsArray_(safeApi['details__liability_det__t0-liability']),
    },
    cashFlow: dashboardNormalizeCashFlowRows_(safeApi.mfcf),
    snapshots: dashboardNormalizeSnapshots_(safeApi.snapshots),
  };
}

// --- Cash-flow classification (port of the front end's
// cashFlow/classifiers + constants; the keyword lists are the
// SNAPSHOT_*_CATEGORY_KEYWORDS defined with the snapshot code) ---

// 'fixed' | 'variable' | 'exclude', as the front end's
// getExpenseType.
const dashboardGetExpenseType_ = (categoryOrItem) => {
  const isObj = categoryOrItem && typeof categoryOrItem === 'object';
  const isTransfer = isObj ? categoryOrItem.isTransfer : false;
  const rawCategory = isObj ? categoryOrItem.category : categoryOrItem;
  const category = outsideText_(rawCategory);

  if (isTransfer) return 'exclude';
  if (category.startsWith('特別な支出')) return 'exclude';
  if (category.startsWith('現金')) return 'exclude';
  if (category.startsWith('カード')) return 'exclude';
  if (SNAPSHOT_EXCLUDE_CATEGORY_KEYWORDS.some((k) => category.includes(k))) return 'exclude';
  if (SNAPSHOT_FIXED_CATEGORY_KEYWORDS.some((k) => category.includes(k))) return 'fixed';
  return 'variable';
};

const dashboardIsSpecialExpense_ = (item) => {
  if (!item || item.isTransfer || Number(item.amount) >= 0) return false;
  return String(item.category ?? '').startsWith('特別な支出');
};

const dashboardGetMonthKey_ = (item) => {
  const month = item.date?.substring(0, 7) || '';
  return month.length === 7 ? month : '';
};

// --- Home card judgments (ports of the front end's
// domain/home/cards) ---

const DASHBOARD_CARD_STATUS = { OK: 'ok', ATTENTION: 'attention' };
const DASHBOARD_INVESTMENT_TOLERANCE_RATE = 0.05;
const DASHBOARD_LIVING_COST_ATTENTION_RATE = 1.1;
const DASHBOARD_FRESHNESS_STALE_DAYS = 3;
const DASHBOARD_INVESTMENT_NAME_KEYWORDS = ['投信積立', '確定拠出年金', 'カクテイキヨシユツネンキン'];

const dashboardShiftMonthKey_ = (monthKey, delta) => {
  const [year, month] = String(monthKey).split('-').map(Number);
  const shifted = new Date(year, month - 1 + delta, 1);
  return formatMonthKey_(shifted);
};

const dashboardIsInvestmentExecution_ = (item) => {
  if (!item || Number(item.amount) >= 0) return false;
  const name = String(item.name ?? '');
  return DASHBOARD_INVESTMENT_NAME_KEYWORDS.some((keyword) => name.includes(keyword));
};

const dashboardSumInvestmentExecutions_ = (cashFlow, monthKey) =>
  (cashFlow ?? [])
    .filter((item) => dashboardGetMonthKey_(item) === monthKey && dashboardIsInvestmentExecution_(item))
    .reduce((sum, item) => sum + Math.abs(Number(item.amount)), 0);

// Investment card: last month judged against the owner's own
// monthly standard (from the family config), with a -5% tolerance.
const dashboardBuildInvestmentCard_ = (cashFlow, currentMonthKey) => {
  const lastMonth = dashboardShiftMonthKey_(currentMonthKey, -1);
  const lastAmount = dashboardSumInvestmentExecutions_(cashFlow, lastMonth);
  const standard = dashboardMonthlyInvestmentStandardSelfYen_();
  const status =
    lastAmount >= standard * (1 - DASHBOARD_INVESTMENT_TOLERANCE_RATE)
      ? DASHBOARD_CARD_STATUS.OK
      : DASHBOARD_CARD_STATUS.ATTENTION;
  return {
    status,
    standardYen: standard,
    lastMonth: { month: lastMonth, amountYen: lastAmount },
    currentMonth: {
      month: currentMonthKey,
      amountYen: dashboardSumInvestmentExecutions_(cashFlow, currentMonthKey),
    },
  };
};

// Freshness card: the newest cash-flow date stands in for the
// import time; 3+ days old means the import has likely stopped.
const dashboardBuildFreshnessCard_ = (cashFlow, todayKey) => {
  let latestDate = '';
  (cashFlow ?? []).forEach((item) => {
    if (item.date && item.date > latestDate) latestDate = item.date;
  });
  if (!latestDate) {
    return { status: DASHBOARD_CARD_STATUS.ATTENTION, latestDate: '', ageDays: null };
  }
  const ageDays = Math.round(
    (Date.parse(todayKey + 'T00:00:00Z') - Date.parse(latestDate + 'T00:00:00Z')) / DASHBOARD_RSS_DAY_MS,
  );
  return {
    status: ageDays >= DASHBOARD_FRESHNESS_STALE_DAYS
      ? DASHBOARD_CARD_STATUS.ATTENTION
      : DASHBOARD_CARD_STATUS.OK,
    latestDate,
    ageDays,
  };
};

const dashboardListSpecialExpenses_ = (cashFlow, monthKey) =>
  (cashFlow ?? [])
    .filter(
      (item) =>
        dashboardGetMonthKey_(item) === monthKey &&
        !item.isTransfer &&
        Number(item.amount) < 0 &&
        String(item.category ?? '').startsWith('特別な支出'),
    )
    .map((item) => ({
      date: item.date,
      name: item.name,
      category: item.category,
      amountYen: Math.abs(Number(item.amount)),
    }))
    .sort((a, b) => b.date.localeCompare(a.date));

// --- Cash-flow review (port of the front end's
// domain/cashFlow/review): last month's living cost by large
// category against the trailing-12-month average. ---

const DASHBOARD_REVIEW_CATEGORY_LIMIT = 3;
const DASHBOARD_REVIEW_TOP_EXPENSE_LIMIT = 3;

const dashboardLivingCostByLargeCategory_ = (cashFlow, monthKey) => {
  const byLargeCategory = {};
  let total = 0;
  (cashFlow ?? []).forEach((item) => {
    if (dashboardGetMonthKey_(item) !== monthKey) return;
    if (item.isTransfer || Number(item.amount) >= 0) return;
    if (dashboardGetExpenseType_(item) === 'exclude') return;
    const absAmount = Math.abs(Number(item.amount));
    total += absAmount;
    const largeCategory = String(item.category ?? '未分類').split('/')[0] || '未分類';
    byLargeCategory[largeCategory] = (byLargeCategory[largeCategory] ?? 0) + absAmount;
  });
  return { total, byLargeCategory };
};

const dashboardTopExpensesByLargeCategory_ = (cashFlow, monthKey) => {
  const byLargeCategory = new Map();
  (cashFlow ?? []).forEach((item) => {
    if (dashboardGetMonthKey_(item) !== monthKey) return;
    if (item.isTransfer || Number(item.amount) >= 0) return;
    if (dashboardGetExpenseType_(item) === 'exclude') return;
    const largeCategory = String(item.category ?? '未分類').split('/')[0] || '未分類';
    const entries = byLargeCategory.get(largeCategory) ?? [];
    entries.push({
      date: item.date,
      name: item.name,
      amountYen: Math.abs(Number(item.amount)),
    });
    byLargeCategory.set(largeCategory, entries);
  });
  byLargeCategory.forEach((entries, label) => {
    entries.sort((a, b) => b.amountYen - a.amountYen || b.date.localeCompare(a.date));
    byLargeCategory.set(label, entries.slice(0, DASHBOARD_REVIEW_TOP_EXPENSE_LIMIT));
  });
  return byLargeCategory;
};

export function dashboardBuildCashFlowReview_(cashFlow, currentMonthKey) {
  const targetMonth = dashboardShiftMonthKey_(currentMonthKey, -1);
  const target = dashboardLivingCostByLargeCategory_(cashFlow, targetMonth);

  let windowTotal = 0;
  const windowByCategory = {};
  for (let i = 1; i <= 12; i++) {
    const monthResult = dashboardLivingCostByLargeCategory_(
      cashFlow,
      dashboardShiftMonthKey_(currentMonthKey, -i),
    );
    windowTotal += monthResult.total;
    Object.entries(monthResult.byLargeCategory).forEach(([label, value]) => {
      windowByCategory[label] = (windowByCategory[label] ?? 0) + value;
    });
  }
  const average = windowTotal / 12;
  const topExpenses = dashboardTopExpensesByLargeCategory_(cashFlow, targetMonth);

  const labels = new Set([...Object.keys(windowByCategory), ...Object.keys(target.byLargeCategory)]);
  const categories = Array.from(labels)
    .map((label) => {
      const monthYen = target.byLargeCategory[label] ?? 0;
      const averageYen = (windowByCategory[label] ?? 0) / 12;
      return {
        label,
        monthYen,
        averageYen: Math.round(averageYen),
        excessYen: Math.round(monthYen - averageYen),
        ratioPct: averageYen > 0 ? Math.round((monthYen / averageYen - 1) * 100) : null,
        topExpenses: topExpenses.get(label) ?? [],
      };
    })
    .filter(
      (category) =>
        category.monthYen > 0 &&
        category.monthYen > category.averageYen * DASHBOARD_LIVING_COST_ATTENTION_RATE,
    )
    .sort((a, b) => b.excessYen - a.excessYen)
    .slice(0, DASHBOARD_REVIEW_CATEGORY_LIMIT);

  const specialItems = dashboardListSpecialExpenses_(cashFlow, targetMonth);

  return {
    month: targetMonth,
    livingCostYen: target.total,
    averageLivingCostYen: Math.round(average),
    livingCostOverAverage:
      average > 0 && target.total > average * DASHBOARD_LIVING_COST_ATTENTION_RATE,
    categories,
    special: {
      totalYen: specialItems.reduce((sum, item) => sum + item.amountYen, 0),
      items: specialItems,
    },
  };
}

// --- Attention list (port of the front end's
// domain/home/attention): priority-ordered, at most 3 items. ---

const DASHBOARD_ATTENTION_ITEM_LIMIT = 3;
const DASHBOARD_ATTENTION_SPECIAL_EXPENSE_YEN = 50000;
const DASHBOARD_ATTENTION_PRIORITY = {
  freshness: 10,
  investment: 20,
  category: 30,
  livingCost: 40,
  special: 50,
};

export function dashboardBuildAttentionItems_({ investmentCard, freshnessCard, review } = {}) {
  const candidates = [];

  if (freshnessCard?.status === DASHBOARD_CARD_STATUS.ATTENTION) {
    candidates.push({
      id: 'freshness',
      kind: 'freshness',
      priority: DASHBOARD_ATTENTION_PRIORITY.freshness,
      latestDate: freshnessCard.latestDate,
      ageDays: freshnessCard.ageDays,
      linkTo: null,
    });
  }

  if (investmentCard?.status === DASHBOARD_CARD_STATUS.ATTENTION) {
    candidates.push({
      id: 'investment',
      kind: 'investment',
      priority: DASHBOARD_ATTENTION_PRIORITY.investment,
      month: investmentCard.lastMonth.month,
      amountYen: investmentCard.lastMonth.amountYen,
      standardYen: investmentCard.standardYen,
      linkTo: '/cash-flow',
    });
  }

  const categories = Array.isArray(review?.categories) ? review.categories : [];
  categories.forEach((category) => {
    candidates.push({
      id: `category-${category.label}`,
      kind: 'category',
      priority: DASHBOARD_ATTENTION_PRIORITY.category,
      label: category.label,
      monthYen: category.monthYen,
      averageYen: category.averageYen,
      excessYen: category.excessYen,
      ratioPct: category.ratioPct,
      topExpenses: Array.isArray(category.topExpenses) ? category.topExpenses : [],
      linkTo: null,
    });
  });

  if (review?.livingCostOverAverage) {
    candidates.push({
      id: 'living-cost',
      kind: 'living-cost',
      priority: DASHBOARD_ATTENTION_PRIORITY.livingCost,
      month: review.month,
      amountYen: review.livingCostYen,
      averageYen: review.averageLivingCostYen,
      linkTo: '/cash-flow',
    });
  }

  const specialItems = Array.isArray(review?.special?.items) ? review.special.items : [];
  if (specialItems.length) {
    const largest = specialItems.reduce((max, item) =>
      item.amountYen > max.amountYen ? item : max,
    );
    if (largest.amountYen >= DASHBOARD_ATTENTION_SPECIAL_EXPENSE_YEN) {
      candidates.push({
        id: 'special',
        kind: 'special',
        priority: DASHBOARD_ATTENTION_PRIORITY.special,
        month: review.month,
        name: largest.name,
        date: largest.date,
        amountYen: largest.amountYen,
        linkTo: '/cash-flow',
      });
    }
  }

  const sorted = [...candidates].sort((a, b) => a.priority - b.priority);
  return {
    items: sorted.slice(0, DASHBOARD_ATTENTION_ITEM_LIMIT),
    totalCount: sorted.length,
  };
}

// --- Asset daily change (port of the front end's
// domain/home/assetDaily): the day-over-day move of the stock
// and fund holdings, with the largest contributors. Only the
// same-day move keys are used; the cumulative 評価損益 is
// never treated as a daily move. ---

const DASHBOARD_DAILY_CHANGE_KEYS = ['前日比', '前日からの値動き', '前日損益', '前日比損益', '当日損益'];
const DASHBOARD_ASSET_DAILY_CONTRIBUTOR_LIMIT = 3;

const dashboardStrictDailyChangeYen_ = (row) => {
  if (!row || typeof row !== 'object') {
    return null;
  }
  for (const key of DASHBOARD_DAILY_CHANGE_KEYS) {
    if (key in row) {
      return dashboardToNumber_(row[key]);
    }
  }
  return null;
};

export function dashboardBuildAssetDailyChange_(holdings) {
  const holdingRows = (key) => {
    const rows = holdings?.[key];
    return Array.isArray(rows) ? rows : [];
  };
  const rows = [...holdingRows('stocks'), ...holdingRows('funds')];
  const byName = new Map();
  let totalDailyChangeYen = 0;
  let totalCurrentYen = 0;
  let totalRateKnown = true;
  let rowsWithData = 0;

  rows.forEach((row) => {
    const changeYen = dashboardStrictDailyChangeYen_(row);
    if (changeYen == null) return;
    rowsWithData += 1;
    totalDailyChangeYen += changeYen;
    const currentYen = '評価額' in row ? dashboardToNumber_(row['評価額']) : null;
    if (currentYen == null) {
      totalRateKnown = false;
    } else {
      totalCurrentYen += currentYen;
    }
    const name = row['銘柄名'] || row['銘柄コード'] || '名称未設定';
    const entry = byName.get(name) ?? { changeYen: 0, currentYen: 0, rateKnown: true };
    entry.changeYen += changeYen;
    if (currentYen == null) {
      entry.rateKnown = false;
    } else {
      entry.currentYen += currentYen;
    }
    byName.set(name, entry);
  });

  const contributors = Array.from(byName, ([name, entry]) => ({
    name,
    changeYen: entry.changeYen,
    changeRatePct: entry.rateKnown
      ? dashboardDiffRatePct_(entry.changeYen, entry.currentYen - entry.changeYen)
      : null,
  }))
    .sort((a, b) => Math.abs(b.changeYen) - Math.abs(a.changeYen))
    .slice(0, DASHBOARD_ASSET_DAILY_CONTRIBUTOR_LIMIT);

  return {
    hasData: rowsWithData > 0,
    totalDailyChangeYen,
    totalChangeRatePct:
      rowsWithData > 0 && totalRateKnown
        ? dashboardDiffRatePct_(totalDailyChangeYen, totalCurrentYen - totalDailyChangeYen)
        : null,
    contributors,
    rowsWithData,
    rowsTotal: rows.length,
  };
}

// The current risk-asset total shown next to the daily move:
// stocks + funds + pensions, valued at 評価額 (or 現在価値),
// as the front end's riskAssetSummary computes it.
const dashboardRiskAssetsTotalYen_ = (holdings) => {
  const safe = holdings ?? {};
  const rows = [
    ...(Array.isArray(safe.stocks) ? safe.stocks : []),
    ...(Array.isArray(safe.funds) ? safe.funds : []),
    ...(Array.isArray(safe.pensions) ? safe.pensions : []),
  ];
  return rows.reduce(
    (sum, row) => sum + (dashboardToNumber_(row?.['評価額']) || dashboardToNumber_(row?.['現在価値'])),
    0,
  );
};

// --- Recent expenses (port of the front end's
// domain/home/recentExpenses): the 3 days ending at the
// newest cash-flow date, grouped by day. Transfers, income
// and double-counted rows (card settlements, cash
// withdrawals, e-money charges) are excluded; special
// expenses are included. ---

const DASHBOARD_RECENT_EXPENSE_DAYS = 3;

const dashboardIsRecentSpending_ = (item) => {
  if (!item || item.isTransfer || Number(item.amount) >= 0) return false;
  return dashboardGetExpenseType_(item) !== 'exclude' || dashboardIsSpecialExpense_(item);
};

const dashboardShiftDateKey_ = (dateKey, deltaDays) =>
  dashboardUtcDateKey_(
    new Date(Date.parse(dateKey + 'T00:00:00Z') + deltaDays * DASHBOARD_RSS_DAY_MS),
  );

export function dashboardBuildRecentExpenses_(cashFlow) {
  const rows = Array.isArray(cashFlow) ? cashFlow : [];

  let latestDate = '';
  rows.forEach((item) => {
    if (item?.date && item.date > latestDate) latestDate = item.date;
  });
  if (!latestDate) {
    return { hasData: false, latestDate: '', fromDate: '', groups: [], totalYen: 0 };
  }

  const fromDate = dashboardShiftDateKey_(latestDate, -(DASHBOARD_RECENT_EXPENSE_DAYS - 1));
  const byDate = new Map();
  rows.filter(dashboardIsRecentSpending_).forEach((item) => {
    if (!item.date || item.date < fromDate || item.date > latestDate) return;
    const entries = byDate.get(item.date) ?? [];
    entries.push({
      date: item.date,
      name: item.name,
      category: item.category,
      amountYen: Math.abs(Number(item.amount)),
    });
    byDate.set(item.date, entries);
  });

  const groups = Array.from(byDate, ([date, items]) => {
    const sorted = [...items].sort((a, b) => b.amountYen - a.amountYen);
    return {
      date,
      items: sorted,
      totalYen: sorted.reduce((sum, entry) => sum + entry.amountYen, 0),
    };
  }).sort((a, b) => b.date.localeCompare(a.date));

  return {
    hasData: groups.length > 0,
    latestDate,
    fromDate,
    groups,
    totalYen: groups.reduce((sum, group) => sum + group.totalYen, 0),
  };
}

// --- Headline (port of the front end's domain/home/headline):
// net assets versus the previous snapshot month, plus the
// pace read from the full-FIRE projection delta. ---

export function dashboardBuildHeadline_({ snapshots, currentNetAssetsYen = 0, projectionDeltaMonths = null } = {}) {
  const rows = (Array.isArray(snapshots) ? [...snapshots] : []).sort((a, b) =>
    String(a?.month ?? '').localeCompare(String(b?.month ?? '')),
  );
  const latest = rows[rows.length - 1];
  const previous = rows[rows.length - 2];

  if (!previous || !latest) {
    return {
      hasComparison: false,
      month: latest?.month ?? '',
      previousMonth: '',
      netAssetsYen: currentNetAssetsYen || latest?.netAssetsYen || 0,
      diffYen: null,
      diffRatePct: null,
      pace: null,
      projectionDeltaMonths: null,
    };
  }

  const pace =
    projectionDeltaMonths == null
      ? null
      : projectionDeltaMonths > 0
        ? 'improving'
        : projectionDeltaMonths < 0
          ? 'worsening'
          : 'steady';

  const diffYen = latest.netAssetsYen - previous.netAssetsYen;
  return {
    hasComparison: true,
    month: latest.month,
    previousMonth: previous.month,
    netAssetsYen: latest.netAssetsYen,
    diffYen,
    diffRatePct: dashboardDiffRatePct_(diffYen, previous.netAssetsYen),
    pace,
    projectionDeltaMonths,
  };
}

// --- FIRE engine (ports of the front end's domain/fire,
// domain/family and domain/progress). The home screen's FIRE
// summary runs the same simulation with the same default
// assumptions as the FIRE screens; the ports below keep the
// arithmetic identical, including the pension model. ---


const dashboardCalculateAge_ = (birthDateStr, baseDate = new Date()) => {
  const [birthYear, birthMonth, birthDay] = String(birthDateStr).split('-').map(Number);
  let age = baseDate.getFullYear() - birthYear;
  const m = baseDate.getMonth() + 1 - birthMonth;
  if (m < 0 || (m === 0 && baseDate.getDate() < birthDay)) {
    age--;
  }
  return age;
};

// Pension model (port of domain/fire/pension).
const DASHBOARD_PENSION_USER_START_AGE = 60;
const DASHBOARD_PENSION_SPOUSE_USER_AGE_START = 62;
const DASHBOARD_PENSION_BASIC_FULL = 780000;
const DASHBOARD_PENSION_BASIC_REDUCTION = 0.9;
const DASHBOARD_PENSION_EARLY_REDUCTION = 0.76;
const DASHBOARD_PENSION_DATA_AGE = 44;
const DASHBOARD_PENSION_USER_KOSEN_ACCRUED_AT_44 = 892252;
const DASHBOARD_PENSION_USER_KOSEN_FUTURE_FACTOR = 42000;

const dashboardCalculateMonthlyPension_ = (age, fireAge) => {
  let totalAnnual = 0;

  if (age >= DASHBOARD_PENSION_USER_START_AGE) {
    const basicPart =
      DASHBOARD_PENSION_BASIC_FULL * DASHBOARD_PENSION_BASIC_REDUCTION * DASHBOARD_PENSION_EARLY_REDUCTION;
    const participationEndAge = Math.min(60, fireAge);
    const futureYears = Math.max(0, participationEndAge - DASHBOARD_PENSION_DATA_AGE);
    const employeesPartAt65 =
      DASHBOARD_PENSION_USER_KOSEN_ACCRUED_AT_44 + futureYears * DASHBOARD_PENSION_USER_KOSEN_FUTURE_FACTOR;

    totalAnnual += basicPart + employeesPartAt65 * DASHBOARD_PENSION_EARLY_REDUCTION;
  }

  if (age >= DASHBOARD_PENSION_SPOUSE_USER_AGE_START) {
    totalAnnual += DASHBOARD_PENSION_BASIC_FULL;
  }

  return Math.round(totalAnnual / 12);
};

// Asset ownership detection (port of domain/family/engine):
// rows carrying the wife's or daughter's account suffix belong
// to them; everything else is the owner's.
const DASHBOARD_ASSET_FIELD_CANDIDATES = ['残高', '評価額', '現在価値', '現在の価値', 'amount_yen', '金額'];

const dashboardDetectAssetOwnerId_ = (row) => {
  if (!row || typeof row !== 'object') {
    return 'me';
  }
  const merged = Object.values(row)
    .filter((value) => typeof value === 'string')
    .join(' ')
    .toLowerCase();
  const ownerRules = getFamilyConfig_().ownerRules;
  const matched = (Array.isArray(ownerRules) ? ownerRules : []).find((rule) => merged.includes(rule.suffix));
  return matched ? matched.id : 'me';
};

const dashboardAssetAmountYen_ = (row) => {
  if (!row || typeof row !== 'object') {
    return 0;
  }
  for (const key of DASHBOARD_ASSET_FIELD_CANDIDATES) {
    if (key in row) {
      return dashboardToNumber_(row[key]);
    }
  }
  return 0;
};

// Port of calculateFirePortfolio: totals over the owner's and
// wife's holdings only.
const dashboardCalculateFirePortfolio_ = (portfolio, includedOwnerIds = ['me', 'wife']) => {
  if (!portfolio?.holdings) {
    return { totalAssetsYen: 0, riskAssetsYen: 0, cashAssetsYen: 0, liabilitiesYen: 0, netWorthYen: 0 };
  }

  const riskCategories = [
    '株式（現物）',
    '株式（信用）',
    '投資信託',
    '年金',
    '先物・オプション',
    '外貨預金',
    '債券',
  ];

  const allAssetKeys = ['cashLike', 'stocks', 'funds', 'pensions', 'points'];
  const riskAssetKeys = new Set(['stocks', 'funds', 'pensions']);

  let totalAssetsYen = 0;
  let riskAssetsYen = 0;

  allAssetKeys.forEach((key) => {
    const rows = Array.isArray(portfolio.holdings?.[key]) ? portfolio.holdings[key] : [];
    rows.forEach((row) => {
      const ownerId = dashboardDetectAssetOwnerId_(row);
      if (!includedOwnerIds.includes(ownerId)) return;

      const amount = dashboardAssetAmountYen_(row);
      totalAssetsYen += amount;

      const category = row.category || '';
      if (riskAssetKeys.has(key) || riskCategories.includes(category)) {
        riskAssetsYen += amount;
      }
    });
  });

  const liabilitiesRows = Array.isArray(portfolio.holdings?.liabilitiesDetail)
    ? portfolio.holdings.liabilitiesDetail
    : [];
  const liabilitiesYen = liabilitiesRows.reduce((sum, row) => {
    const ownerId = dashboardDetectAssetOwnerId_(row);
    if (!includedOwnerIds.includes(ownerId)) return sum;
    return sum + dashboardAssetAmountYen_(row);
  }, 0);

  const cashAssetsYen = Math.max(0, totalAssetsYen - riskAssetsYen);
  const netWorthYen = totalAssetsYen - liabilitiesYen;

  return { totalAssetsYen, riskAssetsYen, cashAssetsYen, liabilitiesYen, netWorthYen };
};

// --- Past-12-month estimates (ports of the engine's
// estimate* functions): the lookback window is the 12 months
// before the current month, always divided by 12. ---

const DASHBOARD_TWELVE_MONTH_LOOKBACK_COUNT = 12;

const dashboardGetPastMonths_ = (now, count) => {
  const months = [];
  for (let i = 1; i <= count; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  return months;
};

const dashboardProcessLookbackCashFlow_ = (cashFlow, callback) => {
  const now = new Date();
  const targetMonths = dashboardGetPastMonths_(now, DASHBOARD_TWELVE_MONTH_LOOKBACK_COUNT);
  const monthSet = new Set(targetMonths);

  (Array.isArray(cashFlow) ? cashFlow : []).forEach((item) => {
    if (item.isTransfer) return;
    const month = item.date?.substring(0, 7) || '';
    if (!monthSet.has(month)) return;
    callback(item);
  });
};

const dashboardEstimateMonthlyExpenses_ = (cashFlow) => {
  const divisor = DASHBOARD_TWELVE_MONTH_LOOKBACK_COUNT;
  const breakdownMap = {};
  let totalNormalExpense = 0;
  let totalSpecialExpense = 0;
  let totalFixedExpense = 0;
  let totalVariableExpense = 0;

  dashboardProcessLookbackCashFlow_(cashFlow, (item) => {
    if (item.amount >= 0) return;

    const absAmount = Math.abs(item.amount);
    const category = item.category || '未分類';
    const type = dashboardGetExpenseType_(item);

    if (type === 'exclude') {
      if (category.startsWith('特別な支出')) {
        totalSpecialExpense += absAmount;
      }
      return;
    }

    if (type === 'fixed') {
      totalFixedExpense += absAmount;
    } else {
      totalVariableExpense += absAmount;
    }

    totalNormalExpense += absAmount;
    const largeCat = category.split('/')[0];
    breakdownMap[largeCat] = (breakdownMap[largeCat] || 0) + absAmount;
  });

  const breakdown = Object.entries(breakdownMap)
    .map(([name, total]) => ({
      name,
      amount: Math.round(total / divisor),
    }))
    .sort((a, b) => b.amount - a.amount);

  return {
    total: Math.round(totalNormalExpense / divisor),
    breakdown,
    averageSpecial: Math.round(totalSpecialExpense / divisor),
    averageFixed: Math.round(totalFixedExpense / divisor),
    averageVariable: Math.round(totalVariableExpense / divisor),
    monthCount: divisor,
  };
};

const dashboardEstimateIncomeSplit_ = (cashFlow) => {
  const divisor = DASHBOARD_TWELVE_MONTH_LOOKBACK_COUNT;
  let totalRegularIncome = 0;
  const regularBreakdownMap = {};
  const monthlyTotals = {};

  dashboardProcessLookbackCashFlow_(cashFlow, (item) => {
    if (item.amount <= 0) return;

    const category = item.category || '未分類';
    if (!category.startsWith('収入/')) return;

    const month = item.date?.substring(0, 7) || 'unknown';
    if (!monthlyTotals[month]) {
      monthlyTotals[month] = { totalIncome: 0, bonusSum: 0 };
    }
    monthlyTotals[month].totalIncome += item.amount;

    if (category === '収入/給与') {
      totalRegularIncome += item.amount;
      regularBreakdownMap[category] = (regularBreakdownMap[category] || 0) + item.amount;
    } else if (category === '収入/一時所得') {
      monthlyTotals[month].bonusSum += item.amount;
    }
  });

  let peakMonth = null;
  let maxTotalIncome = -1;
  Object.entries(monthlyTotals).forEach(([month, data]) => {
    if (data.totalIncome > maxTotalIncome) {
      maxTotalIncome = data.totalIncome;
      peakMonth = month;
    }
  });

  const bonusAnnual = peakMonth ? monthlyTotals[peakMonth].bonusSum * 2 : 0;
  const regularMonthly = Math.round(totalRegularIncome / divisor);

  const regularBreakdown = Object.entries(regularBreakdownMap).map(([name, total]) => ({
    name,
    amount: Math.round(total / divisor),
  }));
  regularBreakdown.sort((a, b) => b.amount - a.amount);

  const bonusBreakdown =
    peakMonth && monthlyTotals[peakMonth].bonusSum > 0
      ? [
          {
            name: `収入/一時所得 (${peakMonth}ピーク x2)`,
            amount: bonusAnnual,
          },
        ]
      : [];

  return {
    regularMonthly,
    bonusAnnual,
    monthlyTotal: regularMonthly + bonusAnnual / 12,
    regularBreakdown,
    bonusBreakdown,
    monthCount: divisor,
  };
};

const dashboardGetPast12MonthSummary_ = (cashFlow) => {
  const expenses = dashboardEstimateMonthlyExpenses_(cashFlow);
  const income = dashboardEstimateIncomeSplit_(cashFlow);

  return {
    monthlyLivingExpenses: {
      average: expenses.total,
      breakdown: expenses.breakdown,
      averageSpecial: expenses.averageSpecial,
    },
    monthlyRegularIncome: {
      average: income.regularMonthly,
      breakdown: income.regularBreakdown,
    },
    annualBonus: {
      average: income.bonusAnnual,
      breakdown: income.bonusBreakdown,
    },
    avgFixedMonthly: expenses.averageFixed,
    avgVariableMonthly: expenses.averageVariable,
    monthCount: expenses.monthCount,
  };
};

const dashboardEstimateMortgageMonthlyPayment_ = (cashFlow) => {
  const divisor = DASHBOARD_TWELVE_MONTH_LOOKBACK_COUNT;
  let totalMortgage = 0;

  dashboardProcessLookbackCashFlow_(cashFlow, (item) => {
    if (item.amount >= 0) return;
    if ((item.category || '').startsWith('住宅/ローン返済')) {
      totalMortgage += Math.abs(item.amount);
    }
  });

  return Math.round(totalMortgage / divisor);
};

// The default simulation assumptions, assembled exactly as
// the front end's useFireBaseParams does from the simulator
// store's defaults (auto values throughout).
const dashboardBuildFireBaseParams_ = (portfolio) => {
  const summary = dashboardGetPast12MonthSummary_(portfolio.cashFlow);
  const monthlyIncome = summary.monthlyRegularIncome.average + summary.annualBonus.average / 12;
  const autoPostFireFirstYearExtraExpense = Math.round(((monthlyIncome * 12) * 0.15) / 10000) * 10000;
  return {
    annualReturnRate: 5 / 100,
    monthlyExpense: summary.monthlyLivingExpenses.average,
    monthlyIncome,
    currentAge: dashboardCalculateAge_(dashboardUserBirthDate_()),
    includeInflation: true,
    inflationRate: 2 / 100,
    includeTax: true,
    taxRate: 20.315 / 100,
    withdrawalRate: 4 / 100,
    mortgageMonthlyPayment: dashboardEstimateMortgageMonthlyPayment_(portfolio.cashFlow),
    mortgagePayoffDate: dashboardFamilyMilestoneMonthKey_('mortgage-payoff'),
    postFireExtraExpense: 60000,
    postFireFirstYearExtraExpense: autoPostFireFirstYearExtraExpense,
    retirementLumpSumAtFire: 5000000,
    includePension: true,
    monthlyInvestment: dashboardMonthlyInvestmentHouseholdYen_(),
    expenseBreakdown: summary.monthlyLivingExpenses.breakdown,
  };
};

// --- Simulation core (port of the engine's
// normalizeFireParams / _runCoreSimulation and helpers) ---

const dashboardCalculateLifestyleReduction_ = (breakdown) => {
  if (!breakdown || !Array.isArray(breakdown) || breakdown.length === 0) {
    return 1.0;
  }

  const reductionRules = {
    '食費': 2 / 3,
    '教養・教育': 0,
    '通信費': 2 / 3,
    '衣服・美容': 2 / 3,
    '日用品': 2 / 3,
  };

  let originalTotal = 0;
  let reducedTotal = 0;

  breakdown.forEach((item) => {
    originalTotal += item.amount;
    const multiplier = reductionRules[item.name] ?? 1.0;
    reducedTotal += item.amount * multiplier;
  });

  if (originalTotal === 0) return 1.0;
  return reducedTotal / originalTotal;
};

const dashboardNormalizeFireParams_ = (params) => {
  if (!params) return dashboardNormalizeFireParams_({});
  const monthlyExpense = params.monthlyExpense ?? (params.monthlyExpenses ? params.monthlyExpenses / 12 : 0);
  return {
    initialAssets: Number(params.initialAssets ?? 0),
    riskAssets: Number(params.riskAssets ?? 0),
    annualReturnRate: Number(params.annualReturnRate ?? 0),
    monthlyExpense: Number(monthlyExpense),
    monthlyIncome: Number(params.monthlyIncome ?? 0),
    currentAge: Number(params.currentAge || 40),
    includeInflation: Boolean(params.includeInflation),
    inflationRate: Number(params.inflationRate ?? 0.02),
    includeTax: Boolean(params.includeTax),
    taxRate: Number(params.taxRate ?? 0.20315),
    withdrawalRate: Number(params.withdrawalRate ?? 0.04),
    mortgageMonthlyPayment: Number(params.mortgageMonthlyPayment ?? 0),
    mortgagePayoffDate: params.mortgagePayoffDate || null,
    postFireExtraExpense: Number(params.postFireExtraExpense ?? 0),
    postFireFirstYearExtraExpense: Number(params.postFireFirstYearExtraExpense ?? 0),
    retirementLumpSumAtFire: Number(params.retirementLumpSumAtFire ?? 5000000),
    includePension: Boolean(params.includePension),
    monthlyInvestment: Number(params.monthlyInvestment ?? 0),
    maxMonths: Number(params.maxMonths ?? 1200),
    expenseBreakdown: params.expenseBreakdown || null,
  };
};

const dashboardCalculateRequiredAssets_ = ({
  monthlyExpense,
  monthlyReturn,
  monthlyInflation,
  remainingMonths,
  taxRate,
  includeTax,
  currentAgeInSimulation,
  includePension = true,
  withdrawalRate = 0.04,
}) => {
  if (remainingMonths <= 0) return 0;

  const r = monthlyReturn;
  const g = monthlyInflation;
  const w = withdrawalRate / 12;
  const t = includeTax ? taxRate : 0;

  let A = 0;
  for (let i = remainingMonths - 1; i >= 0; i--) {
    const age = currentAgeInSimulation + i / 12;
    const P = includePension ? dashboardCalculateMonthlyPension_(age, currentAgeInSimulation) : 0;
    const E = monthlyExpense * Math.pow(1 + g, i);

    const W_expense = Math.max(0, E - P);

    const A_case1 = A / (1 + r) + W_expense / (1 - t);

    const A_case2 = (A / (1 + r) - P / (1 - t)) / (1 - w / (1 - t));

    A = Math.max(A_case1, A_case2);
  }

  return Math.max(0, A);
};

const dashboardCalculateCurrentMonthlyExpense_ = ({
  baseMonthlyExpense,
  monthlyInflationRate,
  monthIndex,
  simulationStartDate,
  mortgageMonthlyPayment,
  mortgagePayoffDate,
  lifestyleReductionFactor = 1.0,
}) => {
  const mortgage = mortgageMonthlyPayment || 0;
  const nonMortgageExpense = Math.max(0, baseMonthlyExpense - mortgage);

  const currentDate = new Date(simulationStartDate);
  currentDate.setMonth(currentDate.getMonth() + monthIndex);
  const currentMonthKey = formatMonthKey_(currentDate);

  const isIndependent = currentMonthKey >= dashboardFamilyMilestoneMonthKey_('daughter-independence');
  const effectiveReduction = isIndependent ? lifestyleReductionFactor : 1.0;

  const inflatedNonMortgage = nonMortgageExpense * effectiveReduction * Math.pow(1 + monthlyInflationRate, monthIndex);

  if (!mortgage || !mortgagePayoffDate) {
    return inflatedNonMortgage + mortgage;
  }

  if (currentMonthKey > mortgagePayoffDate) {
    return inflatedNonMortgage;
  }

  return inflatedNonMortgage + mortgage;
};

const dashboardRunCoreSimulation_ = (params, { recordMonthly = false, fireMonth = -1, returnsArray = null } = {}) => {
  const {
    initialAssets,
    riskAssets,
    annualReturnRate,
    monthlyExpense,
    monthlyIncome,
    currentAge,
    maxMonths,
    includeInflation,
    inflationRate,
    includeTax,
    taxRate,
    withdrawalRate,
    mortgageMonthlyPayment,
    mortgagePayoffDate,
    postFireExtraExpense,
    postFireFirstYearExtraExpense,
    retirementLumpSumAtFire,
    includePension,
    monthlyInvestment,
  } = params;

  const monthlyExp = monthlyExpense;
  const monthlyReturnMean = Math.pow(1 + annualReturnRate, 1 / 12) - 1;
  const monthlyInflationRate = Math.pow(1 + (includeInflation ? inflationRate : 0), 1 / 12) - 1;
  const totalMonthsUntil100 = (100 - currentAge) * 12;
  const simulationStartDate = new Date();

  let currentRisk = riskAssets;
  let currentCostBasis = riskAssets;
  let currentCash = initialAssets - riskAssets;
  let fireReachedMonth = fireMonth;
  const monthlyData = recordMonthly ? [] : null;

  const simulationLimit = totalMonthsUntil100;
  const lifestyleReductionFactor = dashboardCalculateLifestyleReduction_(params.expenseBreakdown);

  for (let m = 0; m <= simulationLimit; m++) {
    const ageAtMonthM = currentAge + m / 12;
    const remainingMonths = Math.max(0, totalMonthsUntil100 - m);

    if (m === fireReachedMonth) {
      currentCash += retirementLumpSumAtFire;
    }

    const curMonthlyExp = dashboardCalculateCurrentMonthlyExpense_({
      baseMonthlyExpense: monthlyExp,
      monthlyInflationRate,
      monthIndex: m,
      simulationStartDate,
      mortgageMonthlyPayment,
      mortgagePayoffDate,
      lifestyleReductionFactor,
    });
    const extraWithInf = postFireExtraExpense * Math.pow(1 + monthlyInflationRate, m);

    let firstYearSpikeWithInf = 0;
    if (fireReachedMonth !== -1 && m >= fireReachedMonth && m < fireReachedMonth + 12) {
      firstYearSpikeWithInf = (postFireFirstYearExtraExpense / 12) * Math.pow(1 + monthlyInflationRate, m);
    }

    const assets = Math.max(0, currentCash + currentRisk);

    const isFire = fireReachedMonth !== -1 && m >= fireReachedMonth;
    const fireAgeAtMonthM = fireReachedMonth === -1 ? currentAge + 100 : currentAge + fireReachedMonth / 12;
    const curPension = includePension ? dashboardCalculateMonthlyPension_(ageAtMonthM, fireAgeAtMonthM) : 0;

    const monthlyIncomeVal = isFire ? 0 : monthlyIncome;
    const monthlyExpensesVal = curMonthlyExp + (isFire ? extraWithInf : 0) + firstYearSpikeWithInf;
    const incomeAvailable = monthlyIncomeVal + curPension;

    if (recordMonthly && m <= maxMonths) {
      const reqAssets = dashboardCalculateRequiredAssets_({
        monthlyExpense: curMonthlyExp + extraWithInf + (m >= fireReachedMonth && m < fireReachedMonth + 12 ? (postFireFirstYearExtraExpense / 12) * Math.pow(1 + monthlyInflationRate, m) : 0),
        monthlyReturn: monthlyReturnMean,
        monthlyInflation: monthlyInflationRate,
        remainingMonths,
        taxRate,
        includeTax,
        currentAgeInSimulation: ageAtMonthM,
        includePension,
        withdrawalRate,
      });

      monthlyData.push({
        month: m,
        age: ageAtMonthM,
        assets,
        riskAssets: currentRisk,
        cashAssets: currentCash,
        requiredAssets: reqAssets,
        isFire,
        income: monthlyIncomeVal,
        pension: curPension,
        expenses: monthlyExpensesVal,
        investmentGain: 0,
        withdrawal: 0,
      });
    }

    if (m === totalMonthsUntil100) break;

    let monthlyWithdrawal = 0;
    let monthlyInvest = 0;
    let investmentGain = 0;
    const returnRate = returnsArray[m];

    if (!isFire) {
      const netFlow = incomeAvailable - monthlyExpensesVal;
      const cashAfterFlow = currentCash + netFlow;

      if (cashAfterFlow < 0) {
        const needed = Math.abs(cashAfterFlow);

        const gainRatio = currentRisk > 0 ? Math.max(0, (currentRisk - currentCostBasis) / currentRisk) : 0;
        const maxNetFromRisk = Math.max(0, currentRisk * (1 - (includeTax ? gainRatio * taxRate : 0)));
        const actualNetFromRisk = Math.min(needed, maxNetFromRisk);
        const grossFromRisk = actualNetFromRisk / (1 - (includeTax ? gainRatio * taxRate : 0));

        const costBasisWithdrawn = grossFromRisk * (1 - gainRatio);
        currentCostBasis -= costBasisWithdrawn;
        currentRisk -= grossFromRisk;
        currentRisk = Math.max(0, currentRisk);
        currentCostBasis = Math.max(0, currentCostBasis);

        currentCash = cashAfterFlow + actualNetFromRisk;
        monthlyWithdrawal = actualNetFromRisk > 0 ? grossFromRisk : 0;
      } else {
        monthlyInvest = Math.min(monthlyInvestment, cashAfterFlow);
        currentCash = cashAfterFlow - monthlyInvest;
        currentRisk += monthlyInvest;
        currentCostBasis += monthlyInvest;
        monthlyWithdrawal = 0;
      }
    } else {
      const targetWithdrawalFromAssets = (assets * withdrawalRate) / 12;
      const expenseShortfall = Math.max(0, monthlyExpensesVal - incomeAvailable);
      const netToTakeFromAssets = Math.max(expenseShortfall, targetWithdrawalFromAssets);

      const takenFromCash = Math.min(currentCash, netToTakeFromAssets);
      const remainingShortfall = netToTakeFromAssets - takenFromCash;

      const gainRatio = currentRisk > 0 ? Math.max(0, (currentRisk - currentCostBasis) / currentRisk) : 0;
      const maxNetFromRisk = Math.max(0, currentRisk * (1 - (includeTax ? gainRatio * taxRate : 0)));
      const actualNetFromRisk = Math.min(remainingShortfall, maxNetFromRisk);
      const grossFromRisk = actualNetFromRisk / (1 - (includeTax ? gainRatio * taxRate : 0));

      const costBasisWithdrawn = grossFromRisk * (1 - gainRatio);
      currentCostBasis -= costBasisWithdrawn;
      currentRisk -= grossFromRisk;
      currentRisk = Math.max(0, currentRisk);
      currentCostBasis = Math.max(0, currentCostBasis);

      currentCash += incomeAvailable + actualNetFromRisk - monthlyExpensesVal;

      monthlyWithdrawal = takenFromCash + grossFromRisk;
    }

    investmentGain = currentRisk * returnRate;
    currentRisk += investmentGain;

    if (recordMonthly && m <= maxMonths) {
      const last = monthlyData[monthlyData.length - 1];
      if (last) {
        last.investmentGain = investmentGain;
        last.withdrawal = monthlyWithdrawal;
      }
    }
  }

  const survived = currentCash + currentRisk >= 0;
  return { fireReachedMonth, monthlyData, survived, finalAssets: currentCash + currentRisk };
};

const dashboardFindSurvivalMonth_ = (params, returnsArray = null) => {
  const { currentAge, maxMonths } = params;
  const totalMonthsLimit = Math.min(maxMonths, (100 - currentAge) * 12);

  let result = -1;

  for (let m = 0; m <= totalMonthsLimit; m += 12) {
    const res = dashboardRunCoreSimulation_(params, { fireMonth: m, returnsArray });
    if (res.survived) {
      result = m;
      break;
    }
  }

  if (result !== -1) {
    let monthlyLow = Math.max(0, result - 11);
    let monthlyHigh = result;
    while (monthlyLow <= monthlyHigh) {
      const mid = Math.floor((monthlyLow + monthlyHigh) / 2);
      const res = dashboardRunCoreSimulation_(params, { fireMonth: mid, returnsArray });
      if (res.survived) {
        result = mid;
        monthlyHigh = mid - 1;
      } else {
        monthlyLow = mid + 1;
      }
    }
  }

  return result;
};

const dashboardPerformFireSimulation_ = (inputParams, options = {}) => {
  const params = dashboardNormalizeFireParams_(inputParams);
  const { forceFireMonth = null, returnsArray = null, recordMonthly = false } = options;

  let targetReturns = returnsArray;
  if (!targetReturns) {
    const { currentAge, annualReturnRate } = params;
    const totalMonthsUntil100 = (100 - currentAge) * 12;
    const monthlyReturnMean = Math.pow(1 + annualReturnRate, 1 / 12) - 1;

    targetReturns = [];
    for (let m = 0; m <= totalMonthsUntil100; m++) {
      targetReturns.push(monthlyReturnMean);
    }
  }

  let fireMonth = forceFireMonth;
  if (fireMonth === null) {
    fireMonth = dashboardFindSurvivalMonth_(params, targetReturns);
  }

  return dashboardRunCoreSimulation_(params, {
    recordMonthly,
    fireMonth,
    returnsArray: targetReturns,
  });
};

const dashboardGenerateGrowthTable_ = (params) => {
  const { monthlyData, fireReachedMonth } = dashboardPerformFireSimulation_(params, { recordMonthly: true });
  return {
    table: monthlyData.map((d) => ({
      month: d.month,
      age: d.age,
      assets: d.assets,
      requiredAssets: d.requiredAssets,
      isFire: d.isFire,
    })),
    fireReachedMonth,
  };
};

// --- FIRE progress (port of domain/progress) ---

const dashboardSummarizeRun_ = (params, currentAssetsYen) => {
  const { table, fireReachedMonth } = dashboardGenerateGrowthTable_(params);
  const reached = fireReachedMonth >= 0 && fireReachedMonth < 1200;
  if (!reached) {
    return {
      reached: false,
      alreadyReached: false,
      monthsToReach: null,
      requiredAssetsYen: null,
      progressRate: null,
      gapYen: null,
    };
  }
  if (fireReachedMonth === 0) {
    return {
      reached: true,
      alreadyReached: true,
      monthsToReach: 0,
      requiredAssetsYen: currentAssetsYen,
      progressRate: 1,
      gapYen: 0,
    };
  }
  const firePoint = table.find((row) => row.month === fireReachedMonth);
  const requiredAssetsYen = Math.round(firePoint?.assets ?? 0);
  return {
    reached: true,
    alreadyReached: false,
    monthsToReach: fireReachedMonth,
    requiredAssetsYen,
    progressRate: requiredAssetsYen > 0 ? currentAssetsYen / requiredAssetsYen : null,
    gapYen: requiredAssetsYen - currentAssetsYen,
  };
};

export function dashboardBuildFireProgress_({
  portfolio,
  baseParams,
  universityFundYen = dashboardUniversityFundYen_(),
  sideFireAnnualIncomeYen = dashboardSideFireAnnualIncomeYen_(),
}) {
  const totalAssetsYen = Number(portfolio?.totals?.assetsYen ?? 0);
  const fireTargetAssetsYen = Math.max(0, totalAssetsYen - universityFundYen);
  const firePortfolio = dashboardCalculateFirePortfolio_(portfolio);
  const riskAssetsYen = Math.min(firePortfolio.riskAssetsYen, fireTargetAssetsYen);

  const sharedParams = {
    ...baseParams,
    riskAssets: riskAssetsYen,
  };

  const sideFireMonthlyIncomeYen = Math.round(sideFireAnnualIncomeYen / 12);
  const side = dashboardSummarizeRun_(
    {
      ...sharedParams,
      initialAssets: fireTargetAssetsYen,
      postFireExtraExpense:
        Number(baseParams?.postFireExtraExpense ?? 0) - sideFireMonthlyIncomeYen,
    },
    fireTargetAssetsYen,
  );

  const full = dashboardSummarizeRun_(
    {
      ...baseParams,
      initialAssets: firePortfolio.totalAssetsYen,
      riskAssets: firePortfolio.riskAssetsYen,
    },
    firePortfolio.totalAssetsYen,
  );

  return {
    totalAssetsYen,
    fullAssetsYen: firePortfolio.totalAssetsYen,
    universityFundYen,
    fireTargetAssetsYen,
    sideFireAnnualIncomeYen,
    side,
    full,
  };
}

// --- Asset goals (port of buildAssetGoals /
// projectAssetGoals / projectLiabilitiesYen in
// domain/progress): progress toward ¥100M in total assets
// and in net assets. The projection reuses the FIRE engine's
// accumulation phase (retirement forced to age 100, i.e. the
// user keeps working) under the same assumptions as the
// front end, and finds the first month each balance crosses
// the goal. Liabilities are approximated: the mortgage
// portion (monthly payment × months until payoff, capped at
// the current balance) declines by the payment each month
// (principal-only approximation; interest is not separated),
// and other liabilities stay constant.

const DASHBOARD_ASSET_GOAL_YEN = 100000000;

export function dashboardProjectLiabilitiesYen_({
  currentLiabilitiesYen,
  mortgageMonthlyPayment,
  mortgagePayoffDate,
  startMonthKey,
  monthOffset,
}) {
  const total = Math.max(0, Number(currentLiabilitiesYen ?? 0));
  const payment = Math.max(0, Number(mortgageMonthlyPayment ?? 0));
  if (
    !payment ||
    !mortgagePayoffDate ||
    !dashboardParseMonthKey_(mortgagePayoffDate) ||
    !dashboardParseMonthKey_(startMonthKey)
  ) {
    return total;
  }
  const remainingMonths = Math.max(
    0,
    dashboardMonthKeyToIndex_(mortgagePayoffDate) - dashboardMonthKeyToIndex_(startMonthKey) + 1,
  );
  const mortgageBalance = Math.min(total, payment * remainingMonths);
  const otherLiabilities = total - mortgageBalance;
  return otherLiabilities + Math.max(0, mortgageBalance - payment * monthOffset);
}

const dashboardProjectAssetGoals_ = ({
  totalAssetsYen,
  liabilitiesYen,
  riskAssetsYen,
  params,
  startMonthKey,
}) => {
  const goalYen = DASHBOARD_ASSET_GOAL_YEN;
  const totalMonths = (100 - Number(params.currentAge || 40)) * 12;
  const { monthlyData } = dashboardPerformFireSimulation_(
    { ...params, initialAssets: totalAssetsYen, riskAssets: riskAssetsYen },
    { forceFireMonth: totalMonths, recordMonthly: true },
  );
  const series = monthlyData.map((row) => {
    const liabilities = dashboardProjectLiabilitiesYen_({
      currentLiabilitiesYen: liabilitiesYen,
      mortgageMonthlyPayment: params.mortgageMonthlyPayment,
      mortgagePayoffDate: params.mortgagePayoffDate,
      startMonthKey,
      monthOffset: row.month,
    });
    return {
      monthOffset: row.month,
      monthKey: dashboardAddMonthsToMonthKey_(startMonthKey, row.month),
      totalAssetsYen: Math.round(row.assets),
      liabilitiesYen: Math.round(liabilities),
      netAssetsYen: Math.round(row.assets - liabilities),
    };
  });

  const summarize = (currentYen, pick) => {
    const reachedIndex = series.findIndex((row) => pick(row) >= goalYen);
    if (currentYen >= goalYen) {
      return {
        reached: true,
        alreadyReached: true,
        monthsToReach: 0,
        projectedMonth: startMonthKey,
        progressRate: currentYen / goalYen,
      };
    }
    if (reachedIndex < 0) {
      return {
        reached: false,
        alreadyReached: false,
        monthsToReach: null,
        projectedMonth: null,
        progressRate: currentYen / goalYen,
      };
    }
    return {
      reached: true,
      alreadyReached: false,
      monthsToReach: reachedIndex,
      projectedMonth: series[reachedIndex].monthKey,
      progressRate: currentYen / goalYen,
    };
  };

  const netAssetsYen = totalAssetsYen - liabilitiesYen;
  return {
    goalYen,
    totalAssetsYen,
    liabilitiesYen,
    netAssetsYen,
    total: summarize(totalAssetsYen, (row) => row.totalAssetsYen),
    net: summarize(netAssetsYen, (row) => row.netAssetsYen),
    series,
  };
};

export function dashboardBuildAssetGoals_({ portfolio, baseParams, startMonthKey }) {
  const totalAssetsYen = Number(portfolio?.totals?.assetsYen ?? 0);
  const liabilitiesYen = Number(portfolio?.totals?.liabilitiesYen ?? 0);
  const firePortfolio = dashboardCalculateFirePortfolio_(portfolio);
  const riskAssetsYen = Math.min(firePortfolio.riskAssetsYen, totalAssetsYen);
  return dashboardProjectAssetGoals_({
    totalAssetsYen,
    liabilitiesYen,
    riskAssetsYen,
    params: { ...baseParams },
    startMonthKey,
  });
}

// Projection trend across snapshot months (port of
// buildProjectionTrend): each snapshot month is re-run
// through the engine with that month's assets and averages
// under today's assumptions.
const dashboardParseMonthKey_ = (monthKey) => {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey ?? ''));
  if (!match) return null;
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return { year: Number(match[1]), month };
};

const dashboardMonthKeyToIndex_ = (monthKey) => {
  const parsed = dashboardParseMonthKey_(monthKey);
  if (!parsed) return null;
  return parsed.year * 12 + (parsed.month - 1);
};

const dashboardIndexToMonthKey_ = (index) => {
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return `${year}-${String(month).padStart(2, '0')}`;
};

const dashboardAddMonthsToMonthKey_ = (monthKey, months) => {
  const index = dashboardMonthKeyToIndex_(monthKey);
  if (index == null) return null;
  return dashboardIndexToMonthKey_(index + months);
};

const dashboardAgeAtSnapshotMonth_ = (monthKey) => {
  const parsed = dashboardParseMonthKey_(monthKey);
  if (!parsed) return null;
  return dashboardCalculateAge_(dashboardUserBirthDate_(), new Date(parsed.year, parsed.month, 0));
};

const dashboardEstimateReach_ = (params) => {
  const { fireReachedMonth } = dashboardPerformFireSimulation_(params);
  const reached = fireReachedMonth >= 0 && fireReachedMonth < 1200;
  if (!reached) {
    return { reached: false, alreadyReached: false, monthsToReach: null };
  }
  return {
    reached: true,
    alreadyReached: fireReachedMonth === 0,
    monthsToReach: fireReachedMonth,
  };
};

const dashboardBuildRetrospectiveParams_ = ({
  snapshot,
  baseParams,
  initialAssetsYen,
  riskAssetsYen,
  postFireExtraExpenseAdjustmentYen = 0,
}) => ({
  ...baseParams,
  initialAssets: initialAssetsYen,
  riskAssets: riskAssetsYen,
  currentAge: dashboardAgeAtSnapshotMonth_(snapshot.month) ?? baseParams.currentAge,
  monthlyExpense:
    snapshot.livingCost12mAvgYen > 0 ? snapshot.livingCost12mAvgYen : baseParams.monthlyExpense,
  monthlyIncome:
    snapshot.income12mAvgYen > 0 ? snapshot.income12mAvgYen : baseParams.monthlyIncome,
  postFireExtraExpense:
    Number(baseParams?.postFireExtraExpense ?? 0) + postFireExtraExpenseAdjustmentYen,
});

const dashboardProjectAtSnapshot_ = (snapshot, { baseParams, universityFundYen, sideFireAnnualIncomeYen }) => {
  const totalAssetsYen = Math.max(0, Number(snapshot?.totalAssetsYen ?? 0));
  const snapshotRiskAssetsYen = Math.max(0, Number(snapshot?.riskAssetsYen ?? 0));
  const fireTargetAssetsYen = Math.max(0, totalAssetsYen - universityFundYen);

  const toProjection = (reach) => ({
    ...reach,
    projectedMonth: reach.reached
      ? dashboardAddMonthsToMonthKey_(snapshot.month, reach.monthsToReach)
      : null,
  });

  const side = toProjection(
    dashboardEstimateReach_(
      dashboardBuildRetrospectiveParams_({
        snapshot,
        baseParams,
        initialAssetsYen: fireTargetAssetsYen,
        riskAssetsYen: Math.min(snapshotRiskAssetsYen, fireTargetAssetsYen),
        postFireExtraExpenseAdjustmentYen: -Math.round(sideFireAnnualIncomeYen / 12),
      }),
    ),
  );

  const full = toProjection(
    dashboardEstimateReach_(
      dashboardBuildRetrospectiveParams_({
        snapshot,
        baseParams,
        initialAssetsYen: totalAssetsYen,
        riskAssetsYen: Math.min(snapshotRiskAssetsYen, totalAssetsYen),
      }),
    ),
  );

  return { month: snapshot.month, fireTargetAssetsYen, side, full };
};

const dashboardProjectionDeltaMonths_ = (previous, latest) => {
  if (!previous || !latest) return null;
  if (previous.alreadyReached) return null;
  if (!previous.projectedMonth || !latest.projectedMonth) return null;
  return dashboardMonthKeyToIndex_(previous.projectedMonth) - dashboardMonthKeyToIndex_(latest.projectedMonth);
};

export function dashboardBuildProjectionTrend_(
  snapshots,
  {
    baseParams,
    universityFundYen = dashboardUniversityFundYen_(),
    sideFireAnnualIncomeYen = dashboardSideFireAnnualIncomeYen_(),
  } = {},
) {
  const rows = (Array.isArray(snapshots) ? snapshots : [])
    .filter((row) => dashboardParseMonthKey_(row?.month))
    .sort((a, b) => a.month.localeCompare(b.month));
  const points = rows.map((row) =>
    dashboardProjectAtSnapshot_(row, { baseParams, universityFundYen, sideFireAnnualIncomeYen }),
  );
  const hasTrend = points.length >= 2;
  const previous = points[points.length - 2];
  const latest = points[points.length - 1];
  return {
    hasTrend,
    points,
    delta: {
      side: hasTrend ? dashboardProjectionDeltaMonths_(previous?.side, latest?.side) : null,
      full: hasTrend ? dashboardProjectionDeltaMonths_(previous?.full, latest?.full) : null,
    },
  };
}

// --- RSS item assembly: the home screen's view model and
// wording, as plain text (the /social highlights format: a
// compact summary, a separator, then the full detail lines). ---

const dashboardMonthLabel_ = (monthKey) => {
  if (!monthKey) return '';
  const [year, month] = monthKey.split('-');
  return `${year}年${Number(month)}月`;
};

const dashboardDateLabel_ = (dateKey) => {
  if (!dateKey) return '';
  const [, month, day] = dateKey.split('-').map(Number);
  return `${month}月${day}日`;
};

// Port of the simulator formatters: the calendar month
// `months` from now, and a duration label.
const dashboardFireDateLabel_ = (months, baseDate = new Date()) => {
  if (months >= 1200 || months < 0) return '未達成 (100年以上)';
  const date = new Date(baseDate);
  date.setMonth(date.getMonth() + months);
  return `${date.getFullYear()}年${date.getMonth() + 1}月`;
};

const dashboardFormatMonths_ = (months) => {
  if (months >= 1200 || months < 0) return '100年以上';
  const years = Math.floor(months / 12);
  const remainingMonths = months % 12;
  if (years === 0) return `${remainingMonths}ヶ月`;
  return `${years}年${remainingMonths}ヶ月`;
};

// One dashboard item for the current slot, or null when the
// portfolio is missing. All five home blocks are included,
// with the screen's values and wording.
export function buildDashboardRssItem_(portfolio, nowMs) {
  if (!portfolio) {
    return null;
  }
  const slot = dashboardRssSlot_(nowMs);
  const todayKey = dashboardRssJstDateKey_(nowMs);
  const currentMonthKey = todayKey.slice(0, 7);
  const cashFlow = portfolio.cashFlow ?? [];
  const snapshots = portfolio.snapshots ?? [];

  const baseParams = dashboardBuildFireBaseParams_(portfolio);

  const investmentCard = dashboardBuildInvestmentCard_(cashFlow, currentMonthKey);
  const freshnessCard = dashboardBuildFreshnessCard_(cashFlow, todayKey);
  const review = dashboardBuildCashFlowReview_(cashFlow, currentMonthKey);
  const attention = dashboardBuildAttentionItems_({ investmentCard, freshnessCard, review });

  const assetDaily = {
    ...dashboardBuildAssetDailyChange_(portfolio.holdings),
    riskAssetsYen: dashboardRiskAssetsTotalYen_(portfolio.holdings),
  };
  const recentExpenses = dashboardBuildRecentExpenses_(cashFlow);

  const fireProgress = dashboardBuildFireProgress_({ portfolio, baseParams });
  const assetGoals = dashboardBuildAssetGoals_({
    portfolio,
    baseParams,
    startMonthKey: currentMonthKey,
  });
  const projectionTrend = dashboardBuildProjectionTrend_(snapshots, {
    baseParams,
    universityFundYen: dashboardUniversityFundYen_(),
    sideFireAnnualIncomeYen: dashboardSideFireAnnualIncomeYen_(),
  });
  const full = fireProgress.full;
  const fireSummary = {
    progressRatePct: full.progressRate != null ? full.progressRate * 100 : null,
    requiredAssetsYen: full.requiredAssetsYen,
    gapYen: full.gapYen,
    alreadyReached: full.alreadyReached,
    reached: full.reached,
    durationLabel: full.reached ? dashboardFormatMonths_(full.monthsToReach) : null,
    dateLabel: full.reached ? dashboardFireDateLabel_(full.monthsToReach, new Date(nowMs)) : null,
    ageLabel: full.reached
      ? `${Math.floor(baseParams.currentAge + full.monthsToReach / 12)}歳`
      : null,
    deltaMonths: projectionTrend.delta.full,
    hasTrend: projectionTrend.hasTrend,
  };

  const headline = dashboardBuildHeadline_({
    snapshots,
    currentNetAssetsYen: portfolio.totals?.netWorthYen ?? 0,
    projectionDeltaMonths: projectionTrend.delta.full,
  });

  // Compact summary for the reader card, in priority order.
  const segments = [];
  if (headline.hasComparison) {
    let segment =
      '純資産 ' + dashboardFormatYen_(headline.netAssetsYen) + '（先月比 ' + dashboardFormatSignedYen_(headline.diffYen);
    if (headline.diffRatePct != null) {
      segment += '・' + dashboardFormatSignedPercent_(headline.diffRatePct, 1);
    }
    segments.push(segment + '）');
  } else {
    segments.push('純資産 ' + dashboardFormatYen_(headline.netAssetsYen));
  }
  if (assetDaily.hasData) {
    let segment = '前日比 ' + dashboardFormatSignedYen_(assetDaily.totalDailyChangeYen);
    if (assetDaily.totalChangeRatePct != null) {
      segment += '（' + dashboardFormatSignedPercent_(assetDaily.totalChangeRatePct, 1) + '）';
    }
    segments.push(segment);
  }
  segments.push(attention.items.length ? '要確認' + attention.totalCount + '件' : '要確認なし');
  if (recentExpenses.hasData) {
    segments.push('過去3日 ' + dashboardFormatYen_(recentExpenses.totalYen));
  }
  if (fireSummary.progressRatePct != null) {
    segments.push('FIRE到達率 ' + fireSummary.progressRatePct.toFixed(1) + '%');
  }
  let summary = '';
  segments.forEach((segment) => {
    const next = summary ? summary + ' / ' + segment : segment;
    if (next.length <= DASHBOARD_RSS_SUMMARY_CHARS) {
      summary = next;
    }
  });

  // Detail lines, mirroring the home screen block by block.
  // Section titles use the same bracketed style as the screen's
  // section headings (brackets built from char codes).
  const sectionTitle = (title) => String.fromCharCode(12304) + title + String.fromCharCode(12305);
  const lines = [];

  lines.push(sectionTitle('今月の結論'));
  if (headline.hasComparison) {
    let line =
      '純資産は ' +
      dashboardFormatYen_(headline.netAssetsYen) +
      '（' +
      dashboardMonthLabel_(headline.month) +
      '末・先月比 ' +
      dashboardFormatSignedYen_(headline.diffYen);
    if (headline.diffRatePct != null) {
      line += '（' + dashboardFormatSignedPercent_(headline.diffRatePct, 1) + '）';
    }
    line += '）';
    if (headline.pace === 'improving') {
      line += '。完全FIREの到達見込みは先月より' + headline.projectionDeltaMonths + 'か月近づきました。';
    } else if (headline.pace === 'worsening') {
      line += '。完全FIREの到達見込みは先月より' + -headline.projectionDeltaMonths + 'か月遠のきました。';
    } else if (headline.pace === 'steady') {
      line += '。完全FIREの到達見込みは先月から変わりません。';
    }
    lines.push(line);
  } else {
    lines.push(
      '現在の純資産は ' +
        dashboardFormatYen_(headline.netAssetsYen) +
        ' です。先月比は来月から表示されます（月末スナップショットが2か月分たまると表示されます）。',
    );
  }

  lines.push(sectionTitle('資産推移'));
  if (assetDaily.hasData) {
    let line = 'リスク資産は前日比 ' + dashboardFormatSignedYen_(assetDaily.totalDailyChangeYen);
    if (assetDaily.totalChangeRatePct != null) {
      line += '（' + dashboardFormatSignedPercent_(assetDaily.totalChangeRatePct, 1) + '）';
    }
    line += '（現在 ' + dashboardFormatYen_(assetDaily.riskAssetsYen) + '）';
    lines.push(line);
    lines.push('前日比への寄与が大きい銘柄：');
    assetDaily.contributors.forEach((contributor) => {
      let contributorLine = '・' + contributor.name + ' ' + dashboardFormatSignedYen_(contributor.changeYen);
      if (contributor.changeRatePct != null) {
        contributorLine += '（' + dashboardFormatSignedPercent_(contributor.changeRatePct, 1) + '）';
      }
      lines.push(contributorLine);
    });
    if (assetDaily.rowsWithData < assetDaily.rowsTotal) {
      lines.push(
        '※ 前日比は、値がある ' + assetDaily.rowsWithData + '／' + assetDaily.rowsTotal + ' 銘柄分だけを集計しています。',
      );
    }
  } else {
    lines.push('前日比のデータがありません（リスク資産は現在 ' + dashboardFormatYen_(assetDaily.riskAssetsYen) + '）。');
  }

  lines.push(sectionTitle('要確認'));
  if (attention.items.length) {
    attention.items.forEach((item) => {
      if (item.kind === 'freshness') {
        lines.push(
          '・明細の取り込みが止まっています' +
            (item.latestDate
              ? '（最新は ' + item.latestDate + ' 分・' + item.ageDays + '日前）'
              : '（明細データがありません）'),
        );
      } else if (item.kind === 'investment') {
        lines.push(
          '・先月（' +
            dashboardMonthLabel_(item.month) +
            '）の投資実行額が基準未満でした（' +
            dashboardFormatYen_(item.amountYen) +
            '／基準 ' +
            dashboardFormatYen_(item.standardYen) +
            '・判定は本人分のみ）',
        );
      } else if (item.kind === 'category') {
        let line =
          '・' +
          item.label +
          'が12か月平均を大きく上回りました（先月 ' +
          dashboardFormatYen_(item.monthYen) +
          '／平均 ' +
          dashboardFormatYen_(item.averageYen);
        if (item.ratioPct != null) {
          line += '・+' + item.ratioPct + '%';
        }
        lines.push(line + '）');
        item.topExpenses.forEach((expense) => {
          lines.push(
            '　- ' + dashboardDateLabel_(expense.date) + ' ' + expense.name + ' ' + dashboardFormatYen_(expense.amountYen),
          );
        });
      } else if (item.kind === 'living-cost') {
        lines.push(
          '・生活費が12か月平均の+10%を超えました（先月 ' +
            dashboardFormatYen_(item.amountYen) +
            '／平均 ' +
            dashboardFormatYen_(item.averageYen) +
            '）',
        );
      } else if (item.kind === 'special') {
        lines.push(
          '・先月に大きな特別支出がありました（' + item.name + ' ' + dashboardFormatYen_(item.amountYen) + '）',
        );
      }
    });
    if (attention.totalCount > attention.items.length) {
      lines.push('ほか' + (attention.totalCount - attention.items.length) + '件あります。詳細は収支画面で確認できます。');
    }
  } else {
    lines.push('要確認はありません。');
  }

  lines.push(sectionTitle('過去3日間の支出'));
  if (recentExpenses.hasData) {
    lines.push(
      dashboardDateLabel_(recentExpenses.fromDate) +
        '〜' +
        dashboardDateLabel_(recentExpenses.latestDate) +
        'の支出（明細の最新日を末日にしています）。合計 ' +
        dashboardFormatYen_(recentExpenses.totalYen),
    );
    recentExpenses.groups.forEach((group) => {
      lines.push(dashboardDateLabel_(group.date) + '（' + dashboardFormatYen_(group.totalYen) + '）');
      group.items.forEach((expense) => {
        lines.push(
          '・' + expense.name + (expense.category ? ' ' + expense.category : '') + ' ' + dashboardFormatYen_(expense.amountYen),
        );
      });
    });
  } else {
    lines.push('過去3日間の支出は記録されていません。');
  }

  lines.push(sectionTitle('FIRE進捗の要点（完全FIRE）'));
  lines.push(
    '到達率 ' +
      (fireSummary.progressRatePct != null ? fireSummary.progressRatePct.toFixed(1) + '%' : '—') +
      '（総資産 ÷ 必要資産）',
  );
  let fireLine = '';
  if (fireSummary.alreadyReached) {
    fireLine = '現在の前提では、すでに到達可能な水準です。';
  } else if (fireSummary.reached) {
    fireLine =
      '到達見込みは ' +
      fireSummary.dateLabel +
      '（' +
      fireSummary.ageLabel +
      '時点・あと' +
      fireSummary.durationLabel +
      '）。必要資産 ' +
      dashboardFormatYen_(fireSummary.requiredAssetsYen) +
      '、あと ' +
      dashboardFormatYen_(fireSummary.gapYen) +
      ' です。';
  } else {
    fireLine = '現在の前提では到達見込みが立ちません。';
  }
  if (fireSummary.hasTrend && fireSummary.deltaMonths != null) {
    if (fireSummary.deltaMonths > 0) {
      fireLine += '先月より見込みが' + fireSummary.deltaMonths + 'か月近づきました。';
    } else if (fireSummary.deltaMonths < 0) {
      fireLine += '先月より見込みが' + -fireSummary.deltaMonths + 'か月遠のきました。';
    } else {
      fireLine += '先月から見込みは変わりません。';
    }
  }
  lines.push(fireLine);

  const goalLine = (label, goal) => {
    const rate = goal.progressRate != null ? (goal.progressRate * 100).toFixed(1) + '%' : '—';
    if (goal.alreadyReached) {
      return label + '：達成度 ' + rate + '・達成済みです。';
    }
    if (goal.reached) {
      const [year, month] = goal.projectedMonth.split('-').map(Number);
      return (
        label +
        '：達成度 ' +
        rate +
        '・達成見込みは ' +
        year +
        '年' +
        month +
        '月（あと' +
        dashboardFormatMonths_(goal.monthsToReach) +
        '）です。'
      );
    }
    return label + '：達成度 ' + rate + '・現在の前提では見込みが立ちません。';
  };
  lines.push(goalLine('金融資産1億円', assetGoals.total));
  lines.push(goalLine('純金融資産1億円', assetGoals.net));

  const dateParts = slot.dateKey.split('-');
  return {
    title: Number(dateParts[1]) + '月' + Number(dateParts[2]) + '日 資産ダッシュボード',
    guid: 'asset-dashboard-' + slot.dateKey,
    pubDate: new Date(slot.atMs).toUTCString(),
    descriptionText:
      summary + '\n-------\n' + lines.join('\n') + '\n詳しくは ' + DASHBOARD_RSS_CHANNEL.link,
  };
}
