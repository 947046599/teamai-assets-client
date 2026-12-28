// 从本地运行记录中读取可作为评分目标的步骤与成功的 pass（对齐 teamai judgeablePasses 规则）。
import fs from 'node:fs';
import path from 'node:path';

const DELIVERY_FAILURE_CODES = new Set(['delivery_failed', 'protected_path']);
const LIMIT_RUNS = 40;

function parseSegment(segment) {
  const match = /^(.*?)((?:\[\d+\])*)$/.exec(segment);
  const id = match ? match[1] : segment;
  const tailIndex = /\[(\d+)\]$/.exec(segment);
  return { id, hasIndex: Boolean(tailIndex) };
}

function workflowRunBy(run, step, prefix) {
  const ref = step?.workflow;
  if (ref === undefined) return undefined;
  if (typeof ref === 'string') return run.workflows?.[ref];
  if (ref && typeof ref === 'object') {
    if ('from' in ref) return run.admitted?.[`${prefix}${ref.from}`]?.definition;
    return ref;
  }
  return undefined;
}

function stepDefinitions(run) {
  const indexes = new Map();
  return (stepPath) => {
    let workflow = run.definition;
    let step;
    let prefix = '';
    for (const segment of String(stepPath).split('.')) {
      if (!workflow) return undefined;
      let index = indexes.get(workflow);
      if (!index) {
        index = new Map((workflow.steps ?? []).map((item) => [item.id, item]));
        indexes.set(workflow, index);
      }
      const { id } = parseSegment(segment);
      step = index.get(id);
      workflow = step ? workflowRunBy(run, step, prefix) : undefined;
      prefix = `${prefix}${segment}.`;
    }
    return step;
  };
}

function isSettled(state) {
  return state && ['succeeded', 'failed', 'cancelled'].includes(state.status);
}

function runPasses(run) {
  const collected = [];
  for (const entry of run.archive ?? []) {
    if (entry && entry.step) collected.push(entry);
  }
  for (const state of run.steps ?? []) {
    const step = state.id;
    for (const pass of state.passes ?? []) {
      collected.push({ ...pass, step, pass: pass.pass ?? 1 });
    }
    if (state.status === 'delivering') {
      collected.push({ ...state, step, pass: state.pass ?? 1, outcome: 'success' });
    } else if (isSettled(state)) {
      collected.push({ ...state, step, pass: state.pass ?? 1 });
    }
  }
  const byKey = new Map();
  for (const pass of collected) {
    const key = `${pass.step}\u0000${pass.pass}`;
    byKey.delete(key);
    byKey.set(key, pass);
  }
  return [...byKey.values()];
}

function agentSucceeded(pass) {
  const outcome = pass.outcome;
  if (outcome === 'success') return true;
  if (outcome === 'failed' && DELIVERY_FAILURE_CODES.has(pass.failure?.code)) return true;
  if (outcome === 'cancelled' && pass.delivery !== undefined) return true;
  return pass.status === 'delivering';
}

function scorableSteps(run) {
  if (!run || !run.definition || !Array.isArray(run.definition.steps)) return [];
  const definitionOf = stepDefinitions(run);
  const passes = runPasses(run);
  const byStep = new Map();
  for (const pass of passes) {
    if (!agentSucceeded(pass)) continue;
    const definition = definitionOf(pass.step);
    if (!definition) continue;
    if (definition.forEach && !parseSegment(String(pass.step).split('.').at(-1)).hasIndex) continue;
    const scorers = definition.scorers?.names ?? [];
    if (!Array.isArray(scorers) || scorers.length === 0) continue;
    let item = byStep.get(pass.step);
    if (!item) {
      item = { path: pass.step, scorers: [...scorers], passes: [] };
      byStep.set(pass.step, item);
    }
    if (!item.passes.includes(pass.pass)) item.passes.push(pass.pass);
  }
  return [...byStep.values()]
    .map((item) => ({ ...item, passes: item.passes.sort((a, b) => a - b), latestPass: Math.max(...item.passes) }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

function summarizeRun(run) {
  const steps = scorableSteps(run);
  return {
    id: String(run.id ?? ''),
    name: String(run.name ?? ''),
    status: typeof run.status === 'string' ? run.status : 'unknown',
    createdAt: typeof run.createdAt === 'string' ? run.createdAt : null,
    updatedAt: typeof run.updatedAt === 'string' ? run.updatedAt : null,
    steps,
  };
}

export function readScorableRuns({ dataHome } = {}) {
  if (!dataHome) return { runs: [], diagnostics: [] };
  const runsRoot = path.join(dataHome, 'workflows', 'runs');
  if (!fs.existsSync(runsRoot)) return { runs: [], diagnostics: [] };
  let entries;
  try {
    entries = fs.readdirSync(runsRoot, { withFileTypes: true });
  } catch (e) {
    return { runs: [], diagnostics: [`无法读取运行目录：${e.code || e.message}`] };
  }
  const runs = [];
  const diagnostics = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const file = path.join(runsRoot, entry.name);
    let run;
    try {
      run = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      diagnostics.push(`${entry.name} 不是合法 JSON`);
      continue;
    }
    if (!run || typeof run !== 'object') continue;
    try {
      const summary = summarizeRun(run);
      if (summary.id) runs.push(summary);
    } catch (e) {
      diagnostics.push(`${entry.name} 解析失败`);
    }
  }
  runs.sort((a, b) => String(b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.updatedAt ?? a.createdAt ?? '')));
  return { runs: runs.slice(0, LIMIT_RUNS), diagnostics };
}
