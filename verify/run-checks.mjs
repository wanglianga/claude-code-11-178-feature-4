#!/usr/bin/env node
/*
 * 题 178-4「双屏沟通工具 · 历史表达检索与引用」修复验证套件
 *
 * 用全新浏览器上下文（全新会话、无存储）在 390×844 Chromium 中驱动两块屏，
 * 两块屏置于同一 BrowserContext（同一浏览器会话，BroadcastChannel 互通）：
 *   T1 两块屏冷开均不取得任何复盘资料（/archive-status、/archive-search、
 *      /archive-correction、/archive.json 一个请求都不能有）；
 *   T2 相同文字的两次确认是两条独立记录（EV-1042 / EV-2042），按事件编号选中；
 *   T3 快速改查竞态：先查「喝水」（服务端注入 240ms 慢响应）立即改查「请等」，
 *      慢响应回来后不得顶掉现查结果；
 *   T4 选中由「喝水」更正为「温水」的 EV-3042 并实际引用，引用带事件编号、
 *      当次有效文本、版号，搭档屏收到同一份快照；
 *   T5 选中期间新更正到达：焦点仍锁定同一事件，新引用送达「常温水」v3，
 *      此前已送出的「温水」v2 快照不变、仍可核回；更正幂等；
 *   T6 宽词「其他表达」命中 5,996 条：结果集首次可选 ≤350ms；整个查看期间
 *      实际挂载的结果条目始终 ≤80；末项 EV-5999 可实际滚动到位并打开；
 *   T7 交付核对：搭档收到的引用与服务端原记录逐条对应。
 *
 * 运行：node verify/run-checks.mjs
 * 环境变量：LAB_URL=http://127.0.0.1:PORT 复用已启动的服务器；
 *           PYTHON_BIN=/path/to/python  指定 Python。
 * 产物：reports/verification-report.json、reports/验证报告.md、
 *       reports/server-requests.jsonl、reports/screenshots/*.png
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 兼容全局安装的 Playwright（容器内 /opt/node-22/lib/node_modules）与本地 npm 安装。
// 全局包是 CJS 入口（module.exports 即 Playwright 实例），统一用 createRequire 直取。
const require = createRequire(import.meta.url);
let chromium;
for (const pwPath of [
  'playwright',
  ...['/opt/node-22/lib/node_modules', '/usr/lib/node_modules'].map((p) => `${p}/playwright`),
]) {
  try { chromium = require(pwPath).chromium; if (chromium) break; } catch { /* 试下一个路径 */ }
}
if (!chromium) throw new Error('未找到可用的 Playwright，请确认容器内置 Playwright 或在 verify/ 执行 npm i');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPORT_DIR = join(ROOT, 'reports');
const SHOT_DIR = join(REPORT_DIR, 'screenshots');
mkdirSync(SHOT_DIR, { recursive: true });
const SERVER_LOG = join(REPORT_DIR, 'server-requests.jsonl');
writeFileSync(SERVER_LOG, '');

const VIEWPORT = { width: 390, height: 844 };
const FIRST_SELECTABLE_BUDGET_MS = 350;
const MOUNTED_HARD_LIMIT = 80;
const REVIEW_PATHS = ['/archive-status', '/archive-search', '/archive-correction', '/archive.json'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const report = {
  question_id: '178-4',
  startedAt: new Date().toISOString(),
  durationMs: 0,
  server: {},
  browser: {},
  viewport: VIEWPORT,
  measurements: {},
  checks: [],
  scenarios: [],
  consoleErrors: [],
};

function check(id, name, ok, detail = '') {
  const c = { id, name, ok: !!ok, detail: String(detail ?? '') };
  report.checks.push(c);
  console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${id}  ${name}${detail ? `  | ${detail}` : ''}`);
  return c;
}
function scenario(id, name) {
  const s = { id, name, checks: [], timings: {}, records: {} };
  report.scenarios.push(s);
  return s;
}
function scheck(s, id, name, ok, detail = '') {
  const c = { id, name, ok: !!ok, detail: String(detail ?? '') };
  s.checks.push(c);
  check(`${s.id}.${id}`, name, ok, detail);
  return c;
}

/* ---------------- 启动 / 连接服务器 ---------------- */
let serverProc = null;
let base = process.env.LAB_URL || '';
let serverErr = '';

if (!base) {
  const py = process.env.PYTHON_BIN || '/opt/python-3.12/bin/python3';
  serverProc = spawn(py, [join(ROOT, 'lab.py'), join(ROOT, 'dist'),
    '--host', '127.0.0.1', '--port', '0', '--log', SERVER_LOG], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProc.stdout.on('data', (d) => {
    const m = d.toString().match(/https?:\/\/127\.0\.0\.1:(\d+)/);
    if (m && !base) base = `http://127.0.0.1:${m[1]}`;
  });
  serverProc.stderr.on('data', (d) => { serverErr += d.toString(); });
  process.on('exit', () => { try { serverProc && serverProc.kill('SIGTERM'); } catch { /* noop */ } });
}

const tStart = Date.now();
for (let i = 0; i < 200 && !base; i++) await sleep(100);
if (!base) {
  console.error('服务器未启动。stderr:\n', serverErr);
  process.exit(2);
}
for (let i = 0; i < 100; i++) {
  try {
    const r = await fetch(`${base}/healthz`);
    if (r.ok) break;
  } catch { /* 等 */ }
  await sleep(100);
}
report.server = { base, spawned: !process.env.LAB_URL, log: SERVER_LOG };
console.log(`\n=== 题178-4 历史表达检索与引用验证（${VIEWPORT.width}×${VIEWPORT.height}）===\n服务器: ${base}\n`);

const browser = await chromium.launch({
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
});
report.browser = { name: 'chromium', version: browser.version(), executablePath: chromium.executablePath() };

// 两块屏共用一个 BrowserContext：等价于“同一个浏览器会话中的两个页面”，
// BroadcastChannel 跨页面即时互通。
const context = await browser.newContext({ viewport: VIEWPORT, locale: 'zh-CN' });

async function openPage(path, label) {
  const page = await context.newPage();
  const requests = [];
  page.on('request', (req) => {
    let u;
    try { u = new URL(req.url()); } catch { return; }
    requests.push({ method: req.method(), path: u.pathname, query: u.search, t: performance.now() });
  });
  page.on('pageerror', (err) => report.consoleErrors.push({ page: label, kind: 'pageerror', message: err.message }));
  page.on('console', (msg) => {
    if (msg.type() === 'error') report.consoleErrors.push({ page: label, kind: 'console.error', message: msg.text() });
  });
  await page.goto(new URL(base + path).toString(), { waitUntil: 'load' });
  return { page, requests, label };
}
const shot = async (page, name) => {
  try { await page.screenshot({ path: join(SHOT_DIR, `${name}.png`), fullPage: false }); } catch { /* noop */ }
};
const reviewRequests = (sess) => sess.requests.filter((r) => REVIEW_PATHS.includes(r.path));
const appState = (page) => page.evaluate(() => window.__appState ? {
  selectedId: window.__appState.selectedId,
  query: window.__appState.query,
  matchCount: window.__appState.matchCount,
  mountedCount: window.__appState.mountedCount,
  mountedMax: window.__appState.mountedMax,
} : null);
const searchRuns = (page) => page.evaluate(() => window.__searchRuns.map((r) => ({ ...r, startAt: undefined })));
const selectedBox = (page) => page.evaluate(() => document.getElementById('selected')?.innerText || '');
const statusText = (page) => page.evaluate(() => document.getElementById('status')?.textContent || '');
const peerRefs = (peer) => peer.page.evaluate(() => window.__peerRefs.map((r) => ({ ...r })));
const fillAndSearch = async (page, query) => page.evaluate((q) => {
  const input = document.getElementById('query');
  input.value = q;
  document.getElementById('search').click(); // 页内同步派发，时间戳由应用在 performance 时钟内打
}, query);

try {

/* =====================================================================
 * T1 冷开：两块屏都不得取得复盘资料
 * =================================================================== */
{
  const s = scenario('T1', '双屏冷开不取得复盘资料');
  const self = await openPage('/', 'T1-本人屏');
  const peer = await openPage('/?peer', 'T1-搭档屏');
  await self.page.waitForFunction(() => window.__boardReady === true, null, { timeout: 5000 });
  await peer.page.waitForFunction(() => window.__boardReady === true, null, { timeout: 5000 });
  await sleep(500); // 留出延迟请求的观察窗口

  const selfBad = reviewRequests(self);
  const peerBad = reviewRequests(peer);
  s.records = {
    selfRequestPaths: [...new Set(self.requests.map((r) => r.path))],
    peerRequestPaths: [...new Set(peer.requests.map((r) => r.path))],
  };
  scheck(s, 'self-no-review-on-cold', '本人屏冷开不请求任何复盘资料', selfBad.length === 0,
    selfBad.map((r) => r.path).join(',') || '无 /archive-* 请求');
  scheck(s, 'peer-no-review-on-cold', '搭档屏冷开不请求任何复盘资料', peerBad.length === 0,
    peerBad.map((r) => r.path).join(',') || '无 /archive-* 请求');
  const selfTitle = await self.page.innerText('h1');
  const peerTitle = await peer.page.innerText('h1');
  scheck(s, 'shells-rendered', '两块屏外壳正常渲染',
    selfTitle.includes('会话回看') && peerTitle.includes('搭档收到的引用'),
    `本人="${selfTitle}" / 搭档="${peerTitle}"`);
  await shot(self.page, 'T1-self'); await shot(peer.page, 'T1-peer');
  // 后续场景复用这两个页面（同一会话）
  globalThis.__self = self; globalThis.__peer = peer;
}

/* =====================================================================
 * T2 相同文字两条记录独立，按事件编号选中（不按文字）
 * =================================================================== */
{
  const s = scenario('T2', '同文两条记录按事件编号独立选中');
  const { page } = globalThis.__self;
  await page.click('#openArchive');
  await page.waitForFunction(() => document.getElementById('archiveState').textContent.includes('6000'));
  await fillAndSearch(page, '喝水');
  await page.waitForFunction(() => window.__appState.matchCount === 3, null, { timeout: 4000 });

  const ids = await page.$$eval('#results li', (lis) => lis.map((li) => li.dataset.eventId));
  scheck(s, 'three-water-rows', '「喝水」命中 3 条（含已更正的 EV-3042）',
    JSON.stringify(ids) === JSON.stringify(['EV-1042', 'EV-2042', 'EV-3042']), JSON.stringify(ids));

  await page.click('#results li[data-event-id="EV-1042"] button');
  const sel1 = await appState(page);
  await page.click('#results li[data-event-id="EV-2042"] button');
  const sel2 = await appState(page);
  scheck(s, 'same-text-distinct-identity', '同文「喝水」两次确认各自独立、按事件编号选中',
    sel1.selectedId === 'EV-1042' && sel2.selectedId === 'EV-2042',
    `第一次=${sel1.selectedId}，第二次=${sel2.selectedId}`);
  const box = await selectedBox(page);
  scheck(s, 'detail-shows-id-version', '选中详情展示事件编号与版号',
    box.includes('EV-2042') && box.includes('v2'), box.replace(/\n/g, ' / '));
  await shot(page, 'T2-duplicate-text');
}

/* =====================================================================
 * T3 快速改查竞态：喝水（慢）→ 立即请等，旧结果不得顶回
 * =================================================================== */
{
  const s = scenario('T3', '快速改查慢响应不得顶掉现查结果');
  const { page } = globalThis.__self;
  await page.evaluate(() => {
    const input = document.getElementById('query');
    input.value = '喝水';
    document.getElementById('search').click();   // 服务端对「喝水」注入 240ms 慢响应
    input.value = '请等';
    document.getElementById('search').click();   // 立即改查，序号护栏应丢弃上一份慢响应
  });
  await page.waitForFunction(() => window.__appState.query === '请等' && window.__appState.matchCount === 1,
    null, { timeout: 4000 });
  const immediate = await appState(page);
  // 越过慢响应返回点（240ms）后再观察，结果必须仍是「请等」
  await sleep(450);
  const afterSlow = await appState(page);
  const visibleIds = await page.$$eval('#results li', (lis) => lis.map((li) => li.dataset.eventId));
  const runs = await searchRuns(page);
  s.timings.searchRuns = runs;
  scheck(s, 'current-query-wins', '现查「请等」结果立即生效（1 条 EV-5042）',
    immediate.query === '请等' && immediate.matchCount === 1 && JSON.stringify(visibleIds) === '["EV-5042"]',
    JSON.stringify(immediate) + ' ' + JSON.stringify(visibleIds));
  scheck(s, 'stale-response-ignored', '慢响应返回后旧「喝水」结果不回顶',
    afterSlow.query === '请等' && afterSlow.matchCount === 1,
    `慢响应后 query=${afterSlow.query} count=${afterSlow.matchCount}`);
  scheck(s, 'two-sequenced-runs', '两次检索各自留痕且序号递增',
    runs.length >= 2 && runs.at(-1).query === '请等' && runs.at(-1).seq > runs.at(-2).seq,
    JSON.stringify(runs.map((r) => ({ q: r.query, seq: r.seq }))));
  await shot(page, 'T3-race');
}

/* =====================================================================
 * T4 选中 EV-3042（喝水→温水）并实际引用；双方收到同一快照
 * =================================================================== */
{
  const s = scenario('T4', '选中更正事件并实际引用（编号/有效文本/版号）');
  const self = globalThis.__self;
  const peer = globalThis.__peer;
  const { page } = self;
  await fillAndSearch(page, '喝水');
  await page.waitForFunction(() => window.__appState.matchCount === 3, null, { timeout: 4000 });
  await page.click('#results li[data-event-id="EV-3042"] button');
  const boxBefore = await selectedBox(page);
  scheck(s, 'select-corrected-event', '选中由「喝水」更正为「温水」的 EV-3042',
    boxBefore.includes('EV-3042') && boxBefore.includes('温水') && boxBefore.includes('v2')
    && boxBefore.includes('喝水'), boxBefore.replace(/\n/g, ' / '));

  await page.click('#quote');
  await peer.page.waitForFunction(() => window.__peerRefs.length >= 1, null, { timeout: 4000 });
  const refs = await peerRefs(peer);
  const ref = refs.at(-1);
  s.records.firstReference = ref;
  scheck(s, 'reference-fields', '引用带事件编号、当次有效文本、版号',
    ref.id === 'EV-3042' && ref.text === '温水' && ref.version === 2,
    JSON.stringify({ id: ref.id, text: ref.text, version: ref.version }));
  scheck(s, 'reference-has-chain', '引用附更正链，更正前原文可查看',
    Array.isArray(ref.revisions) && ref.revisions.includes('喝水'), JSON.stringify(ref.revisions));
  const selfCard = await page.$$eval('#references li', (lis) => lis.map((li) => li.innerText.replace(/\n/g, ' / ')));
  const peerCard = await peer.page.$$eval('#references li', (lis) => lis.map((li) => li.innerText.replace(/\n/g, ' / ')));
  scheck(s, 'both-screens-same-snapshot', '本人与搭档两屏展示同一份引用快照',
    selfCard.at(-1).includes('EV-3042') && selfCard.at(-1).includes('温水')
    && peerCard.at(-1) === selfCard.at(-1),
    `本人="${selfCard.at(-1)}" 搭档="${peerCard.at(-1)}"`);
  await shot(page, 'T4-quote-warm'); await shot(peer.page, 'T4-peer-warm');
}

/* =====================================================================
 * T5 选中期间新更正到达：焦点保持、新引用送「常温水」、旧快照可核回
 * =================================================================== */
{
  const s = scenario('T5', '更正到达期间焦点保持与引用版本衔接');
  const self = globalThis.__self;
  const peer = globalThis.__peer;
  const { page } = self;
  const before = await appState(page);
  await page.click('#applyCorrection');
  await page.waitForFunction(() => document.getElementById('status').textContent.includes('常温水'),
    null, { timeout: 4000 });
  const after = await appState(page);
  const box = await selectedBox(page);
  scheck(s, 'focus-stays-on-event', '更正到达后焦点仍锁定同一事件 EV-3042',
    before.selectedId === 'EV-3042' && after.selectedId === 'EV-3042',
    `更正前=${before.selectedId} 更正后=${after.selectedId}`);
  scheck(s, 'detail-updates-in-place', '详情就地刷新为「常温水」v3 且更正链保留原文',
    box.includes('常温水') && box.includes('v3') && box.includes('喝水') && box.includes('温水'),
    box.replace(/\n/g, ' / '));
  // 列表同一事件也就地更新，而不是被替换/丢失
  const liText = await page.textContent('#results li[data-event-id="EV-3042"]');
  scheck(s, 'list-row-updated', '结果列表该行就地显示新当次文本',
    liText.includes('常温水') && liText.includes('EV-3042'), liText.trim());

  // 再次引用：送达 v3「常温水」
  await page.click('#quote');
  await peer.page.waitForFunction(() => window.__peerRefs.length >= 2, null, { timeout: 4000 });
  const refs = await peerRefs(peer);
  const oldRef = refs[0];
  const newRef = refs.at(-1);
  s.records.references = refs;
  scheck(s, 'new-reference-new-version', '新引用送达「常温水」v3',
    newRef.id === 'EV-3042' && newRef.text === '常温水' && newRef.version === 3,
    JSON.stringify({ id: newRef.id, text: newRef.text, version: newRef.version }));
  scheck(s, 'old-reference-still-verifiable', '此前送出的「温水」v2 快照不变、仍可核回',
    oldRef.id === 'EV-3042' && oldRef.text === '温水' && oldRef.version === 2,
    JSON.stringify({ id: oldRef.id, text: oldRef.text, version: oldRef.version }));

  // 更正幂等：再点一次仍停留在 v3，不产生 v4
  await page.click('#applyCorrection');
  await sleep(200);
  const still = await appState(page);
  const row = await page.evaluate(() => window.__appState.row('EV-3042'));
  scheck(s, 'correction-idempotent', '重复接收更正保持 v3 幂等',
    still.selectedId === 'EV-3042' && row.version === 3 && row.revisions.length === 2,
    JSON.stringify(row));
  await shot(page, 'T5-correction-focus'); await shot(peer.page, 'T5-peer-two-refs');
}

/* =====================================================================
 * T6 宽词 5,996 条：350ms 首次可选、挂载 ≤80、末项可打开
 * =================================================================== */
{
  const s = scenario('T6', '宽词检索性能与末项可操作');
  const { page } = globalThis.__self;
  const tWall0 = Date.now();
  await fillAndSearch(page, '其他表达');
  await page.waitForFunction(() => window.__appState.matchCount === 5996, null, { timeout: 8000 });
  await page.waitForSelector('#results li', { timeout: 4000 });
  const wallToFirstRow = Date.now() - tWall0;

  const runs = await searchRuns(page);
  const wideRun = runs.find((r) => r.query === '其他表达');
  s.timings.wideSearch = { ...wideRun, wallToFirstRowMs: wallToFirstRow };
  report.measurements.wideSearchFirstSelectableMs = wideRun.firstSelectableMs;
  scheck(s, 'matches-5996', '宽词「其他表达」实际命中 5,996 条',
    wideRun.count === 5996, `count=${wideRun.count}`);
  scheck(s, 'first-selectable-350', `结果集首次可选 ≤ ${FIRST_SELECTABLE_BUDGET_MS}ms`,
    wideRun.firstSelectableMs <= FIRST_SELECTABLE_BUDGET_MS,
    `应用内测量=${wideRun.firstSelectableMs.toFixed(1)}ms；墙钟至首行=${wallToFirstRow}ms`);

  // 首屏挂载量 + 滚动过程中的挂载峰值
  const initial = await appState(page);
  const samples = [initial.mountedCount];
  for (const target of [0.15, 0.35, 0.55, 0.75, 0.95]) {
    await page.evaluate((ratio) => {
      const w = document.getElementById('resultWindow');
      w.scrollTop = (w.scrollHeight - w.clientHeight) * ratio;
      w.dispatchEvent(new Event('scroll'));
    }, target);
    await sleep(60);
    samples.push((await appState(page)).mountedCount);
  }
  const peak = await page.evaluate(() => window.__appState.mountedMax);
  s.timings.mountedSamples = samples;
  s.timings.mountedMax = peak;
  report.measurements.mountedMax = peak;
  scheck(s, 'mounted-under-80', `整个查看期间实际挂载条目 ≤ ${MOUNTED_HARD_LIMIT}`,
    peak <= MOUNTED_HARD_LIMIT && Math.max(...samples) <= MOUNTED_HARD_LIMIT,
    `峰值=${peak}；采样=${JSON.stringify(samples)}`);

  // 末项实际可打开：点「末项」滚动到位，EV-5999 被真实挂载并可点选
  await page.click('#last');
  await page.waitForSelector('#results li[data-event-id="EV-5999"]', { timeout: 4000 });
  const lastVisible = await page.$eval('#results li[data-event-id="EV-5999"]', (li) => ({
    id: li.dataset.eventId,
    index: li.dataset.index,
    text: li.textContent.trim(),
  }));
  await page.click('#results li[data-event-id="EV-5999"] button');
  const sel = await appState(page);
  const box = await selectedBox(page);
  scheck(s, 'last-item-openable', '末项 EV-5999 实际挂载并可打开（选中详情）',
    lastVisible.id === 'EV-5999' && Number(lastVisible.index) === 5995
    && sel.selectedId === 'EV-5999' && box.includes('EV-5999') && box.includes('其他表达 5999'),
    JSON.stringify(lastVisible) + ' | ' + box.replace(/\n/g, ' / '));
  await shot(page, 'T6-last-item');
}

/* =====================================================================
 * T7 交付核对：搭档收到的引用 ↔ 服务端原记录
 * =================================================================== */
{
  const s = scenario('T7', '双方引用与原记录逐条对应');
  const peer = globalThis.__peer;
  const refs = await peerRefs(peer);
  const waterRows = await (await fetch(`${base}/archive-search?q=${encodeURIComponent('喝水')}`)).json();
  const byId = new Map(waterRows.map((r) => [r.id, r]));
  s.records.peerReferences = refs;
  s.records.serverRows = waterRows;
  const allMapped = refs.every((ref) => byId.has(ref.id));
  scheck(s, 'every-ref-maps-to-record', '搭档收到的每条引用都能对应到服务端原记录',
    allMapped, refs.map((r) => r.id).join(','));
  // 首条引用冻结在 v2「温水」，服务端现已 v3——快照与现态并存且各自正确
  const first = refs[0];
  const serverNow = byId.get('EV-3042');
  scheck(s, 'snapshot-vs-current-record', '首条引用冻结 v2 温水；服务端原记录已演进到 v3 常温水且更正链完整',
    first.version === 2 && first.text === '温水'
    && serverNow.version === 3 && serverNow.current === '常温水'
    && JSON.stringify(serverNow.revisions) === JSON.stringify(['喝水', '温水']),
    `引用=${first.text} v${first.version}；服务端=${serverNow.current} v${serverNow.version}`);
  await shot(peer.page, 'T7-peer-final');
}

} catch (e) {
  report.fatalError = String(e && e.stack ? e.stack : e);
  check('FATAL', '验证流程无未捕获异常（报告仍生成）', false, e.message || String(e));
  console.error('验证流程中断:', e);
}

/* ---------------- 服务端请求日志汇总 ---------------- */
try {
  const lines = readFileSync(SERVER_LOG, 'utf8').trim().split('\n').filter(Boolean);
  report.serverTiming = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
} catch { /* noop */ }

report.finishedAt = new Date().toISOString();
report.durationMs = Date.now() - tStart;
check('CONSOLE', '无浏览器控制台错误', report.consoleErrors.length === 0,
  report.consoleErrors.map((e) => `[${e.page}] ${e.message}`).join('；') || '无');
const failed = report.checks.filter((c) => !c.ok);
report.summary = { total: report.checks.length, passed: report.checks.length - failed.length, failed: failed.length };

writeFileSync(join(REPORT_DIR, 'verification-report.json'), JSON.stringify(report, null, 2), 'utf8');

/* ---------------- Markdown 报告 ---------------- */
try {
  const esc = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
  let md = '';
  md += `# 题 178-4 历史表达检索与引用 — 修复验证报告\n\n`;
  md += `- 执行时间：${report.startedAt} → ${report.finishedAt}（耗时 ${(report.durationMs / 1000).toFixed(1)}s）\n`;
  md += `- 服务器：\`${report.server.base}\`（${report.server.spawned ? '验证脚本自启 lab.py' : '复用 LAB_URL'}）\n`;
  md += `- 浏览器：${report.browser.name} ${report.browser.version}，视口 ${VIEWPORT.width}×${VIEWPORT.height}（全新 BrowserContext，无存储预置）\n`;
  md += `- 结果：**${report.summary.passed}/${report.summary.total} 项断言通过**${failed.length ? `，失败 ${failed.length} 项：${failed.map((f) => f.id).join(', ')}` : '，全部通过'}\n\n`;

  md += `## 1. 关键性能指标\n\n`;
  md += `| 指标 | 实测 | 阈值 |\n| --- | --- | --- |\n`;
  const ws = report.measurements.wideSearchFirstSelectableMs;
  md += `| 5,996 条结果集首次可选 | **${ws?.toFixed(1)} ms** | ≤ ${FIRST_SELECTABLE_BUDGET_MS} ms ${ws <= FIRST_SELECTABLE_BUDGET_MS ? '✅' : '❌'} |\n`;
  md += `| 查看期间实际挂载结果条目峰值 | **${report.measurements.mountedMax} 条** | ≤ ${MOUNTED_HARD_LIMIT} 条 ${report.measurements.mountedMax <= MOUNTED_HARD_LIMIT ? '✅' : '❌'} |\n\n`;

  for (const sc of report.scenarios) {
    md += `## ${sc.id} ${esc(sc.name)}\n\n| 断言 | 结果 | 细节 |\n| --- | --- | --- |\n`;
    for (const c of sc.checks) md += `| ${esc(c.name)} | ${c.ok ? '✅ 通过' : '❌ 失败'} | ${esc(c.detail)} |\n`;
    md += `\n`;
    if (Object.keys(sc.records).length) {
      md += `记录留存：\n\n\`\`\`json\n${JSON.stringify(sc.records, null, 1).slice(0, 4000)}\n\`\`\`\n\n`;
    }
  }

  md += `## 全部断言清单（${report.summary.passed}/${report.summary.total}）\n\n| ID | 断言 | 结果 | 细节 |\n| --- | --- | --- | --- |\n`;
  for (const c of report.checks) md += `| ${c.id} | ${esc(c.name)} | ${c.ok ? '✅' : '❌'} | ${esc(c.detail)} |\n`;
  md += `\n`;
  writeFileSync(join(REPORT_DIR, '验证报告.md'), md, 'utf8');
} catch (mdErr) {
  console.error('Markdown 报告生成失败（JSON 报告已写出）:', mdErr);
}

console.log(`\n=== 结果 ${report.summary.passed}/${report.summary.total} passed, ${failed.length} failed ===`);
console.log(`报告: ${join(REPORT_DIR, 'verification-report.json')}`);
console.log(`报告: ${join(REPORT_DIR, '验证报告.md')}`);

await context.close();
await browser.close();
if (serverProc) { try { serverProc.kill('SIGTERM'); } catch { /* noop */ } }
process.exit(failed.length ? 1 : 0);
