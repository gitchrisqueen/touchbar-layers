// CLIProxyAPI usage and cost: pure functions, no I/O, covered by node --test.
//
// CLIProxyAPI (https://github.com/router-for-me/CLIProxyAPI) publishes one record per proxied
// request on its management usage queue (GET /v0/management/usage-queue). Reading the queue
// removes the records, and the proxy keeps them only for a short time (60 s by default), so the
// collector drains it often and keeps its own compact ledger of 15-minute buckets. Every tile view
// (period x grouping) is computed from that ledger.
//
// Cost is an estimate: tokens x the per-model prices the user sets in settings.json
// (USD per million tokens). When the upstream reports a cost itself (cost_details.cost, e.g.
// OpenRouter), that value is used instead. Nothing is priced by default.

import { createHash } from 'node:crypto';

export const CLIPROXY_DEFAULTS = {
  baseUrl: 'http://127.0.0.1:8317',
  managementKeyFile: '~/Library/Application Support/touchbar-layers/cliproxy.key',
  retainDays: 35,
  pricing: {},
};
export const BUCKET_MINUTES = 15;

export const PERIODS = ['1h', '5h', '24h', 'today', '7d', '30d', 'month', 'all'];
export const GROUPS = ['total', 'account', 'model', 'provider', 'key'];
// Rows written per view; the tile filters (match) and cuts (limit) them.
export const MAX_ROWS = 200;

// Queue records come from the proxy and its upstreams: bound every number and string before keeping it.
export const MAX_TOKENS = 1e12;
export const MAX_COST_USD = 1e6;
export const MAX_BUCKETS = 20_000;
const clampNum = (x, max) => {
  const v = Number(x);
  return x === null || x === '' || !Number.isFinite(v) ? 0 : Math.min(Math.max(v, 0), max);
};
const num = (x) => clampNum(x, MAX_TOKENS);

// Drop control and bidi-override characters (\p{C}) and cut to a length the Touch Bar can show.
export function clean(s, max = 64) {
  return String(s ?? '').replace(/\p{C}/gu, '').trim().slice(0, max);
}

// Account names often contain an e-mail ("claude-user@example.com.json"): keep only the local part.
export function safeLabel(s) {
  return clean(clean(s, 256).replace(/\.json$/i, '').replace(/([^\s@]*)@[^\s@]*/g, '$1'), 40);
}

// Own property only: ids come from the proxy, and "constructor" must not find Object.prototype.constructor.
const own = (o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined);

// Which views the layout needs: one per distinct period x groupBy among the cliproxy tiles.
export function cliproxyNeeds(profiles) {
  const views = new Set();
  for (const p of profiles ?? []) {
    for (const it of p?.items ?? []) {
      if (it?.type !== 'cliproxy') continue;
      views.add(viewKey(it.period, it.groupBy));
    }
  }
  return { enabled: views.size > 0, views: [...views] };
}

// Same rule in app/Sources/CLIProxy.swift (ProxyLogic.viewKey): unknown values fall back to defaults.
export function viewKey(period, groupBy) {
  const p = PERIODS.includes(period) ? period : 'today';
  const g = GROUPS.includes(groupBy) ? groupBy : 'total';
  return `${p}:${g}`;
}

// The management key goes in clear text over http, so http is allowed only to this Mac unless the
// user sets allowInsecureHttp. Returns the base URL without a trailing slash, or null.
export function cliproxyBase(cfg) {
  let u;
  try { u = new URL(String(cfg?.baseUrl)); } catch { return null; }
  if (u.username || u.password || u.search || u.hash) return null;
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (loopback || cfg.allowInsecureHttp === true))) return null;
  return u.href.endsWith('/') ? u.href.slice(0, -1) : u.href;
}

// ---- identities: never keep a raw key ----

export function shortHash(s) {
  return createHash('sha256').update(String(s)).digest('hex').slice(0, 12);
}

// Display form of a credential identifier: e-mail local part, or the last 4 characters of a key.
export function maskLabel(s) {
  const v = clean(s, 4096);
  if (!v) return null;
  const at = v.indexOf('@');
  if (at > 0) return clean(v.slice(0, at), 40);
  return v.length <= 4 ? '…' : `…${v.slice(-4)}`;
}

// One queue record -> the fields the ledger keeps. Returns null for records without usable data.
export function normalizeRecord(r, now = Date.now()) {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const t = Date.parse(r.timestamp);
  const tok = r.tokens ?? {};
  const authIndex = clean(r.auth_index);
  const source = String(r.source ?? '').trim();
  const apiKey = String(r.api_key ?? '').trim();
  // OpenRouter reports its own cost; with BYOK that is only its fee, and the provider's charge is separate.
  const cd = r.cost_details ?? {};
  const fee = typeof cd.cost === 'number' && Number.isFinite(cd.cost) ? cd.cost : null;
  const byok = cd.is_byok === true && Number.isFinite(cd.upstream_inference_cost) ? cd.upstream_inference_cost : 0;
  const upstream = fee == null ? null : fee + byok;
  return {
    t: Number.isFinite(t) ? t : now,
    provider: clean(r.provider) || 'unknown',
    model: clean(r.model, 128) || clean(r.alias, 128) || 'unknown',
    account: authIndex || (source ? `src:${shortHash(source)}` : 'unknown'),
    accountLabel: maskLabel(source),
    key: apiKey ? shortHash(apiKey) : 'none',
    keyLabel: maskLabel(apiKey),
    failed: r.failed === true,
    tokens: {
      input: num(tok.input_tokens),
      output: num(tok.output_tokens),
      reasoning: num(tok.reasoning_tokens),
      cached: num(tok.cached_tokens),
      cacheRead: num(tok.cache_read_tokens),
      cacheCreation: num(tok.cache_creation_tokens),
      total: num(tok.total_tokens),
    },
    upstreamCostUsd: upstream == null ? null : clampNum(upstream, MAX_COST_USD),
  };
}

export const isAnthropic = (provider) => /claude|anthropic/i.test(String(provider ?? ''));

// Split tokens into the parts that are priced differently. Providers report them two ways:
//  - Anthropic (CLIProxyAPI provider "claude"): input_tokens excludes cache reads and writes, and
//    total = input + output + read + write;
//  - OpenAI, Codex, Gemini and most others: cached tokens are part of input_tokens.
// For an unknown provider the Anthropic shape is assumed only when total matches it exactly and no
// reasoning was reported (Gemini's total adds thinking tokens, which could look the same).
// Reasoning tokens are usually part of output_tokens; when total_tokens shows they were counted
// separately (Gemini), they are billed as output too.
export function billableTokens(tk, provider) {
  const input = num(tk?.input), output = num(tk?.output), reasoning = num(tk?.reasoning);
  const cr = num(tk?.cacheRead), cw = num(tk?.cacheCreation), cached = num(tk?.cached), total = num(tk?.total);
  let uncached, read, write, inputSide;
  const separateCache = cr + cw > 0
    && (isAnthropic(provider) || (reasoning === 0 && total === input + output + cr + cw));
  if (separateCache) {
    uncached = input; read = cr; write = cw; inputSide = input + cr + cw;
  } else {
    read = cr || cached; write = cw;
    uncached = Math.max(0, input - read - write);
    inputSide = input;
  }
  const out = output + (reasoning > 0 && total >= inputSide + output + reasoning ? reasoning : 0);
  return { uncached, read, write, output: out };
}

// Price for a model: exact name first, then the longest matching pattern with * wildcards. Case-insensitive.
export function priceFor(model, pricing) {
  if (!pricing || typeof pricing !== 'object') return null;
  const m = String(model ?? '').toLowerCase();
  let best = null, bestLen = -1;
  for (const [pattern, price] of Object.entries(pricing)) {
    const p = pattern.toLowerCase();
    if (p === m) return validPrice(price);
    if (!p.includes('*')) continue;
    if (p.length > bestLen && globMatch(p, m)) { best = price; bestLen = p.length; }
  }
  return validPrice(best);
}

// '*' matches any run of characters; everything else is literal. Linear backtracking (no regex),
// so a pattern with many '*' cannot stall on a long model name.
export function globMatch(p, s) {
  let i = 0, j = 0, star = -1, mark = 0;
  while (j < s.length) {
    if (i < p.length && p[i] !== '*' && p[i] === s[j]) { i++; j++; }
    else if (i < p.length && p[i] === '*') { star = i++; mark = j; }
    else if (star !== -1) { i = star + 1; j = ++mark; }
    else return false;
  }
  while (i < p.length && p[i] === '*') i++;
  return i === p.length;
}

function validPrice(p) {
  if (!p || typeof p !== 'object') return null;
  if (!Number.isFinite(p.input) || !Number.isFinite(p.output)) return null;
  return p;
}

// Cost in USD for one record, or null when it cannot be priced.
export function estimateCost(rec, pricing) {
  if (rec?.upstreamCostUsd != null) return rec.upstreamCostUsd;
  const p = priceFor(rec?.model, pricing);
  if (!p) return null;
  const b = billableTokens(rec.tokens, rec.provider);
  const rate = (x) => (Number.isFinite(x) ? x : p.input);
  return (b.uncached * p.input + b.read * rate(p.cacheRead) + b.write * rate(p.cacheWrite) + b.output * p.output) / 1e6;
}

// ---- ledger ----

export function emptyLedger(bucketMinutes = BUCKET_MINUTES) {
  return { version: 1, bucketMinutes, buckets: {}, labels: { accounts: {}, keys: {} } };
}

// Add normalized records. Cost is fixed when a record is first seen (the collector stores it as
// rec.cost in the journal): a later price change does not reprice the past. At MAX_BUCKETS distinct
// buckets the oldest tenth is evicted (counted in `evicted`), so a client sending endless distinct
// model names cannot grow the file without limit, and new usage is still counted.
export function addToLedger(ledger, recs, pricing) {
  const size = (ledger.bucketMinutes || BUCKET_MINUTES) * 60_000;
  ledger.buckets ??= {};
  ledger.labels ??= { accounts: {}, keys: {} };
  let count = Object.keys(ledger.buckets).length;
  for (const r of recs) {
    if (!r) continue;
    const s = Math.floor(r.t / size) * size;
    const id = [s, r.account, r.key, r.provider, r.model].join('|');
    if (!Object.hasOwn(ledger.buckets, id)) {
      if (count >= MAX_BUCKETS) count -= evictOldest(ledger, Math.ceil(MAX_BUCKETS / 10));
      count += 1;
      ledger.buckets[id] = { s, a: r.account, k: r.key, p: r.provider, m: r.model, n: 0, f: 0, in: 0, out: 0, rs: 0, ca: 0, tt: 0, c: 0, u: 0 };
    }
    const b = ledger.buckets[id];
    const cost = r.cost !== undefined ? r.cost : estimateCost(r, pricing);
    // For Anthropic, cached_tokens falls back to cache writes; only cache reads are shown as cached.
    const read = isAnthropic(r.provider) ? r.tokens.cacheRead : r.tokens.cacheRead || r.tokens.cached;
    b.n += 1;
    b.f += r.failed ? 1 : 0;
    b.in += r.tokens.input;
    b.out += r.tokens.output;
    b.rs += r.tokens.reasoning;
    b.ca += read;
    b.tt += r.tokens.total || r.tokens.input + r.tokens.output;
    if (cost == null) b.u += 1; else b.c += cost;
    if (r.accountLabel) ledger.labels.accounts[r.account] = r.accountLabel;
    if (r.keyLabel) ledger.labels.keys[r.key] = r.keyLabel;
  }
  return ledger;
}

function evictOldest(ledger, n) {
  const ids = Object.entries(ledger.buckets).sort((a, b) => a[1].s - b[1].s).slice(0, n).map(([id]) => id);
  for (const id of ids) delete ledger.buckets[id];
  ledger.evicted = (ledger.evicted ?? 0) + ids.length;
  return ids.length;
}

// Drop buckets older than retainDays, and the names of accounts and keys no bucket uses any more.
export function pruneLedger(ledger, now = Date.now(), retainDays = CLIPROXY_DEFAULTS.retainDays) {
  const cutoff = now - retainDays * 86400_000;
  const usedA = new Set(), usedK = new Set();
  for (const [id, b] of Object.entries(ledger.buckets ?? {})) {
    if (b.s < cutoff) delete ledger.buckets[id];
    else { usedA.add(b.a); usedK.add(b.k); }
  }
  for (const [map, used] of [[ledger.labels?.accounts, usedA], [ledger.labels?.keys, usedK]]) {
    for (const id of Object.keys(map ?? {})) if (!used.has(id)) delete map[id];
  }
  return ledger;
}

// Start of a period in ms. 'today' and 'month' follow the Mac's local time zone.
export function periodStart(period, now = Date.now()) {
  const h = 3600_000;
  switch (period) {
    case '1h': return now - h;
    case '5h': return now - 5 * h;
    case '24h': return now - 24 * h;
    case '7d': return now - 7 * 24 * h;
    case '30d': return now - 30 * 24 * h;
    case 'today': { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); }
    case 'month': { const d = new Date(now); d.setHours(0, 0, 0, 0); d.setDate(1); return d.getTime(); }
    default: return -Infinity;
  }
}

// auth-files response -> { [auth_index]: { label, provider, status } }.
export function normalizeAuthFiles(resp, now = Date.now()) {
  const out = Object.create(null);
  for (const f of Array.isArray(resp?.files) ? resp.files.slice(0, 1000) : []) {
    const idx = clean(f?.auth_index);
    if (!idx) continue;
    out[idx] = {
      label: safeLabel(f.label) || maskLabel(f.email) || safeLabel(f.name) || idx,
      provider: clean(f.provider ?? f.type) || null,
      status: authStatus(f, now),
    };
  }
  return out;
}

// Claude subscription limits the proxy has seen in Anthropic's rate-limit response headers
// (auth-files[].quota.signals). Returns { observedAt, rate_limits } in the Claude Code status-line
// shape ({ five_hour | seven_day: { used_percentage, resets_at } }), or null when nothing usable.
// Per-model quotas are ignored: they go stale for models that were not used lately. A window whose
// reset time has passed is dropped. With several Claude accounts the fullest window wins.
// Anthropic sends a window only when it matters, so the 5h window is often absent.
export function claudeQuotaFromAuthFiles(resp, now = Date.now()) {
  const WINDOWS = { five_hour: '5h', seven_day: '7d' };
  const num = (v) => (v === undefined || v === null || v === '' ? NaN : Number(v));
  const rl = {};
  let observedAt = 0;
  for (const f of Array.isArray(resp?.files) ? resp.files.slice(0, 1000) : []) {
    if (String(f?.provider ?? f?.type ?? '').toLowerCase() !== 'claude') continue;
    const at = Date.parse(f?.quota?.observed_at ?? '');
    const sig = f?.quota?.signals;
    if (!Number.isFinite(at) || !sig || typeof sig !== 'object') continue;
    const get = (suffix) => {
      for (const [k, v] of Object.entries(sig)) if (k.toLowerCase() === `anthropic-ratelimit-unified-${suffix}`) return v;
      return undefined;
    };
    for (const [key, w] of Object.entries(WINDOWS)) {
      const util = num(get(`${w}-utilization`));
      const reset = num(get(`${w}-reset`));
      if (!Number.isFinite(util) || util < 0) continue;
      if (Number.isFinite(reset) && reset * 1000 <= now) continue;
      const pct = Math.min(100, Math.round(util * 1000) / 10);
      if (rl[key] && rl[key].used_percentage >= pct) continue;
      rl[key] = { used_percentage: pct, resets_at: Number.isFinite(reset) ? reset : null };
      observedAt = Math.max(observedAt, at);
    }
  }
  return observedAt ? { observedAt: new Date(observedAt).toISOString(), rate_limits: rl } : null;
}

// ok | cooling | error | disabled | null (unknown)
// CLIProxyAPI reports a cooldown after a rate limit as unavailable with status "error" and a future
// next_retry_after; a sign-in or token failure is also "error" but says so in status_message.
export function authStatus(f, now = Date.now()) {
  const s = String(f?.status ?? '').toLowerCase();
  if (f?.disabled === true || s === 'disabled') return 'disabled';
  const retry = Date.parse(f?.next_retry_after ?? '');
  const authFailure = /unauthori|sign.?in|invalid|revoked|expired/i.test(String(f?.status_message ?? ''));
  if (f?.unavailable === true && retry > now && !authFailure) return 'cooling';
  if (s === 'error') return 'error';
  if (f?.unavailable === true) return 'cooling';
  if (s === 'active' || s === 'ready' || s === 'refreshing' || s === 'pending') return 'ok';
  return null;
}

function emptyRow(id, label) {
  return { id, label, requests: 0, failed: 0, tokens: { input: 0, output: 0, cached: 0, reasoning: 0, total: 0 }, costUsd: 0, unpriced: 0 };
}

function addBucket(row, b) {
  row.requests += b.n; row.failed += b.f;
  row.tokens.input += b.in; row.tokens.output += b.out; row.tokens.cached += b.ca;
  row.tokens.reasoning += b.rs; row.tokens.total += b.tt;
  row.costUsd += b.c; row.unpriced += b.u;
}

function finishRow(row) {
  const { unpriced, ...rest } = row;
  // No cost at all when nothing was priced; costPartial when only part of the requests were.
  return { ...rest, costUsd: unpriced === row.requests ? null : Math.round(row.costUsd * 1e4) / 1e4, costPartial: unpriced > 0 && unpriced < row.requests };
}

// One view: rows per group (largest token total first, at most MAX_ROWS) plus the overall total.
// A bucket counts when it overlaps the period, so rolling periods are exact to one bucket (15 min).
export function buildView(ledger, period, groupBy, now = Date.now(), accounts = {}) {
  const size = (ledger?.bucketMinutes || BUCKET_MINUTES) * 60_000;
  const start = periodStart(period, now);
  const labels = ledger?.labels ?? {};
  const groups = new Map();
  const total = emptyRow('total', 'Total');
  for (const b of Object.values(ledger?.buckets ?? {})) {
    if (b.s + size <= start) continue;
    addBucket(total, b);
    if (groupBy === 'total') continue;
    const id = { account: b.a, model: b.m, provider: b.p, key: b.k }[groupBy] ?? 'unknown';
    if (!groups.has(id)) {
      const acc = groupBy === 'account' ? own(accounts, id) : null;
      const label = String(groupBy === 'account' ? (acc?.label ?? own(labels.accounts, id) ?? id)
        : groupBy === 'key' ? (id === 'none' ? 'no key' : own(labels.keys, id) ?? id)
        : id);
      const row = emptyRow(id, label);
      if (groupBy === 'account') { row.status = acc?.status ?? null; row.provider = acc?.provider ?? b.p; }
      groups.set(id, row);
    }
    addBucket(groups.get(id), b);
  }
  const rows = groupBy === 'total' ? [finishRow(total)]
    : [...groups.values()].sort((a, b) => b.tokens.total - a.tokens.total || a.label.localeCompare(b.label)).slice(0, MAX_ROWS).map(finishRow);
  return { rows, total: finishRow(total) };
}

// ---- formatting for the Touch Bar (same rules in CLIProxy.swift) ----

export function formatTokens(n) {
  if (n == null || !Number.isFinite(n)) return '—';
  if (Math.abs(n) < 999.5) return String(Math.round(n));
  // Move to the next unit when rounding would print 1000 (999,960 is 1M, not 1000K).
  for (const [div, unit] of [[1e3, 'K'], [1e6, 'M'], [1e9, 'B']]) {
    if (Math.abs(n) / div < 999.5 || unit === 'B') return `${trim(n / div)}${unit}`;
  }
}

export function formatCost(usd) {
  if (usd == null || !Number.isFinite(usd)) return '—';
  if (usd >= 999.5) return `$${trim(usd / 1000)}K`;
  if (usd >= 99.995) return `$${Math.round(usd)}`;
  return `$${(Math.round(usd * 100) / 100).toFixed(2)}`;
}

// One decimal below 100, none above: 1.2M, 12.3K, 123K.
function trim(x) {
  return Math.abs(x) >= 100 ? String(Math.round(x)) : String(Math.round(x * 10) / 10);
}
