/* TeamAI 资产客户端 — 前端逻辑（零依赖）。数据全部来自本地环回 API（真实 CLI）。 */
'use strict';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  bootstrap: null,
  cliError: null,
  csrf: '',
  workspace: '',
  data: {},        // overview / skills / tags / hooks / mcp / assets / roles / doctor / models
  route: 'overview',
  notInitialized: false,
  write: { running: false, action: null, startedAt: 0, timer: null, retry: null, remote: null },
  discover: { q: '', src: 'all', st: 'all', tag: 'all', tab: 'team' },
  owned: { tab: 'skills', st: 'all' },
  more: { tab: 'rules' },
  loading: false,
  detail: null,
  workspaces: null,
  switching: false,
  epoch: 0,
  scorersError: null,
  benchmarksError: null,
  scoreOpts: null,
  scoreOptsError: null,
  jobs: null,
  jobsError: null,
  modal: null,
  scoreForm: null,
  benchForm: null,
  jobTimer: null,
  jobSignature: '',
};

// 每片数据的请求序号：写操作完成时递增以丢弃在途旧响应。
const seq = {};
function bump(name) { seq[name] = (seq[name] || 0) + 1; }
function bumpAll() {
  for (const k of ['overview', 'skills', 'tags', 'hooks', 'mcp', 'assets', 'roles', 'doctor', 'models', 'scorers', 'benchmarks', 'scoreOpts', 'jobs']) bump(k);
}
/** 带过期保护的加载：返回 null 表示结果已被更新的写操作作废。 */
async function loadSlice(name, fetcher) {
  const my = (seq[name] = (seq[name] || 0) + 1);
  const data = await fetcher();
  if (seq[name] !== my) return null;
  state.data[name] = data;
  return data;
}
/** 写操作完成后的最新写入：递增序号并直接落盘。 */
function put(name, data) {
  bump(name);
  state.data[name] = data;
}
/** 按需加载缺失切片（进入视图时兜底，避免“正在读取”成为终态）。 */
async function ensureSlice(name, fetcher) {
  if (state.data[name]) return;
  const my = (seq[name] = (seq[name] || 0) + 1);
  try {
    const d = await fetcher();
    if (seq[name] !== my) return;
    state.data[name] = d;
    render();
  } catch (e) {
    toastErr(e);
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
  if (state.loading) return;
  state.loading = true;
  const epoch = state.epoch;
  const q = refresh ? '?refresh=1' : '';
  try {
    await Promise.all([
      loadSlice('overview', () => api(`/api/overview${q}`)),
      loadSlice('skills', () => api(`/api/skills${q}`)),
      loadSlice('tags', () => api(`/api/tags${q}`)),
      loadSlice('hooks', () => api('/api/hooks')),
      loadSlice('mcp', () => api('/api/mcp')),
    ]);
    if (epoch !== state.epoch) return;
    state.notInitialized = false;
    render();
  } catch (err) {
    if (epoch !== state.epoch) return;
    if (err.code === 'NOT_INITIALIZED') {
      state.notInitialized = true;
      render();
      return;
    }
    if (err.code === 'CLI_BUILD_MISSING' || err.code === 'CLI_NOT_FOUND' || err.code === 'CLI_SPAWN_FAILED') {
      state.cliError = { code: err.code, message: err.message };
      render();
      return;
    }
    toastErr(err);
    render();
  } finally {
    if (epoch === state.epoch) state.loading = false;
  }
}

/**
 * 写操作完成后的增量刷新：只更新受影响的切片（标签、技能发现、状态计数），
 * 不重拉 doctor/hooks/mcp 等重接口；刷新失败与写入成功分开报告。
 */
async function refreshAfterWrite() {
  bumpAll();
  const failures = [];
  await Promise.all([
    api('/api/tags?refresh=1').then((d) => { put('tags', d); }).catch((e) => { failures.push(['tags', e]); }),
    api('/api/skills?refresh=1').then((d) => { put('skills', d); }).catch((e) => { failures.push(['skills', e]); }),
    api('/api/status?refresh=1').then((d) => {
      if (state.data.overview) {
        state.data.overview.counts = d.counts;
        state.data.overview.git = d.git;
        state.data.overview.sync = d.sync;
        state.data.overview.scope = d.scope;
        state.data.overview.updatedAt = new Date().toISOString();
      }
    }).catch((e) => { failures.push(['状态', e]); }),
  ]);
  // 非当前视图的数据失效，进入时按需加载；当前正显示的视图在后台更新。
 render();
  const ownedTab = state.route === 'owned' ? state.owned.tab : null;
  const needs = { hooks: ownedTab === 'hooks', mcp: ownedTab === 'mcp' };
  for (const name of ['hooks', 'mcp']) {
    if (!needs[name]) {
      bump(name);
      state.data[name] = null;
    }
  }
  if (needs.hooks) loadSlice('hooks', () => api('/api/hooks')).then(() => render()).catch(() => {});
  if (needs.mcp) loadSlice('mcp', () => api('/api/mcp')).then(() => render()).catch(() => {});
  if (state.route === 'more') {
    ensureAssets(state.more.tab, { force: true });
  } else {
    bump('assets');
    state.data.assets = null;
  }
  if (state.route === 'models') {
    ensureModels({ force: true });
  } else {
    bump('models');
    state.data.models = null;
  }
  if (state.route === 'scorers') {
    ensureScorers({ force: true });
  } else {
    bump('scorers');
    state.data.scorers = null;
    state.scorersError = null;
  }
  if (state.route === 'benchmarks') {
    ensureBenchmarks({ force: true });
  } else {
    bump('benchmarks');
    state.data.benchmarks = null;
    state.benchmarksError = null;
  }
  if (failures.length > 0) {
    const [slice, e] = failures[0];
    toast('err', `写入已成功，但刷新${slice}失败（${e.code || 'INTERNAL_ERROR'}）`,
      `${esc(e.message)}<br><a href="#" data-action="retry-refresh">点击重试刷新</a>`, e.requestId);
  }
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
  renderWorkspaceSelect();
  try {
    const res = await api('/api/workspace/switch', { method: 'POST', body: { workspace: target } });
    state.workspace = res.workspace;
    state.epoch += 1;
    state.loading = false;
    bumpAll();
    state.data = {};
    state.notInitialized = false;
    state.cliError = null;
    state.detail = null;
    state.scorersError = null;
    state.benchmarksError = null;
    state.scoreOpts = null;
    state.scoreOptsError = null;
    state.jobs = null;
    state.jobsError = null;
    state.modal = null;
    state.scoreForm = null;
    state.benchForm = null;
    state.jobSignature = '';
    clearTimeout(state.jobTimer);
    state.jobTimer = null;
    closeDetail();
    renderModal();
    hideWriteBar();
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
    renderWorkspaceSelect();
    if (!state.cliError) {
      await loadData();
      if (state.route === 'scorers' || state.route === 'benchmarks') loadJobs();
    } else render();
    toast('ok', '已切换工作区', esc(state.workspace));
  } catch (err) {
    toastErr(err);
  } finally {
    state.switching = false;
    busy('正在切换工作区…', false);
    renderWorkspaceSelect();
  }
}

async function boot() {
  state.route = currentRoute();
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
  if (!state.cliError) {
    await loadData();
    if (state.route === 'scorers' || state.route === 'benchmarks') loadJobs();
  } else render();
}

/* ── 路由 ──────────────────────────────────────────── */
function navigate() {
  const route = currentRoute();
  state.route = route;
  render();
  if (route === 'scorers' || route === 'benchmarks') loadJobs();
}
function currentRoute() {
  const m = (location.hash || '').match(/^#\/([\w-]+)/);
  return (m && m[1]) || 'overview';
}

/* ── 语义工具 ──────────────────────────────────────── */
const SUB_BY = {
  role: '角色命名空间', tag: '标签订阅', all: '全部拉取', untagged: '无标签',
  none: '未订阅', 'role-other': '其他角色命名空间',
};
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
  const o = state.data.overview;
  if (!o) return loadingView();
  const c = o.counts || {};
  const stat = (n, l, href) => `<div class="stat"><a class="stat-link" href="${href}"><span class="num">${n}</span><span class="lbl"><span class="dot"></span>${l}</span></a></div>`;
  const counts = `
    <div class="grid grid-4">
      ${stat(c.skills ?? 0, '技能', '#/discover')}
      ${stat(c.hooks ?? 0, 'Hooks', '#/owned')}
      ${stat(c.mcp ?? 0, 'MCP', '#/owned')}
      ${stat(c.rules ?? 0, '规则', '#/more')}
      ${stat(c.docs ?? 0, '知识文档', '#/more')}
      ${stat(c.agents ?? 0, 'Agents', '#/more')}
      ${stat(c.workflows ?? 0, '工作流', '#/more')}
      ${stat(c.models ?? 0, '模型', '#/models')}
    </div>`;
  const scopeName = o.scope === 'workspace' ? '工作区' : o.scope === 'project' ? '项目' : '用户';
  const git = o.git || {};
  const gitState = git.upToDate ? '已同步' : `领先 ${git.ahead} / 落后 ${git.behind} / 本地改动 ${git.modified}`;
  const roleSrc = { assigned: '团队分配', default: '团队默认', local: '本机选择', none: '未配置' }[o.roles?.source] ?? '未配置';
  const team = `
    <div class="card">
      <h2>团队信息 <span class="hint">真实来源：teamai status / roles / members / projects</span></h2>
      <dl class="kv">
        <dt>团队名称</dt><dd>${esc(o.team?.name ?? '—')}</dd>
        <dt>作用域</dt><dd>${scopeName}${o.projectRoot ? ` <span class="mono">(${esc(o.projectRoot)})</span>` : ''}</dd>
        <dt>团队仓库</dt><dd class="mono">${esc(o.team?.repo ?? '—')}</dd>
        <dt>数据目录</dt><dd class="mono">${esc(o.dataHome ?? '—')}</dd>
        <dt>Git 状态</dt><dd>${gitState}</dd>
        <dt>角色</dt><dd>${roleSrc}${o.roles?.roles?.length ? ` · ${esc(o.roles.roles.join('、'))}` : ''}${o.roles?.primaryRole ? `（主：${esc(o.roles.primaryRole)}）` : ''}</dd>
        <dt>活动项目</dt><dd>${o.projects?.active?.length ? esc(o.projects.active.join('、')) : '无'}</dd>
        <dt>成员</dt><dd>${(o.members ?? []).map((m) => `${esc(m.username)}${m.you ? '（你）' : ''}`).join('、') || '无'}</dd>
      </dl>
    </div>`;
  const sync = `
    <div class="card">
      <h2>同步状态 <span class="hint">真实来源：teamai status</span></h2>
      <dl class="kv">
        <dt>上次拉取</dt><dd>${esc(o.sync?.lastPull ?? '从未')}</dd>
        <dt>上次推送</dt><dd>${esc(o.sync?.lastPush ?? '从未')}</dd>
      </dl>
      <div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-primary" data-action="sync">立即同步（teamai pull）</button>
        <button class="btn" data-action="goto" data-to="#/team">查看团队状态</button>
        <button class="btn" data-action="goto" data-to="#/doctor">查看诊断</button>
      </div>
      <div id="sync-summary"></div>
    </div>`;
  const tags = o.tags;
  const tagsCard = `
    <div class="card">
      <h2>标签订阅 <span class="hint">真实来源：teamai tags list</span></h2>
      ${!tags || !tags.configured
        ? '<div class="empty" style="padding:18px"><div class="t">团队未配置 tags.yaml</div><div class="s">不按标签过滤，全部资源同步。</div></div>'
        : tags.items.length === 0
          ? '<div class="empty" style="padding:18px"><div class="t">tags.yaml 中暂无标签</div></div>'
          : `<table class="tbl"><thead><tr><th>标签</th><th>技能</th><th>规则</th><th>订阅状态</th><th></th></tr></thead><tbody>
              ${tags.items.map((t) => `<tr>
                <td><code>${esc(t.tag)}</code></td><td>${t.skills}</td><td>${t.rules}</td>
                <td>${t.subscribed ? '<span class="badge badge-ok">已订阅</span>' : '<span class="badge badge-muted">未订阅</span>'}</td>
                <td>${t.subscribed
                  ? `<button class="btn btn-sm" data-action="unsub" data-tag="${esc(t.tag)}">取消订阅</button>`
                  : `<button class="btn btn-sm btn-primary" data-action="sub" data-tag="${esc(t.tag)}">订阅</button>`}</td>
              </tr>`).join('')}
            </tbody></table>
            ${tags.untaggedSkills > 0 ? `<div class="legend" style="margin-top:8px">${tags.untaggedSkills} 个技能无标签：${roleModeFromOverview() ? '团队声明角色后根技能只经标签订阅到达，无标签的根技能不再自动同步（命名空间技能经角色资格生效）' : '未订阅时全部同步；有订阅时按名称始终同步'}，除非被个人排除。</div>` : ''}`}
      <div style="margin-top:8px"><a href="#/tags">管理标签订阅 →</a></div>
    </div>`;
  const d = o.doctor;
  const doctorCard = `
    <div class="card">
      <h2>团队诊断 <span class="hint">真实来源：teamai doctor --json</span></h2>
      ${!d ? '<div class="empty" style="padding:18px"><div class="t">诊断不可用</div></div>'
        : `<div style="margin-bottom:8px">${d.ok ? '<span class="badge badge-ok">全部通过</span>' : `<span class="badge badge-bad">${d.checks.filter((x) => !x.ok).length} 项未通过</span>`}
          <span class="badge badge-muted">${d.checks.filter((x) => x.warning).length} 项有提示</span>
          <span class="badge badge-muted">共 ${d.checks.length} 项检查</span></div>
        <div style="display:flex;flex-direction:column;gap:6px">
          ${d.checks.filter((x) => !x.ok).slice(0, 4).map((x) => `<div><span class="badge badge-bad">✗</span> ${esc(x.name)}${x.fix ? `<div class="sub" style="color:var(--muted);font-size:12px;margin:2px 0 0 22px">${esc(x.fix)}</div>` : ''}</div>`).join('')}
          ${d.checks.filter((x) => x.ok).length > 0 ? `<div style="color:var(--muted);font-size:12px">${d.checks.filter((x) => x.ok).length} 项通过… <a href="#/doctor">查看全部</a></div>` : ''}
        </div>`}
    </div>`;
  const errs = (o.errors || []).map((e) => `<div class="errbanner" style="margin-bottom:6px"><span class="err-code">${esc(e.code)}</span><span class="err-msg">${esc(e.message)}</span><span class="err-rid">${esc(e.section)}</span></div>`).join('');
  return `
    <div class="page-head"><div><h1>资产总览</h1><div class="sub">团队分发 · 个人订阅 · 本地生效，均来自真实 CLI 数据</div></div>
    <div class="actions"><button class="btn" data-action="refresh">重新读取</button></div></div>
    ${errs}
    ${counts}
    <div style="height:14px"></div>
    ${team}
    ${sync}
    ${tagsCard}
    ${doctorCard}`;
}

/* ── 视图：我的资产 ────────────────────────────────── */
function vOwned() {
  const t = state.owned.tab;
  const seg = (id, label) => `<button class="${state.owned.tab === id ? 'on' : ''}" data-action="owned-tab" data-tab="${id}">${label}</button>`;
  const tabs = `<div class="seg">${seg('skills', '技能')}${seg('hooks', 'Hooks')}${seg('mcp', 'MCP')}</div>`;
  if (t === 'skills' && !state.data.skills) {
    ensureSlice('skills', () => api('/api/skills'));
    return `<div class="page-head"><div><h1>我的资产</h1><div class="sub">正在加载技能…</div></div><div class="actions">${tabs}</div></div>${loadingView()}`;
  }
  // Hooks/MCP 数据可能刚被写操作失效：进入时按需加载（写后无全量刷新）。
  if (t === 'hooks' && !state.data.hooks) {
    loadSlice('hooks', () => api('/api/hooks')).then(() => render()).catch((e) => toastErr(e));
    return `<div class="page-head"><div><h1>我的资产</h1><div class="sub">正在加载 Hooks…</div></div><div class="actions">${tabs}</div></div>${loadingView()}`;
  }
  if (t === 'mcp' && !state.data.mcp) {
    loadSlice('mcp', () => api('/api/mcp')).then(() => render()).catch((e) => toastErr(e));
    return `<div class="page-head"><div><h1>我的资产</h1><div class="sub">正在加载 MCP…</div></div><div class="actions">${tabs}</div></div>${loadingView()}`;
  }
  let body = '';
  if (t === 'skills') body = ownedSkills();
  else if (t === 'hooks') body = ownedHooks();
  else body = ownedMcp();
  return `<div class="page-head"><div><h1>我的资产</h1><div class="sub">我已拥有 / 团队分发到我的资源，以及实际生效状态</div></div><div class="actions">${tabs}</div></div>
  <div class="legend"><span class="badge badge-info">团队资格</span> 团队仓库中存在；<span class="badge badge-ok">个人订阅</span> 标签/角色命中；<span class="badge badge-bad">个人排除</span> 我主动排除；<span class="badge badge-muted">本地未生效</span> 尚未下发到工具目录</div>
  ${body}`;
}

function ownedSkills() {
  const feed = state.data.skills;
  if (!feed) return loadingView();
  const st = state.owned.st;
  const installed = installedSet();
  let items = feed.team || [];
  const count = (f) => items.filter(f).length;
  const segs = [['all', `全部 ${items.length}`], ['eff', `本地生效 ${count((s) => installed.has(s.name))}`], ['noeff', `本地未生效 ${count((s) => !installed.has(s.name) && !s.excluded)}`], ['ex', `已排除 ${count((s) => s.excluded)}`]];
  const seg = (id, label) => `<button class="${st === id ? 'on' : ''}" data-action="owned-state" data-st="${id}">${label}</button>`;
  const filterbar = `<div class="filterbar"><div class="seg">${segs.map(([id, l]) => seg(id, l)).join('')}</div></div>`;
  if (items.length === 0) {
    return `${filterbar}<div class="empty"><div class="big">⌕</div><div class="t">团队仓库还没有技能</div><div class="s">用 <code>teamai push --skill</code> 分享你的技能，或让团队在仓库 <code>skills/</code> 下添加。</div></div>`;
  }
  let list = items;
  if (st === 'eff') list = items.filter((s) => installed.has(s.name));
  if (st === 'noeff') list = items.filter((s) => !installed.has(s.name) && !s.excluded);
  if (st === 'ex') list = items.filter((s) => s.excluded);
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
  if (!h) return loadingView();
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
  if (!m) return loadingView();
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
  if (!feed) {
    ensureSlice('skills', () => api('/api/skills'));
    return loadingView();
  }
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
    <div class="page-head"><div><h1>技能发现</h1><div class="sub">团队仓库技能（可订阅）+ 内置技能（随 CLI 提供）；订阅即调用 <code>teamai tags subscribe</code></div></div>
    <div class="actions"><button class="btn" data-action="refresh">重新读取</button></div></div>
    <div class="legend"><span class="badge badge-info">团队资格</span> 仓库中存在；<span class="badge badge-ok">个人订阅</span> 标签命中即同步；<span class="badge badge-warn">未订阅</span> 角色模式下不生效；<span class="badge badge-ok">本地生效</span> 已下发到工具目录</div>
    ${feed.roleContext ? '<div class="errbanner" style="border-color:rgba(232,180,90,.4);background:rgba(232,180,90,.06)"><span class="err-code">ROLE_MODE</span><span class="err-msg">团队已声明角色（你持有：' + esc((feed.roles?.roles || []).join('、') || '无') + '）：根技能只通过标签订阅到达，命名空间技能经角色资格到达。</span></div>' : ''}
    ${filterbar}
    <div style="margin-bottom:12px;color:var(--muted);font-size:12px">共 ${items.length} 项${q ? `（搜索 “${esc(q)}”）` : ''}</div>
    ${cards}`;
}

/* ── 视图：标签订阅 ────────────────────────────────── */
function vTags() {
  const t = state.data.tags;
  if (!t) return loadingView();
  const roleMode = roleModeFromOverview();
  const explainer = `
    <div class="card" style="background:transparent;border-style:dashed">
      <h2>订阅语义 <span class="hint">官方：teamai tags subscribe / unsubscribe</span></h2>
      <ul style="margin:0;padding-left:18px;color:var(--text-2);font-size:13px;line-height:1.9">
        ${roleMode
          ? '<li>团队已声明角色（成员持有角色）：根技能<b>只经标签订阅</b>到达，无标签的根技能也不再自动同步；命名空间技能经角色资格生效。</li>'
          : '<li>未订阅任何标签：同步全部资源；订阅后只同步“匹配该标签或<b>无标签</b>”的技能/规则。</li>'}
        <li>订阅标签：匹配该标签（以及${roleMode ? '角色命名空间技能' : '无标签技能'}）的资源被同步，其余过滤（已下发副本会被移除）。</li>
        <li>订阅是<b>个人维度</b>，写入当前作用域（项目/用户）配置，不修改团队仓库。</li>
        <li>个人排除（<code>teamai skill exclude</code>）按名称生效，可覆盖标签订阅；见技能详情。</li>
      </ul>
    </div>`;
  const table = !t.configured
    ? `<div class="empty"><div class="big">#</div><div class="t">团队未配置 tags.yaml</div><div class="s">不按标签过滤；管理员可在仓库根添加 <code>tags.yaml</code>。</div></div>`
    : t.broken
      ? `<div class="errbanner"><span class="err-code">TAGS_BROKEN</span><span class="err-msg">tags.yaml 无法读取，请在团队仓库修复。</span></div>`
      : t.items.length === 0
        ? `<div class="empty"><div class="big">#</div><div class="t">tags.yaml 中暂无标签</div></div>`
        : `<table class="tbl"><thead><tr><th>标签</th><th>技能数</th><th>规则数</th><th>我的订阅</th><th>操作</th></tr></thead><tbody>
            ${t.items.map((x) => `<tr>
              <td><code>${esc(x.tag)}</code></td><td>${x.skills}</td><td>${x.rules}</td>
              <td>${x.subscribed ? '<span class="badge badge-ok">已订阅</span>' : '<span class="badge badge-muted">未订阅</span>'}</td>
              <td>${x.subscribed
                ? `<button class="btn btn-sm btn-danger" data-action="unsub" data-tag="${esc(x.tag)}">取消订阅</button>`
                : `<button class="btn btn-sm btn-primary" data-action="sub" data-tag="${esc(x.tag)}">订阅</button>`}</td>
            </tr>`).join('')}
          </tbody></table>`;
  return `<div class="page-head"><div><h1>标签订阅</h1><div class="sub">选择团队资源按标签分发的收件范围</div></div></div>
  ${explainer}
  <div class="card"><h2>团队标签 ${t.untaggedSkills > 0 ? `<span class="hint">${t.untaggedSkills} 个技能无标签</span>` : ''}</h2>${table}</div>`;
}

/* ── 视图：团队状态 ────────────────────────────────── */
function vTeam() {
  const o = state.data.overview;
  if (!o) return loadingView();
  const git = o.git || {};
  const rows = [
    ['作用域', o.scope === 'workspace' ? '工作区' : o.scope],
    ['数据目录', o.dataHome],
    ['团队仓库', o.team?.repo],
    ['仓库本地路径', o.team?.localPath],
    ['Git 领先', git.ahead],
    ['Git 落后', git.behind],
    ['本地改动文件', git.modified],
    ['上次拉取', o.sync?.lastPull],
    ['上次推送', o.sync?.lastPush],
  ];
  return `<div class="page-head"><div><h1>团队状态</h1><div class="sub">真实来源：teamai status</div></div>
  <div class="actions"><button class="btn btn-primary" data-action="sync">同步（teamai pull）</button><button class="btn" data-action="refresh">刷新</button></div></div>
  <div class="card"><h2>状态详情</h2><dl class="kv">${rows.map(([k, v]) => `<dt>${k}</dt><dd class="mono">${esc(v ?? '—')}</dd>`).join('')}</dl></div>
  <div class="card"><h2>团队资源计数</h2><div class="grid grid-3">${Object.entries(o.counts || {}).map(([k, v]) => `<div class="stat"><span class="num">${v}</span><span class="lbl"><span class="dot"></span>${esc(k)}</span></div>`).join('')}</div></div>
  <div id="sync-summary"></div>`;
}

/* ── 视图：团队诊断 ────────────────────────────────── */
function vDoctor() {
  const d = state.data.overview?.doctor;
  if (!d) return loadingView();
  const icon = (c) => c.ok ? '<span class="badge badge-ok">通过</span>' : c.warning ? '<span class="badge badge-warn">提示</span>' : '<span class="badge badge-bad">失败</span>';
  const mode = d.runMode ? `${d.runMode.mode}（来源：${d.runMode.source}）` : '—';
  return `<div class="page-head"><div><h1>团队诊断</h1><div class="sub">真实来源：teamai doctor --json</div></div>
  <div class="actions"><button class="btn" data-action="refresh">重新诊断</button></div></div>
  <div class="card"><h2>运行模式 <span class="hint">${esc(mode)}</span></h2>
  ${d.ok ? '<span class="badge badge-ok">全部通过</span>' : `<span class="badge badge-bad">${d.checks.filter((x) => !x.ok).length} 项未通过</span>`}
  <div style="margin-top:10px">${d.checks.map((c) => `
    <div style="display:flex;gap:10px;padding:7px 2px;border-bottom:1px solid var(--border-soft)">
      ${icon(c)}<div style="flex:1"><div>${esc(c.name)}</div>${c.fix ? `<div class="sub" style="color:var(--muted);font-size:12px;margin-top:2px">${esc(c.fix)}</div>` : ''}</div>
    </div>`).join('')}</div></div>
  ${(d.notes || []).length ? `<div class="card"><h2>备注</h2><ul style="margin:0;padding-left:18px;color:var(--text-2);font-size:13px">${d.notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul></div>` : ''}`;
}

/* ── 视图：其他资产 ────────────────────────────────── */
function vMore() {
  const tabs = [['rules', '规则'], ['docs', '知识文档'], ['agents', 'Agents'], ['workflows', '工作流']];
  const t = state.more.tab;
  const seg = (id, label) => `<button class="${t === id ? 'on' : ''}" data-action="more-tab" data-tab="${id}">${label}</button>`;
  const a = state.data.assets?.[t];
  if (!a) {
    ensureAssets(t);
    return loadingView();
  }
  const rows = !a ? '<div class="empty" style="padding:20px"><div class="t">加载中…</div></div>'
    : a.items.length === 0
      ? `<div class="empty"><div class="big">▦</div><div class="t">团队仓库还没有 ${t}</div><div class="s">命令行查看：<code>teamai list ${t}</code></div></div>`
      : a.items.map((i) => `<div class="row"><div class="main"><div class="name">${esc(i.name)}</div>${i.source ? `<div class="sub">${esc(i.source)}</div>` : ''}</div></div>`).join('');
  return `<div class="page-head"><div><h1>其他资产</h1><div class="sub">真实来源：teamai list --json；未图形化的管理操作请用官方 CLI</div></div>
  <div class="actions"><div class="seg">${tabs.map(([id, l]) => seg(id, l)).join('')}</div></div></div>
  <div class="card">${rows}</div>`;
}

function vModels() {
  const m = state.data.models;
  if (!m) {
    ensureModels();
    return loadingView();
  }
  const profiles = m.items ?? [];
  const rows = profiles.length === 0
    ? '<div class="empty"><div class="big">◈</div><div class="t">没有模型配置</div><div class="s">命令行查看：<code>teamai models list</code>；管理用 <code>teamai models add/switch</code></div></div>'
    : profiles.map((p) => `<div class="card" style="margin-bottom:12px">
        <h2>${esc(p.id)} <span class="hint">${esc(p.name)}${p.personal ? ' · 个人' : ''}</span></h2>
        <dl class="kv">
          <dt>来源</dt><dd>${esc(p.from ?? '—')}</dd>
          <dt>API Key</dt><dd>${esc(p.apiKey ?? '—')}</dd>
          <dt>网关</dt><dd class="mono">${esc(p.gateway ?? '—')}</dd>
          <dt>模型</dt><dd>${(p.models || []).map((g) => `<code>${esc(g.protocols)}</code> ${esc(g.models)}`).join('<br>') || '—'}</dd>
          <dt>Agents</dt><dd>${esc(p.agents ?? '—')}</dd>
          <dt>Active</dt><dd>${esc(p.active ?? '—')}</dd>
        </dl></div>`).join('');
  return `<div class="page-head"><div><h1>模型</h1><div class="sub">真实来源：teamai models list</div></div></div>${rows}`;
}

/* ── 辅助：评分与评测展示 ──────────────────────────── */
function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function cmdList(cmds) {
  return `<div class="cmd-list">${cmds.map(([c, desc]) => `<div class="cmd-row">
    <div class="cmd-main"><code>${esc(c)}</code></div>
    <div class="cmd-desc">${desc}</div>
  </div>`).join('')}</div>`;
}

function codeBlock(value) {
  let text;
  if (value == null) text = '';
  else if (typeof value === 'string') text = value;
  else text = JSON.stringify(value, null, 2);
  return `<pre class="codebox">${esc(text)}</pre>`;
}

function labelChips(labels) {
  if (!labels || !labels.length) return '<span class="badge badge-muted">没有标签</span>';
  return `<div class="labels-row">${labels.map((l) => `<span class="label-item"><code>${esc(l.value)}</code><span class="badge ${l.score > 0 ? 'badge-ok' : 'badge-muted'}">${esc(l.score)} 分</span>${l.description ? `<span class="label-desc">${esc(l.description)}</span>` : ''}</span>`).join('')}</div>`;
}

function scorerMeta(x) {
  const items = [
    x.passingScore != null ? `及格分 ${x.passingScore}` : '及格分未设置',
    x.samplingRate != null ? `采样 ${x.samplingRate}%` : '采样默认 25%',
    x.sessions ? '会话评分' : null,
    x.model ? `评委模型 ${x.model}` : '评委模型默认',
    x.tool ? `工具 ${x.tool}` : null,
    x.isolation ? `隔离 ${x.isolation}` : null,
    x.stages && x.stages.length ? `阶段 ${x.stages.join('/')}` : null,
  ].filter(Boolean);
  return items.map((t) => `<span class="badge badge-muted">${esc(t)}</span>`).join(' ');
}

function armSummary(arm, index) {
  const fallback = `arm-${index + 1}`;
  if (!arm || typeof arm !== 'object') return `<code>${esc(fallback)}</code>`;
  const { name, ...rest } = arm;
  const parts = Object.entries(rest).map(([k, v]) => `${k}: ${v && typeof v === 'object' ? JSON.stringify(v) : String(v)}`);
  return `<code>${esc(name ?? fallback)}</code>${parts.length ? `<span class="arm-diff">${esc(parts.join('；'))}</span>` : ''}`;
}

function ensureScorers({ force = false } = {}) {
  if (!force && state.data.scorers) return;
  state.scorersError = null;
  const my = (seq.scorers = (seq.scorers || 0) + 1);
  api('/api/scorers').then((d) => {
    if (seq.scorers !== my) return;
    state.data.scorers = d;
    if (state.route === 'scorers') render();
    if (state.modal) renderModal();
  }).catch((err) => {
    if (seq.scorers !== my) return;
    state.scorersError = err;
    if (state.route === 'scorers') render();
    if (state.modal) renderModal();
  });
}

function ensureBenchmarks({ force = false } = {}) {
  if (!force && state.data.benchmarks) return;
  state.benchmarksError = null;
  const my = (seq.benchmarks = (seq.benchmarks || 0) + 1);
  api('/api/benchmarks').then((d) => {
    if (seq.benchmarks !== my) return;
    state.data.benchmarks = d;
    if (state.route === 'benchmarks') render();
    if (state.modal) renderModal();
  }).catch((err) => {
    if (seq.benchmarks !== my) return;
    state.benchmarksError = err;
    if (state.route === 'benchmarks') render();
    if (state.modal) renderModal();
  });
}

/* ── 评分/评测交互：选项、任务与弹窗 ──────────────── */
function ensureScoreOptions({ force = false } = {}) {
  if (!force && state.scoreOpts) return;
  const epoch = state.epoch;
  state.scoreOptsError = null;
  api(`/api/score/options${force ? '?refresh=1' : ''}`).then((d) => {
    if (epoch !== state.epoch) return;
    state.scoreOpts = d;
    if (state.modal && state.modal.kind === 'score') renderModal();
  }).catch((err) => {
    if (epoch !== state.epoch) return;
    state.scoreOptsError = err;
    if (state.modal && state.modal.kind === 'score') renderModal();
  });
}

function findJob(id) {
  if (!id) return null;
  return (state.jobs?.items || []).find((j) => j.id === id) || null;
}

function jobStatusBadge(job) {
  if (job.status === 'running') return '<span class="badge badge-info">运行中</span>';
  if (job.status === 'succeeded') return '<span class="badge badge-ok">已完成</span>';
  if (job.status === 'skipped') return '<span class="badge badge-warn">本次未抽中</span>';
  return '<span class="badge badge-bad">失败</span>';
}

function renderJobStatus(job, { compact = false } = {}) {
  if (!job) return '';
  const labels = (job.labels || []).map((l) => `<div class="label-item"><code>${esc(l.scorer)}</code> → <span class="badge badge-muted">${esc(l.label)}</span>${l.score != null ? `<span class="label-desc">${esc(l.score)} 分</span>` : ''}</div>`).join('');
  return `<div class="job-status job-${esc(job.status)}">
    <div class="job-head">${jobStatusBadge(job)}<b>${esc(job.title || '任务')}</b><span class="hint">${esc(job.workspace || '')}</span></div>
    ${job.message ? `<div class="job-msg">${esc(job.message)}</div>` : ''}
    ${labels ? `<div class="labels-row" style="margin-top:6px">${labels}</div>` : ''}
    ${job.runId ? `<div class="job-actions"><button class="btn btn-sm" data-action="open-run" data-run="${esc(job.runId)}" data-job="${esc(job.id)}">查看运行详情</button></div>` : ''}
    ${!compact && job.logTail ? `<details class="yaml-detail"><summary>执行输出（末尾）</summary><pre class="codebox">${esc(job.logTail)}</pre></details>` : ''}
  </div>`;
}

function jobsSignature(data) {
  return (data?.items || []).map((j) => `${j.id}:${j.status}:${j.errorCode || ''}:${j.runId || ''}:${j.message || ''}`).join('|');
}

function scheduleJobsPoll() {
  if (state.jobTimer) {
    clearTimeout(state.jobTimer);
    state.jobTimer = null;
  }
  const running = (state.jobs?.items || []).some((j) => j.status === 'running');
  if (running) {
    state.jobTimer = setTimeout(() => { loadJobs(); }, 1500);
  }
}

function upsertJob(job) {
  if (!state.jobs) state.jobs = { items: [], running: false, workspace: state.workspace };
  const items = (state.jobs.items || []).filter((j) => j.id !== job.id);
  items.unshift(job);
  state.jobs = { ...state.jobs, items, running: items.some((j) => j.status === 'running') };
  state.jobSignature = jobsSignature(state.jobs);
  scheduleJobsPoll();
}

function applyJobs(data) {
  const prev = state.jobs;
  const prevStates = new Map((prev?.items || []).map((j) => [j.id, j.status]));
  state.jobs = data;
  state.jobsError = null;
  let refreshScorers = false;
  let refreshBench = false;
  let finished = false;
  for (const job of data.items || []) {
    if (prevStates.get(job.id) === 'running' && job.status !== 'running') {
      finished = true;
      if (job.kind === 'score' || job.kind === 'drain') refreshScorers = true;
      if (job.kind === 'benchmark') refreshBench = true;
    }
  }
  if (refreshScorers) ensureScorers({ force: true });
  if (refreshBench) ensureBenchmarks({ force: true });
  if (finished) ensureScoreOptions({ force: true });
  const sig = jobsSignature(data);
  const changed = !prev || sig !== state.jobSignature;
  state.jobSignature = sig;
  scheduleJobsPoll();
  if (changed) {
    if (state.route === 'scorers' || state.route === 'benchmarks') render();
    else if (state.modal) renderModal();
  }
}

function loadJobs() {
  const epoch = state.epoch;
  api('/api/jobs').then((d) => {
    if (epoch !== state.epoch) return;
    applyJobs(d);
  }).catch((err) => {
    if (epoch !== state.epoch) return;
    state.jobsError = err;
    if (state.route === 'scorers' || state.route === 'benchmarks' || state.modal) render();
    scheduleJobsPoll();
  });
}

function jobsCardFor(kinds) {
  const items = (state.jobs?.items || []).filter((j) => kinds.includes(j.kind)).slice(0, 8);
  if (state.jobsError) {
    return `<div class="errbanner" style="margin-bottom:12px"><span class="err-code">${esc(state.jobsError.code || 'ERROR')}</span><span class="err-msg">任务状态读取失败：${esc(state.jobsError.message)}</span></div>`;
  }
  if (!items.length) return '';
  const title = kinds.includes('benchmark') ? '评测任务' : '评分任务';
  return `<div class="card"><h2>${title} <span class="hint">后台运行，刷新页面后仍可找回</span></h2>${items.map((j) => renderJobStatus(j)).join('')}</div>`;
}

function filterSessions(sessions, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return sessions;
  return sessions.filter((s) => `${s.id} ${s.prompt} ${s.source}`.toLowerCase().includes(q));
}

function sessionOptionLabel(s) {
  return `${s.prompt ? s.prompt.slice(0, 50) : s.id} · ${s.source || '会话'} · ${s.id.slice(0, 8)}`;
}

function filterRuns(runs, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return runs;
  return runs.filter((r) => `${r.id} ${r.name} ${(r.steps || []).map((s) => s.path).join(' ')}`.toLowerCase().includes(q));
}

function runOptionLabel(r) {
  return `${r.name || '运行'} · ${r.id.slice(0, 10)} · ${r.status || ''}`;
}

function availableScorers(form) {
  const opts = state.scoreOpts;
  if (!opts) return [];
  let list = (opts.scorers || []).filter((s) => s.cached);
  if (form.targetKind === 'session') {
    list = list.filter((s) => s.sessions);
  } else {
    const run = (opts.runs || []).find((r) => r.id === form.runId);
    const step = run?.steps.find((s) => s.path === form.step);
    list = step ? list.filter((s) => step.scorers.includes(s.name)) : [];
  }
  return list;
}

function prepareScoreForm() {
  const f = state.scoreForm;
  const opts = state.scoreOpts;
  if (!f || !opts) return;
  if (f.targetKind === 'session') {
    const list = filterSessions(opts.sessions || [], f.sessionQuery);
    if (!list.some((x) => x.id === f.session)) f.session = list[0]?.id || '';
  } else {
    const runs = filterRuns(opts.runs || [], f.runQuery);
    if (!runs.some((r) => r.id === f.runId)) {
      f.runId = runs[0]?.id || '';
      f.step = '';
      f.pass = '';
    }
    const run = (opts.runs || []).find((r) => r.id === f.runId);
    const steps = run?.steps || [];
    if (!steps.some((s) => s.path === f.step)) {
      f.step = steps[0]?.path || '';
      f.pass = '';
    }
    const step = steps.find((s) => s.path === f.step);
    if (step) {
      const p = Number(f.pass);
      if (!step.passes.includes(p)) f.pass = step.latestPass;
    } else {
      f.pass = '';
    }
  }
  const list = availableScorers(f);
  if (!list.some((s) => s.name === f.scorer)) {
    f.scorer = list[0]?.name || '';
    f.label = '';
  }
  const scorer = list.find((s) => s.name === f.scorer);
  if (f.mode === 'manual' && scorer && !scorer.labels.some((l) => l.value === f.label)) f.label = '';
}

function scoreFormValidation() {
  const f = state.scoreForm;
  if (!f || !state.scoreOpts) return '评分选项尚未加载';
  if (f.targetKind === 'session') {
    if (!f.session) return '请选择会话';
  } else {
    if (!f.runId) return '请选择运行';
    if (!f.step) return '请选择运行步骤';
  }
  if (!f.scorer) return '请选择评分器';
  if (f.mode === 'manual' && !f.label) return '请选择人工标签';
  return null;
}

function renderScoreModalBody() {
  const f = state.scoreForm;
  if (!f) return '';
  if (!state.scoreOpts) {
    if (state.scoreOptsError) {
      const e = state.scoreOptsError;
      return `<div class="errbanner"><span class="err-code">${esc(e.code || 'ERROR')}</span><span class="err-msg">${esc(e.message)}</span></div>
        <div class="form-actions"><button class="btn" data-action="reload-score-options">重试</button><button class="btn" data-action="close-modal">关闭</button></div>`;
    }
    return '<div class="empty" style="padding:30px"><span class="spinner" style="display:inline-block"></span><div class="t" style="margin-top:8px">正在读取会话、运行与评分器…</div></div>';
  }
  prepareScoreForm();
  const opts = state.scoreOpts;
  let html = `<div class="hint modal-hint">当前工作区：<code>${esc(state.workspace)}</code>。选项全部来自该工作区的真实 CLI 数据。</div>`;
  html += `<div class="form-row"><div class="form-label">目标类型</div><div class="radio-row">
    <label class="radio"><input type="radio" name="score-target" data-field="targetKind" value="session" ${f.targetKind === 'session' ? 'checked' : ''}> 会话</label>
    <label class="radio"><input type="radio" name="score-target" data-field="targetKind" value="step" ${f.targetKind === 'step' ? 'checked' : ''}> 工作流运行步骤</label>
  </div></div>`;

  if (f.targetKind === 'session') {
    const sessions = filterSessions(opts.sessions || [], f.sessionQuery);
    const options = sessions.length
      ? sessions.map((s) => `<option value="${esc(s.id)}">${esc(sessionOptionLabel(s))}</option>`).join('')
      : '<option value="">没有匹配的会话</option>';
    html += `<div class="form-row"><div class="form-label">搜索会话</div><input class="form-input" id="score-session-search" value="${esc(f.sessionQuery)}" placeholder="按提示词、会话 ID 或来源搜索" autocomplete="off"></div>
      <div class="form-row"><div class="form-label">会话</div><select id="score-session" data-field="session" ${sessions.length ? '' : 'disabled'}>${options}</select></div>`;
    if (opts.sessionsError) html += `<div class="errbanner" style="margin-top:6px"><span class="err-code">会话</span><span class="err-msg">${esc(opts.sessionsError)}</span></div>`;
    else if (!(opts.sessions || []).length) html += '<div class="hint">当前工作区最近 30 天没有已结束的会话。</div>';
  } else {
    const runs = filterRuns(opts.runs || [], f.runQuery);
    const runOptions = runs.length
      ? runs.map((r) => `<option value="${esc(r.id)}">${esc(runOptionLabel(r))}</option>`).join('')
      : '<option value="">没有匹配的运行</option>';
    html += `<div class="form-row"><div class="form-label">搜索运行</div><input class="form-input" id="score-run-search" value="${esc(f.runQuery)}" placeholder="按运行 ID、名称或步骤搜索" autocomplete="off"></div>
      <div class="form-row"><div class="form-label">运行</div><select id="score-run" data-field="runId" ${runs.length ? '' : 'disabled'}>${runOptions}</select></div>`;
    if ((opts.runsDiagnostics || []).length) html += `<div class="hint">${esc(opts.runsDiagnostics.join('；'))}</div>`;
    const run = (opts.runs || []).find((r) => r.id === f.runId);
    const steps = run?.steps || [];
    const stepOptions = steps.map((st) => `<option value="${esc(st.path)}">${esc(st.path)}（评分器：${esc(st.scorers.join(', ') || '无')}）</option>`).join('');
    html += `<div class="form-row"><div class="form-label">步骤</div><select id="score-step" data-field="step" ${steps.length ? '' : 'disabled'}>${stepOptions || '<option value="">先选择有可评分步骤的运行</option>'}</select></div>`;
    if (run && !steps.length) html += '<div class="hint">该运行没有声明评分器且成功完成的步骤。</div>';
    const step = steps.find((s) => s.path === f.step);
    if (step) {
      html += `<div class="form-row"><div class="form-label">Pass</div><select data-field="pass">${step.passes.map((p) => `<option value="${p}" ${Number(f.pass) === p ? 'selected' : ''}>Pass ${p}${p === step.latestPass ? '（最新成功）' : ''}</option>`).join('')}</select></div>`;
    }
  }

  const scorerList = availableScorers(f);
  const scorerOptions = scorerList.map((s) => `<option value="${esc(s.name)}" ${f.scorer === s.name ? 'selected' : ''}>${esc(s.displayName)}${s.displayName !== s.name ? ` (${esc(s.name)})` : ''}</option>`).join('');
  html += `<div class="form-row"><div class="form-label">评分器</div><select id="score-scorer" data-field="scorer" ${scorerList.length ? '' : 'disabled'}>${scorerOptions || '<option value="">当前对象没有可用评分器</option>'}</select></div>`;
  if (f.targetKind === 'session' && !scorerList.length) {
    html += '<div class="hint">当前工作区没有已缓存且支持会话评分的评分器，请先在「标签订阅 / 同步」中拉取该评分器。</div>';
  }
  const scorer = scorerList.find((s) => s.name === f.scorer);
  if (scorer) {
    const meta = [
      scorer.passingScore != null ? `及格分 ${scorer.passingScore}` : '及格分未设置',
      scorer.samplingRate != null ? `采样 ${scorer.samplingRate}%` : '采样默认 25%',
      scorer.sessions ? '会话评分' : null,
      scorer.model ? `评委模型 ${scorer.model}` : null,
      (scorer.stages || []).length ? `阶段 ${scorer.stages.join('/')}` : null,
    ].filter(Boolean).map((t) => `<span class="badge badge-muted">${esc(t)}</span>`).join(' ');
    html += `<div class="scorer-panel">
      <div class="badge-row">${meta}</div>
      ${scorer.description ? `<p class="sub">${esc(scorer.description)}</p>` : ''}
      <div class="sec-title">标签与含义</div>
      ${scorer.labels.length
        ? `<div class="labels-row">${scorer.labels.map((l) => `<div class="label-item"><code>${esc(l.value)}</code><span class="badge ${l.score > 0 ? 'badge-ok' : 'badge-muted'}">${esc(l.score)} 分</span><span class="label-desc">${esc(l.description)}</span></div>`).join('')}</div>`
        : '<span class="badge badge-muted">该评分器没有定义标签</span>'}
      ${scorer.prompt ? `<details class="yaml-detail"><summary>评分标准提示词</summary><pre class="codebox">${esc(scorer.prompt)}</pre></details>` : ''}
    </div>`;
  }
  html += `<div class="form-row"><div class="form-label">评分方式</div><div class="radio-row">
    <label class="radio"><input type="radio" name="score-mode" data-field="mode" value="ai" ${f.mode === 'ai' ? 'checked' : ''}> AI 评分</label>
    <label class="radio"><input type="radio" name="score-mode" data-field="mode" value="manual" ${f.mode === 'manual' ? 'checked' : ''}> 人工打标</label>
  </div></div>`;
  if (f.mode === 'manual') {
    if (!scorer || !scorer.labels.length) {
      html += '<div class="hint">该评分器没有可用标签，无法进行人工打标。</div>';
    } else {
      html += `<div class="form-row"><div class="form-label">标签</div><div class="labels-row">${scorer.labels.map((l) => `<label class="radio"><input type="radio" name="score-label" data-field="label" value="${esc(l.value)}" ${f.label === l.value ? 'checked' : ''}> <code>${esc(l.value)}</code> <span class="badge ${l.score > 0 ? 'badge-ok' : 'badge-muted'}">${esc(l.score)} 分</span>${l.description ? `<span class="label-desc">${esc(l.description)}</span>` : ''}</label>`).join('')}</div></div>`;
    }
  } else {
    html += '<div class="hint">AI 评分会按评分器的采样与阶段规则运行；如果因采样规则跳过，会明确显示「本次未抽中」。</div>';
  }
  if (f.error) {
    html += `<div class="errbanner"><span class="err-code">${esc(f.error.code || 'ERROR')}</span><span class="err-msg">${esc(f.error.message || '操作失败')}</span></div>`;
  }
  const job = findJob(f.jobId);
  if (job) html += renderJobStatus(job);
  const running = job && job.status === 'running';
  const validation = scoreFormValidation();
  html += `<div class="form-actions"><button class="btn btn-primary" data-action="score-submit" ${f.submitting || running ? 'disabled' : ''}>${f.submitting ? '提交中…' : running ? '评分运行中…' : '开始评分'}</button><button class="btn" data-action="close-modal">关闭</button></div>`;
  if (validation) html += `<div class="hint form-hint">${esc(validation)}</div>`;
  return html;
}

function openScoreModal() {
  state.modal = { kind: 'score' };
  state.scoreForm = {
    targetKind: 'session', sessionQuery: '', session: '', runQuery: '', runId: '', step: '', pass: '',
    scorer: '', mode: 'ai', label: '', submitting: false, error: null, jobId: null,
  };
  ensureScoreOptions({ force: true });
  loadJobs();
  renderModal();
}

async function submitScoreForm() {
  const f = state.scoreForm;
  if (!f || f.submitting) return;
  const problem = scoreFormValidation();
  if (problem) {
    f.error = { code: '请检查表单', message: problem };
    renderModal();
    return;
  }
  f.submitting = true;
  f.error = null;
  renderModal();
  const body = { targetKind: f.targetKind, scorer: f.scorer, mode: f.mode };
  if (f.targetKind === 'session') {
    const s = (state.scoreOpts?.sessions || []).find((x) => x.id === f.session);
    body.session = f.session;
    body.source = s?.source || '';
  } else {
    body.runId = f.runId;
    body.step = f.step;
    body.pass = f.pass === '' ? undefined : Number(f.pass);
  }
  if (f.mode === 'manual') body.label = f.label;
  try {
    const res = await api('/api/score/run', { method: 'POST', body });
    f.submitting = false;
    f.jobId = res.job.id;
    upsertJob(res.job);
    renderModal();
    loadJobs();
  } catch (err) {
    f.submitting = false;
    f.error = { code: err.code || 'ERROR', message: err.message || '提交失败' };
    renderModal();
  }
}

function resetBenchSelection(form, suite) {
  form.tasks = (suite?.tasks || []).filter((t) => !t.error).map((t) => t.id);
  form.arms = (suite?.arms || []).map((a, i) => (a && typeof a === 'object' ? a.name ?? `arm-${i + 1}` : `arm-${i + 1}`));
}

function benchFormValidation() {
  const f = state.benchForm;
  const b = state.data.benchmarks;
  if (!f || !b) return '评测数据尚未加载';
  const suite = (b.suites || []).find((s) => s.name === f.suite);
  if (!suite) return '请选择评测套件';
  if (suite.error) return '该套件配置有误，无法运行';
  const validTasks = (suite.tasks || []).filter((t) => !t.error).map((t) => t.id);
  if (validTasks.length === 0) return '该套件没有可运行的任务';
  if (f.tasks.length === 0) return '请至少选择一个任务';
  if ((suite.arms || []).length > 0 && f.arms.length === 0) return '请至少选择一个对照组（arm）';
  return null;
}

function renderBenchModalBody() {
  const b = state.data.benchmarks;
  const f = state.benchForm;
  if (!f) return '';
  if (!b) {
    if (state.benchmarksError) {
      const e = state.benchmarksError;
      return `<div class="errbanner"><span class="err-code">${esc(e.code || 'ERROR')}</span><span class="err-msg">${esc(e.message)}</span></div>
        <div class="form-actions"><button class="btn" data-action="reload-benchmarks">重试</button><button class="btn" data-action="close-modal">关闭</button></div>`;
    }
    return '<div class="empty" style="padding:30px"><span class="spinner" style="display:inline-block"></span><div class="t" style="margin-top:8px">正在读取评测套件…</div></div>';
  }
  const suites = (b.suites || []).filter((s) => !s.error || s.name === f.suite);
  if (!f.suite && suites.length) {
    f.suite = suites[0].name;
    resetBenchSelection(f, suites[0]);
  }
  const suite = suites.find((s) => s.name === f.suite) || (b.suites || []).find((s) => s.name === f.suite);
  let html = `<div class="hint modal-hint">当前工作区：<code>${esc(state.workspace)}</code>。默认使用套件配置，可按需勾选任务和对照组。</div>`;
  html += `<div class="form-row"><div class="form-label">套件</div><select data-field="suite" ${suites.length ? '' : 'disabled'}>${suites.map((s) => `<option value="${esc(s.name)}" ${s.name === f.suite ? 'selected' : ''}>${esc(s.name)}</option>`).join('') || '<option value="">当前工作区没有套件</option>'}</select></div>`;
  if (!suite) {
    html += '<div class="empty" style="padding:20px"><div class="t">团队仓库还没有评测套件</div><div class="s">在团队仓库 <code>benchmarks/&lt;suite&gt;/SUITE.yaml</code> 添加后重试。</div></div>';
    html += `<div class="form-actions"><button class="btn" data-action="close-modal">关闭</button></div>`;
    return html;
  }
  if (suite.error) html += `<div class="errbanner"><span class="err-code">格式问题</span><span class="err-msg">${esc(suite.error)}</span></div>`;
  const taskList = suite.tasks || [];
  const armList = suite.arms || [];
  html += `<div class="form-row"><div class="form-label">任务</div><div class="check-list">${taskList.length ? taskList.map((t) => {
    const checked = f.tasks.includes(t.id);
    return `<label class="check-row ${t.error ? 'disabled' : ''}"><input type="checkbox" data-bench-task value="${esc(t.id)}" ${checked ? 'checked' : ''} ${t.error ? 'disabled' : ''}> <span><b>${esc(t.title || t.id)}</b> <code>${esc(t.id)}</code>${t.error ? ' <span class="badge badge-bad">配置有误</span>' : ''}</span></label>`;
  }).join('') : '<div class="hint">该套件没有任务</div>'}</div></div>`;
  if (armList.length) {
    html += `<div class="form-row"><div class="form-label">对照组（arms）</div><div class="check-list">${armList.map((a, i) => {
      const name = a && typeof a === 'object' ? a.name ?? `arm-${i + 1}` : `arm-${i + 1}`;
      const checked = f.arms.includes(name);
      const { name: _n, ...rest } = (a && typeof a === 'object') ? a : {};
      const diff = Object.entries(rest).map(([k, v]) => `${k}: ${v && typeof v === 'object' ? JSON.stringify(v) : String(v)}`).join('；');
      return `<label class="check-row"><input type="checkbox" data-bench-arm value="${esc(name)}" ${checked ? 'checked' : ''}> <span><code>${esc(name)}</code>${diff ? `<span class="arm-diff"> ${esc(diff)}</span>` : ''}</span></label>`;
    }).join('')}</div></div>`;
  } else {
    html += '<div class="hint">该套件通过 matrix 配置生成对照组，将运行套件配置生成的全部对照组。</div>';
  }
  const selectedTasks = f.tasks.filter((id) => taskList.some((t) => t.id === id && !t.error));
  const selectedArms = f.arms;
  const previewTasks = selectedTasks.length ? selectedTasks.map((id) => `<code>${esc(id)}</code>`).join(' ') : '<span class="badge badge-warn">未选择</span>';
  const previewArms = armList.length
    ? (selectedArms.length ? selectedArms.map((a) => `<code>${esc(a)}</code>`).join(' ') : '<span class="badge badge-warn">未选择</span>')
    : `<span class="badge badge-muted">全部（按套件 matrix 生成）</span>`;
  html += `<div class="preview-box">
    <div class="sec-title">本次将运行</div>
    <div class="preview-line"><span class="preview-k">任务（${selectedTasks.length}）</span>${previewTasks}</div>
    <div class="preview-line"><span class="preview-k">对照组（${armList.length ? selectedArms.length : '全部'}）</span>${previewArms}</div>
    <div class="preview-line"><span class="preview-k">套件配置</span>重复 ${esc(suite.repetitions ?? '—')} 次 · 超时 ${esc(suite.timeout ?? '—')} · 评分器 ${(suite.scorers || []).length ? suite.scorers.map((x) => `<code>${esc(x)}</code>`).join(' ') : '默认'} · 目标仓库 <code>${esc(suite.repo ?? '—')}</code></div>
  </div>`;
  if (f.error) {
    html += `<div class="errbanner"><span class="err-code">${esc(f.error.code || 'ERROR')}</span><span class="err-msg">${esc(f.error.message || '操作失败')}</span></div>`;
  }
  const job = findJob(f.jobId);
  if (job) html += renderJobStatus(job);
  const running = job && job.status === 'running';
  const validation = benchFormValidation();
  html += `<div class="form-actions"><button class="btn btn-primary" data-action="bench-submit" ${f.submitting || running ? 'disabled' : ''}>${f.submitting ? '提交中…' : running ? '评测运行中…' : '开始评测'}</button><button class="btn" data-action="close-modal">关闭</button></div>`;
  if (validation) html += `<div class="hint form-hint">${esc(validation)}</div>`;
  return html;
}

function openBenchmarkModal(suiteName) {
  const b = state.data.benchmarks;
  const suites = (b?.suites || []).filter((s) => !s.error);
  const chosen = suiteName || suites[0]?.name || '';
  const suite = (b?.suites || []).find((s) => s.name === chosen);
  state.modal = { kind: 'benchmark' };
  state.benchForm = { suite: chosen, tasks: [], arms: [], submitting: false, error: null, jobId: null };
  if (suite) resetBenchSelection(state.benchForm, suite);
  if (!b) ensureBenchmarks({ force: true });
  loadJobs();
  renderModal();
}

async function submitBenchForm() {
  const f = state.benchForm;
  if (!f || f.submitting) return;
  const problem = benchFormValidation();
  if (problem) {
    f.error = { code: '请检查表单', message: problem };
    renderModal();
    return;
  }
  f.submitting = true;
  f.error = null;
  renderModal();
  try {
    const res = await api('/api/benchmarks/run', { method: 'POST', body: { suite: f.suite, tasks: f.tasks, arms: f.arms } });
    f.submitting = false;
    f.jobId = res.job.id;
    upsertJob(res.job);
    renderModal();
    loadJobs();
  } catch (err) {
    f.submitting = false;
    f.error = { code: err.code || 'ERROR', message: err.message || '提交失败' };
    renderModal();
  }
}

function renderRunModalBody(runId, jobId) {
  const b = state.data.benchmarks;
  const run = (b?.runs || []).find((r) => r.run === runId);
  const job = findJob(jobId) || (state.jobs?.items || []).find((j) => j.runId === runId);
  let html = '';
  if (job) html += renderJobStatus(job, { compact: true });
  if (!run) {
    html += `<div class="empty" style="padding:20px"><div class="t">评测结果尚未写入</div><div class="s">运行可能仍在进行。完成后本页会自动刷新；也可以点击下方按钮重新读取。</div></div>`;
    html += `<div class="form-actions"><button class="btn" data-action="reload-benchmarks">重新读取</button><button class="btn" data-action="close-modal">关闭</button></div>`;
    return html;
  }
  const arms = (run.arms || []).map((a) => a.arm);
  const taskIds = [...new Set([...(run.trials || []).map((t) => t.task).filter(Boolean), ...(run.tasks || []).map((t) => (t && typeof t === 'object' ? t.id : t)).filter(Boolean)])];
  html += `<div class="badge-row">${run.outcome === 'succeeded' ? '<span class="badge badge-ok">成功</span>' : run.outcome === 'failed' ? '<span class="badge badge-bad">失败</span>' : `<span class="badge badge-muted">${esc(run.outcome || '—')}</span>`}<span class="badge badge-muted">套件 ${esc(run.suite || '—')}</span><span class="badge badge-muted">开始 ${esc(fmtTime(run.startedAt))}</span><span class="badge badge-muted">${esc(run.taskCount)} 个任务 / ${esc(run.trialCount)} 次尝试</span></div>`;
  html += '<div class="sec-title">各对照组通过数</div>';
  html += `<table class="tbl"><thead><tr><th>对照组</th><th>通过 / 计划</th><th>任务结果</th></tr></thead><tbody>${(run.arms || []).map((a) => `<tr><td><code>${esc(a.arm)}</code></td><td>${esc(a.passed)} / ${esc(a.planned)}</td><td>${Object.entries(a.results || {}).map(([k, v]) => `<span class="badge ${v === 'passed' ? 'badge-ok' : v === 'failed' || v === 'error' ? 'badge-bad' : 'badge-muted'}">${esc(k)}: ${esc(v)}</span>`).join(' ') || '—'}</td></tr>`).join('')}</tbody></table>`;
  if (taskIds.length && arms.length) {
    html += '<div class="sec-title">任务结果矩阵</div>';
    html += `<div class="table-scroll"><table class="tbl"><thead><tr><th>任务</th>${arms.map((a) => `<th>${esc(a)}</th>`).join('')}</tr></thead><tbody>${taskIds.map((task) => `<tr><td class="mono">${esc(task)}</td>${arms.map((arm) => {
      const list = (run.trials || []).filter((t) => t.task === task && t.arm === arm);
      if (!list.length) return '<td><span class="badge badge-muted">—</span></td>';
      const last = list[list.length - 1];
      const cls = last.result === 'passed' ? 'badge-ok' : last.result === 'failed' || last.result === 'error' ? 'badge-bad' : 'badge-muted';
      return `<td title="${esc(JSON.stringify(last))}"><span class="badge ${cls}">${esc(last.result || '—')}</span>${list.length > 1 ? ` <span class="hint">×${list.length}</span>` : ''}</td>`;
    }).join('')}</tr>`).join('')}</tbody></table></div>`;
  } else {
    html += '<div class="hint">这次运行没有可展示的任务 × 对照组结果明细。</div>';
  }
  const trials = run.trials || [];
  if (trials.length) {
    html += `<details class="yaml-detail"><summary>尝试明细（${trials.length}）</summary><div class="table-scroll"><table class="tbl"><thead><tr><th>对照组</th><th>任务</th><th>步骤</th><th>结果</th></tr></thead><tbody>${trials.map((t) => `<tr><td><code>${esc(t.arm)}</code></td><td class="mono">${esc(t.task)}</td><td class="mono">${esc(t.step ?? '—')}</td><td><span class="badge ${t.result === 'passed' ? 'badge-ok' : t.result === 'failed' || t.result === 'error' ? 'badge-bad' : 'badge-muted'}">${esc(t.result || '—')}</span></td></tr>`).join('')}</tbody></table></div></details>`;
  }
  html += '<div class="form-actions"><button class="btn" data-action="reload-benchmarks">重新读取</button><button class="btn" data-action="close-modal">关闭</button></div>';
  return html;
}

function renderJobModalBody(jobId) {
  const job = findJob(jobId);
  if (!job) {
    return `<div class="empty" style="padding:20px"><div class="t">找不到这个任务</div><div class="s">任务可能属于另一个工作区，或状态文件已轮转。</div></div>
      <div class="form-actions"><button class="btn" data-action="reload-jobs">重新读取</button><button class="btn" data-action="close-modal">关闭</button></div>`;
  }
  return `${renderJobStatus(job)}
    <div class="sec-title">任务参数</div>${codeBlock(job.params || {})}
    <div class="form-actions"><button class="btn" data-action="close-modal">关闭</button></div>`;
}

function renderDrainModalBody() {
  const m = state.modal;
  const job = findJob(m.jobId);
  let html = `<div class="drain-note">
    <p>将执行 <code>teamai score --drain</code>：补评排队或遗漏的评分对象，并<b>发布待发布的评分标签与运行记录</b>。</p>
    <p>会话记录是否同时发布取决于当前工作区的会话发布策略：策略为“自动发布”时会一起发布，否则会记为待发布，等待后续确认。</p>
  </div>`;
  if (m.error) html += `<div class="errbanner"><span class="err-code">${esc(m.error.code || 'ERROR')}</span><span class="err-msg">${esc(m.error.message || '操作失败')}</span></div>`;
  if (job) html += renderJobStatus(job);
  const running = job && job.status === 'running';
  html += `<div class="form-actions"><button class="btn btn-primary" data-action="drain-confirm" ${m.submitting || running ? 'disabled' : ''}>${m.submitting ? '提交中…' : running ? '处理中…' : '开始处理'}</button><button class="btn" data-action="close-modal">关闭</button></div>`;
  return html;
}

function renderModal() {
  const wrap = $('#modal');
  if (!wrap) return;
  const m = state.modal;
  if (!m) {
    wrap.classList.add('hidden');
    wrap.setAttribute('aria-hidden', 'true');
    return;
  }
  wrap.classList.remove('hidden');
  wrap.setAttribute('aria-hidden', 'false');
  let title = '操作';
  let body = '';
  if (m.kind === 'score') { title = '发起评分'; body = renderScoreModalBody(); }
  else if (m.kind === 'benchmark') { title = '运行评测'; body = renderBenchModalBody(); }
  else if (m.kind === 'run') { title = '运行详情'; body = renderRunModalBody(m.runId, m.jobId); }
  else if (m.kind === 'job') { title = '任务详情'; body = renderJobModalBody(m.jobId); }
  else if (m.kind === 'drain') { title = '处理待评分项'; body = renderDrainModalBody(); }
  const titleEl = $('#modal-title');
  const bodyEl = $('#modal-body');
  if (titleEl) titleEl.textContent = title;
  if (bodyEl) bodyEl.innerHTML = body;
}

function closeModal() {
  state.modal = null;
  renderModal();
}

function openDrainModal() {
  state.modal = { kind: 'drain', submitting: false, error: null, jobId: null };
  loadJobs();
  renderModal();
}

async function submitDrain() {
  const m = state.modal;
  if (!m || m.kind !== 'drain' || m.submitting) return;
  m.submitting = true;
  m.error = null;
  renderModal();
  try {
    const res = await api('/api/score/drain', { method: 'POST', body: {} });
    m.submitting = false;
    m.jobId = res.job.id;
    upsertJob(res.job);
    renderModal();
    loadJobs();
  } catch (err) {
    m.submitting = false;
    m.error = { code: err.code || 'ERROR', message: err.message || '提交失败' };
    renderModal();
  }
}

function openRunModal(runId, jobId) {
  state.modal = { kind: 'run', runId, jobId: jobId || null };
  ensureBenchmarks({ force: true });
  loadJobs();
  renderModal();
}

function openJobModal(jobId) {
  state.modal = { kind: 'job', jobId };
  loadJobs();
  renderModal();
}

/* ── 视图：评分器（交互版） ───────────────────────── */
function viewScorers() {
  const s = state.data.scorers;
  const header = `<div class="page-head">
    <div><h1>评分器</h1><div class="sub">选择会话或工作流步骤，运行评分后在下方自动查看统计与记录；评分标准与套件配置保留在页面中</div></div>
    <div class="actions">
      <button class="btn btn-ghost" data-action="drain-open" title="补评排队对象，并发布待发布的评分标签与运行记录">处理待评分项</button>
      <button class="btn btn-primary" data-action="open-score" title="选择会话或工作流步骤，进行 AI 评分或人工打标">发起评分</button>
    </div>
  </div>`;
  if (!s) {
    if (state.scorersError) {
      const e = state.scorersError;
      return `${header}<div class="errbanner"><span class="err-code">${esc(e.code || 'INTERNAL_ERROR')}</span><span class="err-msg">${esc(e.message)}</span></div><div class="card"><button class="btn" data-action="refresh">重试</button></div>`;
    }
    ensureScorers();
    return `${header}${loadingView()}`;
  }
  const team = s.scorers.filter((x) => x.source === 'team');
  const builtin = s.scorers.filter((x) => x.source === 'builtin');
  const errorLine = (x) => (x.error || x.diagnostic
    ? `<div class="errbanner" style="margin-top:8px"><span class="err-code">格式问题</span><span class="err-msg">${esc(x.error || x.diagnostic)}</span></div>`
    : '');
  const teamCards = team.length === 0
    ? `<div class="empty" style="padding:18px"><div class="t">团队仓库还没有评分器文件</div><div class="s">在团队仓库 <code>scorers/&lt;名字&gt;.md</code> 或 <code>scorers/&lt;命名空间&gt;/&lt;名字&gt;.md</code> 添加；内置模板仍可使用（见下）。</div></div>`
    : team.map((x) => `<div class="card scorer-card">
        <h2>${esc(x.displayName)} ${x.overridesBuiltin ? '<span class="badge badge-info">覆盖内置</span>' : ''}<span class="hint mono">${esc(x.file)}</span></h2>
        ${errorLine(x)}
        <div class="badge-row">${scorerMeta(x)}</div>
        <div class="sec-title">标签与分值</div>
        ${labelChips(x.labels)}
        ${x.variables && x.variables.length ? `<div class="sub">提示词变量：${x.variables.map((v) => `<code>{{${esc(v)}}}</code>`).join(' ')}</div>` : ''}
        ${x.check ? `<details class="yaml-detail"><summary>check 阶段</summary>${codeBlock(x.check)}</details>` : ''}
        ${x.prompt ? `<details class="yaml-detail"><summary>评委提示词（Markdown 正文）</summary>${codeBlock(x.prompt)}</details>` : ''}
      </div>`).join('');
  const builtinCards = builtin.map((x) => `<div class="card scorer-card">
      <h2>${esc(x.displayName)} <span class="badge badge-muted">内置默认</span>${x.overriddenBy ? `<span class="badge badge-info">已被团队 ${esc(x.overriddenBy)} 覆盖</span>` : ''}</h2>
      <p class="sub">${esc(x.description)}</p>
      <div class="sec-title">标签与分值</div>
      ${labelChips(x.labels)}
      <div class="sub" style="margin-top:6px">模板变量：${x.variables.map((v) => `<code>{{${esc(v)}}}</code>`).join(' ')}</div>
    </div>`).join('');
  const labels = s.labels;
  const labelsCard = `
    <div class="card">
      <h2>本机评分记录 <span class="hint">${esc(labels.file ?? '')}</span></h2>
      ${labels.diagnostic ? `<div class="errbanner"><span class="err-code">提示</span><span class="err-msg">${esc(labels.diagnostic)}</span></div>` : ''}
      ${labels.total === 0
        ? '<div class="empty" style="padding:18px"><div class="t">还没有评分标签记录</div><div class="s">点击上方「发起评分」，完成后标签会写入本机 <code>scores/labels.jsonl</code> 并显示在这里。</div></div>'
        : `<div class="grid grid-2" style="margin-bottom:10px">
            <div class="stat"><span class="num">${labels.total}</span><span class="lbl"><span class="dot"></span>标签记录总数</span></div>
            <div class="stat"><span class="num">${labels.byScorer.length}</span><span class="lbl"><span class="dot"></span>被用过的评分器</span></div>
          </div>
          <div class="sec-title">按评分器汇总</div>
          <table class="tbl"><thead><tr><th>评分器</th><th>标签数</th><th>通过</th><th>标签分布</th><th>最近评分</th></tr></thead><tbody>
            ${labels.byScorer.map((b) => `<tr>
              <td><code>${esc(b.scorer)}</code></td><td>${b.count}</td>
              <td>${b.passed}/${b.count}${b.passRate != null ? `（${Math.round(b.passRate * 100)}%）` : ''}</td>
              <td>${b.labels.map((l) => `<span class="badge badge-muted">${esc(l.value)} × ${l.count}</span>`).join(' ')}</td>
              <td>${esc(fmtTime(b.lastScoredAt))}</td>
            </tr>`).join('')}
          </tbody></table>
          <div class="sec-title" style="margin-top:12px">最近 ${labels.recent.length} 条</div>
          <div class="table-scroll"><table class="tbl"><thead><tr><th>评分时间</th><th>评分器</th><th>标签</th><th>得分</th><th>结果</th><th>来源</th><th>评委</th></tr></thead><tbody>
            ${labels.recent.map((r) => `<tr>
              <td>${esc(fmtTime(r.scoredAt))}</td><td><code>${esc(r.scorer)}</code></td>
              <td><span class="badge badge-muted">${esc(r.label)}</span></td><td>${esc(r.score)}</td>
              <td>${r.passed ? '<span class="badge badge-ok">通过</span>' : '<span class="badge badge-warn">未通过</span>'}</td>
              <td>${r.source === 'session' ? '会话' : '工作流'}</td>
              <td>${esc(r.judgeKind)}</td>
            </tr>`).join('')}
          </tbody></table></div>`}
    </div>`;
  const cmdRef = `<details class="yaml-detail cmd-ref"><summary>命令行参考</summary>
    <div class="sec-title">评分</div>
    ${cmdList([
      ['teamai score --session <会话ID> --source <来源> --scorer <评分器>', '给一个 agent 会话打标签（标签会写入本机 scores/labels.jsonl）'],
      ['teamai score --run <运行ID> --step <步骤> --pass <pass> --scorer <评分器>', '给一次工作流步骤的产物打标签'],
      ['teamai score --session <会话ID> --source <来源> --scorer <评分器> --label <标签>', '人工直接给会话标签，跳过评委与阶段检查'],
      ['teamai score --drain', '补评排队对象，并发布待发布的评分标签与运行记录'],
    ])}
  </details>`;
  return `${header}
  ${jobsCardFor(['score', 'drain'])}
  <div class="card"><h2>团队评分器 <span class="hint">${team.length} 个 · ${esc(s.source?.teamScorersDir ?? '团队仓库未找到')}</span></h2>${teamCards}</div>
  <h2 class="section-title">内置默认评分器 <span class="hint">CLI 自带 3 个；同名团队文件有效时覆盖</span></h2>
  ${builtinCards}
  <div class="section-title">评分记录与统计</div>
  ${labelsCard}
  ${cmdRef}`;
}

/* ── 视图：评测（交互版） ─────────────────────────── */
function viewBenchmarks() {
  const b = state.data.benchmarks;
  const suitesReady = (b?.suites || []).filter((s) => !s.error).length > 0;
  const header = `<div class="page-head">
    <div><h1>评测</h1><div class="sub">选择套件、任务与对照组运行评测，完成后自动刷新各对照组通过数与任务结果</div></div>
    <div class="actions"><button class="btn btn-primary" data-action="open-bench" ${suitesReady || !b ? '' : 'title="当前工作区没有可用评测套件"'}>运行评测</button></div>
  </div>`;
  if (!b) {
    if (state.benchmarksError) {
      const e = state.benchmarksError;
      return `${header}<div class="errbanner"><span class="err-code">${esc(e.code || 'INTERNAL_ERROR')}</span><span class="err-msg">${esc(e.message)}</span></div><div class="card"><button class="btn" data-action="refresh">重试</button></div>`;
    }
    ensureBenchmarks();
    return `${header}${loadingView()}`;
  }
  const suiteCards = (b.suites || []).length === 0
    ? `<div class="empty" style="padding:18px"><div class="t">团队仓库还没有评测套件</div><div class="s">在团队仓库 <code>benchmarks/&lt;suite&gt;/SUITE.yaml</code> 与 <code>tasks/*.yaml</code> 添加；或参考团队模板 <code>skill-benchmark</code>。</div></div>`
    : b.suites.map((s) => `<div class="card scorer-card">
        <h2>${esc(s.name)} <span class="hint mono">${esc(s.file)}</span><button class="btn btn-primary btn-sm" style="margin-left:auto" data-action="open-bench" data-suite="${esc(s.name)}" ${s.error ? 'disabled' : ''}>运行评测</button></h2>
        ${s.error ? `<div class="errbanner"><span class="err-code">格式问题</span><span class="err-msg">${esc(s.error)}</span></div>` : ''}
        ${s.description ? `<p class="sub">${esc(s.description)}</p>` : ''}
        <dl class="kv">
          <dt>目标仓库</dt><dd class="mono">${esc(s.repo ?? '—')}</dd>
          <dt>schema</dt><dd>${esc(s.schemaVersion ?? '—')}</dd>
          <dt>重复 / 并发</dt><dd>${esc(s.repetitions)} 次 / 并发 ${esc(s.parallel)}</dd>
          <dt>超时</dt><dd>${esc(s.timeout ?? '—')}</dd>
          <dt>评分器</dt><dd>${s.scorers.length ? s.scorers.map((x) => `<code>${esc(x)}</code>`).join(' ') : '默认评分器'}</dd>
          <dt>行校准</dt><dd>${s.calibration ? esc(JSON.stringify(s.calibration)) : '未配置'}</dd>
        </dl>
        ${s.matrix ? `<div class="sec-title">矩阵</div>${codeBlock(s.matrix)}` : ''}
        <div class="sec-title">配置对照（arms）</div>
        ${(s.arms || []).length ? `<div class="arm-list">${s.arms.map((a, i) => `<div class="arm-row">${armSummary(a, i)}</div>`).join('')}</div>` : '<span class="badge badge-muted">无显式 arms（可能用矩阵生成）</span>'}
        ${s.defaults ? `<details class="yaml-detail"><summary>defaults 默认配置</summary>${codeBlock(s.defaults)}</details>` : ''}
        <div class="sec-title">任务（${(s.tasks || []).length}）</div>
        ${(s.tasks || []).length === 0
          ? '<div class="empty" style="padding:12px"><div class="t">没有任务文件</div><div class="s">在 <code>tasks/</code> 下添加 YAML</div></div>'
          : s.tasks.map((t) => `<details class="task-detail">
              <summary><b>${esc(t.title || t.id)}</b> <code>${esc(t.id)}</code>${t.error ? ' <span class="badge badge-bad">YAML 错误</span>' : ''}</summary>
              ${t.error ? `<div class="errbanner"><span class="err-code">格式问题</span><span class="err-msg">${esc(t.error)}</span></div>` : ''}
              <dl class="kv">
                <dt>文件</dt><dd class="mono">${esc(t.file)}</dd>
                <dt>起始 commit</dt><dd class="mono">${esc(t.startingCommit ?? '—')}</dd>
                <dt>覆盖</dt><dd>${(t.covers || []).length ? t.covers.map((x) => `<code>${esc(x)}</code>`).join(' ') : '—'}</dd>
                <dt>评分器</dt><dd>${(t.scorers || []).length ? t.scorers.map((x) => `<code>${esc(x)}</code>`).join(' ') : '继承套件/默认'}</dd>
              </dl>
              ${t.prompt ? `<div class="sec-title">提示词（prompt）</div>${codeBlock(t.prompt)}` : ''}
              ${t.successCriteria ? `<div class="sec-title">验收标准（successCriteria）</div>${codeBlock(t.successCriteria)}` : ''}
              ${t.check ? `<div class="sec-title">自动检查（check）</div>${codeBlock(t.check)}` : ''}
            </details>`).join('')}
      </div>`).join('');
  const runs = b.runs || [];
  const runsCard = `<div class="card">
    <h2>运行记录 <span class="hint">${esc(b.paths?.runsDir ?? '')}</span></h2>
    ${(b.diagnostics || []).length ? `<div class="errbanner"><span class="err-code">提示</span><span class="err-msg">${b.diagnostics.map(esc).join('；')}</span></div>` : ''}
    ${runs.length === 0
      ? `<div class="empty" style="padding:18px"><div class="t">还没有评测运行记录</div><div class="s">选择套件并运行评测后，结果会写入 <code>workflows/runs/&lt;运行ID&gt;/benchmark.json</code>，并自动显示各对照组通过数。</div><button class="btn btn-primary" style="margin-top:10px" data-action="open-bench">运行评测</button></div>`
      : `<div class="table-scroll"><table class="tbl"><thead><tr><th>运行</th><th>套件</th><th>结果</th><th>开始时间</th><th>任务 / 尝试</th><th>各 arm 通过</th><th></th></tr></thead><tbody>
          ${runs.map((r) => `<tr>
            <td class="mono">${esc(r.run)}</td><td>${esc(r.suite ?? '—')}</td>
            <td>${r.outcome === 'succeeded' ? '<span class="badge badge-ok">成功</span>' : r.outcome === 'failed' ? '<span class="badge badge-bad">失败</span>' : `<span class="badge badge-muted">${esc(r.outcome)}</span>`}</td>
            <td>${esc(fmtTime(r.startedAt))}</td>
            <td>${esc(r.taskCount)} / ${esc(r.trialCount)}</td>
            <td>${(r.arms || []).map((a) => `<span class="badge badge-muted" title="${esc(Object.entries(a.results || {}).map(([k, v]) => `${k}: ${v}`).join('，'))}">${esc(a.arm)} ${a.passed}/${a.planned}</span>`).join(' ')}</td>
            <td><button class="btn btn-sm" data-action="open-run" data-run="${esc(r.run)}">查看详情</button></td>
          </tr>`).join('')}
        </tbody></table></div>`}
  </div>`;
  const cmdRef = `<details class="yaml-detail cmd-ref"><summary>命令行参考</summary>
    <div class="sec-title">评测</div>
    ${cmdList([
      ['teamai benchmark plan <suite>', '查看套件计划：要跑哪些 arm × 任务 × 重复'],
      ['teamai benchmark run <suite> --sandbox', '运行整个评测套件（本页面等价于带 --driver local --sandbox）'],
      ['teamai benchmark try <task.yaml>', '试跑一个任务文件，便于写新任务'],
      ['teamai benchmark report <运行ID>', '查看或生成一次运行报告'],
    ])}
  </details>`;
  return `${header}
  ${jobsCardFor(['benchmark'])}
  <div class="grid grid-3" style="margin-bottom:12px">
    <div class="stat"><span class="num">${esc(b.counts?.suites ?? 0)}</span><span class="lbl"><span class="dot"></span>评测套件</span></div>
    <div class="stat"><span class="num">${esc(b.counts?.tasks ?? 0)}</span><span class="lbl"><span class="dot"></span>任务</span></div>
    <div class="stat"><span class="num">${esc(b.counts?.runs ?? 0)}</span><span class="lbl"><span class="dot"></span>运行记录</span></div>
  </div>
  <h2 class="section-title">团队评测套件 <span class="hint">${esc(b.paths?.benchmarksDir ?? '团队仓库未找到')}</span></h2>
  ${suiteCards}
  <div class="section-title">评测历史</div>
  ${runsCard}
  ${cmdRef}`;
}

/* ── 视图：评分器 ──────────────────────────────────── */
function vScorers() {
  const s = state.data.scorers;
  if (!s) {
    if (state.scorersError) {
      const e = state.scorersError;
      return `<div class="page-head"><div><h1>评分器</h1></div></div>
        <div class="errbanner"><span class="err-code">${esc(e.code || 'INTERNAL_ERROR')}</span><span class="err-msg">${esc(e.message)}</span></div>
        <div class="card"><button class="btn" data-action="refresh">重试</button></div>`;
    }
    ensureScorers();
    return loadingView();
  }
  const team = s.scorers.filter((x) => x.source === 'team');
  const builtin = s.scorers.filter((x) => x.source === 'builtin');
  const explainer = `
    <div class="card explainer">
      <h2>评分器是什么？</h2>
      <p>评分器（scorer）是一份“评分标准”：文件头 YAML 写明可选的标签与分值，正文是给 AI 评委的提示词。团队仓库 <code>scorers/</code> 下的文件会列在这里；CLI 自带 3 个内置模板，团队同名文件可以覆盖它。</p>
      <ol class="steps">
        <li><b>选对象</b>：一次工作流步骤的产出（<code>--run &lt;id&gt; --step &lt;step&gt;</code>），或一段 agent 会话（<code>--session &lt;id&gt;</code>）。</li>
        <li><b>选评分器</b>：按评分器的 <code>samplingRate</code> 采样，决定哪些对象送评（默认 25%）。</li>
        <li><b>评委判定</b>：模型读取脱敏证据（会话记录或改动 diff），从 <code>labels</code> 里选一个标签并记分。</li>
        <li><b>落盘</b>：写入本机 <code>&lt;数据目录&gt;/scores/labels.jsonl</code>；<code>teamai score --drain</code> 会补评排队对象并发布待发布标签。</li>
      </ol>
      <p class="hint">也可以用 <code>--label pass</code> 由人直接给标签（跳过模型评委）；用 <code>--scorer ./scorers/foo.md</code> 只做试评、不保存标签。更多细节见 <code>teamai score --help</code>。</p>
    </div>`;
  const commands = `
    <div class="card">
      <h2>怎么用 <span class="hint">以下命令在对应工作区终端运行</span></h2>
      ${cmdList([
        ['teamai score --session <会话ID> --scorer session-quality', '给一个 agent 会话打标签（标签会写入本机 scores/labels.jsonl）'],
        ['teamai score --run <运行ID> --step <步骤> --scorer teamai-correctness', '给一次工作流步骤的产物打标签（评测任务的正确性评分器）'],
        ['teamai score --session <会话ID> --scorer session-quality --label pass', '人工直接给标签，跳过评委与阶段检查'],
        ['teamai score --drain', '补评排队对象，并把待发布标签发布到团队'],
      ])}
      <div class="legend" style="margin-top:8px">评测侧命令见下方“评测”页面；<code>teamai score --help</code> 与 <code>teamai benchmark --help</code> 有完整参数。</div>
    </div>`;
  const errorLine = (x) => (x.error || x.diagnostic
    ? `<div class="errbanner" style="margin-top:8px"><span class="err-code">格式问题</span><span class="err-msg">${esc(x.error || x.diagnostic)}</span></div>`
    : '');
  const teamCards = team.length === 0
    ? `<div class="empty" style="padding:18px"><div class="t">团队仓库还没有评分器文件</div><div class="s">在团队仓库 <code>scorers/&lt;名字&gt;.md</code> 或 <code>scorers/&lt;命名空间&gt;/&lt;名字&gt;.md</code> 添加；内置模板仍可使用（见下）。</div></div>`
    : team.map((x) => `<div class="card scorer-card">
        <h2>${esc(x.displayName)} ${x.overridesBuiltin ? '<span class="badge badge-info">覆盖内置</span>' : ''}<span class="hint mono">${esc(x.file)}</span></h2>
        ${errorLine(x)}
        <div class="badge-row">${scorerMeta(x)}</div>
        <div class="sec-title">标签与分值</div>
        ${labelChips(x.labels)}
        ${x.variables && x.variables.length ? `<div class="sub">提示词变量：${x.variables.map((v) => `<code>{{${esc(v)}}}</code>`).join(' ')}</div>` : ''}
        ${x.check ? `<details class="yaml-detail"><summary>check 阶段</summary>${codeBlock(x.check)}</details>` : ''}
        ${x.prompt ? `<details class="yaml-detail"><summary>评委提示词（Markdown 正文）</summary>${codeBlock(x.prompt)}</details>` : ''}
      </div>`).join('');
  const builtinCards = builtin.map((x) => `<div class="card scorer-card">
      <h2>${esc(x.displayName)} <span class="badge badge-muted">内置默认</span>${x.overriddenBy ? `<span class="badge badge-info">已被团队 ${esc(x.overriddenBy)} 覆盖</span>` : ''}</h2>
      <p class="sub">${esc(x.description)}</p>
      <div class="sec-title">标签与分值</div>
      ${labelChips(x.labels)}
      <div class="sub" style="margin-top:6px">模板变量：${x.variables.map((v) => `<code>{{${esc(v)}}}</code>`).join(' ')}</div>
    </div>`).join('');
  const labels = s.labels;
  const labelsCard = `
    <div class="card">
      <h2>本机评分记录 <span class="hint">${esc(labels.file ?? '')}</span></h2>
      ${labels.diagnostic ? `<div class="errbanner"><span class="err-code">提示</span><span class="err-msg">${esc(labels.diagnostic)}</span></div>` : ''}
      ${labels.total === 0
        ? '<div class="empty" style="padding:18px"><div class="t">还没有评分标签记录</div><div class="s">运行 <code>teamai score --session &lt;会话ID&gt;</code> 后，标签会写入本机 <code>scores/labels.jsonl</code> 并显示在这里。</div></div>'
        : `<div class="grid grid-2" style="margin-bottom:10px">
            <div class="stat"><span class="num">${labels.total}</span><span class="lbl"><span class="dot"></span>标签记录总数</span></div>
            <div class="stat"><span class="num">${labels.byScorer.length}</span><span class="lbl"><span class="dot"></span>被用过的评分器</span></div>
          </div>
          <div class="sec-title">按评分器汇总</div>
          <table class="tbl"><thead><tr><th>评分器</th><th>标签数</th><th>通过</th><th>标签分布</th><th>最近评分</th></tr></thead><tbody>
            ${labels.byScorer.map((b) => `<tr>
              <td><code>${esc(b.scorer)}</code></td><td>${b.count}</td>
              <td>${b.passed}/${b.count}${b.passRate != null ? `（${Math.round(b.passRate * 100)}%）` : ''}</td>
              <td>${b.labels.map((l) => `<span class="badge badge-muted">${esc(l.value)} × ${l.count}</span>`).join(' ')}</td>
              <td>${esc(fmtTime(b.lastScoredAt))}</td>
            </tr>`).join('')}
          </tbody></table>
          <div class="sec-title" style="margin-top:12px">最近 ${labels.recent.length} 条</div>
          <table class="tbl"><thead><tr><th>评分时间</th><th>评分器</th><th>标签</th><th>得分</th><th>结果</th><th>来源</th><th>评委</th></tr></thead><tbody>
            ${labels.recent.map((r) => `<tr>
              <td>${esc(fmtTime(r.scoredAt))}</td><td><code>${esc(r.scorer)}</code></td>
              <td><span class="badge badge-muted">${esc(r.label)}</span></td><td>${esc(r.score)}</td>
              <td>${r.passed ? '<span class="badge badge-ok">通过</span>' : '<span class="badge badge-warn">未通过</span>'}</td>
              <td>${r.source === 'session' ? '会话' : '工作流'}</td>
              <td>${esc(r.judgeKind)}</td>
            </tr>`).join('')}
          </tbody></table>`}
    </div>`;
  return `<div class="page-head"><div><h1>评分器</h1><div class="sub">团队仓库 scorers/ + CLI 内置默认评分器；标签数据来自本机 scores/labels.jsonl</div></div>
  <div class="actions"><button class="btn" data-action="refresh">重新读取</button></div></div>
  ${explainer}
  ${commands}
  <div class="card"><h2>团队评分器 <span class="hint">${team.length} 个 · ${esc(s.source?.teamScorersDir ?? '团队仓库未找到')}</span></h2>${teamCards}</div>
  <h2 class="section-title">内置默认评分器 <span class="hint">CLI 自带 3 个；同名团队文件有效时覆盖</span></h2>
  ${builtinCards}
  ${labelsCard}`;
}

/* ── 视图：评测 ───────────────────────────────────── */
function vBenchmarks() {
  const b = state.data.benchmarks;
  if (!b) {
    if (state.benchmarksError) {
      const e = state.benchmarksError;
      return `<div class="page-head"><div><h1>评测</h1></div></div>
        <div class="errbanner"><span class="err-code">${esc(e.code || 'INTERNAL_ERROR')}</span><span class="err-msg">${esc(e.message)}</span></div>
        <div class="card"><button class="btn" data-action="refresh">重试</button></div>`;
    }
    ensureBenchmarks();
    return loadingView();
  }
  const explainer = `
    <div class="card explainer">
      <h2>评测（benchmark）是什么？</h2>
      <p>评测套件把同一个任务交给不同的 agent 配置（<b>arms</b>）各跑几遍，再按评分器统计通过率：例如 <code>with-skill</code> 和 <code>without-skill</code> 对比技能有没有用。套件在团队仓库 <code>benchmarks/&lt;suite&gt;/SUITE.yaml</code>，任务在 <code>tasks/*.yaml</code>。</p>
      <ol class="steps">
        <li><b>套件</b>：声明仓库 <code>repo</code>、对照 arm/矩阵（tool/model/team/workflow/role 差异）、重复次数 <code>repetitions</code>、超时与评分器。</li>
        <li><b>任务</b>：每个任务给出 <code>prompt</code>、<code>startingCommit</code>、验收标准 <code>successCriteria</code> 或可执行 <code>check</code>。</li>
        <li><b>运行</b>：<code>teamai benchmark run &lt;suite&gt;</code> 让每个 arm 在起始 commit 上试跑，结束后按评分器判分。</li>
        <li><b>结果</b>：运行记录落在本机 <code>&lt;数据目录&gt;/workflows/runs/&lt;运行ID&gt;/benchmark.json</code>，可在下方查看统计。</li>
      </ol>
    </div>`;
  const commands = `
    <div class="card">
      <h2>怎么用 <span class="hint">完整参数见 teamai benchmark --help</span></h2>
      ${cmdList([
        ['teamai benchmark plan <suite>', '查看套件计划：要跑哪些 arm × 任务 × 重复'],
        ['teamai benchmark run <suite>', '运行整个评测套件（模板里常带 --sandbox）'],
        ['teamai benchmark try <task.yaml>', '试跑一个任务文件，便于写新任务'],
        ['teamai benchmark report <运行ID>', '查看或生成一次运行报告'],
      ])}
    </div>`;
  const suiteCards = (b.suites || []).length === 0
    ? `<div class="empty" style="padding:18px"><div class="t">团队仓库还没有评测套件</div><div class="s">在团队仓库 <code>benchmarks/&lt;suite&gt;/SUITE.yaml</code> 与 <code>tasks/*.yaml</code> 添加；或参考团队模板 <code>skill-benchmark</code>。</div></div>`
    : b.suites.map((s) => `<div class="card scorer-card">
        <h2>${esc(s.name)} <span class="hint mono">${esc(s.file)}</span></h2>
        ${s.error ? `<div class="errbanner"><span class="err-code">格式问题</span><span class="err-msg">${esc(s.error)}</span></div>` : ''}
        ${s.description ? `<p class="sub">${esc(s.description)}</p>` : ''}
        <dl class="kv">
          <dt>目标仓库</dt><dd class="mono">${esc(s.repo ?? '—')}</dd>
          <dt>schema</dt><dd>${esc(s.schemaVersion ?? '—')}</dd>
          <dt>重复 / 并发</dt><dd>${esc(s.repetitions)} 次 / 并发 ${esc(s.parallel)}</dd>
          <dt>超时</dt><dd>${esc(s.timeout ?? '—')}</dd>
          <dt>评分器</dt><dd>${s.scorers.length ? s.scorers.map((x) => `<code>${esc(x)}</code>`).join(' ') : '默认评分器'}</dd>
          <dt>行校准</dt><dd>${s.calibration ? esc(JSON.stringify(s.calibration)) : '未配置'}</dd>
        </dl>
        ${s.matrix ? `<div class="sec-title">矩阵</div>${codeBlock(s.matrix)}` : ''}
        <div class="sec-title">配置对照（arms）</div>
        ${(s.arms || []).length ? `<div class="arm-list">${s.arms.map((a, i) => `<div class="arm-row">${armSummary(a, i)}</div>`).join('')}</div>` : '<span class="badge badge-muted">无 arms（可能用矩阵）</span>'}
        ${s.defaults ? `<details class="yaml-detail"><summary>defaults 默认配置</summary>${codeBlock(s.defaults)}</details>` : ''}
        <div class="sec-title">任务（${(s.tasks || []).length}）</div>
        ${(s.tasks || []).length === 0
          ? '<div class="empty" style="padding:12px"><div class="t">没有任务文件</div><div class="s">在 <code>tasks/</code> 下添加 YAML</div></div>'
          : s.tasks.map((t) => `<details class="task-detail">
              <summary><b>${esc(t.title || t.id)}</b> <code>${esc(t.id)}</code>${t.error ? ' <span class="badge badge-bad">YAML 错误</span>' : ''}</summary>
              ${t.error ? `<div class="errbanner"><span class="err-code">格式问题</span><span class="err-msg">${esc(t.error)}</span></div>` : ''}
              <dl class="kv">
                <dt>文件</dt><dd class="mono">${esc(t.file)}</dd>
                <dt>起始 commit</dt><dd class="mono">${esc(t.startingCommit ?? '—')}</dd>
                <dt>覆盖</dt><dd>${(t.covers || []).length ? t.covers.map((x) => `<code>${esc(x)}</code>`).join(' ') : '—'}</dd>
                <dt>评分器</dt><dd>${(t.scorers || []).length ? t.scorers.map((x) => `<code>${esc(x)}</code>`).join(' ') : '继承套件/默认'}</dd>
              </dl>
              ${t.prompt ? `<div class="sec-title">提示词（prompt）</div>${codeBlock(t.prompt)}` : ''}
              ${t.successCriteria ? `<div class="sec-title">验收标准（successCriteria）</div>${codeBlock(t.successCriteria)}` : ''}
              ${t.check ? `<div class="sec-title">自动检查（check）</div>${codeBlock(t.check)}` : ''}
            </details>`).join('')}
      </div>`).join('');
  const runs = b.runs || [];
  const runsCard = `<div class="card">
    <h2>运行记录 <span class="hint">${esc(b.paths?.runsDir ?? '')}</span></h2>
    ${(b.diagnostics || []).length ? `<div class="errbanner"><span class="err-code">提示</span><span class="err-msg">${b.diagnostics.map(esc).join('；')}</span></div>` : ''}
    ${runs.length === 0
      ? '<div class="empty" style="padding:18px"><div class="t">还没有评测运行记录</div><div class="s">运行 <code>teamai benchmark run &lt;suite&gt;</code> 后，结果会写入 <code>workflows/runs/&lt;运行ID&gt;/benchmark.json</code>。</div></div>'
      : `<table class="tbl"><thead><tr><th>运行</th><th>套件</th><th>结果</th><th>开始时间</th><th>任务 / 尝试</th><th>各 arm 通过</th></tr></thead><tbody>
          ${runs.map((r) => `<tr>
            <td class="mono">${esc(r.run)}</td><td>${esc(r.suite ?? '—')}</td>
            <td>${r.outcome === 'succeeded' ? '<span class="badge badge-ok">成功</span>' : r.outcome === 'failed' ? '<span class="badge badge-bad">失败</span>' : `<span class="badge badge-muted">${esc(r.outcome)}</span>`}</td>
            <td>${esc(fmtTime(r.startedAt))}</td>
            <td>${esc(r.taskCount)} / ${esc(r.trialCount)}</td>
            <td>${(r.arms || []).map((a) => `<span class="badge badge-muted" title="${esc(Object.entries(a.results || {}).map(([k, v]) => `${k}: ${v}`).join('，'))}">${esc(a.arm)} ${a.passed}/${a.planned}</span>`).join(' ')}</td>
          </tr>`).join('')}
        </tbody></table>`}
  </div>`;
  return `<div class="page-head"><div><h1>评测</h1><div class="sub">团队仓库 benchmarks/ 套件与任务 + 本机 benchmark 运行记录</div></div>
  <div class="actions"><button class="btn" data-action="refresh">重新读取</button></div></div>
  ${explainer}
  ${commands}
  <div class="grid grid-3" style="margin-bottom:12px">
    <div class="stat"><span class="num">${esc(b.counts?.suites ?? 0)}</span><span class="lbl"><span class="dot"></span>评测套件</span></div>
    <div class="stat"><span class="num">${esc(b.counts?.tasks ?? 0)}</span><span class="lbl"><span class="dot"></span>任务</span></div>
    <div class="stat"><span class="num">${esc(b.counts?.runs ?? 0)}</span><span class="lbl"><span class="dot"></span>运行记录</span></div>
  </div>
  <h2 class="section-title">团队评测套件 <span class="hint">${esc(b.paths?.benchmarksDir ?? '团队仓库未找到')}</span></h2>
  ${suiteCards}
  ${runsCard}`;
}

function loadingView() {
  return '<div class="empty" style="padding:60px"><span class="spinner" style="display:inline-block"></span><div class="t" style="margin-top:10px">正在读取真实 CLI 数据…</div></div>';
}

/* ── 详情面板 ──────────────────────────────────────── */
async function openDetail(name) {
  busy('读取技能详情…', true);
  try {
    const card = await api(`/api/skills/${encodeURIComponent(name)}`);
    state.detail = card;
    renderDetail();
    $('#overlay').classList.remove('hidden');
  } catch (err) {
    toastErr(err);
  } finally {
    busy('', false);
  }
}
function closeDetail() {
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
    <h3>生效状态（团队分发 / 个人订阅 / 本地生效）</h3>
    <div class="state-row" style="gap:6px">
      ${teamBadge(c.namespace, feedRoleContext(), feedActiveNs())}
      ${subBadge({ subscribed: c.subscribed, subscribedBy: c.subscribedBy })}
      ${exclBadge(c.excluded)}
      ${(installed ? '<span class="badge badge-ok">本地生效</span>' : '<span class="badge badge-muted">本地未生效</span>')}
    </div>
    <h3>标签</h3>
    <div class="tags-row">${(c.tags || []).length ? c.tags.map((t) => `<span class="badge badge-muted">#${esc(t)}</span>`).join('') : '<span class="badge badge-muted">无标签</span>'}</div>
    <h3>已安装位置</h3>
    ${installed || '<span class="badge badge-muted">尚未下发到任何 AI 工具</span>'}
    <h3>操作</h3>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      ${c.excluded
        ? `<button class="btn btn-primary" data-action="include" data-name="${esc(c.name)}">恢复下发（移除个人排除）</button>`
        : `<button class="btn btn-danger" data-action="exclude" data-name="${esc(c.name)}">排除下发（个人排除）</button>`}
      <button class="btn" data-action="sync">同步</button>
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
  sync: '同步（teamai pull）',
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
  if (state.write.running) {
    toast('err', 'COMMAND_IN_PROGRESS', '另一个写操作正在进行，请稍后重试');
    return;
  }
  state.write = { running: true, action, startedAt: Date.now(), timer: null, retry: fn, remote: null };
  renderWriteBar();
  startWritePolling();
  try {
    const res = await fn();
    stopWritePolling();
    state.write.running = false;
    renderWriteBar({ done: true, summary: res?.summary });
    if (res?.summary?.length) toast('ok', '完成', res.summary.map((s) => esc(s)).join('<br>'));
    await refreshAfterWrite();
    if (state.detail && state.detail.name) openDetail(state.detail.name).catch(() => {});
    setTimeout(() => { if (!state.write.running) hideWriteBar(); }, 2400);
  } catch (err) {
    stopWritePolling();
    state.write.running = false;
    renderWriteBar({ error: err });
    if (err.code !== 'COMMAND_IN_PROGRESS') toastErr(err);
  }
}

function onAction(action, el) {
  const tag = el.dataset.tag;
  switch (action) {
    case 'refresh':
      if (state.route === 'scorers') {
        ensureScorers({ force: true });
        ensureScoreOptions({ force: true });
        loadJobs();
        break;
      }
      if (state.route === 'benchmarks') {
        ensureBenchmarks({ force: true });
        loadJobs();
        break;
      }
      loadData(true).then(() => toast('ok', '已刷新', '已重新读取真实 CLI 数据'));
      break;
    case 'open-score':
      openScoreModal();
      break;
    case 'close-modal':
      if (state.modal) closeModal();
      break;
    case 'score-submit':
      submitScoreForm();
      break;
    case 'reload-score-options':
      ensureScoreOptions({ force: true });
      renderModal();
      break;
    case 'drain-open':
      openDrainModal();
      break;
    case 'drain-confirm':
      submitDrain();
      break;
    case 'bench-submit':
      submitBenchForm();
      break;
    case 'open-bench':
      openBenchmarkModal(el.dataset.suite);
      break;
    case 'open-run':
      openRunModal(el.dataset.run, el.dataset.job);
      break;
    case 'open-job':
      openJobModal(el.dataset.job);
      break;
    case 'reload-benchmarks':
      ensureBenchmarks({ force: true });
      renderModal();
      break;
    case 'reload-jobs':
      loadJobs();
      renderModal();
      break;
    case 'copy-cmd': {
      const cmd = el.dataset.cmd || '';
      const done = () => toast('ok', '已复制命令', esc(cmd));
      const fail = () => toast('err', '复制失败', '浏览器不允许访问剪贴板，请手动选中命令复制');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(cmd).then(done, fail);
      } else {
        fail();
      }
      break;
    }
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
    case 'goto':
      location.hash = el.dataset.to;
      break;
    case 'owned-tab':
      state.owned.tab = el.dataset.tab;
      render();
      break;
    case 'owned-state':
      state.owned.st = el.dataset.st;
      render();
      break;
    case 'more-tab':
      state.more.tab = el.dataset.tab;
      render();
      ensureAssets(state.more.tab);
      break;
    case 'disc-src':
      state.discover[el.dataset.key] = el.dataset.val;
      render();
      break;
    case 'disc-tag':
      state.discover.tag = el.value;
      render();
      break;
  }
}

/* ── 渲染 ──────────────────────────────────────────── */
function render() {
  const view = $('#view');
  const views = {
    overview: vOverview, owned: vOwned, discover: vDiscover, tags: vTags,
    team: vTeam, doctor: vDoctor, more: vMore, models: vModels,
    scorers: viewScorers, benchmarks: viewBenchmarks,
  };
  if (state.cliError && !state.data.overview) {
    view.innerHTML = cliErrorView();
    return;
  }
  if (state.notInitialized) {
    view.innerHTML = notInitializedView();
    return;
  }
  const fn = views[state.route] || vOverview;
  view.innerHTML = fn();
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === state.route));
  const o = state.data.overview;
  const scopeChip = $('#scope-chip');
  if (o) {
    scopeChip.textContent = `作用域：${o.scope === 'workspace' ? '工作区' : o.scope}`;
    scopeChip.className = 'chip';
    $('#foot-scope').textContent = `角色：${(o.roles?.roles || []).join('、') || '未配置'} · 成员 ${o.members?.length ?? 0}`;
  }
  renderWorkspaceSelect();
  renderModal();
}

/* ── 事件绑定（事件委托） ─────────────────────────── */
document.addEventListener('click', (e) => {
  if (e.target && e.target.id === 'modal') {
    closeModal();
    return;
  }
  const el = e.target.closest('[data-action]');
  if (!el) return;
  e.preventDefault();
  onAction(el.dataset.action, el);
});
document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'score-session-search' && state.scoreForm) {
    const f = state.scoreForm;
    f.sessionQuery = e.target.value;
    const list = filterSessions(state.scoreOpts?.sessions || [], f.sessionQuery);
    if (!list.some((x) => x.id === f.session)) f.session = list[0]?.id || '';
    const sel = $('#score-session');
    if (sel) {
      sel.innerHTML = list.length
        ? list.map((s) => `<option value="${esc(s.id)}">${esc(sessionOptionLabel(s))}</option>`).join('')
        : '<option value="">没有匹配的会话</option>';
      sel.disabled = !list.length;
      sel.value = f.session;
    }
    return;
  }
  if (e.target && e.target.id === 'score-run-search' && state.scoreForm) {
    const f = state.scoreForm;
    f.runQuery = e.target.value;
    const pos = e.target.selectionStart;
    const runs = filterRuns(state.scoreOpts?.runs || [], f.runQuery);
    if (!runs.some((r) => r.id === f.runId)) {
      f.runId = runs[0]?.id || '';
      f.step = '';
      f.pass = '';
    }
    renderModal();
    const next = $('#score-run-search');
    if (next) {
      next.focus();
      next.setSelectionRange(pos, pos);
    }
    return;
  }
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
  const el = e.target;
  if (!el) return;
  if (el.hasAttribute && el.hasAttribute('data-bench-task') && state.benchForm) {
    const tasks = new Set(state.benchForm.tasks);
    if (el.checked) tasks.add(el.value); else tasks.delete(el.value);
    state.benchForm.tasks = [...tasks];
    renderModal();
    return;
  }
  if (el.hasAttribute && el.hasAttribute('data-bench-arm') && state.benchForm) {
    const arms = new Set(state.benchForm.arms);
    if (el.checked) arms.add(el.value); else arms.delete(el.value);
    state.benchForm.arms = [...arms];
    renderModal();
    return;
  }
  const field = el.dataset ? el.dataset.field : null;
  if (field && state.modal && state.modal.kind === 'score' && state.scoreForm) {
    const f = state.scoreForm;
    const opts = state.scoreOpts;
    if (field === 'targetKind' || field === 'mode') {
      f[field] = el.value;
      f.error = null;
      if (field === 'mode') f.label = '';
      renderModal();
      return;
    }
    if (field === 'session') {
      f.session = el.value;
      f.error = null;
      renderModal();
      return;
    }
    if (field === 'runId') {
      f.runId = el.value;
      const run = (opts?.runs || []).find((r) => r.id === f.runId);
      f.step = run?.steps[0]?.path || '';
      const step = run?.steps[0];
      f.pass = step?.latestPass ?? '';
      f.error = null;
      renderModal();
      return;
    }
    if (field === 'step') {
      f.step = el.value;
      const run = (opts?.runs || []).find((r) => r.id === f.runId);
      const step = run?.steps.find((s) => s.path === f.step);
      f.pass = step?.latestPass ?? '';
      f.error = null;
      renderModal();
      return;
    }
    if (field === 'pass') {
      f.pass = Number(el.value);
      renderModal();
      return;
    }
    if (field === 'scorer') {
      f.scorer = el.value;
      f.label = '';
      f.error = null;
      renderModal();
      return;
    }
    if (field === 'label') {
      f.label = el.value;
      f.error = null;
      return;
    }
  }
  if (field && state.modal && state.modal.kind === 'benchmark' && state.benchForm) {
    if (field === 'suite') {
      const f = state.benchForm;
      f.suite = el.value;
      f.error = null;
      const suite = (state.data.benchmarks?.suites || []).find((s) => s.name === f.suite);
      resetBenchSelection(f, suite);
      renderModal();
      return;
    }
  }
  const discTag = e.target.closest('[data-action="disc-tag"]');
  if (discTag) { state.discover.tag = discTag.value; render(); return; }
  if (e.target && e.target.id === 'ws-select') switchWorkspace(e.target.value);
});
window.addEventListener('hashchange', navigate);

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/* ── 更多数据（懒加载，非首屏） ───────────────────── */
async function ensureAssets(tab, { force = false } = {}) {
  if (!force && state.data.assets?.[tab]) return;
  const my = (seq.assets = (seq.assets || 0) + 1);
  try {
    const a = await api(`/api/assets?type=${encodeURIComponent(tab)}`);
    if (seq.assets !== my) return;
    state.data.assets = state.data.assets || {};
    state.data.assets[tab] = a;
    if (state.route === 'more' && state.more.tab === tab) render();
  } catch (err) { toastErr(err); }
}
async function ensureModels({ force = false } = {}) {
  if (!force && state.data.models) return;
  const my = (seq.models = (seq.models || 0) + 1);
  try {
    const m = await api('/api/models');
    if (seq.models !== my) return;
    state.data.models = m;
    if (state.route === 'models') render();
  } catch (err) { toastErr(err); }
}

/* 懒加载：进入视图时拉取对应数据 */
window.addEventListener('hashchange', () => {
  const r = state.route;
  if (r === 'more') ensureAssets(state.more.tab);
  if (r === 'models') ensureModels();
});

function cliErrorView() {
  return `<div class="page-head"><div><h1>本地 CLI 不可用</h1><div class="sub">资产客户端通过本地 teamai CLI 读取与写入真实数据</div></div></div>
    <div class="errbanner"><span class="err-code">${esc(state.cliError.code)}</span>
      <span class="err-msg">${esc(state.cliError.message)}<br><br>
      请在克隆仓库根目录运行 <code>npm run build</code> 生成 <code>dist/index.js</code>，然后刷新本页；或用 <code>--cli &lt;路径&gt;</code> 指定可用的 teamai CLI。</span></div>
    <div class="card"><h2>诊断</h2><dl class="kv">
      <dt>命令</dt><dd class="mono">npm run build</dd>
      <dt>启动</dt><dd class="mono">node assets-client/server.mjs</dd>
      <dt>全局兜底</dt><dd>若 PATH 上有 teamai 也会自动使用（本机若被 NVM 防火墙拦截，会显示对应启动错误）</dd>
    </dl></div>`;
}

function notInitializedView() {
  return `<div class="page-head"><div><h1>团队尚未初始化</h1><div class="sub">该工作区还没有 teamai 配置，无法读取团队资产</div></div></div>
    <div class="empty"><div class="big">◇</div><div class="t">先初始化团队，再回到这里</div>
      <div class="s">在目标目录运行：<code>teamai init &lt;团队仓库地址&gt;</code>（或 <code>teamai init .</code> 自托管模式），
      然后点击右上角「刷新」。初始化会按你的选择写入对应作用域配置，本客户端不会代跑。</div></div>
    <div class="card" style="margin-top:14px"><h2>命令行检查</h2>
      <dl class="kv">
        <dt>状态</dt><dd class="mono">teamai status</dd>
        <dt>初始化</dt><dd class="mono">teamai init &lt;repo&gt; --scope workspace|user</dd>
      </dl></div>`;
}

boot();
