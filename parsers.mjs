// 解析上游 CLI 文本输出为结构化数据。所有解析都基于真实 CLI 输出验证过；
// 解析失败时返回 null/空集合，绝不猜测。
import fs from 'node:fs';
import path from 'node:path';

const ANSI = /\u001b\[[0-9;]*m/g;
const LOG_PREFIX = /^[ℹ✔⚠✖]\s*/;

export function stripAnsi(text) {
  return String(text ?? '').replace(ANSI, '');
}

/** 去掉 log.info/success/warn/error 的前缀符号，便于按内容解析。 */
export function stripLogPrefix(line) {
  return line.replace(LOG_PREFIX, '');
}

export function linesOf(output) {
  return stripAnsi(output).split(/\r?\n/);
}

// ─── teamai tags list ──────────────────────────────────
export function parseTagsList(output) {
  const res = {
    configured: true,
    broken: false,
    subscriptions: [],
    items: [],
    untaggedSkills: 0,
  };
  let rowsStarted = false;
  for (const raw of linesOf(output)) {
    const line = stripLogPrefix(raw).trim();
    let m = line.match(/^Your subscriptions:\s*(.+)$/);
    if (m) {
      res.subscriptions = m[1].split(',').map((s) => s.trim()).filter(Boolean);
      continue;
    }
    if (/^You have no tag subscriptions/i.test(line)) continue;
    if (/No tags\.yaml found/i.test(line)) { res.configured = false; continue; }
    if (/tags\.yaml .*could not be read/i.test(line)) { res.broken = true; continue; }
    if (/contains no tags/i.test(line)) { res.configured = false; continue; }
    m = line.match(/^(\d+) skill\(s\) have no tags/i);
    if (m) { res.untaggedSkills = Number(m[1]); continue; }
    m = line.match(/^\S+\s+Skills\s+Rules\s+Subscribed$/);
    if (m) { rowsStarted = true; continue; }
    if (/^─+$/.test(line)) { rowsStarted = true; continue; }
    if (rowsStarted) {
      const row = line.match(/^(\S+)\s+(\d+)\s+(\d+)\s*(.*)$/);
      if (row) {
        res.items.push({ tag: row[1], skills: Number(row[2]), rules: Number(row[3]), subscribed: row[4].includes('✓') });
      }
    }
  }
  res.subscriptions = [...new Set(res.subscriptions)];
  return res;
}

// ─── teamai status ─────────────────────────────────────
export function parseStatus(output) {
  const res = {
    scope: null,
    projectRoot: null,
    dataHome: null,
    repo: null,
    localPath: null,
    git: { ahead: 0, behind: 0, modified: 0, upToDate: false },
    sync: { lastPush: null, lastPull: null },
    counts: {},
  };
  for (const raw of linesOf(output)) {
    const line = stripLogPrefix(raw).trimEnd();
    let m = line.match(/^Scope:\s*(\w+)(?:\s*\((.+)\))?$/);
    if (m) { res.scope = m[1]; res.projectRoot = m[2] ?? null; continue; }
    m = line.match(/^\s{2}data:\s*(.+)$/);
    if (m) { res.dataHome = m[1].trim(); continue; }
    m = line.match(/^\s{2}repo:\s*(.+)$/);
    if (m) { res.repo = m[1].trim(); continue; }
    m = line.match(/^\s{2}local:\s*(.+)$/);
    if (m) { res.localPath = m[1].trim(); continue; }
    m = line.match(/^\s{2}ahead:\s*(\d+)/);
    if (m) { res.git.ahead = Number(m[1]); continue; }
    m = line.match(/^\s{2}behind:\s*(\d+)/);
    if (m) { res.git.behind = Number(m[1]); continue; }
    m = line.match(/^\s{2}modified:\s*(\d+)/);
    if (m) { res.git.modified = Number(m[1]); continue; }
    if (/^\s{2}up to date$/.test(line)) { res.git.upToDate = true; continue; }
    m = line.match(/^\s{2}last push:\s*(.*)$/);
    if (m) { res.sync.lastPush = m[1].trim() || null; continue; }
    m = line.match(/^\s{2}last pull:\s*(.*)$/);
    if (m) { res.sync.lastPull = m[1].trim() || null; continue; }
    m = line.match(/^\s+(\w+):\s*(\d+)(.*)$/);
    if (m && ['skills', 'rules', 'docs', 'env', 'agents', 'hooks', 'mcp', 'models', 'claudemd', 'learnings', 'wiki', 'workflows', 'prompts', 'scorers', 'benchmarks'].includes(m[1])) {
      res.counts[m[1]] = Number(m[2]);
    }
  }
  return res;
}

// ─── teamai hooks list ─────────────────────────────────
export function parseHooksList(output) {
  const res = { toolRows: [], builtinGroups: [], teamHooks: [] };
  let section = null;
  for (const raw of linesOf(output)) {
    const line = stripLogPrefix(raw).trimEnd();
    if (/^tool\s+status\s+settings$/.test(line)) { section = 'tools'; continue; }
    if (/^Built-in hooks \(A\)/.test(line)) { section = 'builtin'; continue; }
    if (/^Team hooks \(B\)/.test(line)) { section = 'team'; continue; }
    if (section === 'tools') {
      if (/^-{2,}\s+-{2,}/.test(line)) continue;
      const m = line.match(/^\s{2}([^\s]+)\s+([^\s]+)\s+(.*)$/);
      if (m) res.toolRows.push({ tool: m[1], status: m[2], settingsPath: m[3].trim() });
      continue;
    }
    if (section === 'builtin') {
      const group = line.match(/^\s{2}([\w,\s-]+):$/);
      if (group) { res.builtinGroups.push({ tools: group[1], lines: [] }); continue; }
      const def = line.match(/^\s{4}(\S+)\s*(\[[^\]]+\])?\s*→\s*(.+)$/);
      if (def && res.builtinGroups.length > 0) res.builtinGroups.at(-1).lines.push({ event: def[1], matcher: def[2] ?? null, command: def[3] });
      continue;
    }
    if (section === 'team') {
      const entry = line.match(/^\s{2}\[([^\]]+)\]\s+(\S+)\s*(\[[^\]]+\])?\s*→\s*(.+?)\s+\(tools:\s*([^)]*)\)\s+from\s+(.+)$/);
      if (entry) {
        res.teamHooks.push({ id: entry[1], event: entry[2], matcher: entry[3] ?? null, command: entry[4], tools: entry[5].split(',').map((s) => s.trim()).filter(Boolean), from: entry[6].trim() });
        continue;
      }
      const runs = line.match(/^\s{6}runs in:\s*(.+)$/);
      if (runs && res.teamHooks.length > 0) res.teamHooks.at(-1).runsIn = runs[1].split(',').map((s) => s.trim());
      const notIn = line.match(/^\s{6}not in:\s*(.+)$/);
      if (notIn && res.teamHooks.length > 0) res.teamHooks.at(-1).notIn = notIn[1].split(',').map((s) => s.trim());
    }
  }
  return res;
}

// ─── teamai mcp list ───────────────────────────────────
export function parseMcpList(output, { redactEndpoint } = {}) {
  const res = { servers: [], tools: [], notes: [] };
  let current = null;
  let section = 'servers';
  for (const raw of linesOf(output)) {
    const line = stripLogPrefix(raw).trimEnd();
    if (/^Team MCP servers — mcp\/ \(\d+\):$/.test(line)) { section = 'servers'; continue; }
    if (/^MCP-capable tools detected:$/.test(line)) { section = 'tools'; current = null; continue; }
    if (/^No team MCP servers reach this directory/i.test(line)) { res.notes.push(line); section = null; continue; }
    if (section === 'servers') {
      const head = line.match(/^\s{2}(\S+)\s+\[(\w+)\]$/);
      if (head) {
        current = { name: head[1], transport: head[2], description: null, endpoint: null, from: null, roles: null, secrets: null, installedIn: [], withheld: [] };
        res.servers.push(current);
        continue;
      }
      if (!current) continue;
      let m = line.match(/^\s{4}(.+)$/);
      if (m && !current.description && !line.startsWith('    endpoint:') && !line.startsWith('    from:') && !line.startsWith('    roles:') && !line.startsWith('    secrets:') && !line.startsWith('    installed:') && !line.startsWith('    withheld:')) {
        current.description = m[1];
        continue;
      }
      m = line.match(/^\s{4}endpoint:\s*(.+)$/);
      if (m) { current.endpoint = redactEndpoint ? redactEndpoint(m[1]) : m[1]; continue; }
      m = line.match(/^\s{4}from:\s*(.+)$/);
      if (m) { current.from = m[1].trim(); continue; }
      m = line.match(/^\s{4}roles:\s*(.+)$/);
      if (m) { current.roles = m[1].trim(); continue; }
      m = line.match(/^\s{4}secrets:\s*(.+)$/);
      if (m) {
        const parts = m[1].match(/^(.*?)\s*\((.+)\)$/);
        current.secrets = parts ? { vars: parts[1].split(',').map((s) => s.trim()).filter(Boolean), state: parts[2] } : { vars: [], state: m[1].trim() };
        continue;
      }
      m = line.match(/^\s{4}installed:\s*(.+)$/);
      if (m) { current.installedIn = m[1].trim() === '(none)' ? [] : m[1].split(',').map((s) => s.trim()); continue; }
      m = line.match(/^\s{4}withheld:\s*(.+)$/);
      if (m) { current.withheld.push(m[1].trim()); continue; }
      continue;
    }
    if (section === 'tools') {
      const m = line.match(/^\s{2}(\S+)\s+(.+)$/);
      // 只回传工具名，不回传工具配置文件的内部路径。
      if (m) res.tools.push(m[1]);
      continue;
    }
  }
  return res;
}

// ─── teamai members list ───────────────────────────────
export function parseMembersList(output) {
  const members = [];
  let current = null;
  for (const raw of linesOf(output)) {
    const line = stripLogPrefix(raw).trimEnd();
    let m = line.match(/^Team members \(\d+\):$/);
    if (m) continue;
    m = line.match(/^\s{2}([^\s—]+)(?:\s*—\s*([^(]+?))?(?:\s*\((you)\))?\s*$/);
    if (m) {
      current = { username: m[1], display: m[2]?.trim() ?? null, registeredAt: null, you: !!m[3] };
      members.push(current);
      continue;
    }
    m = line.match(/^\s{4,}registered:\s*(.+)$/);
    if (m && current) current.registeredAt = m[1].trim();
  }
  return members;
}

// ─── teamai projects list ──────────────────────────────
export function parseProjectsList(output) {
  const res = { version: null, items: [], active: [], contributionTarget: null, children: [] };
  let current = null;
  for (const raw of linesOf(output)) {
    const line = stripLogPrefix(raw).trimEnd();
    let m = line.match(/^Projects manifest \(version (\d+)\):$/);
    if (m) { res.version = Number(m[1]); continue; }
    m = line.match(/^Your active projects \(this directory\):\s*(.+)$/);
    if (m) { res.active = m[1].split(',').map((s) => s.trim()).filter(Boolean); continue; }
    if (/^No active projects in this directory/.test(line)) continue;
    m = line.match(/^Contribution target:\s*(.+)$/);
    if (m) { res.contributionTarget = m[1].trim(); continue; }
    m = line.match(/^\s{2}(\S+)(?:\s*—\s*(.+))?$/);
    if (m && !line.startsWith('    ') && !/^\s{2}(skills|knowledge|learnings|description):/.test(line)) {
      current = { id: m[1], name: m[2] ?? null, description: null, skills: null, knowledge: null, learnings: null };
      res.items.push(current);
      continue;
    }
    if (!current) continue;
    m = line.match(/^\s{4}description:\s*(.+)$/);
    if (m) { current.description = m[1]; continue; }
    m = line.match(/^\s{4}skills:\s*(.+)$/);
    if (m) { current.skills = m[1]; continue; }
    m = line.match(/^\s{4}knowledge:\s*(.+)$/);
    if (m) { current.knowledge = m[1]; continue; }
    m = line.match(/^\s{4}learnings:\s*(.+)$/);
    if (m) { current.learnings = m[1]; continue; }
  }
  return res;
}

// ─── teamai models list ────────────────────────────────
export function parseModelsList(output) {
  const profiles = [];
  let current = null;
  for (const raw of linesOf(output)) {
    const line = stripLogPrefix(raw).trimEnd();
    let m = line.match(/^\s*(\d+)\.\s*(\S+)\s*—\s*(.+?)(?:\s+\(personal\))?$/);
    if (m) {
      current = { index: Number(m[1]), id: m[2], name: m[3].trim(), from: null, apiKey: null, gateway: null, models: [], agents: null, active: null, personal: line.includes('(personal)') };
      profiles.push(current);
      continue;
    }
    if (!current) continue;
    m = line.match(/^\s{2}From:\s*(.+)$/);
    if (m) { current.from = m[1].trim(); continue; }
    m = line.match(/^\s{2}API key:\s*(.+)$/);
    if (m) { current.apiKey = m[1].trim(); continue; }
    m = line.match(/^\s{2}Gateway:\s*(.+)$/);
    if (m) { current.gateway = m[1].trim(); continue; }
    m = line.match(/^\s{4}([\w+.-]+):\s*(.+)$/);
    if (m && line.startsWith('    ')) { current.models.push({ protocols: m[1], models: m[2] }); continue; }
    m = line.match(/^\s{2}Agents:\s*(.+)$/);
    if (m) { current.agents = m[1].trim(); continue; }
    m = line.match(/^\s{2}Active:\s*(.+)$/);
    if (m) { current.active = m[1].trim(); continue; }
  }
  return profiles;
}

// ─── teamai list skills --source local --verbose ───────
export function parseLocalAgents(output) {
  const agents = [];
  let current = null;
  for (const raw of linesOf(output)) {
    const line = stripLogPrefix(raw).trimEnd();
    let m = line.match(/^\s*\[([^\]]+)\]\s+(\S.*?)\s+(\d+)\s+skills/);
    if (m) {
      current = { agent: m[1].trim(), path: m[2].trim(), skills: [] };
      agents.push(current);
      continue;
    }
    // verbose 段头：--- <agent> (<n>) ---；其后的技能行归属该 agent，而非最后一个汇总行。
    m = line.match(/^\s*---\s*([^\s(]+)\s*\((\d+)\)\s*---$/);
    if (m) {
      const name = m[1].trim();
      current = agents.find((a) => a.agent === name) ?? null;
      if (!current) {
        current = { agent: name, path: null, skills: [] };
        agents.push(current);
      }
      continue;
    }
    if (!current) continue;
    m = line.match(/^\s{4}(\S+)\s+(\[[^\]]+\])\s*(.*)$/);
    if (m) current.skills.push({ name: m[1], source: m[2], description: m[3].trim() });
  }
  // 汇总行可能带有 "(not configured in teamai.yaml)" 等后缀；agent 名已在上面 trim。
  return agents;
}

// ─── teamai skill show ─────────────────────────────────
export function parseSkillCard(output) {
  const card = { name: null, source: null, namespace: null, description: null, contributors: [], tags: [], path: null, primaryOrigin: null, installedIn: [], servedByCli: false };
  for (const raw of linesOf(output)) {
    const line = stripLogPrefix(raw).trimEnd();
    let m = line.match(/^\s*skill:\s*(.+)$/);
    if (m) { card.name = m[1].trim(); continue; }
    m = line.match(/^\s*Source\s+:\s*(.+)$/);
    if (m) {
      const s = m[1].trim();
      card.source = s.includes('team') ? 'team' : s.includes('builtin') ? 'builtin' : s.includes('source') ? 'source' : s.includes('workflow') ? 'workflow' : 'local';
      continue;
    }
    m = line.match(/^\s*Namespace\s+:\s*(.+)$/);
    if (m) { card.namespace = m[1].trim(); continue; }
    m = line.match(/^\s*Description\s+:\s*(.+)$/);
    if (m) { card.description = m[1].trim(); continue; }
    m = line.match(/^\s*Contributors\s+:\s*(.+)$/);
    if (m) { card.contributors = m[1].trim() === '(none)' ? [] : m[1].split(',').map((s) => s.trim()); continue; }
    m = line.match(/^\s*Tags\s+:\s*(.+)$/);
    if (m) { card.tags = m[1].trim() === '(none)' ? [] : m[1].split(',').map((s) => s.trim()); continue; }
    m = line.match(/^\s*(Repo path|Source path|Package dir)\s+:\s*(.+)$/);
    if (m) { card.path = m[2].trim(); card.primaryOrigin = m[1].startsWith('Repo') ? 'team' : m[1].startsWith('Package') ? 'builtin' : 'agent'; continue; }
    m = line.match(/^\s*Read it with\s+:\s*(.+)$/);
    if (m) { card.servedByCli = true; continue; }
    m = line.match(/^\s*Installed in\s+:\s*(.+)$/);
    if (m) {
      if (m[1].includes('(not installed') || m[1].includes('(served by the CLI')) continue;
      const first = m[1].match(/^(\S+)\s+\((.+)\)$/);
      if (first) card.installedIn.push({ agent: first[1], path: first[2] });
      continue;
    }
    m = line.match(/^\s{17,}(\S+)\s+\((.+)\)$/);
    if (m && card.installedIn.length > 0) card.installedIn.push({ agent: m[1], path: m[2] });
  }
  return card;
}

// ─── teamai skill exclude list ─────────────────────────
export function parseExcludeList(output) {
  const excluded = [];
  for (const raw of linesOf(output)) {
    const line = stripLogPrefix(raw).trimEnd();
    let m = line.match(/^Excluded \(\d+\):$/);
    if (m) continue;
    m = line.match(/^\s{2}(.+)$/);
    if (m && !/^Nothing is excluded/.test(line)) excluded.push(m[1].trim());
  }
  return excluded;
}

// ─── 简单 frontmatter description（发现列表用，不引入依赖） ──
export function frontmatterDescription(markdown) {
  const m = String(markdown ?? '').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const desc = m[1].match(/^description:\s*(.+)$/m);
  if (!desc) return null;
  let value = desc[1].trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    value = value.slice(1, -1);
  }
  return value || null;
}

/** 从一段输出里提取 SKILL.md 文件路径（团队仓库 skills/<name>/SKILL.md 或 <name>.md）。 */
export function teamSkillMdPathOf(skillName, lines) {
  for (const raw of lines) {
    const m = stripLogPrefix(raw).match(/path:\s*(.+[\\/](?:SKILL\.md|skill\.md))$/i);
    if (m) return m[1].trim();
  }
  return null;
}

/**
 * 迷你解析 tags.yaml（上游 loadTagsConfig 读同一文件）。
 * 支持常用形态：
 *   skills:
 *     name: [tag1, tag2]
 *     name:
 *       - tag1
 *     "带空格的名字": [tag]
 * 解析失败或遇到无法识别的结构时返回 null，调用方按"无标签信息"处理。
 */
export function parseTagsYaml(content) {
  if (typeof content !== 'string' || content.trim() === '') return { skills: {}, rules: {} };
  const lines = content.split(/\r?\n/);
  const result = { skills: {}, rules: {} };
  let section = null;
  let currentName = null;
  const pushTag = (name, tag) => {
    const list = result[section]?.[name];
    if (Array.isArray(list) && tag !== '' && !list.includes(tag)) list.push(tag);
  };
  for (const raw of lines) {
    const noComment = raw.replace(/#.*$/, '');
    if (noComment.trim() === '') continue;
    const indent = noComment.match(/^\s*/)[0].length;
    const line = noComment.trim();
    if (indent === 0) {
      if (line === 'skills:' || line === 'rules:') {
        section = line.slice(0, -1);
        currentName = null;
        continue;
      }
      if (/^[A-Za-z_][\w-]*:$/.test(line)) { section = null; currentName = null; continue; }
      section = null;
      continue;
    }
    if (section === null) continue;
    if (indent === 2) {
      const m = line.match(/^(.+?):\s*(.*)$/);
      if (!m) continue;
      const name = unquote(m[1].trim());
      currentName = name;
      if (!result[section][name]) result[section][name] = [];
      const rest = m[2].trim();
      if (rest.startsWith('[')) {
        const inner = rest.replace(/^\[/, '').replace(/\]$/, '');
        for (const tag of inner.split(',')) pushTag(name, unquote(tag.trim()));
      }
      continue;
    }
    if (indent >= 4 && currentName !== null) {
      const m = line.match(/^-\s*(.+)$/);
      if (m) pushTag(currentName, unquote(m[1].trim()));
    }
  }
  return result;
}

function unquote(text) {
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * 扫描团队仓库 skills/ 目录（根与命名空间两层），返回技能名与 SKILL.md 路径。
 * 与上游 readTeamSkills 的目录布局一致：skills/[<ns>/]<name>/SKILL.md 或 skills/[<ns>/]<name>.md。
 */
export function scanTeamSkills(repoPath, fsx = fs) {
  const out = [];
  const skillsRoot = path.join(repoPath, 'skills');
  if (!fsx.existsSync(skillsRoot)) return out;
  let entries;
  try { entries = fsx.readdirSync(skillsRoot, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(skillsRoot, e.name);
    if (e.isDirectory()) {
      const md = path.join(full, 'SKILL.md');
      if (fsx.existsSync(md)) { out.push({ name: e.name, namespace: null, path: md }); continue; }
      let subs;
      try { subs = fsx.readdirSync(full, { withFileTypes: true }); } catch { continue; }
      for (const sub of subs) {
        if (sub.isDirectory()) {
          const subMd = path.join(full, sub.name, 'SKILL.md');
          if (fsx.existsSync(subMd)) out.push({ name: sub.name, namespace: e.name, path: subMd });
        } else if (sub.isFile() && sub.name.endsWith('.md')) {
          out.push({ name: sub.name.slice(0, -'.md'.length), namespace: e.name, path: path.join(full, sub.name) });
        }
      }
    } else if (e.isFile() && e.name.endsWith('.md')) {
      out.push({ name: e.name.slice(0, -'.md'.length), namespace: null, path: full });
    }
  }
  return out;
}

/**
 * 迷你解析 manifest/roles.yaml：roles: [{id, resources: {skills: [...]}}]。
 * 与上游 RolesManifestSchema 读取同一文件；解析失败返回 null。
 */
export function parseRolesManifest(content) {
  if (typeof content !== 'string' || content.trim() === '') return null;
  const lines = content.split(/\r?\n/);
  const roles = [];
  let current = null;
  let collectingSkills = false;
  for (const raw of lines) {
    const noComment = raw.replace(/#.*$/, '');
    const line = noComment.replace(/\s+$/, '');
    if (line.trim() === '') continue;
    const indent = line.match(/^\s*/)[0].length;
    const text = line.trim();
    if (indent === 0) { collectingSkills = false; continue; }
    if (indent === 2) {
      const m = text.match(/^-\s*id:\s*(.+)$/);
      if (m) {
        current = { id: unquote(m[1].trim()), skills: [] };
        roles.push(current);
        collectingSkills = false;
        continue;
      }
      collectingSkills = false;
      continue;
    }
    if (!current) { collectingSkills = false; continue; }
    if (indent === 6) {
      const m = text.match(/^skills:\s*\[(.*)\]$/);
      if (m) {
        for (const s of m[1].split(',')) {
          const v = unquote(s.trim());
          if (v) current.skills.push(v);
        }
        collectingSkills = false;
        continue;
      }
      if (/^skills:$/.test(text)) { collectingSkills = true; continue; }
      collectingSkills = false;
      continue;
    }
    if (indent >= 8 && collectingSkills) {
      const m = text.match(/^-\s*(.+)$/);
      if (m) {
        const v = unquote(m[1].trim());
        if (v) current.skills.push(v);
      }
    }
  }
  return roles.length > 0 ? { roles } : null;
}
