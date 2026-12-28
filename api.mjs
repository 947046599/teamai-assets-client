// 资产客户端 API：全部数据来自真实 teamai CLI（本克隆构建入口或全局兜底），
// 写操作（订阅/取消/同步）串行执行并走安全层（令牌/Host/Origin 校验）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClientError, redactEndpoint } from './security.mjs';
import { resolveCli, cliErrorOf, runCli, cliFailureError, cliVersionFrom, detectAwaitingInput } from './cli.mjs';
import { discoverWorkspaces, normalizeWorkspacePath } from './workspaces.mjs';
import { readScorers, readBenchmarks, resolveScoringPaths } from './scoring.mjs';
import { readScorableRuns } from './scoring-targets.mjs';
import { createJobStore, redactText } from './jobs.mjs';
import * as P from './parsers.mjs';

const READ_TIMEOUT_MS = 30_000;
const VERSION_TIMEOUT_MS = 10_000;
const CACHE_TTL_MS = 10_000;

const REPO_TYPES = ['skills', 'rules', 'docs', 'agents', 'hooks', 'mcp', 'workflows'];

/**
 * 白名单化 CLI 输出摘要：只保留匹配已知安全模式的行（计数行、订阅/取消结果行、
 * "already up to date" 等），绝不回传原始输出或内部路径。UI 只展示该摘要。
 */
const SUMMARY_LINE_RE = /(?:Subscribed to:|Unsubscribed from:|Already subscribed to all|Not subscribed to any|Synced \d+ [\w-]+\(s\)|already up to date|Removed \d+ [\w-]+\(s\)|Excluded:|Nothing is excluded|Removed from exclude list:|Pinned to team ref|unchanged)/i;

export function whitelistedSummary(stdout, stderr) {
  const joined = `${String(stdout ?? '')}${String(stderr ?? '')}`;
  const lines = joined.split(/\r?\n/);
  const kept = [];
  for (const raw of lines) {
    const line = String(raw).replace(/\u001b\[[0-9;]*m/g, '').replace(/^[ℹ✔⚠✖-]\s*/, '').trim();
    if (!line) continue;
    if (SUMMARY_LINE_RE.test(line)) kept.push(line.slice(0, 160));
  }
  return kept;
}

export function createApi({ workspace, repoRoot, explicitCli, version, csrfToken, syncTimeoutMs = 120_000 }) {
  const ctx = { workspace, repoRoot, explicitCli, version, csrfToken, syncTimeoutMs, cli: null, cliError: null, cliVersion: undefined };
  const cache = new Map();
  let workspaceEpoch = 0;
  let writeRunning = false;
  const writeState = { running: false, action: null, startedAt: 0, lastOutput: '' };
  const jobStore = createJobStore({
    stateDir: path.join(os.homedir(), '.teamai', 'assets-client-state'),
    getCli: async () => {
      await ensureCli();
      if (ctx.cliError) throw new ClientError(ctx.cliError.code, ctx.cliError.message, 503);
      return ctx.cli;
    },
  });

  async function ensureCli() {
    if (!ctx.cli) {
      ctx.cli = resolveCli({ explicitCli: ctx.explicitCli, repoRoot: ctx.repoRoot });
      ctx.cliError = cliErrorOf(ctx.cli);
    }
  }

  async function cliVersion() {
    await ensureCli();
    if (ctx.cliVersion === undefined) {
      if (ctx.cliError) {
        ctx.cliVersion = null;
      } else {
        const r = await runCli(ctx.cli, ['--version'], { cwd: ctx.workspace, env: process.env, timeoutMs: VERSION_TIMEOUT_MS });
        ctx.cliVersion = r.ok ? cliVersionFrom(r) : null;
      }
    }
    return ctx.cliVersion;
  }

  /** 执行 CLI 并归一化失败为 ClientError（未初始化/启动失败/超时/命令失败）。 */
  async function run(args, { timeoutMs = READ_TIMEOUT_MS, onProgress, detectInput = false, workspace: runWorkspace } = {}) {
    await ensureCli();
    if (ctx.cliError) throw new ClientError(ctx.cliError.code, ctx.cliError.message, 503);
    const result = await runCli(ctx.cli, args, { cwd: runWorkspace ?? ctx.workspace, env: process.env, timeoutMs, onProgress, detectInput });
    if (detectInput) {
      const kind = result.awaitingInput ?? detectAwaitingInput(result.output ?? `${result.stdout}\n${result.stderr}`);
      if (kind === 'NVM_TRUST_BLOCKED') {
        throw new ClientError('NVM_TRUST_BLOCKED',
          'teamai CLI 被 NVM Firewall 拦截，正在等待信任确认。请在终端手动运行 `teamai --version` 并按提示处理；本客户端不会代为批准任何信任设置。',
          503, { exitCode: result.code ?? null });
      }
      if (kind === 'CLI_AWAITING_INPUT') {
        throw new ClientError('CLI_AWAITING_INPUT',
          'teamai CLI 正在等待人工输入（交互式确认）。请到终端手动运行该命令完成确认后重试。',
          503, { exitCode: result.code ?? null });
      }
    }
    if (result.ok) return result;
    const failure = cliFailureError(result, { timeoutMs });
    if (failure) throw new ClientError(failure.code, failure.message, failure.code === CLI_TIMEOUT_CODE ? 504 : 503, failure.details);
    const text = `${result.stdout}\n${result.stderr}`;
    if (result.code == null) {
      throw new ClientError('CLI_SPAWN_FAILED', 'teamai CLI 进程被终止，请重试', 503, {});
    }
    if (/not initialized|no teamai config|run `teamai init`/i.test(text)) {
      throw new ClientError('NOT_INITIALIZED', '团队尚未初始化，请先运行 `teamai init`', 409, { exitCode: result.code });
    }
    // 不回传 CLI 原始输出：details 只含退出码这一项安全元数据。
    throw new ClientError('CLI_COMMAND_FAILED', `teamai CLI 命令执行失败（退出码 ${result.code}）`, 409, { exitCode: result.code });
  }

  /** 执行 CLI，不归一化失败（调用方自行判定语义，如"技能不存在"）。 */
  async function runRaw(args, { timeoutMs = READ_TIMEOUT_MS, workspace: runWorkspace } = {}) {
    await ensureCli();
    if (ctx.cliError) throw new ClientError(ctx.cliError.code, ctx.cliError.message, 503);
    return runCli(ctx.cli, args, { cwd: runWorkspace ?? ctx.workspace, env: process.env, timeoutMs });
  }

  function cached(key) {
    const hit = cache.get(key);
    if (hit && hit.epoch === workspaceEpoch && Date.now() - hit.ts < CACHE_TTL_MS) return hit.data;
    return null;
  }

  function put(key, data) {
    cache.set(key, { ts: Date.now(), data, epoch: workspaceEpoch });
  }

  function invalidateAll() {
    cache.clear();
  }

  function workspaceList() {
    return discoverWorkspaces({ currentWorkspace: ctx.workspace });
  }

  async function workspaces() {
    const hit = cached('workspaces');
    if (hit) return hit;
    const data = workspaceList();
    put('workspaces', data);
    return data;
  }

  /** 切换到本机已发现的另一个工作区；切换后清空缓存，旧工作区在途请求结果不再被采用。 */
  async function switchWorkspace(target) {
    if (writeRunning) {
      throw new ClientError('COMMAND_IN_PROGRESS', '另一个操作正在进行，请稍后再切换工作区', 409);
    }
    const wanted = String(target ?? '').trim();
    if (wanted === '') throw new ClientError('INVALID_ARGUMENT', '请选择要切换的工作区', 400);
    const list = await workspaces();
    const wantedKey = path.isAbsolute(wanted) ? normalizeWorkspacePath(wanted) : null;
    const match = list.items.find((i) => i.id === wanted)
      || (wantedKey ? list.items.find((i) => normalizeWorkspacePath(i.path) === wantedKey) : null);
    if (!match) {
      throw new ClientError('WORKSPACE_NOT_FOUND', '目标工作区不在本机可用列表中', 404);
    }
    const changed = normalizeWorkspacePath(ctx.workspace) !== normalizeWorkspacePath(match.path);
    if (changed) {
      ctx.workspace = match.path;
      workspaceEpoch += 1;
      invalidateAll();
    }
    return { ok: true, changed, workspace: ctx.workspace };
  }

  function safeRead(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  }

  function teamName(localPath) {
    const yaml = safeRead(path.join(localPath, 'teamai.yaml'));
    if (!yaml) return null;
    const m = yaml.match(/^team:\s*(.+)$/m);
    return m ? m[1].trim() : null;
  }

  function parseJsonStdout(result, what) {
    try {
      return JSON.parse(result.stdout);
    } catch {
      throw new ClientError('INTERNAL_ERROR', `解析 ${what} 输出失败`, 500);
    }
  }

  // ─── 基础 ────────────────────────────────────────────

  async function health() {
    await ensureCli();
    return {
      ok: !ctx.cliError,
      name: 'teamai-assets-client',
      version: ctx.version,
      bind: '127.0.0.1',
      workspace: ctx.workspace,
      cli: ctx.cliError ? null : { path: ctx.cli.path, source: ctx.cli.kind, version: await cliVersion() },
      cliError: ctx.cliError,
    };
  }

  async function bootstrap() {
    await ensureCli();
    return {
      csrfToken: ctx.csrfToken,
      workspace: ctx.workspace,
      version: ctx.version,
      cli: ctx.cliError ? null : { path: ctx.cli.path, source: ctx.cli.kind, version: await cliVersion() },
      cliError: ctx.cliError,
    };
  }

  // ─── 状态与团队 ──────────────────────────────────────

  async function statusData({ refresh = false } = {}) {
    const key = 'status';
    if (!refresh) {
      const hit = cached(key);
      if (hit) return hit;
    }
    const r = await run(['status']);
    const data = P.parseStatus(r.stdout);
    put(key, data);
    return data;
  }

  async function overview({ refresh = false } = {}) {
    const key = 'overview';
    if (!refresh) {
      const hit = cached(key);
      if (hit) return hit;
    }
    const status = await statusData(); // 关键路径：失败则整体失败
    const sections = {};
    const errors = [];
    const grab = async (name, fn) => {
      try {
        sections[name] = await fn();
      } catch (e) {
        errors.push({ section: name, code: e.code ?? 'INTERNAL_ERROR', message: e.message });
        sections[name] = null;
      }
    };
    await Promise.all([
      grab('roles', async () => {
        const r = await run(['roles', 'list', '--json']);
        const j = parseJsonStdout(r, 'roles');
        return {
          roles: j.roles ?? [],
          primaryRole: j.primaryRole ?? null,
          additionalRoles: j.additionalRoles ?? [],
          source: j.source ?? null,
          assignmentFile: j.assignmentFile ?? null,
        };
      }),
      grab('tags', async () => {
        const r = await run(['tags', 'list']);
        return P.parseTagsList(r.stdout);
      }),
      grab('doctor', async () => {
        const r = await runRaw(['doctor', '--json']);
        const j = parseJsonStdout(r, 'doctor');
        return {
          ok: j.ok === true,
          scope: j.scope ?? null,
          runMode: j.runMode ?? null,
          checks: Array.isArray(j.checks) ? j.checks.map((c) => ({ name: c.name, ok: c.ok === true, warning: c.warning === true, fix: c.fix ?? null })) : [],
          notes: Array.isArray(j.notes) ? j.notes : [],
        };
      }),
      grab('members', async () => {
        const r = await run(['members', 'list']);
        return P.parseMembersList(r.stdout);
      }),
      grab('projects', async () => {
        const r = await run(['projects', 'list']);
        return P.parseProjectsList(r.stdout);
      }),
    ]);

    const data = {
      workspace: ctx.workspace,
      scope: status.scope ?? null,
      projectRoot: status.projectRoot ?? null,
      team: status.localPath ? { name: teamName(status.localPath), repo: status.repo, localPath: status.localPath } : null,
      dataHome: status.dataHome ?? null,
      git: status.git ?? null,
      sync: status.sync ?? null,
      counts: status.counts ?? {},
      roles: sections.roles,
      tags: sections.tags,
      doctor: sections.doctor,
      members: sections.members,
      projects: sections.projects,
      errors,
      updatedAt: new Date().toISOString(),
    };
    put(key, data);
    return data;
  }

  // ─── 资产 ────────────────────────────────────────────

  async function assets(type, { refresh = false } = {}) {
    if (!REPO_TYPES.includes(type)) {
      throw new ClientError('INVALID_ARGUMENT', `未知资产类型：${type}`, 400, { supported: REPO_TYPES });
    }
    const key = `assets:${type}`;
    if (!refresh) {
      const hit = cached(key);
      if (hit) return hit;
    }
    let data;
    if (type === 'hooks') {
      data = { type, ...(await hooksData()) };
    } else if (type === 'mcp') {
      data = { type, ...(await mcpData()) };
    } else {
      const r = await run(['list', type, '--json']);
      const j = parseJsonStdout(r, 'list');
      const section = j[type] ?? { items: [], notes: [] };
      data = { type, items: section.items ?? [], notes: section.notes ?? [] };
    }
    put(key, data);
    return data;
  }

  async function tagsData({ refresh = false } = {}) {
    const key = 'tags';
    if (!refresh) {
      const hit = cached(key);
      if (hit) return hit;
    }
    const r = await run(['tags', 'list']);
    const data = P.parseTagsList(r.stdout);
    put(key, data);
    return data;
  }

  async function hooksData() {
    const r = await run(['hooks', 'list']);
    return P.parseHooksList(r.stdout);
  }

  async function mcpData() {
    const r = await run(['mcp', 'list']);
    return P.parseMcpList(r.stdout, { redactEndpoint });
  }

  // ─── 技能发现 ────────────────────────────────────────

  async function skillsFeed({ refresh = false } = {}) {
    const key = 'skills';
    if (!refresh) {
      const hit = cached(key);
      if (hit) return hit;
    }
    const status = await statusData();
    const localPath = status.localPath ?? null;
    const [tagsR, excludeR, builtinR, localR, rolesR] = await Promise.all([
      run(['tags', 'list']),
      run(['skill', 'exclude', 'list']),
      run(['skill', 'list', '--json']),
      run(['list', 'skills', '--source', 'local', '--verbose']),
      run(['roles', 'list', '--json']),
    ]);
    const tagsCfg = localPath ? P.parseTagsYaml(safeRead(path.join(localPath, 'tags.yaml'))) : null;
    const tagsParsed = P.parseTagsList(tagsR.stdout);
    const subscribed = new Set(tagsParsed.subscriptions);
    const excluded = P.parseExcludeList(excludeR.stdout);
    const teamSkills = localPath ? P.scanTeamSkills(localPath) : [];
    // 角色语义（上游 pull 的真实规则）：
    //   - 团队声明角色且成员持有角色时，目录通道=角色命名空间，根技能只经标签订阅到达；
    //   - 否则目录通道=全部共享根技能，标签仅作为补充。
    let roles = null;
    let roleContext = false;
    let activeNamespaces = new Set();
    try {
      roles = JSON.parse(rolesR.stdout);
      const manifest = localPath ? P.parseRolesManifest(safeRead(path.join(localPath, 'manifest', 'roles.yaml'))) : null;
      const effective = roles.roles ?? [];
      roleContext = !!manifest && manifest.roles.length > 0 && (roles.source === 'assigned' || roles.source === 'default');
      activeNamespaces = new Set(manifest?.roles?.filter((r) => effective.includes(r.id)).flatMap((r) => r.skills) ?? []);
    } catch {
      // roles 不可读时按无角色处理，订阅状态仍按标签如实给出
    }
    const pullAll = !roleContext && subscribed.size === 0;

    const team = teamSkills.map((s) => {
      const skillTags = tagsCfg?.skills?.[s.name] ?? [];
      let subscribedBy;
      let isSubscribed;
      if (s.namespace !== null && activeNamespaces.has(s.namespace)) {
        subscribedBy = 'role';
        isSubscribed = true;
      } else if (s.namespace !== null) {
        subscribedBy = 'role-other';
        isSubscribed = false;
      } else if (roleContext) {
        // 角色生效：根技能只经标签订阅到达（无标签的根技能也不送达）
        subscribedBy = skillTags.length > 0 && subscribed.size > 0 && skillTags.some((t) => subscribed.has(t)) ? 'tag' : 'none';
        isSubscribed = subscribedBy === 'tag';
      } else if (skillTags.length === 0) {
        subscribedBy = 'untagged';
        isSubscribed = true;
      } else if (pullAll) {
        subscribedBy = 'all';
        isSubscribed = true;
      } else {
        subscribedBy = skillTags.some((t) => subscribed.has(t)) ? 'tag' : 'none';
        isSubscribed = subscribedBy === 'tag';
      }
      return {
        name: s.name,
        namespace: s.namespace,
        tags: skillTags,
        description: P.frontmatterDescription(safeRead(s.path)),
        subscribed: isSubscribed,
        subscribedBy,
        excluded: excluded.includes(s.name),
        path: s.path,
      };
    });

    const builtin = [];
    try {
      const j = JSON.parse(builtinR.stdout);
      for (const entry of j.skills ?? []) {
        builtin.push({ name: entry.name, description: entry.description ?? null, blockedBy: entry.blockedBy ?? null });
      }
    } catch {
      // 内置目录不可用时不阻塞发现
    }

    const installed = P.parseLocalAgents(localR.stdout);

    const data = {
      team,
      builtin,
      installed,
      excluded,
      tags: tagsParsed.items,
      subscriptions: [...subscribed],
      untaggedSkills: tagsParsed.untaggedSkills,
      tagsConfigured: tagsParsed.configured,
      roleContext,
      activeNamespaces: [...activeNamespaces],
      roles: roles ? { roles: roles.roles ?? [], primaryRole: roles.primaryRole ?? null, source: roles.source ?? null } : null,
    };
    put(key, data);
    return data;
  }

  async function skillDetail(name, { refresh = false } = {}) {
    const key = `skill:${name}`;
    if (!refresh) {
      const hit = cached(key);
      if (hit) return hit;
    }
    const result = await runRaw(['skill', 'show', name]);
    if (!result.ok) {
      const text = `${result.stdout}\n${result.stderr}`;
      if (/not found/i.test(text)) {
        throw new ClientError('SKILL_NOT_FOUND', `技能不存在：${name}`, 404);
      }
      if (/not initialized/i.test(text)) {
        throw new ClientError('NOT_INITIALIZED', '团队尚未初始化，请先运行 `teamai init`', 409);
      }
      throw new ClientError('CLI_COMMAND_FAILED', `无法读取技能信息：${name}`, 409, { exitCode: result.code });
    }
    const card = P.parseSkillCard(result.stdout);
    if (!card.name) {
      throw new ClientError('CLI_COMMAND_FAILED', `无法解析技能信息：${name}`, 409);
    }
    // 合并标签与订阅状态（feed 已读 tags.yaml）
    const feed = await skillsFeed();
    const found = feed.team.find((s) => s.name === name);
    if (found) {
      card.tags = found.tags;
      card.subscribed = found.subscribed;
      card.subscribedBy = found.subscribedBy;
      card.teamPath = found.path;
      card.excluded = found.excluded;
    } else {
      card.tags = card.tags ?? [];
      card.subscribed = null;
      card.subscribedBy = null;
      card.excluded = false;
    }
    card.installedIn = card.installedIn ?? [];
    put(key, card);
    return card;
  }

  // ─── 写操作 ──────────────────────────────────────────

  function validateTags(tags) {
    if (!Array.isArray(tags) || tags.length === 0) {
      throw new ClientError('INVALID_ARGUMENT', '请至少指定一个标签', 400);
    }
    const cleaned = tags.map((t) => String(t).trim());
    for (const t of cleaned) {
      if (t === '') throw new ClientError('INVALID_ARGUMENT', '标签不能为空', 400);
      if (t.length > 64) throw new ClientError('INVALID_ARGUMENT', '标签过长（最多 64 字符）', 400);
      if (/[\u0000-\u001f\u007f]/.test(t)) throw new ClientError('INVALID_ARGUMENT', '标签包含非法字符', 400);
    }
    return cleaned;
  }

  function beginWrite() {
    if (writeRunning) {
      throw new ClientError('COMMAND_IN_PROGRESS', '另一个操作正在进行，请稍后重试', 409);
    }
    writeRunning = true;
    return (action) => {
      if (action) {
        writeState.running = true;
        writeState.action = action;
        writeState.startedAt = Date.now();
        writeState.lastOutput = '';
      } else {
        writeState.running = false;
        writeState.action = null;
        writeState.lastOutput = '';
      }
      if (!action) writeRunning = false;
    };
  }

  const writeProgress = () => ({ onProgress: ({ output }) => { writeState.lastOutput = String(output ?? '').slice(-6000); } });

  async function writeTags(action, rawTags) {
    const tags = validateTags(rawTags);
    const end = beginWrite();
    end(action);
    try {
      const args = action === 'subscribe' ? ['tags', 'subscribe', ...tags] : ['tags', 'unsubscribe', ...tags];
      const r = await run(args, { ...writeProgress(), detectInput: true });
      invalidateAll();
      return { ok: true, action, tags, summary: whitelistedSummary(r.stdout, r.stderr) };
    } finally {
      end();
    }
  }

  async function sync({ force = false } = {}) {
    const end = beginWrite();
    end('sync');
    try {
      const args = force ? ['pull', '--force'] : ['pull'];
      const r = await run(args, { timeoutMs: ctx.syncTimeoutMs, ...writeProgress(), detectInput: true });
      invalidateAll();
      return { ok: true, force, summary: whitelistedSummary(r.stdout, r.stderr) };
    } finally {
      end();
    }
  }

  function validateSkillName(name) {
    const s = String(name ?? '').trim();
    if (s === '') throw new ClientError('INVALID_ARGUMENT', '技能名不能为空', 400);
    if (s.length > 128) throw new ClientError('INVALID_ARGUMENT', '技能名过长（最多 128 字符）', 400);
    if (/[\\/\u0000-\u001f\u007f]/.test(s)) throw new ClientError('INVALID_ARGUMENT', '技能名包含非法字符', 400);
    return s;
  }

  /**
   * 单技能排除下发/恢复下发，复用 `teamai skill exclude add/remove`。
   * 只改个人的 excludedSkills，绝不触碰 subscribedTags（标签组订阅保持原样）。
   */
  async function writeSkillExclude(rawName, excluded) {
    const name = validateSkillName(rawName);
    const end = beginWrite();
    end(excluded ? `exclude:${name}` : `include:${name}`);
    try {
      const args = excluded ? ['skill', 'exclude', 'add', name] : ['skill', 'exclude', 'remove', name];
      const r = await run(args, { ...writeProgress(), detectInput: true });
      invalidateAll();
      return { ok: true, name, excluded, summary: whitelistedSummary(r.stdout, r.stderr) };
    } finally {
      end();
    }
  }

  /** 写操作状态（安全元数据）：运行中/动作/已耗时/白名单化输出尾部。 */
  function writeStatus() {
    const tail = whitelistedSummary(writeState.lastOutput, '').slice(-8);
    return {
      running: writeState.running,
      action: writeState.action,
      startedAt: writeState.running ? new Date(writeState.startedAt).toISOString() : null,
      elapsedMs: writeState.running ? Date.now() - writeState.startedAt : 0,
      tail,
    };
  }

  // ─── 其余只读 ────────────────────────────────────────

  async function rolesData({ refresh = false } = {}) {
    const key = 'roles';
    if (!refresh) {
      const hit = cached(key);
      if (hit) return hit;
    }
    const r = await run(['roles', 'list', '--json']);
    const j = parseJsonStdout(r, 'roles');
    const data = {
      roles: j.roles ?? [],
      primaryRole: j.primaryRole ?? null,
      additionalRoles: j.additionalRoles ?? [],
      source: j.source ?? null,
      assignmentFile: j.assignmentFile ?? null,
    };
    put(key, data);
    return data;
  }

  async function projectsData() {
    const r = await run(['projects', 'list']);
    return P.parseProjectsList(r.stdout);
  }

  async function membersData() {
    const r = await run(['members', 'list']);
    return P.parseMembersList(r.stdout);
  }

  async function modelsData() {
    const r = await run(['models', 'list']);
    return P.parseModelsList(r.stdout);
  }

  async function doctorData() {
    // doctor 在存在失败检查时以非零码退出，但 --json 报告仍然完整：只要 stdout
    // 是合法 JSON 就正常返回，把检查结果交给界面展示。
    const r = await runRaw(['doctor', '--json']);
    const j = parseJsonStdout(r, 'doctor');
    return {
      ok: j.ok === true,
      scope: j.scope ?? null,
      runMode: j.runMode ?? null,
      checks: Array.isArray(j.checks) ? j.checks.map((c) => ({ name: c.name, ok: c.ok === true, warning: c.warning === true, fix: c.fix ?? null })) : [],
      notes: Array.isArray(j.notes) ? j.notes : [],
    };
  }

  async function scorersData({ refresh = false } = {}) {
    const key = 'scorers';
    if (!refresh) {
      const hit = cached(key);
      if (hit) return hit;
    }
    const paths = resolveScoringPaths({ workspace: ctx.workspace });
    const data = readScorers({ dataHome: paths.dataHome, teamRepo: paths.teamRepo });
    data.workspace = ctx.workspace;
    data.scope = paths.scope;
    data.dataHome = paths.dataHome;
    data.updatedAt = new Date().toISOString();
    put(key, data);
    return data;
  }

  async function benchmarksData({ refresh = false } = {}) {
    const key = 'benchmarks';
    if (!refresh) {
      const hit = cached(key);
      if (hit) return hit;
    }
    const paths = resolveScoringPaths({ workspace: ctx.workspace });
    const data = readBenchmarks({ dataHome: paths.dataHome, teamRepo: paths.teamRepo });
    data.workspace = ctx.workspace;
    data.scope = paths.scope;
    data.dataHome = paths.dataHome;
    data.updatedAt = new Date().toISOString();
    put(key, data);
    return data;
  }

  function scorerSnapshot(workspacePath) {
    const paths = resolveScoringPaths({ workspace: workspacePath });
    const data = readScorers({ dataHome: paths.dataHome, teamRepo: paths.teamRepo });
    const cacheDir = path.join(paths.dataHome, 'scorers', 'cache');
    const scorers = (data.teamScorers ?? []).map((s) => ({
      name: s.name,
      displayName: s.displayName ?? s.name,
      description: s.description ?? '',
      passingScore: s.passingScore ?? null,
      samplingRate: s.samplingRate ?? null,
      model: s.model ?? null,
      tool: s.tool ?? null,
      stages: Array.isArray(s.stages) ? s.stages : [],
      check: s.check ?? null,
      prompt: s.prompt ?? '',
      sessions: s.sessions !== false,
      cached: fs.existsSync(path.join(cacheDir, `${s.name}.json`)) ||
        fs.existsSync(path.join(paths.dataHome, 'workspaces', s.name, 'scorers', 'cache', `${s.name}.json`)),
      labels: (s.labels ?? []).map((l) => ({
        value: String(l.value ?? ''),
        score: typeof l.score === 'number' ? l.score : null,
        description: l.description ?? '',
      })),
    }));
    return { paths, scorers };
  }

  async function scoreOptions({ refresh = false } = {}) {
    const key = 'score:options';
    if (!refresh) {
      const hit = cached(key);
      if (hit) return hit;
    }
    const epoch = workspaceEpoch;
    const workspaceNow = ctx.workspace;
    const snapshot = scorerSnapshot(workspaceNow);
    let sessions = [];
    let sessionsError = null;
    try {
      const r = await runRaw(['session', 'list', '--finished', '--all', '--json', '--within', '30d', '--cwd', workspaceNow], { workspace: workspaceNow });
      if (!r.ok) {
        sessionsError = `会话列表读取失败（退出码 ${r.code ?? '未知'}）`;
      } else {
        let parsed = null;
        try {
          parsed = JSON.parse(r.stdout);
        } catch {
          parsed = null;
        }
        if (!parsed || !Array.isArray(parsed.list)) {
          sessionsError = '会话列表返回格式无法识别';
        } else {
          sessions = parsed.list
            .filter((item) => item && typeof item === 'object' && item.session)
            .map((item) => ({
              id: String(item.session),
              source: String(item.source ?? ''),
              ended: typeof item.ended === 'string' ? item.ended : null,
              prompt: String(item.prompt ?? '').replace(/\s+/g, ' ').slice(0, 160),
            }));
        }
      }
    } catch (e) {
      sessionsError = e instanceof ClientError ? e.message : '会话列表读取失败';
    }
    let runs = [];
    let runsDiagnostics = [];
    try {
      const read = readScorableRuns({ dataHome: snapshot.paths.dataHome });
      runs = read.runs;
      runsDiagnostics = read.diagnostics;
    } catch {
      runsDiagnostics = ['运行记录读取失败'];
    }
    const data = {
      workspace: workspaceNow,
      scope: snapshot.paths.scope,
      sessions,
      sessionsError,
      runs,
      runsDiagnostics,
      scorers: snapshot.scorers,
      updatedAt: new Date().toISOString(),
    };
    if (epoch === workspaceEpoch) put(key, data);
    return data;
  }

  function jobError(err, message) {
    if (err && err.code === 'JOB_IN_PROGRESS') {
      return new ClientError('JOB_IN_PROGRESS', message ?? '相同任务正在运行，请等待完成后再提交', 409, err.job ? { activeJobId: err.job.id } : {});
    }
    if (err instanceof ClientError) return err;
    return new ClientError('JOB_START_FAILED', `任务启动失败：${redactText(err?.message ?? '', 200)}`, 500);
  }

  function requireScorer(snapshot, scorerName) {
    const scorer = snapshot.scorers.find((s) => s.name === scorerName);
    if (!scorer) throw new ClientError('SCORER_NOT_FOUND', '当前工作区没有这个评分器', 400);
    if (!scorer.cached) throw new ClientError('SCORER_NOT_CACHED', '该评分器在当前工作区尚未缓存，请先同步（拉取）后再评分', 409);
    return scorer;
  }

  async function submitScore(body = {}) {
    const input = body && typeof body === 'object' ? body : {};
    const workspaceNow = ctx.workspace;
    const snapshot = scorerSnapshot(workspaceNow);
    const scorerName = String(input.scorer ?? '').trim();
    if (!scorerName) throw new ClientError('SCORER_REQUIRED', '请选择评分器', 400);
    const scorer = requireScorer(snapshot, scorerName);
    const mode = input.mode === 'manual' ? 'manual' : input.mode === 'ai' ? 'ai' : null;
    if (!mode) throw new ClientError('INVALID_MODE', '评分方式只能是 AI 评分或人工打标', 400);
    const targetKind = input.targetKind === 'step' ? 'step' : input.targetKind === 'session' ? 'session' : null;
    if (!targetKind) throw new ClientError('INVALID_TARGET', '请选择评分对象类型', 400);

    let label = null;
    if (mode === 'manual') {
      label = String(input.label ?? '').trim();
      if (!label) throw new ClientError('LABEL_REQUIRED', '请选择标签', 400);
      const allowed = scorer.labels.map((l) => l.value);
      if (!allowed.includes(label)) throw new ClientError('INVALID_LABEL', '所选标签不在该评分器的标签定义中', 400);
    }

    const options = await scoreOptions({ refresh: true });
    if (options.workspace !== workspaceNow) {
      throw new ClientError('WORKSPACE_CHANGED', '工作区已切换，请重新提交', 409);
    }
    let args;
    let title;
    const params = { targetKind, scorer: scorer.name, mode };
    let dedupeKey;

    if (targetKind === 'session') {
      if (!scorer.sessions) throw new ClientError('SCORER_NOT_FOR_SESSION', '该评分器不用于会话评分', 400);
      const sessionId = String(input.session ?? '').trim();
      if (!sessionId) throw new ClientError('SESSION_REQUIRED', '请选择会话', 400);
      const found = options.sessions.find((s) => s.id === sessionId);
      if (!found || (input.source && found.source !== input.source)) {
        throw new ClientError('SESSION_NOT_FOUND', '所选会话不在当前工作区的可用列表中', 404);
      }
      Object.assign(params, { session: found.id, source: found.source });
      if (label) params.label = label;
      args = ['score', '--session', found.id, '--source', found.source, '--scorer', scorer.name, '--driver', 'local'];
      if (label) args.push('--label', label);
      const hint = found.prompt ? `：${found.prompt.slice(0, 36)}` : '';
      title = `${mode === 'manual' ? '人工打标' : 'AI 评分'} · 会话${hint}`;
      dedupeKey = `score|session|${workspaceNow}|${found.id}|${scorer.name}|${mode}|${label ?? ''}`;
    } else {
      const runId = String(input.runId ?? '').trim();
      const step = String(input.step ?? '').trim();
      if (!runId || !step) throw new ClientError('RUN_STEP_REQUIRED', '请选择运行和步骤', 400);
      const run = options.runs.find((item) => item.id === runId);
      const target = run?.steps.find((item) => item.path === step);
      if (!target) throw new ClientError('STEP_NOT_FOUND', '所选运行步骤不可评分或不存在', 404);
      if (!target.scorers.includes(scorer.name)) {
        throw new ClientError('SCORER_NOT_LISTED', '所选评分器未列在这个运行步骤中', 400);
      }
      let pass = target.latestPass;
      if (input.pass !== undefined && input.pass !== null && input.pass !== '') {
        pass = Number(input.pass);
        if (!Number.isInteger(pass) || !target.passes.includes(pass)) {
          throw new ClientError('PASS_NOT_FOUND', '所选 pass 不存在或未成功', 400);
        }
      }
      Object.assign(params, { runId, step, pass });
      if (label) params.label = label;
      if (mode === 'manual') {
        const inputs = JSON.stringify({
          subject: `run:${runId}:${step}:${pass}`,
          scorers: [scorer.name],
          label,
          batch: false,
          demand: 'named',
        });
        args = ['workflow', 'start', 'teamai-score', '--driver', 'local', '--inputs', inputs];
      } else {
        args = ['score', '--run', runId, '--step', step, '--pass', String(pass), '--scorer', scorer.name, '--driver', 'local'];
      }
      title = `${mode === 'manual' ? '人工打标' : 'AI 评分'} · 运行 ${runId.slice(0, 10)} / ${step}`;
      dedupeKey = `score|step|${workspaceNow}|${runId}|${step}|${pass}|${scorer.name}|${mode}|${label ?? ''}`;
    }

    await ensureCli();
    if (ctx.cliError) throw new ClientError(ctx.cliError.code, ctx.cliError.message, 503);
    try {
      const job = await jobStore.start({
        kind: 'score',
        title,
        workspace: workspaceNow,
        args,
        params,
        dedupeKey,
      });
      return { ok: true, job };
    } catch (err) {
      throw jobError(err, '相同对象的评分正在运行，请等待完成后再提交');
    }
  }

  async function startDrain() {
    const workspaceNow = ctx.workspace;
    await ensureCli();
    if (ctx.cliError) throw new ClientError(ctx.cliError.code, ctx.cliError.message, 503);
    try {
      const job = await jobStore.start({
        kind: 'drain',
        title: '处理待评分项',
        workspace: workspaceNow,
        args: ['score', '--drain'],
        params: { mode: 'drain' },
        dedupeKey: `drain|${workspaceNow}`,
      });
      return { ok: true, job };
    } catch (err) {
      throw jobError(err, '待评分项正在处理中，请稍后再试');
    }
  }

  async function submitBenchmark(body = {}) {
    const input = body && typeof body === 'object' ? body : {};
    const workspaceNow = ctx.workspace;
    const suiteName = String(input.suite ?? '').trim();
    if (!suiteName) throw new ClientError('SUITE_REQUIRED', '请选择评测套件', 400);
    const paths = resolveScoringPaths({ workspace: workspaceNow });
    const data = readBenchmarks({ dataHome: paths.dataHome, teamRepo: paths.teamRepo });
    const suite = data.suites.find((s) => s.name === suiteName);
    if (!suite) throw new ClientError('SUITE_NOT_FOUND', '当前工作区没有这个评测套件', 404);
    if (suite.error) throw new ClientError('SUITE_INVALID', `套件配置无法解析：${redactText(suite.error, 200)}`, 400);

    const knownTasks = (suite.tasks ?? []).map((t) => t.id);
    let tasks = [];
    if (Array.isArray(input.tasks)) {
      tasks = [...new Set(input.tasks.map((t) => String(t).trim()).filter(Boolean))];
      const unknown = tasks.find((t) => !knownTasks.includes(t));
      if (unknown) throw new ClientError('TASK_NOT_FOUND', `任务不在该套件中：${redactText(unknown, 80)}`, 400);
    }
    const armNames = (suite.arms ?? [])
      .map((a) => (a && typeof a === 'object' ? String(a.name ?? '') : ''))
      .filter(Boolean);
    let arms = [];
    if (Array.isArray(input.arms) && input.arms.length > 0) {
      if (armNames.length === 0) {
        throw new ClientError('ARMS_NOT_SELECTABLE', '该套件由配置生成对照组，不支持单独选择', 400);
      }
      arms = [...new Set(input.arms.map((a) => String(a).trim()).filter(Boolean))];
      const unknown = arms.find((a) => !armNames.includes(a));
      if (unknown) throw new ClientError('ARM_NOT_FOUND', `对照组不在该套件中：${redactText(unknown, 80)}`, 400);
    }

    const args = ['benchmark', 'run', suite.name, '--driver', 'local', '--sandbox'];
    for (const task of tasks) args.push('--task', task);
    for (const arm of arms) args.push('--arm', arm);
    const params = {
      suite: suite.name,
      tasks: tasks.length > 0 ? tasks : knownTasks,
      arms: arms.length > 0 ? arms : armNames,
      allTasks: tasks.length === 0,
      allArms: arms.length === 0,
    };
    await ensureCli();
    if (ctx.cliError) throw new ClientError(ctx.cliError.code, ctx.cliError.message, 503);
    try {
      const job = await jobStore.start({
        kind: 'benchmark',
        title: `评测 · ${suite.name}`,
        workspace: workspaceNow,
        args,
        params,
        dedupeKey: `benchmark|${path.resolve(workspaceNow)}|${suite.name}`,
      });
      return { ok: true, job };
    } catch (err) {
      throw jobError(err, '该套件的评测正在运行，请等待完成后再提交');
    }
  }

  function jobsData() {
    const items = jobStore.list(ctx.workspace);
    return {
      workspace: ctx.workspace,
      items,
      running: items.some((job) => job.status === 'running'),
      updatedAt: new Date().toISOString(),
    };
  }

  return {
    health,
    bootstrap,
    overview,
    status: statusData,
    assets,
    tags: tagsData,
    hooks: hooksData,
    mcp: mcpData,
    skills: skillsFeed,
    skillDetail,
    writeTags,
    sync,
    writeSkillExclude,
    writeStatus,
    roles: rolesData,
    projects: projectsData,
    members: membersData,
    models: modelsData,
    doctor: doctorData,
    scorers: scorersData,
    benchmarks: benchmarksData,
    scoreOptions,
    submitScore,
    startDrain,
    submitBenchmark,
    jobs: jobsData,
    workspaces,
    switchWorkspace,
  };
}

const CLI_TIMEOUT_CODE = 'CLI_TIMEOUT';
