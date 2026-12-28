// 发现本机可切换的工作区，规则对齐官方 dashboard 的 dashboardWorkspaces：
// 用户作用域、~/.teamai/projects 分区、会话事件中的 projectAnchor 与 cwd（经 git 解析到仓库主检出）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export function normalizeWorkspacePath(p) {
  const resolved = path.resolve(String(p ?? ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pathExists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function realpathOr(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

function readTrimmed(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  }
}

function unquoteYaml(value) {
  const text = value.trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  return text;
}

function readConfigSummary(file) {
  let content;
  try {
    content = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
  const summary = { scope: '', projectRoot: '', businessRepoRoot: '' };
  if (content.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object') {
        summary.scope = typeof parsed.scope === 'string' ? parsed.scope : '';
        summary.projectRoot = typeof parsed.projectRoot === 'string' ? parsed.projectRoot : '';
        summary.businessRepoRoot = typeof parsed.repo?.businessRepoRoot === 'string' ? parsed.repo.businessRepoRoot : '';
        return summary;
      }
    } catch {
      // 损坏的 JSON 配置按无配置处理
      return null;
    }
  }
  let block = '';
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = line.match(/^(\s*)([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) continue;
    const [, indentText, key, raw] = match;
    const value = unquoteYaml(raw);
    if (indentText.length === 0) {
      block = value === '' ? key : '';
      if (key === 'scope') summary.scope = value;
      if (key === 'projectRoot') summary.projectRoot = value;
    } else if (block === 'repo' && key === 'businessRepoRoot') {
      summary.businessRepoRoot = value;
    }
  }
  return summary;
}

function readProjectConfig(dataHomeDir) {
  const config = readConfigSummary(path.join(dataHomeDir, 'config.yaml'));
  if (!config) return null;
  if (config.scope !== 'project' && config.scope !== 'workspace') return null;
  return config;
}

function execGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

function hasGitEntryAncestor(dir) {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (pathExists(path.join(at, '.git'))) return true;
    if (path.dirname(at) === at) return false;
  }
}

function parseWorktreeList(output) {
  const entries = [];
  let entry = null;
  for (const field of output.split('\0')) {
    if (field.startsWith('worktree ')) {
      entry = { path: field.slice('worktree '.length), bare: false, prunable: false };
      entries.push(entry);
    } else if (!entry) {
      continue;
    } else if (field === 'bare') {
      entry.bare = true;
    } else if (field === 'prunable' || field.startsWith('prunable ')) {
      entry.prunable = true;
    }
  }
  return entries;
}

function worktreeEntries(cwd) {
  let output = execGit(['worktree', 'list', '--porcelain', '-z'], cwd);
  if (output === null) {
    output = execGit(['worktree', 'list', '--porcelain'], cwd);
    if (output === null) return [];
    output = output.split(/\r?\n/).join('\0');
  }
  return parseWorktreeList(output)
    .filter((entry) => entry.path)
    .map((entry) => ({ ...entry, path: realpathOr(entry.path) }));
}

const anchorsByDir = new Map();

function nearestGitEntryIsRoot(dir, workspaceRoot) {
  const rootKey = normalizeWorkspacePath(workspaceRoot);
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    if (pathExists(path.join(at, '.git'))) return normalizeWorkspacePath(at) === rootKey;
    if (normalizeWorkspacePath(at) === rootKey) return false;
    if (path.dirname(at) === at) return false;
  }
}

function resolveAnchors(cwd) {
  const dir = path.resolve(cwd || process.cwd());
  if (anchorsByDir.has(dir)) return anchorsByDir.get(dir);
  for (const known of anchorsByDir.values()) {
    if (!known) continue;
    const dirKey = normalizeWorkspacePath(dir);
    const rootKey = normalizeWorkspacePath(known.workspaceRoot);
    if ((dirKey === rootKey || dirKey.startsWith(rootKey + path.sep)) && nearestGitEntryIsRoot(dir, known.workspaceRoot)) {
      anchorsByDir.set(dir, known);
      return known;
    }
  }
  if (!hasGitEntryAncestor(dir)) {
    anchorsByDir.set(dir, null);
    return null;
  }
  let result = null;
  const raw = execGit(['rev-parse', '--show-toplevel', '--git-common-dir', '--git-dir'], dir);
  const lines = raw ? raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
  if (lines.length === 3) {
    const workspaceRoot = realpathOr(lines[0]);
    const base = realpathOr(dir);
    const commonDir = realpathOr(path.resolve(base, lines[1]));
    const gitDir = realpathOr(path.resolve(base, lines[2]));
    let repoAnchor = null;
    let mainCheckout = null;
    if (gitDir === commonDir) {
      // 主检出：worktree list 第一条就是当前工作区根，省掉一次 git 子进程
      repoAnchor = workspaceRoot;
      mainCheckout = workspaceRoot;
    } else {
      const first = worktreeEntries(dir)[0];
      if (first) {
        repoAnchor = first.path;
        mainCheckout = first.bare ? null : repoAnchor;
        if (!first.bare && repoAnchor === commonDir) {
          const worktreeRaw = execGit(['--git-dir', commonDir, 'config', '--get', 'core.worktree'], workspaceRoot) ?? '';
          mainCheckout = worktreeRaw.trim() ? realpathOr(path.resolve(commonDir, worktreeRaw.trim())) : null;
        }
      }
    }
    if (workspaceRoot && repoAnchor) {
      result = { workspaceRoot, repoAnchor, mainCheckout };
    }
  }
  anchorsByDir.set(dir, result);
  return result;
}

function listWorktreeCheckouts(cwd) {
  const entries = worktreeEntries(cwd);
  if (entries.length === 0) return [];
  const commonRaw = execGit(['rev-parse', '--git-common-dir'], cwd);
  const commonDir = commonRaw ? realpathOr(path.resolve(realpathOr(cwd), commonRaw.trim())) : null;
  return [...new Set(entries
    .filter((entry) => !entry.bare && !entry.prunable && entry.path !== commonDir)
    .map((entry) => entry.path))];
}

function checkoutForRepoAnchor(anchor, recordedRoot) {
  if (!pathExists(anchor)) return null;
  const candidates = [anchor];
  if (pathExists(path.join(anchor, '.git'))) {
    const worktreeRaw = execGit(['config', '--get', 'core.worktree'], anchor) ?? '';
    if (worktreeRaw.trim()) candidates.push(path.resolve(anchor, worktreeRaw.trim()));
    if (recordedRoot) candidates.push(recordedRoot);
    for (const checkout of listWorktreeCheckouts(anchor)) candidates.push(checkout);
  } else if (recordedRoot) {
    candidates.push(recordedRoot);
  }
  for (const candidate of candidates) {
    if (!candidate || !pathExists(path.join(candidate, '.git'))) continue;
    const anchors = resolveAnchors(candidate);
    if (anchors && normalizeWorkspacePath(anchors.repoAnchor) === normalizeWorkspacePath(anchor)) {
      return anchors.mainCheckout ?? anchors.workspaceRoot;
    }
  }
  return null;
}

function readEvents(dataHome) {
  const file = path.join(dataHome, 'dashboard', 'events.jsonl');
  let content;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const events = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line);
      if (event && typeof event === 'object') {
        events.push({
          projectAnchor: typeof event.projectAnchor === 'string' ? event.projectAnchor : '',
          cwd: typeof event.cwd === 'string' ? event.cwd : '',
        });
      }
    } catch {
      // 跳过损坏的行，与官方 readEvents 的容错一致
    }
  }
  return events;
}

export function discoverWorkspaces({ currentWorkspace = '', userHome = os.homedir(), dataHome = path.join(userHome, '.teamai') } = {}) {
  const items = [];
  const seenAnchors = new Set();
  const seenRoots = new Set();

  function push(root, anchor, source) {
    const resolved = path.resolve(root);
    const key = normalizeWorkspacePath(resolved);
    if (seenRoots.has(key)) return;
    seenRoots.add(key);
    items.push({
      id: createHash('sha256').update(key).digest('hex').slice(0, 24),
      label: path.basename(resolved) || resolved,
      path: resolved,
      scope: 'workspace',
      source,
      repoAnchor: anchor || resolved,
    });
  }

  function add(anchor, projectDataHome, recordedRoot) {
    if (!anchor || seenAnchors.has(anchor) || !path.isAbsolute(anchor)) return;
    const config = readProjectConfig(projectDataHome);
    if (!config) return;
    const recorded = recordedRoot || config.businessRepoRoot || config.projectRoot || '';
    let root = checkoutForRepoAnchor(anchor, recorded);
    if (!root && config.projectRoot && normalizeWorkspacePath(path.resolve(config.projectRoot)) === normalizeWorkspacePath(anchor)) {
      root = anchor;
    }
    if (!root || !isDirectory(root)) return;
    seenAnchors.add(anchor);
    push(root, anchor, 'project');
  }

  items.push({
    id: 'user',
    label: '用户作用域',
    path: path.resolve(userHome),
    scope: 'user',
    source: 'user',
    repoAnchor: '',
  });
  seenRoots.add(normalizeWorkspacePath(path.resolve(userHome)));

  const projectsDir = path.join(dataHome, 'projects');
  let partitions = [];
  try {
    partitions = fs.readdirSync(projectsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    partitions = [];
  }
  for (const entry of partitions) {
    const projectDataHome = path.join(projectsDir, entry.name);
    const anchor = readTrimmed(path.join(projectDataHome, 'anchor'));
    if (path.isAbsolute(anchor)) add(anchor, projectDataHome);
  }

  const events = readEvents(dataHome);

  for (const anchor of new Set(events.map((event) => event.projectAnchor).filter(Boolean))) {
    add(anchor, path.join(anchor, '.teamai'));
  }

  const unnamed = events.filter((event) => !event.projectAnchor || !seenAnchors.has(event.projectAnchor));
  const cwds = new Set([process.cwd(), ...unnamed.map((event) => event.cwd).filter(Boolean)]);
  for (const cwd of cwds) {
    const anchors = resolveAnchors(cwd);
    if (anchors) {
      add(anchors.repoAnchor, path.join(anchors.workspaceRoot, '.teamai'), anchors.workspaceRoot);
    } else if (cwd) {
      add(cwd, path.join(cwd, '.teamai'));
    }
  }

  const current = currentWorkspace ? path.resolve(currentWorkspace) : '';
  if (current && isDirectory(current) && !seenRoots.has(normalizeWorkspacePath(current))) {
    push(current, current, 'current');
  }

  const currentKey = current ? normalizeWorkspacePath(current) : '';
  const active = currentKey ? items.find((item) => normalizeWorkspacePath(item.path) === currentKey) : null;

  return {
    current: active ? active.path : current,
    items: items.map((item) => ({ ...item, current: active ? item.id === active.id : false })),
  };
}
