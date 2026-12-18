#!/usr/bin/env node
// Сборщик лимитов Claude и Codex для Touch Bar. Node 18+, без зависимостей.
// Пишет кэш; виджет (--widget) читает только кэш и в сеть не ходит.
//
//   node ai-quota.mjs --once                 один опрос, запись кэша
//   node ai-quota.mjs --daemon --interval 300
//   node ai-quota.mjs --widget claude|codex  JSON для Shell Script виджета BTT
//   node ai-quota.mjs --json                 показать кэш
//
// Источники: --claude-source statusline|codexbar  --codex-source app-server|codexbar
// Правила: связку ключей (Keychain) и токены не трогаем вообще. Claude берём из строки состояния Claude Code
// (scripts/claude-statusline.mjs пишет только проценты и время сброса).
// Эндпоинт Claude опрашивается не чаще раза в 5 минут, после 429 пауза удваивается до часа.

import { execFile, spawn } from 'node:child_process';
import { promises as fs, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeClaude, claudeStatuslineToUsage, normalizeCodex, normalizeCodexBar, renderTile,
} from './lib/quota-core.mjs';
import { SOURCES, parseSource, marketNeeds, parseSpot, parseFxRate, parseWeather, mergeField } from './lib/monitor-core.mjs';
import { nextBackoff } from './lib/quota-core.mjs';
import {
  CLIPROXY_DEFAULTS, cliproxyNeeds, cliproxyBase, normalizeRecord, estimateCost, emptyLedger, addToLedger, pruneLedger,
  buildView, normalizeAuthFiles, claudeQuotaFromAuthFiles,
} from './lib/cliproxy-core.mjs';

const CACHE_DIR = path.join(os.homedir(), 'Library/Caches/touchbar-layers');
const CACHE_FILE = path.join(CACHE_DIR, 'quota.json');
const MONITOR_FILE = path.join(CACHE_DIR, 'monitor.json');
const CLIPROXY_FILE = path.join(CACHE_DIR, 'cliproxy.json');
const CLIPROXY_LEDGER = path.join(CACHE_DIR, 'cliproxy-ledger.json');
const SUPPORT_DIR = path.join(os.homedir(), 'Library/Application Support/touchbar-layers');
const CLAUDE_STATUSLINE_FILE = path.join(CACHE_DIR, 'claude-statusline.json');
const SETTINGS_FILE = new URL('./config/settings.json', import.meta.url);
const PROFILES_FILE = new URL('./config/profiles.json', import.meta.url);
const CODEX_FALLBACKS = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/Codex.app/Contents/Resources/codex',
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex',
];

function parseArgs(argv) {
  const a = { interval: 300, claudeSource: 'statusline', codexSource: 'app-server' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => argv[++i];
    if (k === '--once') a.once = true;
    else if (k === '--daemon') a.daemon = true;
    else if (k === '--interval') a.interval = Math.max(300, Number(next()) || 300);
    else if (k === '--widget') a.widget = next();
    else if (k === '--json') a.json = true;
    else if (k === '--claude-source') a.claudeSource = next();
    else if (k === '--codex-source') a.codexSource = next();
    else if (k === '--codex-bin') a.codexBin = next();
    else if (k === '--only') a.only = next();
    else if (k === '--help' || k === '-h') a.help = true;
  }
  a.codexBin ??= process.env.TBL_CODEX_BIN;
  return a;
}

// ---------- кэш ----------
async function readCache() {
  try { return JSON.parse(await fs.readFile(CACHE_FILE, 'utf8')); } catch { return { version: 1, providers: {} }; }
}
async function writeCache(c) {
  await fs.mkdir(CACHE_DIR, { recursive: true });
  const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(c, null, 2), { mode: 0o600 });
  await fs.rename(tmp, CACHE_FILE);
}

// Успех заменяет окна; ошибка оставляет прошлые окна и прошлый fetchedAt, ставит error.
function merge(prev, result, now) {
  const base = prev ?? {};
  if (result.ok) {
    return { ...base, windows: result.windows, plan: result.plan ?? base.plan ?? null, fetchedAt: result.fetchedAt ?? new Date(now).toISOString(), error: null, source: result.source };
  }
  return { ...base, windows: base.windows ?? [], error: result.error, errorAt: new Date(now).toISOString(), source: result.source };
}

// ---------- helpers ----------
function run(cmd, args, { timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 4 << 20, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, killed: !!err?.killed, stdout, stderr });
    });
  });
}

async function which(name) {
  for (const dir of (process.env.PATH || '').split(':')) {
    const p = path.join(dir, name);
    if (dir && existsSync(p)) return p;
  }
  return null;
}

// ---------- Claude: строка состояния Claude Code (основной источник) ----------
// Файл пишет scripts/claude-statusline.mjs, когда Claude Code обновляет строку состояния.
async function fetchClaudeStatusline() {
  let d;
  try { d = JSON.parse(await fs.readFile(CLAUDE_STATUSLINE_FILE, 'utf8')); } catch { return (await fetchClaudeProxy()) ?? { ok: false, error: 'no_statusline_yet', source: 'statusline' }; }
  const { windows } = normalizeClaude(claudeStatuslineToUsage(d.rate_limits));
  if (!windows.length) return (await fetchClaudeProxy()) ?? { ok: false, error: 'no_windows', source: 'statusline' };
  return { ok: true, windows, source: 'statusline', fetchedAt: d.capturedAt };
}
// Fallback when Claude Code reports no limits (for example it runs through CLIProxyAPI): the limits
// the proxy saw in Anthropic's response headers, saved by collectCliproxy in cliproxy.json.
async function fetchClaudeProxy() {
  let q;
  try { q = JSON.parse(await fs.readFile(CLIPROXY_FILE, 'utf8')).claudeQuota; } catch { return null; }
  if (!q?.rate_limits) return null;
  const { windows } = normalizeClaude(claudeStatuslineToUsage(q.rate_limits));
  if (!windows.length) return null;
  return { ok: true, windows, source: 'cliproxy', fetchedAt: q.observedAt };
}
async function statuslineMtime() {
  try { return (await fs.stat(CLAUDE_STATUSLINE_FILE)).mtimeMs; } catch { return 0; }
}

// ---------- Codex: app-server JSON-RPC по stdio ----------
async function codexBin(args) {
  if (args.codexBin) return args.codexBin;
  return (await which('codex')) ?? CODEX_FALLBACKS.find((p) => existsSync(p)) ?? null;
}

async function fetchCodexAppServer(args) {
  const bin = await codexBin(args);
  if (!bin) return { ok: false, error: 'codex_not_found', source: 'app-server' };
  return new Promise((resolve) => {
    const p = spawn(bin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    let done = false;
    const finish = (r) => { if (done) return; done = true; clearTimeout(t); try { p.kill(); } catch {} resolve(r); };
    const t = setTimeout(() => finish({ ok: false, error: 'timeout', source: 'app-server' }), 20000);
    const send = (o) => { try { p.stdin.write(JSON.stringify(o) + '\n'); } catch {} };
    p.on('error', () => finish({ ok: false, error: 'spawn_failed', source: 'app-server' }));
    p.on('exit', () => finish({ ok: false, error: 'exited', source: 'app-server' }));
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) {
          if (m.error) return finish({ ok: false, error: 'init_failed', source: 'app-server' });
          send({ method: 'initialized' });
          send({ method: 'account/rateLimits/read', id: 2 });
        } else if (m.id === 2) {
          if (m.error) return finish({ ok: false, error: 'rpc_error', source: 'app-server' });
          const { windows, plan } = normalizeCodex(m.result);
          finish(windows.length ? { ok: true, windows, plan, source: 'app-server' } : { ok: false, error: 'no_windows', source: 'app-server' });
        }
      }
    });
    send({ method: 'initialize', id: 1, params: { clientInfo: { name: 'touchbar-layers', title: 'TouchBar Layers', version: '0.1.0' } } });
  });
}

// ---------- CodexBar ----------
async function fetchCodexBar(provider) {
  const bin = (await which('codexbar')) ?? ['/opt/homebrew/bin/codexbar', '/usr/local/bin/codexbar'].find((p) => existsSync(p));
  if (!bin) return { ok: false, error: 'codexbar_not_found', source: 'codexbar' };
  const r = await run(bin, ['usage', '--provider', provider, '--format', 'json', '--json-only'], { timeout: 30000 });
  const codes = { 2: 'provider_missing', 3: 'parse_error', 4: 'timeout' };
  if (r.code !== 0) return { ok: false, error: codes[r.code] ?? `exit_${r.code}`, source: 'codexbar' };
  let j; try { j = JSON.parse(r.stdout); } catch { return { ok: false, error: 'bad_json', source: 'codexbar' }; }
  const entry = Array.isArray(j) ? j.find((e) => e.provider === provider) ?? j[0] : j;
  const { windows } = normalizeCodexBar(entry);
  return windows.length ? { ok: true, windows, source: 'codexbar' } : { ok: false, error: 'no_windows', source: 'codexbar' };
}

// ---------- Monitor: курсы и погода ----------
async function getJson(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'touchbar-layers/0.1' }, signal: AbortSignal.timeout(15000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

// Рабочая копия настроек и раскладки — в Application Support (её читает и приложение); иначе из репозитория.
async function readSettings() {
  for (const f of [path.join(SUPPORT_DIR, 'settings.json'), SETTINGS_FILE]) {
    try { return JSON.parse(await fs.readFile(f, 'utf8')); } catch {}
  }
  return {};
}
async function readProfiles() {
  for (const f of [path.join(SUPPORT_DIR, 'profiles.json'), PROFILES_FILE]) {
    try { return JSON.parse(await fs.readFile(f, 'utf8')).profiles ?? []; } catch {}
  }
  return [];
}

async function writeJsonAtomic(file, data) {
  await fs.mkdir(CACHE_DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
  await fs.rename(tmp, file);
}

async function collectMonitor() {
  const now = Date.now();
  let prev = {};
  try { prev = JSON.parse(await fs.readFile(MONITOR_FILE, 'utf8')); } catch {}
  const settings = await readSettings();
  // Место для погоды: автоопределение (location.json от приложения, если включено и свежее) или город из настроек.
  let w = settings.weather ?? {};
  if (settings.location?.auto) {
    try {
      const loc = JSON.parse(await fs.readFile(path.join(os.homedir(), 'Library/Application Support/touchbar-layers/location.json'), 'utf8'));
      if (Number.isFinite(loc.lat) && Number.isFinite(loc.lon) && Date.now() - Date.parse(loc.at) < 7 * 86400_000) {
        w = { name: null, lat: Math.round(loc.lat * 10) / 10, lon: Math.round(loc.lon * 10) / 10 };
      }
    } catch {}
  }
  // Курсы: только те, что стоят плитками в раскладке пользователя (profiles.json).
  const need = marketNeeds(await readProfiles());
  const [cryptoJ, fxJ, wJ] = await Promise.all([
    Promise.all(need.crypto.map((s) => getJson(SOURCES.crypto(s)))),
    Promise.all(need.fxBases.map((b) => getJson(SOURCES.fxBase(b)))),
    Number.isFinite(w.lat) && Number.isFinite(w.lon) ? getJson(SOURCES.weather(w.lat, w.lon)) : null,
  ]);
  const wx = parseWeather(wJ);
  const out = { version: 2 };
  for (const src of need.sources) {
    const q = parseSource(src);
    const v = q.kind === 'crypto'
      ? parseSpot(cryptoJ[need.crypto.indexOf(q.sym)], q.sym)
      : parseFxRate(fxJ[need.fxBases.indexOf(q.base)], q.base, q.quote);
    out[src] = mergeField(prev[src], v, now);
  }
  Object.assign(out, {
    tempC: mergeField(prev.tempC, wx?.tempC ?? null, now),
    weatherCode: mergeField(prev.weatherCode, wx?.code ?? null, now),
    isDay: mergeField(prev.isDay, wx?.isDay ?? null, now),
    weatherPlace: w.name ?? null,
    updatedAt: new Date(now).toISOString(),
  });
  await fs.mkdir(CACHE_DIR, { recursive: true });
  const tmp = `${MONITOR_FILE}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(out, null, 2), { mode: 0o600 });
  await fs.rename(tmp, MONITOR_FILE);
  return out;
}

// ---------- CLIProxyAPI: usage queue -> local ledger -> tile views ----------
// Runs only when a cliproxy tile is in the layout. The queue is drained on every daemon tick (15 s):
// the proxy keeps records for redis-usage-queue-retention-seconds only (60 s by default), and
// reading them removes them.
//
// Storage: every drained page is appended at once to a journal (cliproxy-journal-<gen>.jsonl), so a
// restart loses at most the page in flight. Every 5 minutes the journal is folded into the ledger
// snapshot (cliproxy-ledger.json), which records the next generation; only then is the old journal
// deleted. A journal whose generation the snapshot has passed is never replayed, so nothing is
// counted twice. A lock file keeps a manual --once run and the daemon from working at the same time.
//
// The management key is read from a file (or TBL_CLIPROXY_KEY) and is never logged or cached.
// After a rejected key, a ban or a disabled management API the collector backs off (5 min, doubling
// to 1 h): CLIProxyAPI bans a client for 30 minutes after five failed key checks in a row. Other
// errors (network, 5xx) are retried on the next tick, because waiting would let the proxy drop records.
// The backoff is saved in cliproxy.json, so a restart (long press = launchctl kickstart) does not reset
// it; saving a new key file (another mtime) clears it.
const cpState = { loaded: false, backoffMs: 0, backoffUntil: 0, keyMtime: 0, lastFull: 0 };
const QUEUE_PAGE = 200;
const MAX_RESPONSE_BYTES = 8 << 20;
const SNAPSHOT_EVERY_MS = 300_000;
const BACKOFF_ERRORS = new Set(['unauthorized', 'banned', 'remote_off', 'rate_limited', 'not_found']);
const CLIPROXY_LOCK = path.join(CACHE_DIR, 'cliproxy.lock');
const journalFile = (gen) => path.join(CACHE_DIR, `cliproxy-journal-${gen}.jsonl`);
// Read once and removed from the environment, so the codex and codexbar child processes never inherit it.
const ENV_KEY = process.env.TBL_CLIPROXY_KEY?.trim() || null;
delete process.env.TBL_CLIPROXY_KEY;

const expandHome = (p) => (String(p).startsWith('~/') ? path.join(os.homedir(), String(p).slice(2)) : String(p));

// The key file must be readable by its owner only (chmod 600), like an SSH key.
async function cliproxyKey(cfg) {
  if (ENV_KEY) return { key: ENV_KEY, mtime: 0 };
  const file = expandHome(cfg.managementKeyFile);
  try {
    const st = await fs.stat(file);
    if (st.mode & 0o077) return { key: null, mtime: st.mtimeMs, error: 'key_perms' };
    return { key: (await fs.readFile(file, 'utf8')).trim() || null, mtime: st.mtimeMs };
  } catch { return { key: null, mtime: 0 }; }
}

async function cliproxyGet(base, key, route) {
  try {
    const r = await fetch(base + route, {
      headers: { Authorization: `Bearer ${key}`, 'User-Agent': 'touchbar-layers/0.1' },
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (r.status === 401 || r.status === 403) {
      // CLIProxyAPI answers 403 for a ban and for remote access being off; the body says which.
      const text = (await r.text().catch(() => '')).slice(0, 512).toLowerCase();
      if (text.includes('banned')) return { error: 'banned' };
      if (text.includes('remote management disabled')) return { error: 'remote_off' };
      return { error: 'unauthorized' };
    }
    if (r.status === 404) return { error: 'not_found' };
    if (r.status === 429) return { error: 'rate_limited' };
    if (!r.ok) return { error: `http_${r.status}` };
    if (Number(r.headers.get('content-length')) > MAX_RESPONSE_BYTES) return { error: 'too_large' };
    const text = await r.text();
    if (text.length > MAX_RESPONSE_BYTES) return { error: 'too_large' };
    return { data: JSON.parse(text) };
  } catch { return { error: 'unreachable' }; }
}

// O_EXCL lock with the owner's pid; a lock left by a dead process is taken over.
async function withCliproxyLock(fn) {
  await fs.mkdir(CACHE_DIR, { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const h = await fs.open(CLIPROXY_LOCK, 'wx', 0o600);
      await h.writeFile(String(process.pid));
      await h.close();
      try { return await fn(); } finally { await fs.unlink(CLIPROXY_LOCK).catch(() => {}); }
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
      const pid = Number(await fs.readFile(CLIPROXY_LOCK, 'utf8').catch(() => ''));
      let alive = false;
      try { if (pid > 0) { process.kill(pid, 0); alive = true; } } catch (k) { alive = k?.code === 'EPERM'; }
      if (alive) return null;
      await fs.unlink(CLIPROXY_LOCK).catch(() => {});
    }
  }
  return null;
}

// Snapshot plus the journal of its generation. Journals of older generations are already folded in.
async function loadLedger() {
  let ledger = null;
  try { ledger = JSON.parse(await fs.readFile(CLIPROXY_LEDGER, 'utf8')); } catch {}
  if (ledger?.version !== 1 || !ledger.buckets || typeof ledger.buckets !== 'object') ledger = emptyLedger();
  ledger.gen = Number.isInteger(ledger.gen) ? ledger.gen : 0;
  for (const name of await fs.readdir(CACHE_DIR).catch(() => [])) {
    const m = /^cliproxy-journal-(\d{1,12})\.jsonl$/.exec(name);
    if (m && Number(m[1]) !== ledger.gen) await fs.unlink(path.join(CACHE_DIR, name)).catch(() => {});
  }
  let journalBytes = 0;
  try {
    const text = await fs.readFile(journalFile(ledger.gen), 'utf8');
    journalBytes = text.length;
    const recs = [];
    for (const line of text.split('\n')) { try { if (line) recs.push(JSON.parse(line)); } catch {} }
    addToLedger(ledger, recs);
  } catch {}
  return { ledger, journalBytes };
}

async function saveSnapshot(ledger, now, retainDays) {
  const old = ledger.gen;
  pruneLedger(ledger, now, retainDays);
  ledger.gen = old + 1;
  ledger.savedAt = now;
  await writeJsonAtomic(CLIPROXY_LEDGER, ledger);
  await fs.unlink(journalFile(old)).catch(() => {});
}

async function collectCliproxy({ full = true } = {}) {
  const need = cliproxyNeeds(await readProfiles());
  if (!need.enabled) return null;
  return withCliproxyLock(() => collectCliproxyLocked(need, full));
}

async function collectCliproxyLocked(need, full) {
  const user = (await readSettings()).cliproxy ?? {};
  const cfg = { ...CLIPROXY_DEFAULTS, ...user, retainDays: Math.min(400, Math.max(1, Number(user.retainDays) || CLIPROXY_DEFAULTS.retainDays)) };
  const now = Date.now();
  let prev = {};
  try { prev = JSON.parse(await fs.readFile(CLIPROXY_FILE, 'utf8')); } catch {}
  const { ledger, journalBytes } = await loadLedger();
  let accounts = prev.accounts ?? {};
  let claudeQuota = prev.claudeQuota ?? null;
  let statsOff = prev.statsOff ?? false;
  let error = null;
  let contacted = false;
  let added = 0;
  if (!cpState.loaded) {
    cpState.loaded = true;
    cpState.backoffMs = Number(prev.backoff?.ms) || 0;
    cpState.backoffUntil = Number(prev.backoff?.until) || 0;
    cpState.keyMtime = Number(prev.backoff?.keyMtime) || 0;
  }
  const { key, mtime, error: keyError } = await cliproxyKey(cfg);
  if (mtime !== cpState.keyMtime) { cpState.keyMtime = mtime; cpState.backoffMs = 0; cpState.backoffUntil = 0; }
  const base = cliproxyBase(cfg);
  if (!base) error = 'bad_url';
  else if (!key) error = keyError ?? 'no_key';
  else if (now < cpState.backoffUntil) error = prev.error ?? 'backoff';
  else {
    for (let page = 0; page < 50; page++) {
      const r = await cliproxyGet(base, key, `/v0/management/usage-queue?count=${QUEUE_PAGE}`);
      if (r.error) { error = r.error; break; }
      contacted = true;
      const recs = (Array.isArray(r.data) ? r.data : []).map((x) => normalizeRecord(x, now)).filter(Boolean);
      for (const rec of recs) rec.cost = estimateCost(rec, cfg.pricing);
      if (recs.length) {
        await fs.appendFile(journalFile(ledger.gen), recs.map((x) => JSON.stringify(x)).join('\n') + '\n', { mode: 0o600 });
        addToLedger(ledger, recs);
        added += recs.length;
      }
      if (!Array.isArray(r.data) || r.data.length < QUEUE_PAGE) break;
    }
    if (contacted && (full || now - cpState.lastFull >= SNAPSHOT_EVERY_MS)) {
      cpState.lastFull = now;
      const a = await cliproxyGet(base, key, '/v0/management/auth-files');
      if (a.data) { accounts = normalizeAuthFiles(a.data); claudeQuota = claudeQuotaFromAuthFiles(a.data, now); }
      // A key revoked between calls must back off here too, or each pass adds failed key checks.
      const s = BACKOFF_ERRORS.has(a.error) ? a : await cliproxyGet(base, key, '/v0/management/usage-statistics-enabled');
      const on = s.data?.['usage-statistics-enabled'];
      if (typeof on === 'boolean') statsOff = !on;
      error ??= [a.error, s.error].find((e) => BACKOFF_ERRORS.has(e)) ?? null;
    }
    if (BACKOFF_ERRORS.has(error)) {
      cpState.backoffMs = nextBackoff(cpState.backoffMs);
      cpState.backoffUntil = now + cpState.backoffMs;
    } else if (!error) {
      cpState.backoffMs = 0;
      cpState.backoffUntil = 0;
    }
  }

  const due = full || now - (Number(ledger.savedAt) || 0) >= SNAPSHOT_EVERY_MS || journalBytes > (4 << 20);
  if (due && (added > 0 || journalBytes > 0 || !ledger.savedAt)) await saveSnapshot(ledger, now, cfg.retainDays);
  else pruneLedger(ledger, now, cfg.retainDays);

  const views = {};
  for (const v of need.views) {
    const [period, groupBy] = v.split(':');
    views[v] = buildView(ledger, period, groupBy, now, accounts);
  }
  const iso = new Date(now).toISOString();
  const out = {
    version: 1,
    fetchedAt: contacted ? iso : prev.fetchedAt ?? null,
    error: error ?? (statsOff ? 'stats_off' : null),
    errorAt: error ? iso : null,
    statsOff,
    evicted: ledger.evicted ?? 0,
    backoff: { ms: cpState.backoffMs, until: cpState.backoffUntil, keyMtime: cpState.keyMtime },
    accounts,
    claudeQuota,
    views,
    updatedAt: iso,
  };
  await writeJsonAtomic(CLIPROXY_FILE, out);
  return out;
}

// ---------- цикл ----------
async function collect(args) {
  const now = Date.now();
  const cache = await readCache();
  cache.providers ??= {};
  const want = (p) => !args.only || args.only === p;

  const tasks = [];
  // The proxy pass runs first: the Claude tile can fall back to the limits it saves.
  const cpTask = want('cliproxy') ? collectCliproxy({ full: true }).catch((e) => console.error('cliproxy failed:', e?.message)) : null;
  if (want('claude')) {
    tasks.push((async () => {
      await cpTask;
      if (args.claudeSource === 'statusline') {
        cache.providers.claude = merge(cache.providers.claude, await fetchClaudeStatusline(), now);
      } else if (args.claudeSource === 'codexbar') {
        cache.providers.claude = merge(cache.providers.claude, await fetchCodexBar('claude'), now);
      }
    })());
  }
  if (want('codex')) {
    tasks.push((async () => {
      const r = args.codexSource === 'codexbar' ? await fetchCodexBar('codex') : await fetchCodexAppServer(args);
      cache.providers.codex = merge(cache.providers.codex, r, now);
    })());
  }
  if (want('monitor')) tasks.push(collectMonitor().catch((e) => console.error('monitor failed:', e?.message)));
  if (cpTask) tasks.push(cpTask);
  await Promise.all(tasks);
  cache.version = 1;
  cache.updatedAt = new Date(now).toISOString();
  await writeCache(cache);
  return cache;
}

function summary(cache) {
  const out = {};
  for (const [k, p] of Object.entries(cache.providers ?? {})) {
    out[k] = { error: p.error ?? null, fetchedAt: p.fetchedAt ?? null, windows: (p.windows ?? []).map((w) => `${w.label}: ${w.remainingPercent}% left, resets ${w.resetsAt ?? '?'}`) };
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: ai-quota.mjs --once | --daemon [--interval 300] | --widget claude|codex | --json');
    return;
  }
  if (args.widget) {
    const cache = await readCache();
    const name = args.widget === 'codex' ? 'Codex' : 'Claude';
    const staleAfterMs = 30 * 60_000;
    const tile = renderTile(name, cache.providers?.[args.widget], { staleAfterMs });
    delete tile.color;
    process.stdout.write(JSON.stringify(tile));
    return;
  }
  if (args.json) { console.log(JSON.stringify(await readCache(), null, 2)); return; }
  if (args.daemon) {
    // Полный опрос раз в interval; файл строки состояния Claude проверяем каждые 15 с (он локальный, сеть не нужна).
    let seen = await statuslineMtime();
    for (;;) {
      try { await collect(args); } catch (e) { console.error(new Date().toISOString(), 'collect failed:', e?.message); }
      const until = Date.now() + args.interval * 1000;
      while (Date.now() < until) {
        await new Promise((r) => setTimeout(r, 15_000));
        const m = await statuslineMtime();
        if (args.claudeSource === 'statusline' && m !== seen) {
          seen = m;
          try { await collect({ ...args, only: 'claude' }); } catch (e) { console.error('claude refresh failed:', e?.message); }
        }
        try { await collectCliproxy({ full: false }); } catch (e) { console.error('cliproxy refresh failed:', e?.message); }
      }
    }
  }
  const cache = await collect(args);
  const out = summary(cache);
  try {
    const cp = JSON.parse(await fs.readFile(CLIPROXY_FILE, 'utf8'));
    out.cliproxy = { error: cp.error, fetchedAt: cp.fetchedAt, views: Object.fromEntries(Object.entries(cp.views ?? {})
      .map(([k, v]) => [k, `${v.total.requests} requests, ${v.total.tokens.total} tokens, cost ${v.total.costUsd ?? 'n/a'}`])) };
  } catch {}
  console.log(JSON.stringify(out, null, 2));
}

main().catch((e) => { console.error('fatal:', e?.message); process.exit(1); });
