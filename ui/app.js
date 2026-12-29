/* TeamAI 资产客户端 — 前端逻辑（零依赖）。数据全部来自本地环回 API（真实 CLI）。 */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const ROUTE_TABS = {
  owned: { skills: '技能', hooks: 'Hooks', mcp: 'MCP' },
  more: { rules: '规则', docs: '知识文档', agents: '智能体', workflows: '工作流', models: '模型' },
  team: { status: '团队信息', diagnostics: '同步诊断' },
};
const ROUTE_ALIASES = { '#/doctor': '#/team/diagnostics', '#/models': '#/more/models' };
const VIEWS = {
  overview: vOverview, owned: vOwned, discover: vDiscover, tags: vTags, more: vMore, team: vTeam,
};

const state = {
  bootstrap: null,
  cliError: null,
  csrf: '',
  workspace: '',
  data: {},
  errors: {},
  route: 'overview',
  tab: null,
  notInitialized: false,
  write: { running: false, action: null, startedAt: 0, timer: null, retry: null, remote: null },
  discover: { q: '', src: 'all', st: 'all', tag: 'all', tab: 'team' },
  owned: { st: 'all' },
  loading: false,
  detail: null,
  workspaces: null,
  switching: false,
  epoch: 0,
};

// 每片数据的请求序号：写操作完成时递增以丢弃在途旧响应。
const seq = {};
function bump(name) { seq[name] = (seq[name] || 0) + 1; }
function bumpAll() {
  for (const name of Object.keys(seq)) bump(name);
}
/** 带过期保护的加载：返回 null 表示结果已被更新的写操作作废。 */
async function loadSlice(name, fetcher) {
  const my = (seq[name] = (seq[name] || 0) + 1);
  delete state.errors[name];
  try {
    const result = await fetcher();
    if (seq[name] !== my) return null;
    state.data[name] = result;
    return result;
  } catch (err) {
    if (seq[name] !== my) return null;
    state.errors[name] = err;
    throw err;
  }
}

/* ── HTML 转义（所有外部文本都经此渲染） ───────────── */
function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/* ── API 层 ────────────────────────────────────────── */
async function api(path, opts = {}) {
  const init = { method: opts.method ?? 'GET', headers: {} };
  if (opts.method === 'POST') {
    init.headers['content-type'] = 'application/json';
    init.headers['x-teamai-csrf'] = state.csrf;
    init.body = JSON.stringify(opts.body ?? {});
  }
  const res = await fetch(path, init);
  let json;
  try { json = await res.json(); } catch { json = { code: 'INTERNAL_ERROR', message: '响应解析失败', requestId: '' }; }
  if (!res.ok) {
    const err = new Error(json.message || '请求失败');
    err.code = json.code || 'INTERNAL_ERROR';
    err.requestId = json.requestId || '';
    err.details = json.details;
    throw err;
  }
  return json;
}

/* ── 通知 / 忙碌 ───────────────────────────────────── */
function toast(kind, title, body, requestId) {
  const wrap = $('#toast');
  const el = document.createElement('div');
  el.className = `toast ${kind === 'err' ? 'err' : ''}`;
  el.innerHTML = `
    <div class="t-title">${esc(title)}</div>
    ${body ? `<div class="t-body">${body}</div>` : ''}
    ${requestId ? `<div class="t-rid">requestId：${esc(requestId)}</div>` : ''}`;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 9000 : 5000);
}
function toastErr(err) {
  toast('err', `${err.code || 'INTERNAL_ERROR'} · 操作失败`, esc(err.message), err.requestId);
}
let busyCount = 0;
function busy(text, on) {
  if (on) {
    busyCount += 1;
    $('#busy-text').textContent = text;
    $('#busy').classList.remove('hidden');
  } else {
    busyCount = Math.max(0, busyCount - 1);
    if (busyCount === 0) $('#busy').classList.add('hidden');
  }
}

/* ── 数据加载 ──────────────────────────────────────── */
async function loadData(refresh = false) {
  if (state.loading) return false;
  state.loading = true;
  const epoch = state.epoch;
  const query = refresh ? '?refresh=1' : '';
  try {
    const results = await Promise.allSettled(['overview', 'skills', 'tags'].map((name) =>
      loadSlice(name, () => api(`/api/${name}${query}`))));
    if (epoch !== state.epoch) return false;
    if (results[0].status === 'rejected') throw results[0].reason;
    state.notInitialized = false;
    state.cliError = null;
    renderCliChip();
    render();
    const panelReady = await loadViewData({ refresh });
    return panelReady && results.every((result) => result.status === 'fulfilled');
  } catch (err) {
    if (epoch !== state.epoch) return false;
    if (err.code === 'NOT_INITIALIZED') {
      state.notInitialized = true;
    } else if (['CLI_BUILD_MISSING', 'CLI_NOT_FOUND', 'CLI_SPAWN_FAILED'].includes(err.code)) {
      state.cliError = { code: err.code, message: err.message };
      renderCliChip();
    } else {
      toastErr(err);
    }
    render();
    return false;
  } finally {
    if (epoch === state.epoch) state.loading = false;
  }
}

async function refreshAfterWrite() {
  const epoch = state.epoch;
  bumpAll();
  const names = ['tags', 'skills', 'status'];
  const results = await Promise.allSettled(names.map((name) =>
    loadSlice(name, () => api(`/api/${name}?refresh=1`))));
  if (epoch !== state.epoch) return;
  const status = results[2].status === 'fulfilled' ? results[2].value : null;
  if (status && state.data.overview) {
    const { counts, git, sync, scope } = status;
    Object.assign(state.data.overview, { counts, git, sync, scope });
  }
  for (const name of Object.keys(state.data)) {
    if (!['overview', 'tags', 'skills'].includes(name)) delete state.data[name];
  }
  for (const name of Object.keys(state.errors)) {
    if (!names.includes(name)) delete state.errors[name];
  }
  render();
  void loadViewData();

  const failedIndex = results.findIndex((result) => result.status === 'rejected');
  if (failedIndex === -1) return;
  const err = results[failedIndex].reason;
  const label = { tags: '标签', skills: '技能', status: '同步状态' }[names[failedIndex]];
  toast('err', `操作已完成，${label}刷新失败`,
    `${esc(err.message)}<br><a href="#" data-action="retry-refresh">重试刷新</a>`, err.requestId);
}

function renderCliChip() {
  const cliChip = $('#cli-chip');
  if (!cliChip) return;
  if (state.cliError) {
    cliChip.textContent = `${state.cliError.code}：${state.cliError.message}`;
    cliChip.className = 'chip chip-bad';
    cliChip.title = state.cliError.message;
  } else if (state.bootstrap?.cli) {
    cliChip.textContent = `CLI ${state.bootstrap.cli.version}（${state.bootstrap.cli.source === 'local-build' ? '本克隆构建' : state.bootstrap.cli.source}）`;
    cliChip.className = 'chip';
    cliChip.title = `teamai CLI：${state.bootstrap.cli.path}`;
  }
}

/* ── 工作区切换 ────────────────────────────────────── */
async function loadWorkspaces() {
  try {
    state.workspaces = await api('/api/workspaces');
  } catch {
    state.workspaces = null;
  }
  renderWorkspaceSelect();
}

function renderWorkspaceSelect() {
  const sel = $('#ws-select');
  if (!sel) return;
  const items = state.workspaces?.items || [];
  if (items.length === 0) {
    sel.innerHTML = `<option value="">工作区：${esc(state.workspace)}</option>`;
    sel.value = '';
    sel.disabled = true;
    sel.title = state.workspace || '切换工作区';
    return;
  }
  const current = items.find((w) => w.current)
    || items.find((w) => w.path.toLowerCase() === String(state.workspace).toLowerCase());
  sel.innerHTML = items.map((w) => `<option value="${esc(w.path)}">${esc(w.scope === 'user' ? '用户作用域' : `${w.label} · 工作区`)}</option>`).join('');
  if (current) {
    sel.value = current.path;
  } else if (state.workspace) {
    const opt = document.createElement('option');
    opt.value = state.workspace;
    opt.textContent = state.workspace;
    sel.appendChild(opt);
    sel.value = state.workspace;
  }
  sel.disabled = state.switching;
  sel.title = `当前工作区：${state.workspace}`;
}

async function switchWorkspace(target) {
  if (!target || state.switching) {
    renderWorkspaceSelect();
    return;
  }
  if (state.write.running) {
    toast('err', 'COMMAND_IN_PROGRESS', '写操作正在进行，请等待完成后再切换工作区');
    renderWorkspaceSelect();
    return;
  }
  state.switching = true;
  busy('正在切换工作区…', true);
  renderControls();
  try {
    const res = await api('/api/workspace/switch', { method: 'POST', body: { workspace: target } });
    state.workspace = res.workspace;
    state.epoch += 1;
    state.loading = false;
    bumpAll();
    state.data = {};
    state.errors = {};
    state.notInitialized = false;
    state.cliError = null;
    closeDetail();
    hideWriteBar();
    render();
    await loadWorkspaces();
    const b = await api('/api/bootstrap').catch(() => null);
    if (b) {
      state.bootstrap = b;
      state.csrf = b.csrfToken || state.csrf;
      state.workspace = b.workspace || state.workspace;
      state.cliError = b.cliError || null;
    }
    renderCliChip();
    $('#foot-ws').textContent = state.workspace;
    if (!state.cliError) await loadData();
    else render();
    toast('ok', '已切换工作区');
  } catch (err) {
    toastErr(err);
  } finally {
    state.switching = false;
    busy('正在切换工作区…', false);
    renderControls();
  }
}

async function boot() {
  readRoute();
  render();
  try {
    const b = await api('/api/bootstrap');
    state.bootstrap = b;
    state.csrf = b.csrfToken || '';
    state.workspace = b.workspace || '';
    state.cliError = b.cliError || null;
  } catch (err) {
    state.cliError = { code: err.code, message: err.message };
  }
  renderCliChip();
  $('#foot-ws').textContent = state.workspace;
  await loadWorkspaces();
  if (!state.cliError) await loadData();
  else render();
}

/* ── 路由 ──────────────────────────────────────────── */
function navigate() {
  readRoute();
  closeDetail();
  render();
  $('#view').scrollTop = 0;
  void loadViewData();
}
function readRoute() {
  const hash = location.hash || '#/overview';
  const match = (ROUTE_ALIASES[hash] || hash).match(/^#\/([\w-]+)(?:\/([\w-]+))?$/);
  const route = match && Object.hasOwn(VIEWS, match[1]) ? match[1] : 'overview';
  const tabs = ROUTE_TABS[route];
  const requestedTab = match?.[2];
  const validTab = tabs && Object.hasOwn(tabs, requestedTab);
  state.route = route;
  state.tab = validTab ? requestedTab : Object.keys(tabs || {})[0];
  const target = routeHref(route, validTab ? requestedTab : null);
  if (hash !== target) history.replaceState(null, '', target);
}

function routeHref(route, tab) {
  return `#/${route}${tab ? `/${tab}` : ''}`;
}

function renderTabs(route) {
  return `<nav class="seg" aria-label="内容分类">${Object.entries(ROUTE_TABS[route]).map(([id, label]) =>
    `<a href="${routeHref(route, id)}"${state.tab === id ? ' aria-current="page" class="on"' : ''}>${label}</a>`).join('')}</nav>`;
}

/* ── 语义工具 ──────────────────────────────────────── */
function subBadge(s) {
  if (!s) return '';
  if (s.subscribedBy === 'role') return '<span class="badge badge-info">个人资格 · 角色命名空间</span>';
  if (s.subscribedBy === 'tag') return '<span class="badge badge-ok">个人订阅 · 标签命中</span>';
  if (s.subscribedBy === 'all') return '<span class="badge badge-info">个人订阅 · 全部拉取</span>';
  if (s.subscribedBy === 'untagged') return '<span class="badge badge-info">个人订阅 · 无标签</span>';
  if (s.subscribedBy === 'role-other') return '<span class="badge badge-muted">其他角色命名空间</span>';
  return '<span class="badge badge-warn">个人订阅 · 未订阅</span>';
}
function effBadge(effective) {
  return effective
    ? '<span class="badge badge-ok">本地生效</span>'
    : '<span class="badge badge-muted">本地未生效</span>';
}
function exclBadge(excluded) {
  return excluded ? '<span class="badge badge-bad">个人排除</span>' : '';
}
function installedSet() {
  const set = new Set();
  for (const ag of state.data.skills?.installed ?? []) for (const s of ag.skills) set.add(s.name);
  return set;
}
function teamBadge(ns, roleContext, activeNs) {
  if (ns) {
    const active = roleContext && activeNs.includes(ns);
    return `<span class="badge ${active ? 'badge-info' : 'badge-muted'}" title="团队仓库 skills/${esc(ns)}/ 命名空间">团队命名空间 ${esc(ns)}${active ? ' · 已激活' : ''}</span>`;
  }
  return '<span class="badge badge-muted" title="团队仓库 skills/ 根目录">团队共享</span>';
}

/* ── 视图：总览 ────────────────────────────────────── */
function vOverview() {
  const overview = state.data.overview;
  if (!overview) return slicePlaceholder('overview');
  return `
    <div class="page-head"><div><h1>下发总览</h1>
      ${overview.team?.name ? `<div class="sub">${esc(overview.team.name)}</div>` : ''}
    </div></div>
    <section class="overview-section" aria-labelledby="overview-workflow">
      <h2 id="overview-workflow">同步与订阅</h2>
      <div class="grid grid-2">
        <a class="summary-item" href="#/team">
          <span class="summary-label">上次同步</span>
          <strong>${esc(overview.sync?.lastPull || '尚未同步')}</strong>
          <span class="summary-link">查看团队状态 <span aria-hidden="true">→</span></span>
        </a>
        <a class="summary-item" href="#/tags">
          <span class="summary-label">标签订阅</span>
          <strong>${tagSummary()}</strong>
          <span class="summary-link">管理订阅 <span aria-hidden="true">→</span></span>
        </a>
      </div>
    </section>
    <section class="overview-section" aria-labelledby="overview-assets">
      <div class="section-head"><h2 id="overview-assets">团队资产</h2><a href="#/owned">查看我的资产 <span aria-hidden="true">→</span></a></div>
      <div class="grid grid-4">${overviewAssetLinks(overview.counts || {})}</div>
    </section>`;
}

function tagSummary() {
  const tags = state.data.tags;
  if (state.errors.tags || tags?.broken) return '标签读取失败';
  if (!tags) return '正在读取订阅';
  if (!tags.configured || tags.items.length === 0) return '暂无团队标签';
  return `已订阅 ${tags.items.filter((item) => item.subscribed).length} / ${tags.items.length} 个标签`;
}

function overviewAssetLinks(counts) {
  const assets = [
    ['skills', '技能', '#/discover'],
    ['hooks', 'Hooks', '#/owned/hooks'],
    ['mcp', 'MCP', '#/owned/mcp'],
    ...Object.entries(ROUTE_TABS.more).map(([type, label]) => [type, label, routeHref('more', type)]),
  ];
  return assets.map(([type, label, href]) =>
    `<a class="stat stat-link" href="${href}"><span class="lbl">${label}</span><span class="num">${esc(counts[type] ?? 0)}</span></a>`).join('');
}

/* ── 视图：我的资产 ────────────────────────────────── */
function vOwned() {
  const panels = { skills: ownedSkills, hooks: ownedHooks, mcp: ownedMcp };
  return `<div class="page-head"><h1>我的资产</h1>${renderTabs('owned')}</div>${panels[state.tab]()}`;
}

function ownedSkills() {
  const feed = state.data.skills;
  if (!feed) return slicePlaceholder('skills');
  const st = state.owned.st;
  const installed = installedSet();
  let items = feed.team || [];
  const count = (f) => items.filter(f).length;
  const segs = [['all', `全部 ${items.length}`], ['eff', `本地生效 ${count((s) => installed.has(s.name))}`], ['noeff', `本地未生效 ${count((s) => !installed.has(s.name) && !s.excluded)}`], ['ex', `已排除 ${count((s) => s.excluded)}`]];
  const seg = (id, label) => `<button class="${st === id ? 'on' : ''}" data-action="owned-state" data-st="${id}">${label}</button>`;
  const filterbar = `<div class="filterbar"><div class="seg">${segs.map(([id, l]) => seg(id, l)).join('')}</div></div>`;
  if (items.length === 0) {
    return `${filterbar}<div class="empty"><div class="t">团队还没有可下发的技能</div><div class="s"><a href="#/discover">浏览内置技能</a></div></div>`;
  }
  let list = items;
  if (st === 'eff') list = items.filter((s) => installed.has(s.name));
  if (st === 'noeff') list = items.filter((s) => !installed.has(s.name) && !s.excluded);
  if (st === 'ex') list = items.filter((s) => s.excluded);
  if (!list.length) return `${filterbar}<div class="empty"><div class="t">当前筛选下暂无技能</div></div>`;
  const cards = list.map((s) => skillCard(s, installed.has(s.name))).join('');
  return `${filterbar}<div class="grid grid-3">${cards}</div>`;
}

function skillCard(s, effective) {
  return `<div class="skill-card ${s.excluded ? 'excluded-stripe' : ''}" data-action="open-skill" data-name="${esc(s.name)}">
    <div class="top"><h3>${esc(s.name)}</h3><span class="badge badge-muted">团队</span></div>
    <div class="desc">${esc(s.description ?? '（无描述）')}</div>
    <div class="state-row">${teamBadge(s.namespace, feedRoleContext(), feedActiveNs())}${subBadge(s)}${exclBadge(s.excluded)}${effBadge(effective)}</div>
    <div class="tags-row">${(s.tags || []).map((t) => `<span class="badge badge-muted">#${esc(t)}</span>`).join('')}</div>
  </div>`;
}

function ownedHooks() {
  const h = state.data.hooks;
  if (!h) return slicePlaceholder('hooks');
  const toolRows = h.toolRows || [];
  const teamHooks = h.teamHooks || [];
  const toolTable = toolRows.length === 0
    ? '<div class="empty" style="padding:20px"><div class="t">没有可用的 AI 工具钩子注入点</div><div class="s">由 <code>teamai init --agent …</code> 或 <code>teamai hooks inject</code> 安装。</div></div>'
    : `<table class="tbl"><thead><tr><th>工具</th><th>状态</th><th>配置文件</th></tr></thead><tbody>
        ${toolRows.map((r) => `<tr><td><code>${esc(r.tool)}</code></td><td>${r.status === 'installed' ? '<span class="badge badge-ok">已安装</span>' : r.status === 'missing' ? '<span class="badge badge-bad">缺失</span>' : '<span class="badge badge-muted">未配置</span>'}</td><td class="mono">${esc(r.settingsPath)}</td></tr>`).join('')}
      </tbody></table>`;
  const teamHookRows = teamHooks.length === 0
    ? '<div class="empty" style="padding:20px"><div class="t">团队仓库未声明 Hooks</div><div class="s">在 <code>hooks/hooks.yaml</code> 中声明，或放 <code>hooks/&lt;id&gt;/HOOK.yaml</code>。</div></div>'
    : `<table class="tbl"><thead><tr><th>ID</th><th>事件</th><th>命令</th><th>生效工具</th></tr></thead><tbody>
        ${teamHooks.map((x) => `<tr><td><code>${esc(x.id)}</code></td><td><code>${esc(x.event)}</code>${x.matcher ? ` <span class="badge badge-muted">${esc(x.matcher)}</span>` : ''}</td><td class="mono">${esc(x.command)}</td><td>${(x.runsIn || x.tools || []).join('、') || '—'}</td></tr>`).join('')}
      </tbody></table>`;
  return `<div class="card"><h2>内置 Hooks（A）按工具注入 <span class="hint">真实来源：teamai hooks list</span></h2>${toolTable}</div>
  <div class="card"><h2>团队 Hooks（B）<span class="hint">真实来源：teamai hooks list</span></h2>${teamHookRows}</div>`;
}

function ownedMcp() {
  const m = state.data.mcp;
  if (!m) return slicePlaceholder('mcp');
  const servers = m.servers || [];
  const rows = servers.length === 0
    ? '<div class="empty" style="padding:20px"><div class="t">没有团队 MCP 服务器到达此目录</div><div class="s">在 <code>mcp/mcp.yaml</code> 声明，或放 <code>mcp/&lt;ns&gt;/mcp.yaml</code>。</div></div>'
    : `<table class="tbl"><thead><tr><th>服务器</th><th>传输</th><th>端点</th><th>来源</th><th>秘密状态</th><th>已安装到</th></tr></thead><tbody>
        ${servers.map((s) => `<tr>
          <td><strong>${esc(s.name)}</strong>${s.description ? `<div class="sub" style="color:var(--muted);font-size:12px">${esc(s.description)}</div>` : ''}</td>
          <td><code>${esc(s.transport)}</code></td>
          <td class="mono">${esc(s.endpoint ?? '—')}</td>
          <td class="mono">${esc(s.from ?? '—')}</td>
          <td>${s.secrets ? (s.secrets.state.includes('MISSING') ? `<span class="badge badge-warn">缺：${esc(s.secrets.vars.join('、'))}</span>` : `<span class="badge badge-ok">${esc(s.secrets.state)}</span>`) : '—'}</td>
          <td>${s.installedIn?.length ? s.installedIn.map((t) => `<span class="badge badge-ok">${esc(t)}</span>`).join(' ') : '<span class="badge badge-muted">未安装</span>'}</td>
        </tr>`).join('')}
      </tbody></table>`;
  return `<div class="card"><h2>团队 MCP 服务器 <span class="hint">真实来源：teamai mcp list；环境变量与请求头值一律不读取、不显示</span></h2>${rows}
    ${(m.tools || []).length ? `<div class="legend" style="margin-top:10px">MCP 能力工具：${m.tools.map((t) => `<code>${esc(t)}</code>`).join('、')}</div>` : ''}</div>`;
}

/* ── 视图：技能发现 ────────────────────────────────── */
function vDiscover() {
  const feed = state.data.skills;
  if (!feed) return `<div class="page-head"><h1>技能发现</h1></div>${slicePlaceholder('skills')}`;
  const d = state.discover;
  const tags = (state.data.tags?.items || []).map((t) => t.tag);
  const tagOpts = `<option value="all">全部标签</option>${tags.map((t) => `<option value="${esc(t)}" ${d.tag === t ? 'selected' : ''}>#${esc(t)}</option>`).join('')}`;
  const seg = (key, id, label) => `<button class="${d[key] === id ? 'on' : ''}" data-action="disc-src" data-key="${key}" data-val="${id}">${label}</button>`;
  const filterbar = `
    <div class="filterbar">
      <div class="searchbox"><input id="disc-q" placeholder="搜索技能名、描述或标签…" value="${esc(d.q)}"></div>
      <div class="fgroup"><span class="flabel">来源</span><div class="seg">${seg('src', 'all', '全部')}${seg('src', 'team', '团队')}${seg('src', 'builtin', '内置')}</div></div>
      <div class="fgroup"><span class="flabel">状态</span><div class="seg">
        ${seg('st', 'all', '全部')}${seg('st', 'sub', '已订阅')}${seg('st', 'nosub', '未订阅')}${seg('st', 'eff', '本地生效')}${seg('st', 'ex', '已排除')}
      </div></div>
      <div class="fgroup"><span class="flabel">标签</span><select data-action="disc-tag">${tagOpts}</select></div>
    </div>`;
  const installed = installedSet();
  let items = [];
  if (d.src === 'team' || d.src === 'all') {
    items = items.concat((feed.team || []).map((s) => ({ ...s, _src: 'team' })));
  }
  if (d.src === 'builtin' || d.src === 'all') {
    items = items.concat((feed.builtin || []).map((s) => ({ ...s, _src: 'builtin', subscribed: false, subscribedBy: null, excluded: false, tags: [] })));
  }
  const q = d.q.trim().toLowerCase();
  if (q) {
    items = items.filter((s) => (s.name || '').toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q) || (s.tags || []).some((t) => t.toLowerCase().includes(q)));
  }
  if (d.tag !== 'all') items = items.filter((s) => (s.tags || []).includes(d.tag));
  if (d.st === 'sub') items = items.filter((s) => s.subscribed);
  if (d.st === 'nosub') items = items.filter((s) => !s.subscribed);
  if (d.st === 'eff') items = items.filter((s) => installed.has(s.name));
  if (d.st === 'ex') items = items.filter((s) => s.excluded);
  const cards = items.length === 0
    ? `<div class="empty"><div class="big">⌕</div><div class="t">没有匹配的技能</div><div class="s">换个关键词或筛选条件；也可以 <code>teamai skill list</code> 在命令行查看全部。</div></div>`
    : `<div class="grid grid-3">${items.map((s) => {
      if (s._src === 'builtin') {
        return `<div class="skill-card" data-action="open-skill" data-name="${esc(s.name)}">
          <div class="top"><h3>${esc(s.name)}</h3><span class="badge badge-info">内置</span></div>
          <div class="desc">${esc(s.description ?? '')}</div>
          <div class="meta"><span class="badge badge-muted">CLI 随包提供</span>${s.blockedBy ? `<span class="badge badge-warn">被拦截</span>` : ''}</div>
        </div>`;
      }
      return skillCard(s, installed.has(s.name));
    }).join('')}</div>`;
  return `
    <div class="page-head"><h1>技能发现</h1><a href="#/tags">管理标签订阅 <span aria-hidden="true">→</span></a></div>
    ${feed.roleContext ? '<div class="legend">团队共享技能按标签下发。角色专属技能按团队分配的角色下发。</div>' : ''}
    ${filterbar}
    <div style="margin-bottom:12px;color:var(--muted);font-size:12px">共 ${items.length} 项${q ? `（搜索 “${esc(q)}”）` : ''}</div>
    ${cards}`;
}

/* ── 视图：标签订阅 ────────────────────────────────── */
function vTags() {
  const t = state.data.tags;
  const heading = '<div class="page-head"><h1>标签订阅</h1></div>';
  if (!t) return heading + slicePlaceholder('tags');
  const roleMode = roleModeFromOverview();
  const explainer = `
    <details class="support-details">
      <summary>订阅规则</summary>
      <ul>
        ${roleMode
          ? '<li>团队共享技能按订阅的标签下发。角色专属技能按团队分配的角色下发。</li>'
          : '<li>未订阅任何标签时同步全部资源。订阅后，同步匹配标签的资源及无标签的技能和规则。</li>'}
        <li>订阅适用于当前作用域。同步后会移除超出订阅范围的已下发副本。</li>
        <li>技能详情可以设置个人排除，排除优先于订阅。</li>
      </ul>
    </details>`;
  const table = !t.configured
    ? `<div class="empty"><div class="t">团队尚未开放标签订阅</div></div>`
    : t.broken
      ? `<div class="errbanner"><span class="err-code">TAGS_BROKEN</span><span class="err-msg">tags.yaml 无法读取，请在团队仓库修复。</span></div>`
      : t.items.length === 0
        ? `<div class="empty"><div class="t">当前没有可订阅的标签</div></div>`
        : `<table class="tbl"><thead><tr><th>标签</th><th>技能数</th><th>规则数</th><th>我的订阅</th><th>操作</th></tr></thead><tbody>
            ${t.items.map((x) => `<tr>
              <td><code>${esc(x.tag)}</code></td><td>${x.skills}</td><td>${x.rules}</td>
              <td>${x.subscribed ? '<span class="badge badge-ok">已订阅</span>' : '<span class="badge badge-muted">未订阅</span>'}</td>
              <td>${x.subscribed
                ? `<button class="btn btn-sm btn-danger" data-action="unsub" data-tag="${esc(x.tag)}">取消订阅</button>`
                : `<button class="btn btn-sm btn-primary" data-action="sub" data-tag="${esc(x.tag)}">订阅</button>`}</td>
            </tr>`).join('')}
          </tbody></table>`;
  return `${heading}<div class="card table-scroll">${table}</div>${explainer}`;
}

/* ── 视图：团队状态 ────────────────────────────────── */
function vTeam() {
  const header = `<div class="page-head"><h1>团队状态</h1>${renderTabs('team')}</div>`;
  if (state.tab === 'diagnostics') return header + diagnosticPanel();
  const overview = state.data.overview;
  if (!overview) return header + slicePlaceholder('overview');
  const git = overview.git;
  const rows = [
    ['团队', overview.team?.name],
    ['作用域', { workspace: '工作区', project: '项目', user: '用户' }[overview.scope] || overview.scope],
    ['我的角色', overview.roles?.roles?.join('、')],
    ['活动项目', overview.projects?.active?.join('、')],
    ['团队成员', overview.members?.map((member) => `${member.username}${member.you ? '（你）' : ''}`).join('、')],
    ['团队仓库', overview.team?.repo],
    ['上次同步', overview.sync?.lastPull || '尚未同步'],
    ['仓库状态', git && (git.upToDate ? '已同步' : `领先 ${git.ahead} · 落后 ${git.behind} · 改动 ${git.modified}`)],
  ];
  const errors = (overview.errors || []).map((err) => `
    <div class="errbanner"><span class="err-code">${esc(err.code)}</span><span class="err-msg">${esc(err.message)}</span></div>`).join('');
  return `${header}${errors}<div class="card"><dl class="kv">${rows.map(([label, value]) =>
    `<dt>${label}</dt><dd>${esc(value || '—')}</dd>`).join('')}</dl></div>`;
}

function diagnosticPanel() {
  const report = state.data.doctor;
  if (!report) return slicePlaceholder('doctor');
  const checks = report.checks.map((check) => {
    const [kind, label] = check.ok ? ['ok', '通过'] : check.warning ? ['warn', '提示'] : ['bad', '失败'];
    return `<div class="row">
      <span class="badge badge-${kind}">${label}</span>
      <div class="main"><div class="name">${esc(check.name)}</div>
        ${check.fix ? `<div class="sub">${esc(check.fix)}</div>` : ''}
      </div>
    </div>`;
  }).join('');
  return `
    <div class="card"><h2>检查结果</h2>
      ${checks || '<p class="hint">暂无检查明细</p>'}
    </div>
    ${report.notes?.length ? `<div class="card"><h2>备注</h2><ul>${report.notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul></div>` : ''}`;
}

/* ── 视图：其他资产 ────────────────────────────────── */
function vMore() {
  const tab = state.tab;
  const header = `<div class="page-head"><h1>其他资产</h1>${renderTabs('more')}</div>`;
  if (tab === 'models') return header + modelProfiles();

  const assets = state.data[`assets:${tab}`];
  if (!assets) return header + slicePlaceholder(`assets:${tab}`);
  const rows = assets.items.length
    ? assets.items.map((item) => `<div class="row"><div class="main"><div class="name">${esc(item.name)}</div>
        ${item.source ? `<div class="sub">${esc(item.source)}</div>` : ''}
      </div></div>`).join('')
    : `<div class="empty"><div class="t">团队还没有${ROUTE_TABS.more[tab]}</div></div>`;
  return `${header}<div class="card">${rows}</div>`;
}

function modelProfiles() {
  const models = state.data.models;
  if (!models) return slicePlaceholder('models');
  if (!models.items?.length) return '<div class="empty"><div class="t">没有模型配置</div></div>';
  return models.items.map((profile) => `<div class="card">
    <h2>${esc(profile.name || profile.id)} ${profile.personal ? '<span class="hint">个人</span>' : ''}</h2>
    <dl class="kv">
      <dt>配置名称</dt><dd>${esc(profile.id)}</dd>
      <dt>来源</dt><dd>${esc(profile.from ?? '—')}</dd>
      <dt>模型</dt><dd>${(profile.models || []).map((group) => `<code>${esc(group.protocols)}</code> ${esc(group.models)}`).join('<br>') || '—'}</dd>
      <dt>可用工具</dt><dd>${esc(profile.agents ?? '—')}</dd>
      <dt>当前生效</dt><dd>${esc(profile.active ?? '—')}</dd>
    </dl>
  </div>`).join('');
}

function slicePlaceholder(name) {
  const err = state.errors[name];
  if (!err) return loadingView();
  return `<div class="errbanner" role="status"><span class="err-code">${esc(err.code)}</span>
    <span class="err-msg">${esc(err.message)}</span><button class="btn btn-sm" data-action="refresh">重试</button></div>`;
}

function loadingView() {
  return '<div class="empty" role="status"><span class="spinner" aria-hidden="true"></span><div class="t">正在读取…</div></div>';
}

/* ── 详情面板 ──────────────────────────────────────── */
let detailRequest = 0;
async function openDetail(name) {
  const request = ++detailRequest;
  busy('读取技能详情…', true);
  try {
    const card = await api(`/api/skills/${encodeURIComponent(name)}`);
    if (request !== detailRequest) return;
    state.detail = card;
    renderDetail();
    $('#overlay').classList.remove('hidden');
  } catch (err) {
    if (request === detailRequest) toastErr(err);
  } finally {
    busy('', false);
  }
}
function closeDetail() {
  detailRequest += 1;
  $('#overlay').classList.add('hidden');
  state.detail = null;
}

function renderDetail() {
  const c = state.detail;
  if (!c) return;
  $('#detail-title').textContent = c.name || '详情';
  const installed = (c.installedIn || []).map((x) => `<div><span class="badge badge-ok">${esc(x.agent)}</span> <span class="mono">${esc(x.path)}</span></div>`).join('');
  const srcLabel = c.source === 'team' ? '团队仓库' : c.source === 'builtin' ? '内置（随 CLI）' : c.source === 'source' ? '跨团队来源' : c.source === 'workflow' ? '工作流生成' : '本机安装';
  const dl = (rows) => `<dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`;
  const body = `
    <h3>基本信息</h3>
    ${dl([
      ['来源', `${srcLabel}${c.namespace ? ` · 命名空间 ${esc(c.namespace)}` : ''}`],
      ['描述', esc(c.description ?? '（无）')],
      ['贡献者', c.contributors?.length ? esc(c.contributors.join('、')) : '（无）'],
      ['路径', `<span class="mono">${esc(c.path ?? '—')}</span>`],
    ])}
    ${c.servedByCli ? '<div class="legend" style="margin-top:8px">命令行读取：<code>teamai skill get ' + esc(c.name) + '</code></div>' : ''}
    <h3>下发状态</h3>
    <div class="state-row" style="gap:6px">
      ${teamBadge(c.namespace, feedRoleContext(), feedActiveNs())}
      ${subBadge({ subscribed: c.subscribed, subscribedBy: c.subscribedBy })}
      ${exclBadge(c.excluded)}
      ${effBadge(Boolean(installed))}
    </div>
    <h3>标签</h3>
    <div class="tags-row">${(c.tags || []).length ? c.tags.map((t) => `<span class="badge badge-muted">#${esc(t)}</span>`).join('') : '<span class="badge badge-muted">无标签</span>'}</div>
    <h3>已安装位置</h3>
    ${installed || '<span class="badge badge-muted">尚未下发到任何 AI 工具</span>'}
    <h3>操作</h3>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      ${c.excluded
        ? `<button class="btn btn-primary" data-action="include" data-name="${esc(c.name)}">恢复下发</button>`
        : `<button class="btn btn-danger" data-action="exclude" data-name="${esc(c.name)}">排除下发</button>`}
      <button class="btn" data-action="sync">同步下发</button>
      ${c.tags?.length ? '<a class="btn btn-ghost" href="#/tags">管理标签订阅</a>' : ''}
    </div>
    <div class="errbanner" style="border-color:rgba(232,180,90,.4);background:rgba(232,180,90,.06);margin-top:10px">
      <span class="err-code">官方语义</span>
      <span class="err-msg">个人排除按<b>名称</b>生效、不分类型：排除 <code>${esc(c.name)}</code> 会同时排掉团队里叫 <code>${esc(c.name)}</code> 的 <b>技能和 MCP 服务器</b>（上游成员指南明示）。只改个人配置，不改团队仓库，也不改标签订阅。</span>
    </div>`;
  $('#detail-body').innerHTML = body;
}

function feedRoleContext() { return !!(state.data.skills?.roleContext); }
function feedActiveNs() { return state.data.skills?.activeNamespaces || []; }
function roleModeFromOverview() {
  const o = state.data.overview;
  return !!o?.roles && (o.roles.source === 'assigned' || o.roles.source === 'default');
}

/* ── 动作 ──────────────────────────────────────────── */
const WRITE_LABELS = {
  sync: '同步下发',
  subscribe: '订阅标签',
  unsubscribe: '取消订阅标签',
  exclude: '排除下发',
  include: '恢复下发',
};

function actionLabel(action) {
  if (!action) return '操作';
  const [kind, ...rest] = String(action).split(':');
  return `${WRITE_LABELS[kind] ?? kind}${rest.length ? ` ${rest.join(':')}` : ''}`;
}

function renderWriteBar(extra = {}) {
  const bar = $('#writebar');
  if (!bar) return;
  const w = state.write;
  bar.classList.remove('hidden', 'err', 'ok');
  if (extra.error) {
    bar.classList.add('err');
    $('#wb-text').textContent = `${extra.error.code || 'INTERNAL_ERROR'} · 操作失败`;
    $('#wb-stage').textContent = extra.error.message ?? '';
    $('#wb-elapsed').textContent = '';
    $('#wb-note').textContent = extra.error.requestId ? `requestId：${extra.error.requestId}` : '';
    $('#wb-actions').innerHTML = extra.error.code === 'COMMAND_IN_PROGRESS' ? '' : '<button class="btn btn-sm" data-action="wb-retry">重试</button>';
    return;
  }
  if (extra.done) {
    bar.classList.add('ok');
    $('#wb-text').textContent = '完成';
    $('#wb-stage').textContent = (extra.summary && extra.summary[0]) || '已更新当前视图';
    $('#wb-elapsed').textContent = '';
    $('#wb-note').textContent = '状态已更新';
    $('#wb-actions').innerHTML = '';
    return;
  }
  const elapsed = w.startedAt ? Math.floor((Date.now() - w.startedAt) / 1000) : 0;
  $('#wb-text').textContent = `${actionLabel(w.action)}…`;
  $('#wb-elapsed').textContent = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
  $('#wb-stage').textContent = w.remote?.tail?.[0] || '正在调用 teamai CLI';
  $('#wb-note').textContent = elapsed >= 10
    ? '仍在运行：pull 在慢磁盘/远端上可能较久，可继续使用页面'
    : '后台运行中，可继续操作';
  $('#wb-actions').innerHTML = '';
}

function hideWriteBar() {
  const bar = $('#writebar');
  if (bar) bar.classList.add('hidden');
}

function stopWritePolling() {
  if (state.write.timer) clearInterval(state.write.timer);
  state.write.timer = null;
}

function startWritePolling() {
  stopWritePolling();
  const tick = async () => {
    try {
      const s = await api('/api/write-status');
      if (!state.write.running) return;
      state.write.remote = s;
      renderWriteBar();
    } catch {
      // 状态轮询失败不影响写操作本身
    }
  };
  state.write.timer = setInterval(tick, 1000);
  tick();
}

/**
 * 非阻塞写操作：状态条常驻可见（动作/耗时/阶段），页面保持可交互；
 * 完成后只做增量刷新，写入成功与刷新失败分开报告；失败可重试。
 */
async function runWrite(action, fn) {
  if (state.switching) {
    toast('err', '正在切换工作区', '切换完成后再执行操作');
    return;
  }
  if (state.write.running) {
    toast('err', 'COMMAND_IN_PROGRESS', '另一个写操作正在进行，请稍后重试');
    return;
  }
  state.write = { running: true, action, startedAt: Date.now(), timer: null, retry: fn, remote: null };
  renderControls();
  renderWriteBar();
  startWritePolling();
  try {
    const res = await fn();
    stopWritePolling();
    state.write.running = false;
    renderControls();
    renderWriteBar({ done: true, summary: res?.summary });
    if (res?.summary?.length) toast('ok', '完成', res.summary.map((s) => esc(s)).join('<br>'));
    await refreshAfterWrite();
    if (state.detail?.name) void openDetail(state.detail.name);
    setTimeout(() => { if (!state.write.running) hideWriteBar(); }, 2400);
  } catch (err) {
    stopWritePolling();
    state.write.running = false;
    renderControls();
    renderWriteBar({ error: err });
    if (err.code !== 'COMMAND_IN_PROGRESS') toastErr(err);
  }
}

function onAction(action, el) {
  const tag = el.dataset.tag;
  switch (action) {
    case 'refresh':
      loadData(true).then((ok) => { if (ok) toast('ok', '已刷新'); });
      break;
    case 'sync':
      runWrite('sync', () => api('/api/sync', { method: 'POST', body: {} }));
      break;
    case 'sub':
      runWrite('subscribe', () => api('/api/tags/subscribe', { method: 'POST', body: { tags: [tag] } }));
      break;
    case 'unsub':
      runWrite('unsubscribe', () => api('/api/tags/unsubscribe', { method: 'POST', body: { tags: [tag] } }));
      break;
    case 'exclude': {
      const name = el.dataset.name;
      const ok = window.confirm(`确认排除技能「${name}」？\n\n官方语义：个人排除按名称生效、不分类型，会同时排掉团队里叫 ${name} 的技能和 MCP 服务器。\n\n只修改你的个人配置（excludedSkills），不改团队仓库，也不改标签订阅。`);
      if (!ok) return;
      runWrite('exclude', () => api(`/api/skills/${encodeURIComponent(name)}/exclude`, { method: 'POST', body: { excluded: true } }));
      break;
    }
    case 'include': {
      const name = el.dataset.name;
      runWrite('include', () => api(`/api/skills/${encodeURIComponent(name)}/exclude`, { method: 'POST', body: { excluded: false } }));
      break;
    }
    case 'wb-close':
      hideWriteBar();
      break;
    case 'wb-retry': {
      const fn = state.write.retry;
      const action = state.write.action;
      if (fn) runWrite(action || 'sync', fn);
      break;
    }
    case 'retry-refresh':
      refreshAfterWrite();
      break;
    case 'open-skill':
      openDetail(el.dataset.name);
      break;
    case 'close-detail':
      closeDetail();
      break;
    case 'owned-state':
      state.owned.st = el.dataset.st;
      render();
      break;
    case 'disc-src':
      state.discover[el.dataset.key] = el.dataset.val;
      render();
      break;
  }
}

/* ── 渲染 ──────────────────────────────────────────── */
function render() {
  const view = $('#view');
  for (const link of $$('#nav a')) {
    const active = link.dataset.route === state.route;
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  renderControls();
  if (state.cliError) view.innerHTML = cliErrorView();
  else if (state.notInitialized) view.innerHTML = notInitializedView();
  else view.innerHTML = VIEWS[state.route]();
}

function renderControls() {
  $('#btn-sync').disabled = !state.data.overview || state.notInitialized
    || !!state.cliError || state.write.running || state.switching;
  renderWorkspaceSelect();
}

/* ── 事件绑定（事件委托） ─────────────────────────── */
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  e.preventDefault();
  onAction(el.dataset.action, el);
});
document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'disc-q') {
    state.discover.q = e.target.value;
    debounce(() => {
      const focused = document.activeElement === e.target;
      const pos = e.target.selectionStart;
      render();
      if (focused) {
        const next = $('#disc-q');
        if (next) { next.focus(); next.setSelectionRange(pos, pos); }
      }
    }, 180)();
  }
});
document.addEventListener('change', (e) => {
  const discTag = e.target.closest('[data-action="disc-tag"]');
  if (discTag) { state.discover.tag = discTag.value; render(); return; }
  if (e.target && e.target.id === 'ws-select') switchWorkspace(e.target.value);
});
window.addEventListener('hashchange', navigate);

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

function currentPanel() {
  const { route, tab } = state;
  if (route === 'owned' && tab !== 'skills') return [tab, `/api/${tab}`];
  if (route === 'team' && tab === 'diagnostics') return ['doctor', '/api/doctor'];
  if (route === 'more' && tab === 'models') return ['models', '/api/models'];
  if (route === 'more') return [`assets:${tab}`, `/api/assets?type=${tab}`];
  return null;
}

async function loadViewData({ refresh = false } = {}) {
  const panel = currentPanel();
  if (!panel || !state.data.overview || state.notInitialized || state.cliError) return true;
  const [name, url] = panel;
  if (!refresh && (state.data[name] || state.errors[name])) return !state.errors[name];
  try {
    const target = refresh && url.includes('?') ? `${url}&refresh=1` : url;
    const data = await loadSlice(name, () => api(target));
    if (data && currentPanel()?.[0] === name) render();
    return Boolean(data);
  } catch (err) {
    if (currentPanel()?.[0] === name) {
      render();
      if (state.data[name]) toastErr(err);
    }
    return false;
  }
}

function cliErrorView() {
  return `<div class="page-head"><h1>本地 TeamAI 命令行不可用</h1></div>
    <div class="errbanner"><span class="err-code">${esc(state.cliError.code)}</span>
      <span class="err-msg">${esc(state.cliError.message)}</span></div>
    <p class="hint">请确认能在终端运行 <code>teamai --version</code>，然后重新打开客户端。</p>`;
}

function notInitializedView() {
  const scope = state.workspaces?.items?.find((item) => item.current)?.scope;
  const command = scope === 'user' || scope === 'workspace' ? ` --scope ${scope}` : '';
  return `<div class="page-head"><h1>尚未连接团队</h1></div>
    <section class="connection-state">
      <p>从右上角切换到已连接的工作区，或在当前工作区的终端运行：</p>
      <code>teamai init &lt;团队仓库地址&gt;${command}</code>
      <p>连接完成后，点击「刷新」读取可下发的团队资产。</p>
      <button class="btn" data-action="refresh">刷新</button>
    </section>`;
}

boot();
