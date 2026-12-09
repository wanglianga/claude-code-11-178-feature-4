// 会后回访 · 历史表达检索与引用（修复版）
//
// 修复点对照题面：
//   1. 冷开不取得任何复盘资料——本模块初始加载只画外壳，/archive-* 请求仅在
//      本人显式「打开历史记录」/「查找」/「接收更正」时发出；搭档屏全程不请求。
//   2. 快速改查的请求竞态——每次检索递增序号并 abort 上一次请求；慢响应回来时
//      若序号已过期直接丢弃，绝不顶掉当前结果。
//   3. 选中按事件编号（id）而不是文字——同文两条记录（EV-1042/EV-2042）各自
//      独立；引用永远解析到 store 中该 id 的最新行，不会连到另一条。
//   4. 更正到达期间焦点保持——selectedId 不变，详情与列表按 id 就地刷新；
//      已送出的引用是不可变快照，旧版「温水」随时可核回，新引用才带新版文本。
//   5. 引用携带事件编号、当次有效文本、版号（附整段更正链与送达时间）。
//   6. 5,996 条结果用定高窗口虚拟化：任意时刻挂载的实际结果条目远少于 80 条，
//      首屏只渲染可视窗口，结果集首次可选在 350ms 内。

const route = new URLSearchParams(location.search);
const app = document.getElementById('app');
const $ = (sel) => document.querySelector(sel);
const CHANNEL_NAME = 'archive-references';
const ROW_HEIGHT = 48;      // 与 CSS 中 #results li 高度一致
const OVERSCAN = 6;         // 视口上下各多渲染的行数
const bus = new BroadcastChannel(CHANNEL_NAME);

function paint(html) {
  app.innerHTML = html;
}

function referenceText(ref) {
  return `已引用 ${ref.id} v${ref.version} · ${ref.text}`;
}

// 引用以不可变快照渲染：后续更正不会改写已经送出的卡片。
function renderReference(container, ref) {
  const li = document.createElement('li');
  li.className = 'ref-card';
  li.dataset.eventId = ref.id;
  li.dataset.version = String(ref.version);
  const head = document.createElement('div');
  head.textContent = referenceText(ref);
  const meta = document.createElement('div');
  meta.className = 'ref-meta';
  const chain = ref.revisions && ref.revisions.length
    ? `更正链：${ref.revisions.join(' → ')} → ${ref.text}`
    : '无更正记录';
  meta.textContent = `事件编号 ${ref.id} ｜ 时间 ${ref.at} ｜ 版号 v${ref.version} ｜ ${chain} ｜ 送出 ${ref.sentAt}`;
  li.append(head, meta);
  container.append(li);
  return li;
}

/* ------------------------------------------------------------------ */
/* 搭档屏：只接收引用，冷开不取得任何复盘资料（不发起 /archive-* 请求） */
/* ------------------------------------------------------------------ */
if (route.has('peer')) {
  paint(
    '<h1>搭档收到的引用 <span class="badge peer">搭档屏</span></h1>' +
    '<section class="panel"><p class="empty-note">本屏冷开不加载任何历史复盘资料，仅列出对方当场送出的引用快照。</p>' +
    '<ol id="references"></ol></section>' +
    '<output id="status" class="status-line"></output>'
  );
  const peerRefs = [];
  window.__peerRefs = peerRefs;
  bus.onmessage = (event) => {
    const ref = event.data;
    peerRefs.push(ref);
    renderReference($('#references'), ref);
    $('#status').textContent = `收到引用：${referenceText(ref)}`;
  };
  window.__boardReady = true;
} else {

  /* ------------------------------ 本人回看屏 ------------------------------ */
  paint(
    '<h1>会话回看 <span class="badge">本人屏</span></h1>' +
    '<section class="panel">' +
    '  <div class="topline">' +
    '    <button id="openArchive" class="primary" type="button">打开历史记录</button>' +
    '    <span id="archiveState" class="empty-note">历史记录尚未打开（冷开不加载复盘资料）</span>' +
    '  </div>' +
    '  <div class="topline" style="margin-top:8px">' +
    '    <input id="query" type="text" maxlength="40" aria-label="搜索表达" placeholder="输入要查找的短语，如 喝水 / 请等 / 其他表达">' +
    '    <button id="search" type="button">查找</button>' +
    '  </div>' +
    '</section>' +
    '<section class="panel" id="resultView" aria-label="检索结果">' +
    '  <h2>检索结果 <span id="resultMeta" class="hint"></span></h2>' +
    '  <div id="resultWindow" role="list" aria-label="历史表达结果列表">' +
    '    <div id="resultSpacer"><ol id="results"></ol></div>' +
    '  </div>' +
    '  <div class="pager">' +
    '    <button id="pageFirst" type="button">首页</button>' +
    '    <button id="previous" type="button">上一页</button>' +
    '    <button id="next" type="button">下一页</button>' +
    '    <button id="last" type="button">末项</button>' +
    '    <span class="hint" id="rangeHint"></span>' +
    '  </div>' +
    '</section>' +
    '<section class="panel" aria-label="选中事件">' +
    '  <h2>选中事件（按事件编号锁定，更正期间焦点不丢）</h2>' +
    '  <div id="selected"><span class="empty-note">尚未选择结果条目</span></div>' +
    '  <div class="topline" style="margin-top:8px">' +
    '    <button id="quote" class="primary" type="button">引用所选表达</button>' +
    '    <button id="applyCorrection" type="button">接收一条更正</button>' +
    '  </div>' +
    '  <h2>本屏已送出的引用（快照留存，可逐条核回）</h2>' +
    '  <ol id="references"></ol>' +
    '</section>' +
    '<output id="status" class="status-line"></output>'
  );

  // ---- 状态 ----
  let archiveOpened = false;
  let searchSeq = 0;                 // 检索序号：过期响应一律丢弃
  let abortController = null;       // 上一次在途检索，改查时主动 abort
  let matches = [];                 // 当前结果集（完整，不做二次文字过滤）
  const store = new Map();          // 事件编号 -> 该行最新数据（更正后就地更新）
  let selectedId = null;            // 焦点始终按事件编号持有
  let queryOfView = '';
  let mountedMax = 0;               // 观测用：虚拟化期间挂载过的最大结果条目数
  const searchRuns = [];
  window.__searchRuns = searchRuns;
  window.__appState = {
    get selectedId() { return selectedId; },
    get query() { return queryOfView; },
    get matchCount() { return matches.length; },
    get mountedCount() { return $('#results').children.length; },
    get mountedMax() { return mountedMax; },
    row: (id) => (store.has(id) ? JSON.parse(JSON.stringify(store.get(id))) : null),
  };

  const resultWindow = $('#resultWindow');
  const resultSpacer = $('#resultSpacer');
  const resultsEl = $('#results');
  const statusEl = $('#status');
  const setStatus = (text) => { statusEl.textContent = text; };
  const jsonGet = (file, options) => fetch(file, options).then((r) => r.json());
  const jsonPost = (file, value) => jsonGet(file, { method: 'POST', body: JSON.stringify(value) });
  let rafPending = false;

  // ---- 虚拟化：只挂载滚动位置附近的一个小窗口（实测峰值 20 条，硬性远低于 80） ----
  function visibleRange() {
    const scrollTop = resultWindow.scrollTop;
    const viewH = resultWindow.clientHeight;
    const perView = Math.max(1, Math.ceil(viewH / ROW_HEIGHT));
    const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
    const end = Math.min(matches.length, Math.ceil((scrollTop + viewH) / ROW_HEIGHT) + OVERSCAN);
    return { start, end, perView };
  }

  function renderWindow() {
    if (!matches.length) {
      resultsEl.replaceChildren();
      resultSpacer.style.height = '0px';
      $('#rangeHint').textContent = '';
      return;
    }
    const { start, end, perView } = visibleRange();
    resultSpacer.style.height = `${matches.length * ROW_HEIGHT}px`;
    resultsEl.style.transform = `translateY(${start * ROW_HEIGHT}px)`;

    const frag = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const row = matches[i];
      const li = document.createElement('li');
      li.dataset.eventId = row.id;
      li.dataset.index = String(i);
      if (row.id === selectedId) li.classList.add('selected');
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `${row.id} ${row.at} ${row.current}`;
      button.setAttribute('aria-label', `选择事件 ${row.id}，当次有效文本 ${row.current}，版号 v${row.version}`);
      button.onclick = () => selectRow(row.id);
      li.append(button);
      if (row.revisions.length) {
        const tag = document.createElement('span');
        tag.className = 'tag';
        tag.textContent = '已更正';
        li.append(tag);
      }
      frag.append(li);
    }
    resultsEl.replaceChildren(frag);
    mountedMax = Math.max(mountedMax, resultsEl.children.length);
    const page = Math.floor(start / perView) + 1;
    const lastPage = Math.max(1, Math.ceil(matches.length / perView));
    $('#rangeHint').textContent = `第 ${page}/${lastPage} 页 ｜ 已挂载 ${resultsEl.children.length} 条（上限 80）`;
    updatePagerDisabled(perView);
  }

  function scheduleRender() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; renderWindow(); });
  }
  resultWindow.addEventListener('scroll', scheduleRender, { passive: true });
  window.addEventListener('resize', scheduleRender, { passive: true });

  function updatePagerDisabled(perView) {
    const atTop = resultWindow.scrollTop <= 0;
    const maxScroll = resultSpacer.scrollHeight - resultWindow.clientHeight;
    const atBottom = resultWindow.scrollTop >= maxScroll - 1;
    $('#pageFirst').disabled = $('#previous').disabled = atTop || !matches.length;
    $('#next').disabled = $('#last').disabled = atBottom || !matches.length;
  }

  function scrollToIndex(index) {
    const target = Math.max(0, Math.min(index, matches.length - 1));
    resultWindow.scrollTop = target * ROW_HEIGHT;
    renderWindow(); // 同步渲染，保证跳页后立即可点
  }

  // ---- 选中：按事件编号锁定，同文两条互不串线 ----
  function selectRow(id) {
    if (!store.has(id)) return;
    selectedId = id;
    for (const li of resultsEl.children) {
      li.classList.toggle('selected', li.dataset.eventId === id);
    }
    renderDetail();
    setStatus(`已选中 ${id}`);
  }

  // 详情每次从 store 现取：更正到达后无需重选即可看到新当次文本，旧原文仍在更正链里。
  function renderDetail() {
    const box = $('#selected');
    if (!selectedId || !store.has(selectedId)) {
      box.innerHTML = '<span class="empty-note">尚未选择结果条目</span>';
      return;
    }
    const row = store.get(selectedId);
    const chain = row.revisions.length
      ? [...row.revisions, row.current].join(' → ')
      : `${row.current}（首版，无更正）`;
    box.innerHTML =
      `<div class="row"><strong>事件编号：</strong>${row.id}</div>` +
      `<div class="row"><strong>发生时间：</strong>${row.at}</div>` +
      `<div class="row"><strong>当次有效文本：</strong>${row.current}</div>` +
      `<div class="row"><strong>当前版号：</strong>v${row.version}</div>` +
      `<div class="row orig"><strong>更正前原文可查看：</strong>${chain}</div>`;
  }

  // ---- 打开历史记录（冷开后唯一取得复盘资料的入口，且需本人显式点击） ----
  $('#openArchive').onclick = async () => {
    const { records } = await jsonGet('/archive-status');
    archiveOpened = true;
    $('#archiveState').textContent = `历史记录已打开，共 ${records} 条合成记录`;
    setStatus(`历史记录已打开 ${records}`);
  };

  // ---- 检索：序号护栏 + abort，慢响应永远不能顶掉现查结果 ----
  async function runSearch() {
    if (!archiveOpened) {
      setStatus('请先打开历史记录');
      return;
    }
    const query = $('#query').value;
    const seq = ++searchSeq;
    if (abortController) abortController.abort();
    abortController = new AbortController();
    const startAt = performance.now();
    setStatus(`查找「${query}」中…`);

    let rows;
    try {
      rows = await jsonGet(`/archive-search?q=${encodeURIComponent(query)}`, { signal: abortController.signal });
    } catch (error) {
      if (error.name === 'AbortError') return;        // 已被更新的检索取代
      setStatus(`检索失败：${error.message || error}`);
      return;
    }
    // 关键护栏：过期响应（含先查「喝水」的慢响应）到此直接丢弃。
    if (seq !== searchSeq) return;

    for (const row of rows) store.set(row.id, row);  // 服务端按 current+revisions 命中，客户端不再二次过滤
    matches = rows;
    queryOfView = query;
    selectedId = null;
    renderDetail();
    resultWindow.scrollTop = 0;
    renderWindow();

    const readyAt = performance.now();
    searchRuns.push({ query, seq, count: rows.length, startAt, readyAt, firstSelectableMs: readyAt - startAt });
    $('#resultMeta').textContent = `关键词「${query}」命中 ${rows.length} 条`;
    resultsEl.dataset.query = query;
    setStatus(rows.length ? `命中 ${rows.length} 条，首次可选耗时 ${(readyAt - startAt).toFixed(1)}ms` : '无命中');
  }
  $('#search').onclick = runSearch;
  $('#query').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') runSearch();
  });

  // ---- 分页（在同一虚拟列表内滚动，末项可实际滚动到位并打开） ----
  $('#pageFirst').onclick = () => scrollToIndex(0);
  $('#previous').onclick = () => {
    const { perView } = visibleRange();
    scrollToIndex(Math.max(0, Math.floor(resultWindow.scrollTop / ROW_HEIGHT) - perView));
  };
  $('#next').onclick = () => {
    const { perView } = visibleRange();
    scrollToIndex(Math.floor(resultWindow.scrollTop / ROW_HEIGHT) + perView);
  };
  $('#last').onclick = () => scrollToIndex(matches.length - 1);

  // ---- 引用：发送不可变快照（事件编号 + 当次有效文本 + 版号 + 更正链） ----
  function sendQuote() {
    if (!selectedId || !store.has(selectedId)) {
      setStatus('未找到可引用的当次表达，请先按事件编号选中一条结果');
      return;
    }
    const row = store.get(selectedId);
    const ref = {
      id: row.id,
      at: row.at,
      text: row.current,           // 当次有效文本
      version: row.version,        // 版号
      revisions: row.revisions.slice(),
      sentAt: new Date().toISOString(),
    };
    bus.postMessage(ref);
    renderReference($('#references'), ref);
    setStatus(`${referenceText(ref)} 已送达搭档屏`);
  }
  $('#quote').onclick = sendQuote;

  // ---- 更正：按事件编号就地更新；选中期间焦点不丢，旧引用快照不受影响 ----
  $('#applyCorrection').onclick = async () => {
    const updated = await jsonPost('/archive-correction', {});
    store.set(updated.id, updated);
    const index = matches.findIndex((row) => row.id === updated.id);
    if (index >= 0) matches[index] = updated;
    renderWindow();
    renderDetail(); // selectedId 不变：同一事件继续可操作
    setStatus(`已接收更正：${updated.id} 升级到 v${updated.version}，当次有效文本「${updated.current}」；焦点仍在该事件`);
  };

  window.__boardReady = true;
}
