import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  cliproxyNeeds, viewKey, maskLabel, normalizeRecord, billableTokens, priceFor, estimateCost,
  emptyLedger, addToLedger, pruneLedger, periodStart, buildView, normalizeAuthFiles, authStatus, claudeQuotaFromAuthFiles,
  formatTokens, formatCost, shortHash, cliproxyBase, globMatch, MAX_TOKENS, MAX_COST_USD, MAX_BUCKETS,
} from '../lib/cliproxy-core.mjs';

const NOW = Date.parse('2026-12-08T16:00:00Z');
const SAMPLE = JSON.parse(readFileSync(new URL('../docs/samples/cliproxy-usage-queue.sanitized.json', import.meta.url)));
const PRICING = {
  'claude-sonnet-*': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'gpt-5*': { input: 1.25, output: 10, cacheRead: 0.125 },
};

const rec = (over = {}) => ({
  timestamp: new Date(NOW - 10 * 60_000).toISOString(), provider: 'claude', model: 'claude-sonnet-4-5',
  source: 'someone@example.com', auth_index: 'a1', api_key: 'sk-client-0001', failed: false,
  tokens: { input_tokens: 1000, output_tokens: 500, reasoning_tokens: 0, cached_tokens: 0, total_tokens: 1500 }, ...over,
});

test('only cliproxy tiles create views; unknown values fall back to today:total', () => {
  const n = cliproxyNeeds([{ items: [
    { type: 'quota', provider: 'codex' },
    { type: 'cliproxy', period: '5h', groupBy: 'account' },
    { type: 'cliproxy', period: '5h', groupBy: 'account', match: 'work' },
    { type: 'cliproxy', period: 'week?', groupBy: 'nope' },
  ] }]);
  assert.equal(n.enabled, true);
  assert.deepEqual(n.views.sort(), ['5h:account', 'today:total']);
  assert.equal(cliproxyNeeds([{ items: [{ type: 'clock' }] }]).enabled, false);
  assert.equal(viewKey(undefined, undefined), 'today:total');
});

test('labels never keep a raw key; e-mails keep only the local part', () => {
  assert.equal(maskLabel('someone@example.com'), 'someone');
  assert.equal(maskLabel('sk-client-0001'), '…0001');
  assert.equal(maskLabel('abc'), '…');
  assert.equal(maskLabel(''), null);
  const r = normalizeRecord(rec(), NOW);
  assert.equal(r.key, shortHash('sk-client-0001'));
  assert.doesNotMatch(JSON.stringify(r), /sk-client-0001|example\.com/);
});

test('record normalization: missing auth index falls back to a hash of the source', () => {
  const r = normalizeRecord(rec({ auth_index: '', model: '', alias: 'my-alias', timestamp: 'bad' }), NOW);
  assert.equal(r.account, `src:${shortHash('someone@example.com')}`);
  assert.equal(r.model, 'my-alias');
  assert.equal(r.t, NOW);
  assert.equal(normalizeRecord(null), null);
  assert.equal(normalizeRecord([1]), null);
});

test('Anthropic-style cache tokens are separate from input', () => {
  const b = billableTokens({ input: 100, output: 50, cacheRead: 1000, cacheCreation: 200, cached: 1000, total: 1350 });
  assert.deepEqual(b, { uncached: 100, read: 1000, write: 200, output: 50 });
});

test('OpenAI-style cached tokens are part of input', () => {
  const b = billableTokens({ input: 1000, output: 300, cached: 600, reasoning: 200, total: 1300 });
  assert.deepEqual(b, { uncached: 400, read: 600, write: 0, output: 300 });
});

test('reasoning counted outside output is billed as output', () => {
  const b = billableTokens({ input: 100, output: 50, reasoning: 30, total: 180 });
  assert.equal(b.output, 80);
});

test('price lookup: exact name wins, then the longest wildcard pattern', () => {
  const pricing = { 'gpt-5*': { input: 1, output: 2 }, 'gpt-5-mini*': { input: 0.1, output: 0.2 }, 'gpt-5': { input: 9, output: 9 } };
  assert.equal(priceFor('gpt-5', pricing).input, 9);
  assert.equal(priceFor('GPT-5-MINI-2025', pricing).input, 0.1);
  assert.equal(priceFor('gpt-5.1', pricing).input, 1);
  assert.equal(priceFor('claude-opus', pricing), null);
  assert.equal(priceFor('gpt-5', { 'gpt-5': { input: 1 } }), null);
  assert.equal(priceFor('a.b', { 'a.*': { input: 1, output: 1 } }).input, 1);
  assert.equal(priceFor('axb', { 'a.b': { input: 1, output: 1 } }), null);
});

test('cost: tokens x price per million; upstream cost wins; unknown model is null', () => {
  const r = normalizeRecord(rec(), NOW);
  assert.equal(estimateCost(r, PRICING), (1000 * 3 + 500 * 15) / 1e6);
  assert.equal(estimateCost({ ...r, upstreamCostUsd: 0.5 }, PRICING), 0.5);
  assert.equal(estimateCost({ ...r, model: 'mystery' }, PRICING), null);
  const cached = normalizeRecord(rec({ tokens: { input_tokens: 100, output_tokens: 0, cache_read_tokens: 1000, cache_creation_tokens: 0, total_tokens: 1100 } }), NOW);
  assert.equal(estimateCost(cached, PRICING), (100 * 3 + 1000 * 0.3) / 1e6);
});

test('sample queue page: every record is accepted and the totals add up', () => {
  const recs = SAMPLE.map((x) => normalizeRecord(x, NOW));
  assert.equal(recs.filter(Boolean).length, SAMPLE.length);
  const l = addToLedger(emptyLedger(), recs, PRICING);
  const v = buildView(l, 'all', 'total', NOW);
  assert.equal(v.total.requests, SAMPLE.length);
  assert.equal(v.total.failed, SAMPLE.filter((x) => x.failed).length);
  assert.equal(v.total.tokens.total, SAMPLE.reduce((s, x) => s + x.tokens.total_tokens, 0));
  assert.doesNotMatch(JSON.stringify(l), /sk-|@/);
});

test('views: grouping, ordering, status from auth files, partial cost', () => {
  const l = addToLedger(emptyLedger(), [
    normalizeRecord(rec(), NOW),
    normalizeRecord(rec({ auth_index: 'b2', source: 'other@example.com', tokens: { input_tokens: 9000, output_tokens: 1000, total_tokens: 10000 } }), NOW),
    normalizeRecord(rec({ model: 'mystery', failed: true }), NOW),
  ], PRICING);
  const accounts = normalizeAuthFiles({ files: [
    { auth_index: 'a1', email: 'someone@example.com', provider: 'claude', status: 'active' },
    { auth_index: 'b2', label: 'Work', provider: 'claude', status: 'active', unavailable: true },
  ] });
  const byAcc = buildView(l, 'today', 'account', NOW, accounts);
  assert.deepEqual(byAcc.rows.map((r) => [r.label, r.status, r.tokens.total]), [['Work', 'cooling', 10000], ['someone', 'ok', 3000]]);
  assert.equal(byAcc.rows[1].costPartial, true);
  assert.equal(byAcc.rows[1].failed, 1);
  assert.equal(byAcc.total.requests, 3);
  const byModel = buildView(l, 'today', 'model', NOW);
  assert.equal(byModel.rows.find((r) => r.id === 'mystery').costUsd, null);
  const byKey = buildView(l, 'today', 'key', NOW);
  assert.equal(byKey.rows[0].label, '…0001');
});

test('periods: rolling windows count overlapping 15-minute buckets; old buckets are pruned', () => {
  const l = addToLedger(emptyLedger(), [
    normalizeRecord(rec({ timestamp: new Date(NOW - 30 * 60_000).toISOString() }), NOW),
    normalizeRecord(rec({ timestamp: new Date(NOW - 3 * 3600_000).toISOString() }), NOW),
    normalizeRecord(rec({ timestamp: new Date(NOW - 40 * 86400_000).toISOString() }), NOW),
  ], PRICING);
  assert.equal(buildView(l, '1h', 'total', NOW).total.requests, 1);
  assert.equal(buildView(l, '5h', 'total', NOW).total.requests, 2);
  assert.equal(buildView(l, 'all', 'total', NOW).total.requests, 3);
  pruneLedger(l, NOW, 35);
  assert.equal(buildView(l, 'all', 'total', NOW).total.requests, 2);
});

test('today and month start at local midnight', () => {
  const t = new Date(periodStart('today', NOW));
  assert.equal(t.getHours() + t.getMinutes() + t.getSeconds(), 0);
  assert.ok(periodStart('today', NOW) <= NOW && NOW - periodStart('today', NOW) < 86400_000);
  assert.equal(new Date(periodStart('month', NOW)).getDate(), 1);
});

test('empty period: zero tokens, no cost instead of $0', () => {
  const v = buildView(emptyLedger(), 'today', 'total', NOW);
  assert.equal(v.total.tokens.total, 0);
  assert.equal(v.total.costUsd, null);
});

test('auth status mapping', () => {
  assert.equal(authStatus({ status: 'active' }), 'ok');
  assert.equal(authStatus({ status: 'active', disabled: true }), 'disabled');
  assert.equal(authStatus({ status: 'error' }), 'error');
  assert.equal(authStatus({ status: 'active', unavailable: true }), 'cooling');
  assert.equal(authStatus({}), null);
  const files = normalizeAuthFiles({ files: [{ name: 'x.json' }, { auth_index: 'i', name: 'codex-1.json' }] });
  assert.deepEqual({ ...files }, { i: { label: 'codex-1', provider: null, status: null } });
});

test('account names never show a full e-mail', () => {
  const a = normalizeAuthFiles({ files: [
    { auth_index: 'i', name: 'claude-user@example.com.json' },
    { auth_index: 'j', label: 'bob@example.com' },
    { auth_index: 'k', label: 'Work‮evil\u0007', provider: 'claude\n' },
  ] });
  assert.equal(a.i.label, 'claude-user');
  assert.equal(a.j.label, 'bob');
  assert.equal(a.k.label, 'Workevil');
  assert.equal(a.k.provider, 'claude');
  assert.doesNotMatch(JSON.stringify(a), /@|example\.com/);
});

test('hostile records: huge, negative and long values are bounded', () => {
  const r = normalizeRecord(rec({ model: 'm'.repeat(1_000_000), provider: 'p\u0000', cost_details: { cost: 1e300 },
    tokens: { input_tokens: 1e300, output_tokens: -5, total_tokens: 'x' } }), NOW);
  assert.equal(r.model.length, 128);
  assert.equal(r.provider, 'p');
  assert.equal(r.tokens.input, MAX_TOKENS);
  assert.equal(r.tokens.output, 0);
  assert.equal(r.tokens.total, 0);
  assert.equal(r.upstreamCostUsd, MAX_COST_USD);
  const t0 = performance.now();
  assert.equal(priceFor('a'.repeat(128), { '*a*a*a*a*b': { input: 1, output: 1 } }), null);
  assert.ok(performance.now() - t0 < 100);
  assert.equal(globMatch('gpt-*-mini*', 'gpt-5-mini-2025'), true);
  assert.equal(globMatch('*sonnet*', 'claude-sonnet-4-5'), true);
  assert.equal(globMatch('gpt-5*', 'gpt-4o'), false);
});

test('ledger at MAX_BUCKETS evicts the oldest buckets and keeps counting new usage', () => {
  const recs = Array.from({ length: MAX_BUCKETS + 50 }, (_, i) =>
    normalizeRecord(rec({ model: `m${i}`, timestamp: new Date(NOW - (MAX_BUCKETS + 50 - i) * 60_000).toISOString() }), NOW));
  const l = addToLedger(emptyLedger(), recs, PRICING);
  assert.ok(Object.keys(l.buckets).length <= MAX_BUCKETS);
  assert.equal(l.evicted, MAX_BUCKETS / 10);
  assert.ok(Object.values(l.buckets).some((b) => b.m === `m${MAX_BUCKETS + 49}`));
  assert.ok(!Object.values(l.buckets).some((b) => b.m === 'm0'));
});

test('Gemini: thinking tokens counted outside output, cache inside input', () => {
  const tk = { input: 10000, output: 500, reasoning: 3000, cached: 2000, cacheRead: 2000, cacheCreation: 0, total: 13500 };
  assert.deepEqual(billableTokens(tk, 'gemini-cli'), { uncached: 8000, read: 2000, write: 0, output: 3500 });
});

test('Claude cache write only: not shown as cached, priced as a write', () => {
  const r = normalizeRecord(rec({ tokens: { input_tokens: 10, output_tokens: 5, cached_tokens: 1000, cache_read_tokens: 0,
    cache_creation_tokens: 1000, total_tokens: 1015 } }), NOW);
  assert.deepEqual(billableTokens(r.tokens, 'claude'), { uncached: 10, read: 0, write: 1000, output: 5 });
  const l = addToLedger(emptyLedger(), [r], PRICING);
  assert.equal(buildView(l, 'today', 'total', NOW).total.tokens.cached, 0);
});

test('a cost stored with the record wins over current prices (no repricing)', () => {
  const r = { ...normalizeRecord(rec(), NOW), cost: 1.5 };
  const l = addToLedger(emptyLedger(), [r], {});
  assert.equal(buildView(l, 'today', 'total', NOW).total.costUsd, 1.5);
});

test('OpenRouter BYOK: provider charge is added to the OpenRouter fee', () => {
  const r = normalizeRecord(rec({ cost_details: { cost: 0.01, is_byok: true, upstream_inference_cost: 0.2 } }), NOW);
  assert.ok(Math.abs(r.upstreamCostUsd - 0.21) < 1e-12);
});

test('cooldown (error + future retry) is cooling; a sign-in failure stays error', () => {
  const later = new Date(NOW + 600_000).toISOString();
  assert.equal(authStatus({ status: 'error', unavailable: true, next_retry_after: later }, NOW), 'cooling');
  assert.equal(authStatus({ status: 'error', unavailable: true, next_retry_after: later,
    status_message: 'unauthorized (refresh token invalid)' }, NOW), 'error');
  assert.equal(authStatus({ status: 'error', unavailable: true }, NOW), 'error');
});

test('pruning drops names no bucket uses any more', () => {
  const l = addToLedger(emptyLedger(), [normalizeRecord(rec({ timestamp: new Date(NOW - 40 * 86400_000).toISOString() }), NOW)], PRICING);
  assert.equal(Object.keys(l.labels.keys).length, 1);
  pruneLedger(l, NOW, 35);
  assert.deepEqual(l.labels, { accounts: {}, keys: {} });
});

test('ids named like Object.prototype members do not break views', () => {
  const l = addToLedger(emptyLedger(), [normalizeRecord(rec({ auth_index: 'constructor' }), NOW), normalizeRecord(rec({ auth_index: 'toString' }), NOW)], PRICING);
  const v = buildView(l, 'today', 'account', NOW, normalizeAuthFiles({ files: [] }));
  assert.deepEqual(v.rows.map((x) => typeof x.label), ['string', 'string']);
});

test('base URL: https anywhere, http only on this Mac unless allowed, no credentials in the URL', () => {
  assert.equal(cliproxyBase({ baseUrl: 'http://127.0.0.1:8317/' }), 'http://127.0.0.1:8317');
  assert.equal(cliproxyBase({ baseUrl: 'http://[::1]:8317' }), 'http://[::1]:8317');
  assert.equal(cliproxyBase({ baseUrl: 'https://proxy.example.com/cpa/' }), 'https://proxy.example.com/cpa');
  assert.equal(cliproxyBase({ baseUrl: 'http://192.168.1.5:8317' }), null);
  assert.equal(cliproxyBase({ baseUrl: 'http://192.168.1.5:8317', allowInsecureHttp: true }), 'http://192.168.1.5:8317');
  assert.equal(cliproxyBase({ baseUrl: 'https://u:p@proxy.example.com' }), null);
  assert.equal(cliproxyBase({ baseUrl: 'file:///etc/passwd' }), null);
  assert.equal(cliproxyBase({ baseUrl: 'not a url' }), null);
});

test('formatting for the Touch Bar', () => {
  assert.equal(formatTokens(950), '950');
  assert.equal(formatTokens(12_345), '12.3K');
  assert.equal(formatTokens(999_960), '1M');
  assert.equal(formatTokens(123_456), '123K');
  assert.equal(formatTokens(1_250_000), '1.3M');
  assert.equal(formatTokens(4.2e9), '4.2B');
  assert.equal(formatTokens(null), '—');
  assert.equal(formatCost(0.4213), '$0.42');
  assert.equal(formatCost(12.3), '$12.30');
  assert.equal(formatCost(99.999), '$100');
  assert.equal(formatCost(1520), '$1.5K');
  assert.equal(formatCost(null), '—');
});

test('claude limits come from the proxy quota headers', () => {
  const sig = (o) => ({ observed_at: new Date(NOW - 60_000).toISOString(), signals: o });
  const reset7 = Math.floor(NOW / 1000) + 3 * 86400;
  const reset5 = Math.floor(NOW / 1000) + 3600;
  const files = [
    { provider: 'codex', quota: sig({ 'Anthropic-Ratelimit-Unified-7d-Utilization': '0.99', 'Anthropic-Ratelimit-Unified-7d-Reset': String(reset7) }) },
    { provider: 'claude', quota: sig({ 'Anthropic-Ratelimit-Unified-7d-Utilization': '0.39', 'Anthropic-Ratelimit-Unified-7d-Reset': String(reset7) }),
      model_quotas: { 'claude-x': sig({ 'Anthropic-Ratelimit-Unified-7d-Utilization': '0.91', 'Anthropic-Ratelimit-Unified-7d-Reset': String(reset7) }) } },
  ];
  const q = claudeQuotaFromAuthFiles({ files }, NOW);
  assert.deepEqual(q.rate_limits, { seven_day: { used_percentage: 39, resets_at: reset7 } });
  assert.equal(q.observedAt, new Date(NOW - 60_000).toISOString());
  // second account: the fullest window wins; a 5h window is read when present
  files.push({ provider: 'claude', quota: sig({
    'anthropic-ratelimit-unified-7d-utilization': '0.5', 'anthropic-ratelimit-unified-7d-reset': String(reset7),
    'anthropic-ratelimit-unified-5h-utilization': '1.7', 'anthropic-ratelimit-unified-5h-reset': String(reset5) }) });
  const q2 = claudeQuotaFromAuthFiles({ files }, NOW);
  assert.deepEqual(q2.rate_limits, { seven_day: { used_percentage: 50, resets_at: reset7 }, five_hour: { used_percentage: 100, resets_at: reset5 } });
});

test('claude proxy limits: stale, reset, hostile and missing input give null', () => {
  const past = Math.floor(NOW / 1000) - 10;
  const mk = (signals, observed_at = new Date(NOW).toISOString()) => ({ files: [{ provider: 'claude', quota: { observed_at, signals } }] });
  assert.equal(claudeQuotaFromAuthFiles(mk({ 'Anthropic-Ratelimit-Unified-7d-Utilization': '0.4', 'Anthropic-Ratelimit-Unified-7d-Reset': String(past) }), NOW), null);
  assert.equal(claudeQuotaFromAuthFiles(mk({ 'Anthropic-Ratelimit-Unified-7d-Utilization': 'abc' }), NOW), null);
  assert.equal(claudeQuotaFromAuthFiles(mk({ 'Anthropic-Ratelimit-Unified-7d-Utilization': '-1' }), NOW), null);
  assert.equal(claudeQuotaFromAuthFiles(mk({ 'Anthropic-Ratelimit-Unified-7d-Utilization': '' }), NOW), null);
  assert.equal(claudeQuotaFromAuthFiles(mk({ 'Anthropic-Ratelimit-Unified-7d-Utilization': '0.4' }, 'not a date'), NOW), null);
  assert.equal(claudeQuotaFromAuthFiles({ files: [{ provider: 'claude' }, null] }, NOW), null);
  assert.equal(claudeQuotaFromAuthFiles(null, NOW), null);
  // no reset header: kept, with resets_at null
  assert.deepEqual(claudeQuotaFromAuthFiles(mk({ 'Anthropic-Ratelimit-Unified-7d-Utilization': '0.4' }), NOW).rate_limits, { seven_day: { used_percentage: 40, resets_at: null } });
});
