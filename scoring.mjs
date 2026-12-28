// 评分器与评测本地读取：零依赖，直接读团队仓库 scorers/、benchmarks/ 与本地标签/运行记录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export const BUILTIN_SCORERS = [
  {
    name: 'teamai-routing',
    purpose: '路由题：针对团队每个技能判断，AI 是否在需要它描述的能力时用上了这个技能（fit / idle / extra / missed）。',
    variables: ['skill.name'],
    labels: [
      { value: 'fit', score: 1, description: '技能在 skills.used 中，且本次会话确实需要它描述的能力。' },
      { value: 'idle', score: 1, description: '技能未被使用，且会话不需要它描述的能力。' },
      { value: 'extra', score: 0, description: '技能被使用了，但会话不需要它描述的能力。' },
      { value: 'missed', score: 0, description: '会话需要它描述的能力，但技能没被使用，其他方式也没完成。' },
    ],
  },
  {
    name: 'teamai-adoption',
    purpose: '采纳题：针对每个被召回的团队文档，判断 AI 的最终产出是否真正采纳并使用了文档内容（adopted / ignored）。',
    variables: ['doc.id', 'doc.path', 'doc.file'],
    labels: [
      { value: 'adopted', score: 1, description: '会话采纳、遵循或复用了文档的具体指导，即使没有点名它。' },
      { value: 'ignored', score: 0, description: '会话产出不依赖文档内容，最多只是主题相同。' },
    ],
  },
  {
    name: 'teamai-correctness',
    purpose: '正确性题：评测任务的正确性评分器，把任务提示词和验收标准交给评委，判断试跑改动是否满足全部验收标准（correct / incorrect）。',
    variables: ['task.prompt', 'task.successCriteria'],
    labels: [
      { value: 'correct', score: 1, description: '改动满足每一条验收标准。' },
      { value: 'incorrect', score: 0, description: '改动至少遗漏了一条验收标准。' },
    ],
  },
];

function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

function splitLines(text) {
  return stripBom(text).replace(/\r\n?/g, '\n').split('\n');
}

function indentOf(line) {
  const m = line.match(/^[ \t]*/)[0];
  return m.length;
}

function isIgnorable(line) {
  return line.trim() === '' || /^\s*#/.test(line);
}

function stripInlineComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") { i += 1; continue; }
        quote = null;
      } else if (quote === '"' && ch === '\\') i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i).trimEnd();
  }
  return text.trimEnd();
}

function findKeyColon(text) {
  let quote = null;
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") { i += 1; continue; }
        quote = null;
      } else if (quote === '"' && ch === '\\') i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
    else if (ch === ':' && depth === 0 && (i + 1 >= text.length || /\s/.test(text[i + 1]))) return i;
  }
  return -1;
}

function unquoteKey(key) {
  const t = key.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function parseScalar(text) {
  const v = text.trim();
  if (v === '') return null;
  if (v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  if (v.startsWith('"') && v.endsWith('"')) {
    try { return JSON.parse(v); } catch { return v.slice(1, -1); }
  }
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === 'null' || v === '~') return null;
  if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(v)) return Number(v);
  return v;
}

function parseFlow(text) {
  const s = text.trim();
  let pos = 0;
  const ws = () => { while (pos < s.length && /\s/.test(s[pos])) pos += 1; };
  const parseValue = () => {
    ws();
    const ch = s[pos];
    if (ch === '[') {
      pos += 1;
      const arr = [];
      ws();
      if (s[pos] === ']') { pos += 1; return arr; }
      while (pos < s.length) {
        arr.push(parseValue());
        ws();
        if (s[pos] === ',') { pos += 1; continue; }
        if (s[pos] === ']') { pos += 1; break; }
        throw new Error('流式数组格式错误');
      }
      return arr;
    }
    if (ch === '{') {
      pos += 1;
      const obj = {};
      ws();
      if (s[pos] === '}') { pos += 1; return obj; }
      while (pos < s.length) {
        ws();
        let key = '';
        if (s[pos] === '"' || s[pos] === "'") {
          const quote = s[pos];
          pos += 1;
          while (pos < s.length && s[pos] !== quote) {
            if (s[pos] === '\\' && quote === '"') { key += s[pos + 1] ?? ''; pos += 2; continue; }
            key += s[pos];
            pos += 1;
          }
          pos += 1;
        } else {
          const start = pos;
          while (pos < s.length && s[pos] !== ':' && s[pos] !== ',' && s[pos] !== '}') pos += 1;
          key = s.slice(start, pos).trim();
        }
        ws();
        if (s[pos] !== ':') throw new Error('流式对象缺少冒号');
        pos += 1;
        obj[unquoteKey(key)] = parseValue();
        ws();
        if (s[pos] === ',') { pos += 1; continue; }
        if (s[pos] === '}') { pos += 1; break; }
        throw new Error('流式对象格式错误');
      }
      return obj;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let raw = '';
      pos += 1;
      while (pos < s.length && s[pos] !== quote) {
        if (s[pos] === '\\' && quote === '"') { raw += s[pos + 1] ?? ''; pos += 2; continue; }
        if (quote === "'" && s[pos] === "'" && s[pos + 1] === "'") { raw += "'"; pos += 2; continue; }
        raw += s[pos];
        pos += 1;
      }
      pos += 1;
      return raw;
    }
    const start = pos;
    while (pos < s.length && !/[,\]}]/.test(s[pos])) pos += 1;
    return parseScalar(s.slice(start, pos));
  };
  return parseValue();
}

export function parseYaml(text) {
  const lines = splitLines(text);
  let pos = 0;

  const skip = () => {
    while (pos < lines.length && isIgnorable(lines[pos])) pos += 1;
  };

  const readBlockScalar = (parentIndent, style) => {
    const collected = [];
    let blockIndent = null;
    while (pos < lines.length) {
      const line = lines[pos];
      if (line.trim() === '') { collected.push(''); pos += 1; continue; }
      const ind = indentOf(line);
      if (ind <= parentIndent) break;
      if (blockIndent === null) blockIndent = ind;
      collected.push(line.slice(Math.min(blockIndent, line.length)));
      pos += 1;
    }
    while (collected.length && collected[collected.length - 1] === '') collected.pop();
    if (style.startsWith('>')) {
      let out = '';
      for (const cur of collected) {
        if (cur === '') { out += '\n'; continue; }
        out += out === '' || out.endsWith('\n') ? cur : ` ${cur}`;
      }
      return out;
    }
    return collected.join('\n');
  };

  const parseValueAfterKey = (restRaw, indent) => {
    const rest = restRaw.trim();
    if (rest === '') {
      skip();
      if (pos >= lines.length) return null;
      const ind = indentOf(lines[pos]);
      if (ind > indent) return parseNode(ind);
      if (ind === indent && /^-\s|^-$/.test(lines[pos].trim())) return parseSeq(ind);
      return null;
    }
    if (/^[|>][+-]?$/.test(rest)) return readBlockScalar(indent, rest);
    if (rest.startsWith('[') || rest.startsWith('{')) return parseFlow(stripInlineComment(rest));
    return parseScalar(stripInlineComment(rest));
  };

  const parseMap = (indent) => {
    const obj = {};
    skip();
    while (pos < lines.length) {
      const line = lines[pos];
      if (isIgnorable(line)) { skip(); continue; }
      const ind = indentOf(line);
      if (ind < indent) break;
      if (ind > indent) throw new Error(`YAML 缩进异常：${line.trim().slice(0, 40)}`);
      const content = line.slice(ind);
      if (/^-\s|^-$/.test(content)) break;
      const ci = findKeyColon(content);
      if (ci < 0) throw new Error(`YAML 缺少冒号：${content.slice(0, 40)}`);
      const key = unquoteKey(content.slice(0, ci));
      const restRaw = content.slice(ci + 1);
      pos += 1;
      obj[key] = parseValueAfterKey(restRaw, indent);
      skip();
    }
    return obj;
  };

  const parseSeq = (indent) => {
    const arr = [];
    skip();
    while (pos < lines.length) {
      const line = lines[pos];
      if (isIgnorable(line)) { skip(); continue; }
      const ind = indentOf(line);
      if (ind !== indent) break;
      const content = line.slice(ind);
      if (!/^-\s|^-$/.test(content)) break;
      const after = content.replace(/^-\s?/, '');
      if (after === '') {
        pos += 1;
        skip();
        if (pos < lines.length && indentOf(lines[pos]) > indent) arr.push(parseNode(indentOf(lines[pos])));
        else arr.push(null);
        continue;
      }
      const isFlow = after.startsWith('[') || after.startsWith('{') || /^[|>][+-]?$/.test(after);
      const ci = findKeyColon(after);
      const mapIndent = indent + (content.length - after.length);
      if (ci > 0 && !isFlow && !after.startsWith('"') && !after.startsWith("'")) {
        pos += 1;
        const item = {};
        const key = unquoteKey(after.slice(0, ci));
        item[key] = parseValueAfterKey(after.slice(ci + 1), mapIndent);
        skip();
        if (pos < lines.length && indentOf(lines[pos]) === mapIndent && !/^-\s|^-$/.test(lines[pos].trim())) {
          Object.assign(item, parseMap(mapIndent));
        }
        arr.push(item);
        skip();
        continue;
      }
      pos += 1;
      if (/^[|>][+-]?$/.test(after)) arr.push(readBlockScalar(indent, after));
      else if (isFlow) arr.push(parseFlow(stripInlineComment(after)));
      else arr.push(parseScalar(stripInlineComment(after)));
      skip();
    }
    return arr;
  };

  const parseNode = (indent) => {
    skip();
    if (pos >= lines.length) return null;
    return /^-\s|^-$/.test(lines[pos].trim()) ? parseSeq(indent) : parseMap(indent);
  };

  skip();
  if (pos >= lines.length) return null;
  return parseNode(indentOf(lines[pos]));
}

function splitFrontmatter(text) {
  const clean = stripBom(text).replace(/\r\n?/g, '\n');
  const m = clean.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/);
  if (!m) return null;
  return { yaml: m[1], body: m[2].replace(/^\n+/, '') };
}

function safeRead(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function walkFiles(dir, depth = 0, out = []) {
  if (depth > 4) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, depth + 1, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function scorerIdentity(scorersDir, file) {
  const rel = path.relative(scorersDir, file).split(path.sep).join('/');
  const parts = rel.split('/');
  const base = parts[parts.length - 1];
  const lower = base.toLowerCase();
  if (lower === 'readme.md' || !lower.endsWith('.md')) return null;
  let name;
  let namespace = null;
  if (lower === 'scorer.md') {
    if (parts.length === 1) return null;
    name = parts[parts.length - 2];
    if (parts.length === 3) namespace = parts[0];
    else if (parts.length > 3) return null;
  } else {
    name = lower.slice(0, -3);
    if (parts.length === 1) namespace = null;
    else if (parts.length === 2) namespace = parts[0];
    else return null;
  }
  if (!TOKEN_RE.test(name) || (namespace && !TOKEN_RE.test(namespace))) return null;
  return { name, namespace, rel };
}

function numberOrNull(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function normalizeLabels(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.filter((l) => l && typeof l === 'object').map((l) => ({
    value: String(l.value ?? ''),
    score: numberOrNull(l.score) ?? 0,
    description: String(l.description ?? ''),
  }));
}

function normalizeScorer(identity, file, raw) {
  const issues = [];
  const parsed = splitFrontmatter(raw);
  if (!parsed) {
    return {
      key: identity.namespace ? `${identity.namespace}:${identity.name}` : identity.name,
      name: identity.name,
      namespace: identity.namespace,
      displayName: identity.namespace ? `${identity.namespace}:${identity.name}` : identity.name,
      file: identity.rel,
      source: 'team',
      error: '缺少 YAML frontmatter（文件需以 --- 开头）',
      diagnostic: '缺少 YAML frontmatter（文件需以 --- 开头）',
      labels: [],
      prompt: '',
      variables: [],
      overridesBuiltin: false,
    };
  }
  let data = {};
  let parseError = null;
  try {
    data = parseYaml(parsed.yaml) ?? {};
  } catch (e) {
    parseError = e.message || String(e);
  }
  const labels = normalizeLabels(data.labels);
  if (parseError) issues.push(`YAML 解析失败：${parseError}`);
  if (labels.length < 2) issues.push('缺少 labels（至少 2 个标签）');
  else {
    if (new Set(labels.map((l) => l.value)).size !== labels.length) issues.push('labels 的 value 有重复');
    if (labels.some((l) => l.value === '')) issues.push('labels 的 value 不能为空');
    const scores = labels.map((l) => l.score);
    const passingScore = numberOrNull(data.passingScore);
    if (passingScore !== null && !scores.some((s) => s >= passingScore) && !scores.some((s) => s < passingScore)) {
      issues.push('labels 缺少通过/不通过分界');
    }
  }
  const variables = [...new Set([...parsed.body.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]))];
  return {
    key: identity.namespace ? `${identity.namespace}:${identity.name}` : identity.name,
    name: identity.name,
    namespace: identity.namespace,
    displayName: identity.namespace ? `${identity.namespace}:${identity.name}` : identity.name,
    file: identity.rel,
    source: 'team',
    description: labels.map((l) => l.description).filter(Boolean).join('；'),
    labels,
    passingScore: numberOrNull(data.passingScore),
    samplingRate: numberOrNull(data.samplingRate),
    model: typeof data.model === 'string' ? data.model : null,
    tool: typeof data.tool === 'string' ? data.tool : null,
    isolation: typeof data.isolation === 'string' ? data.isolation : null,
    sessions: data.sessions === true,
    stages: Array.isArray(data.stages) ? data.stages.map(String) : [],
    check: data.check && typeof data.check === 'object' ? data.check : null,
    prompt: parsed.body.trim(),
    variables,
    overridesBuiltin: !identity.namespace && BUILTIN_SCORERS.some((b) => b.name === identity.name),
    error: issues.length ? issues.join('；') : null,
    diagnostic: issues.length ? issues.join('；') : null,
  };
}

function builtinScorers(teamScorers) {
  return BUILTIN_SCORERS.map((b) => {
    const override = teamScorers.find((s) => s.source === 'team' && !s.namespace && s.name === b.name && !s.error);
    return {
      key: `builtin:${b.name}`,
      name: b.name,
      namespace: null,
      displayName: b.name,
      file: '内置默认（teamai CLI 自带模板）',
      source: 'builtin',
      description: b.purpose,
      labels: b.labels,
      passingScore: 1,
      samplingRate: null,
      model: null,
      tool: null,
      isolation: null,
      sessions: b.name !== 'teamai-correctness',
      stages: [],
      check: null,
      prompt: '',
      variables: b.variables,
      overridesBuiltin: false,
      overriddenBy: override ? override.displayName : null,
      error: null,
      diagnostic: null,
    };
  });
}

export function readScorers({ dataHome, teamRepo } = {}) {
  const scorersDir = teamRepo ? path.join(teamRepo, 'scorers') : null;
  const team = [];
  if (scorersDir && fs.existsSync(scorersDir)) {
    for (const file of walkFiles(scorersDir)) {
      const identity = scorerIdentity(scorersDir, file);
      if (!identity) continue;
      const raw = safeRead(file);
      if (raw === null) continue;
      try {
        team.push(normalizeScorer(identity, file, raw));
      } catch (e) {
        team.push({
          key: identity.namespace ? `${identity.namespace}:${identity.name}` : identity.name,
          name: identity.name,
          namespace: identity.namespace,
          displayName: identity.namespace ? `${identity.namespace}:${identity.name}` : identity.name,
          file: identity.rel,
          source: 'team',
          error: e.message || String(e),
          diagnostic: e.message || String(e),
          labels: [],
          prompt: '',
          variables: [],
          overridesBuiltin: false,
        });
      }
    }
  }
  team.sort((a, b) => a.displayName.localeCompare(b.displayName));
  const builtin = builtinScorers(team);
  return {
    scorers: [...team, ...builtin],
    teamScorers: team,
    builtinScorers: builtin,
    labels: readLabelsSummary(dataHome),
    source: { teamRepo: scorerRepo(scorersDir), teamScorersDir: scorersDir },
    paths: { scorersDir, scoresDir: dataHome ? path.join(dataHome, 'scores') : null },
  };
}

function scorerRepo(scorersDir) {
  return scorersDir ? path.dirname(scorersDir) : null;
}

function readLabelsSummary(dataHome) {
  const empty = { total: 0, byScorer: [], recent: [], file: null, diagnostic: null };
  if (!dataHome) return empty;
  const file = path.join(dataHome, 'scores', 'labels.jsonl');
  empty.file = file;
  let text;
  try {
    const stat = fs.statSync(file);
    const size = stat.size;
    const maxBytes = 8 * 1024 * 1024;
    if (size > maxBytes) {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(maxBytes);
        fs.readSync(fd, buf, 0, maxBytes, size - maxBytes);
        text = buf.toString('utf8');
        const nl = text.indexOf('\n');
        if (nl >= 0) text = text.slice(nl + 1);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      text = fs.readFileSync(file, 'utf8');
    }
  } catch (e) {
    if (e.code === 'ENOENT') return empty;
    return { ...empty, diagnostic: `无法读取评分标签：${e.code || e.message}` };
  }
  const byScorer = new Map();
  const recent = [];
  let total = 0;
  let dropped = 0;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      dropped += 1;
      continue;
    }
    if (!rec || typeof rec !== 'object' || typeof rec.scorer !== 'string') { dropped += 1; continue; }
    total += 1;
    const entry = {
      scorer: rec.scorer,
      label: String(rec.label ?? ''),
      score: numberOrNull(rec.score) ?? 0,
      passed: rec.passed === true,
      judgeKind: rec.judge?.kind ? String(rec.judge.kind) : 'unknown',
      source: rec.source === 'session' ? 'session' : 'workflow',
      scoredAt: typeof rec.scoredAt === 'string' ? rec.scoredAt : null,
    };
    if (!byScorer.has(entry.scorer)) byScorer.set(entry.scorer, { scorer: entry.scorer, count: 0, labels: new Map(), passed: 0, lastScoredAt: null });
    const bucket = byScorer.get(entry.scorer);
    bucket.count += 1;
    bucket.labels.set(entry.label, (bucket.labels.get(entry.label) || 0) + 1);
    if (entry.passed) bucket.passed += 1;
    if (!bucket.lastScoredAt || (entry.scoredAt && entry.scoredAt > bucket.lastScoredAt)) bucket.lastScoredAt = entry.scoredAt;
    recent.push(entry);
  }
  recent.sort((a, b) => String(b.scoredAt ?? '').localeCompare(String(a.scoredAt ?? '')));
  return {
    total,
    byScorer: [...byScorer.values()].map((b) => ({
      scorer: b.scorer,
      count: b.count,
      passed: b.passed,
      passRate: b.count ? b.passed / b.count : null,
      labels: [...b.labels.entries()].map(([value, count]) => ({ value, count })),
      lastScoredAt: b.lastScoredAt,
    })).sort((a, b) => String(b.lastScoredAt ?? '').localeCompare(String(a.lastScoredAt ?? ''))),
    recent: recent.slice(0, 12),
    dropped,
    file,
    diagnostic: dropped > 0 ? `有 ${dropped} 行不是合法的标签记录，已跳过` : null,
  };
}

function readSuite(suiteFile, relDir) {
  const raw = safeRead(suiteFile);
  if (raw === null) return null;
  let data;
  try {
    data = parseYaml(raw) ?? {};
  } catch (e) {
    return { name: relDir, file: relDir, error: e.message || String(e), tasks: [] };
  }
  return {
    name: typeof data.name === 'string' && data.name ? data.name : relDir,
    description: typeof data.description === 'string' ? data.description : '',
    repo: typeof data.repo === 'string' ? data.repo : null,
    schemaVersion: data.schemaVersion ? String(data.schemaVersion) : null,
    defaults: data.defaults && typeof data.defaults === 'object' ? data.defaults : null,
    arms: Array.isArray(data.arms) ? data.arms : [],
    matrix: data.matrix && typeof data.matrix === 'object' ? data.matrix : null,
    repetitions: numberOrNull(data.repetitions) ?? 3,
    parallel: numberOrNull(data.parallel) ?? 1,
    timeout: data.timeout ? String(data.timeout) : null,
    scorers: Array.isArray(data.scorers) ? data.scorers.map(String) : [],
    calibration: data.calibration && typeof data.calibration === 'object' ? data.calibration : null,
    file: relDir,
    tasks: [],
    error: null,
  };
}

function readTask(taskFile, relFile, suiteName) {
  const raw = safeRead(taskFile);
  if (raw === null) return null;
  let data;
  try {
    data = parseYaml(raw) ?? {};
  } catch (e) {
    return { id: path.basename(relFile).replace(/\.ya?ml$/i, ''), file: relFile, suite: suiteName, error: e.message || String(e), title: '', prompt: '', successCriteria: '', check: null };
  }
  return {
    id: typeof data.id === 'string' && data.id ? data.id : path.basename(relFile).replace(/\.ya?ml$/i, ''),
    file: relFile,
    suite: suiteName,
    title: typeof data.title === 'string' ? data.title : '',
    prompt: typeof data.prompt === 'string' ? data.prompt : '',
    startingCommit: typeof data.startingCommit === 'string' ? data.startingCommit : null,
    solutionCommit: typeof data.solutionCommit === 'string' ? data.solutionCommit : null,
    successCriteria: typeof data.successCriteria === 'string' ? data.successCriteria : '',
    check: data.check && typeof data.check === 'object' ? data.check : null,
    covers: Array.isArray(data.covers) ? data.covers.map(String) : [],
    scorers: Array.isArray(data.scorers) ? data.scorers.map(String) : [],
    error: null,
  };
}

function readSuiteTasks(suiteDir, suite) {
  const tasksDir = path.join(suiteDir, 'tasks');
  const tasks = [];
  if (!fs.existsSync(tasksDir)) return tasks;
  for (const file of walkFiles(tasksDir)) {
    if (!/\.ya?ml$/i.test(file)) continue;
    const task = readTask(file, path.relative(suiteDir, file).split(path.sep).join('/'), suite.name);
    if (task) tasks.push(task);
  }
  return tasks.sort((a, b) => a.file.localeCompare(b.file));
}

function readBenchmarkRuns(dataHome) {
  const runs = [];
  const diagnostics = [];
  if (!dataHome) return { runs, diagnostics };
  const runsRoot = path.join(dataHome, 'workflows', 'runs');
  if (!fs.existsSync(runsRoot)) return { runs, diagnostics };
  let entries;
  try {
    entries = fs.readdirSync(runsRoot, { withFileTypes: true });
  } catch (e) {
    return { runs, diagnostics: [`无法读取运行目录：${e.code || e.message}`] };
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(runsRoot, entry.name, 'benchmark.json');
    const raw = safeRead(file);
    if (raw === null) continue;
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      diagnostics.push(`${entry.name}/benchmark.json 不是合法 JSON`);
      continue;
    }
    const trials = Array.isArray(record.trials) ? record.trials : [];
    const armMap = new Map();
    const taskIds = Array.isArray(record.tasks) ? record.tasks.map((t) => String(t?.id ?? '')) : [];
    for (const trial of trials) {
      const arm = String(trial?.arm ?? '');
      if (!armMap.has(arm)) armMap.set(arm, { arm, results: {} });
      const item = armMap.get(arm);
      item.planned = (item.planned ?? 0) + 1;
      const res = String(trial?.result ?? 'unknown');
      item.results[res] = (item.results[res] ?? 0) + 1;
      if (res === 'passed') item.passed = (item.passed ?? 0) + 1;
    }
    const arms = [...armMap.values()].map((a) => ({
      arm: a.arm ?? '',
      planned: a.planned ?? 0,
      passed: a.passed ?? 0,
      results: a.results ?? {},
    })).filter((a) => a.planned > 0);
    runs.push({
      run: entry.name,
      file,
      suite: typeof record.suite?.name === 'string' ? record.suite.name : null,
      outcome: typeof record.outcome === 'string' ? record.outcome : 'unknown',
      startedAt: typeof record.startedAt === 'string' ? record.startedAt : null,
      repetitions: numberOrNull(record.repetitions),
      taskCount: taskIds.length,
      trialCount: trials.length,
      trials,
      arms,
    });
  }
  runs.sort((a, b) => String(b.startedAt ?? '').localeCompare(String(a.startedAt ?? '')));
  return { runs, diagnostics };
}

export function readBenchmarks({ dataHome, teamRepo } = {}) {
  const suites = [];
  if (teamRepo) {
    const benchmarksDir = path.join(teamRepo, 'benchmarks');
    if (fs.existsSync(benchmarksDir)) {
      let entries;
      try {
        entries = fs.readdirSync(benchmarksDir, { withFileTypes: true });
      } catch (e) {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const suiteDir = path.join(benchmarksDir, entry.name);
        let suiteFile = path.join(suiteDir, 'SUITE.yaml');
        if (!fs.existsSync(suiteFile)) suiteFile = path.join(suiteDir, 'suite.yaml');
        if (!fs.existsSync(suiteFile)) continue;
        const suite = readSuite(suiteFile, `benchmarks/${entry.name}`);
        if (!suite) continue;
        suite.file = `benchmarks/${entry.name}/SUITE.yaml`;
        suite.tasks = readSuiteTasks(suiteDir, suite);
        suites.push(suite);
      }
    }
  }
  suites.sort((a, b) => a.name.localeCompare(b.name));
  const { runs, diagnostics } = readBenchmarkRuns(dataHome);
  return {
    suites,
    runs,
    tasks: suites.flatMap((s) => s.tasks ?? []),
    diagnostics,
    counts: {
      suites: suites.length,
      tasks: suites.reduce((n, s) => n + (s.tasks?.length ?? 0), 0),
      runs: runs.length,
    },
    paths: {
      benchmarksDir: teamRepo ? path.join(teamRepo, 'benchmarks') : null,
      runsDir: dataHome ? path.join(dataHome, 'workflows', 'runs') : null,
    },
  };
}

/**
 * 按当前工作区找出评分/评测要读的位置：数据目录（scores/、workflows/runs/）
 * 与团队仓库（scorers/、benchmarks/）。与 teamai 的 scope 规则一致：
 * 用户作用域读 ~/.teamai；工作区读 <workspace>/.teamai；
 * 工程作用域读 ~/.teamai/projects/<分区>/（其 anchor 等于工作区路径）。
 */
export function resolveScoringPaths({ workspace, userHome = os.homedir() } = {}) {
  const home = path.resolve(userHome);
  const ws = workspace ? path.resolve(workspace) : home;
  let dataHome = null;
  let configPath = null;

  if (ws.toLowerCase() === home.toLowerCase()) {
    dataHome = path.join(home, '.teamai');
    configPath = path.join(dataHome, 'config.yaml');
  } else {
    const localConfig = path.join(ws, '.teamai', 'config.yaml');
    if (fs.existsSync(localConfig)) {
      dataHome = path.dirname(localConfig);
      configPath = localConfig;
    } else {
      const projectsDir = path.join(home, '.teamai', 'projects');
      let entries = [];
      try {
        entries = fs.readdirSync(projectsDir, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(projectsDir, entry.name);
        let anchor = '';
        try {
          anchor = fs.readFileSync(path.join(dir, 'anchor'), 'utf8').trim();
        } catch {
          anchor = '';
        }
        if (!anchor || path.resolve(anchor).toLowerCase() !== ws.toLowerCase()) continue;
        const partitionConfig = path.join(dir, 'config.yaml');
        if (!fs.existsSync(partitionConfig)) continue;
        dataHome = dir;
        configPath = partitionConfig;
        break;
      }
    }
    if (!dataHome) {
      dataHome = path.join(home, '.teamai');
      configPath = path.join(dataHome, 'config.yaml');
    }
  }

  let config = null;
  try {
    if (configPath && fs.existsSync(configPath)) config = parseYaml(fs.readFileSync(configPath, 'utf8'));
  } catch {
    config = null;
  }
  const configuredRepo = config && config.repo && typeof config.repo.localPath === 'string' ? config.repo.localPath : '';
  let teamRepo = configuredRepo || path.join(dataHome, 'team-repo');
  if (!fs.existsSync(teamRepo)) teamRepo = null;
  const scope = config && typeof config.scope === 'string'
    ? config.scope
    : (ws.toLowerCase() === home.toLowerCase() ? 'user' : null);
  return { dataHome, teamRepo, scope, config };
}
