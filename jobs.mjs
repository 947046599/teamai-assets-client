// 后台任务：在固定工作区启动 teamai CLI，持久化状态与日志，页面刷新后仍可查询。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const KEEP_JOBS = 80;
const LOG_TAIL_LIMIT = 3200;
const LOG_FILE_LIMIT = 1024 * 1024;
const ANSI_RE = /\u001b\[[0-9;]*m/g;
const WIN_PATH_RE = /[A-Za-z]:\\(?:[^\s"'<>|]+\\)*[^\s"'<>|]*/g;

function nowIso() {
  return new Date().toISOString();
}

function stripAnsi(text) {
  return String(text ?? '').replace(ANSI_RE, '');
}

/** 用户可见文本去掉绝对路径，避免暴露本机目录；错误原因本身保留。 */
export function redactText(text, limit = 1200) {
  const cleaned = stripAnsi(text)
    .replace(WIN_PATH_RE, '<本地路径>')
    .replace(/\r/g, '')
    .trim();
  if (cleaned.length <= limit) return cleaned;
  return `${cleaned.slice(0, limit - 1)}…`;
}

function lastMeaningfulLine(text) {
  const lines = stripAnsi(text).split(/\r?\n/).map((line) => line.replace(/^[ℹ✔⚠✖-]\s*/, '').trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (/^[{}\[\]"']/.test(line)) continue;
    return line;
  }
  return '';
}

/** 从 CLI 输出里找最后一个完整 JSON 对象（评分/评测命令打印的应答信封）。 */
function lastJsonObject(text) {
  const raw = stripAnsi(text).trim();
  if (!raw) return null;
  try {
    const whole = JSON.parse(raw);
    if (whole && typeof whole === 'object') return whole;
  } catch { /* 输出前面还有提示行，继续按行找 */ }
  const starts = [];
  if (raw.startsWith('{')) starts.push(0);
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '{' && (i === 0 || raw[i - 1] === '\n' || raw[i - 1] === '\r')) starts.push(i);
  }
  for (let i = starts.length - 1; i >= Math.max(0, starts.length - 30); i -= 1) {
    try {
      const obj = JSON.parse(raw.slice(starts[i]));
      if (obj && typeof obj === 'object') return obj;
    } catch { /* 尝试更早的起始行 */ }
  }
  return null;
}

/** 从可能混有前后日志文本的输出里找出最后一个完整的应答信封。 */
function lastEnvelope(text) {
  const raw = stripAnsi(text);
  const starts = [];
  const marker = /\{"(?:data|error)"/g;
  let match;
  while ((match = marker.exec(raw)) !== null) starts.push(match.index);
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    const start = starts[i];
    let depth = 0;
    let inString = false;
    let escaped = false;
    let end = -1;
    for (let j = start; j < raw.length; j += 1) {
      const ch = raw[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { end = j + 1; break; }
      }
    }
    if (end < 0) continue;
    try {
      const obj = JSON.parse(raw.slice(start, end));
      if (obj && typeof obj === 'object') return obj;
    } catch { /* 尝试更早的候选 */ }
  }
  return null;
}

function collectLabels(envelope) {
  const data = envelope && typeof envelope === 'object' ? envelope.data : null;
  if (!data || typeof data !== 'object') return [];
  const list = Array.isArray(data.labels) ? data.labels : data.label ? [data.label] : [];
  return list.filter((item) => item && typeof item === 'object').map((item) => ({
    scorer: String(item.scorer ?? item.name ?? ''),
    label: String(item.label ?? item.value ?? ''),
    score: typeof item.score === 'number' ? item.score : null,
    passed: item.passed === true,
  }));
}

function messageOfEnvelope(envelope) {
  const error = envelope && typeof envelope === 'object' ? envelope.error : null;
  if (!error) return { code: null, message: '' };
  return {
    code: typeof error.code === 'string' ? error.code : null,
    message: typeof error.message === 'string' ? error.message : '',
  };
}

function classify(kind, code, signal, envelope, text) {
  const error = messageOfEnvelope(envelope);
  const labels = collectLabels(envelope);
  const detail = redactText(error.message || lastMeaningfulLine(text) || '', 500);
  const notSampled = error.code === 'not_sampled'
    || /not sampled|no scorer (?:sampled|took|was sampled)|sampling (?:skipped|left out)|未抽中/i.test(error.message ?? '');
  const done = envelope && typeof envelope === 'object' && envelope.data ? envelope.data.done : null;

  if (kind === 'benchmark' && done && typeof done === 'object' && typeof done.run === 'string' && done.outcome === 'succeeded') {
    const table = done.outputs && typeof done.outputs === 'object' ? done.outputs.table : null;
    const results = table && Array.isArray(table.results) ? table.results : [];
    const errorCount = results.reduce((total, arm) => total + (Number(arm && arm.counts ? arm.counts.error : 0) || 0), 0);
    return {
      status: 'succeeded',
      errorCode: null,
      message: errorCount > 0
        ? `评测已完成，结果已写入运行记录；${errorCount} 个任务执行出错，详见运行详情`
        : '评测已完成，结果已写入运行记录',
    };
  }

  if (code === 0 && !error.code && !error.message) {
    if (labels.length > 0) {
      const first = labels[0];
      const score = first.score === null ? '' : `（${first.score}）`;
      return { status: 'succeeded', errorCode: null, message: `评分完成：${first.scorer} → ${first.label}${score}` };
    }
    if (kind === 'score') {
      return { status: 'skipped', errorCode: 'not_sampled', message: '本次未抽中：评分器按采样规则跳过了该对象' };
    }
    if (kind === 'drain') {
      return { status: 'succeeded', errorCode: null, message: '补评处理完成' };
    }
    return { status: 'succeeded', errorCode: null, message: '评测已完成，结果已写入运行记录' };
  }

  if (error.code === 'judge_pending') {
    return { status: 'failed', errorCode: 'judge_pending', message: `评分已写入，但仍在等待人工确认或 CI 结束${detail ? `：${detail}` : ''}` };
  }
  if (notSampled) {
    return { status: 'skipped', errorCode: error.code || 'not_sampled', message: '本次未抽中：评分器按采样规则跳过' };
  }
  const reason = detail || (signal ? `任务被终止（${signal}）` : '任务执行失败，请稍后重试');
  return { status: 'failed', errorCode: error.code || (code === null ? 'JOB_KILLED' : 'JOB_FAILED'), message: `执行失败：${reason}` };
}

function publicJob(job) {
  return {
    id: job.id,
    kind: job.kind,
    title: job.title,
    workspace: job.workspace,
    params: job.params ?? {},
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    exitCode: job.exitCode,
    errorCode: job.errorCode,
    message: job.message,
    runId: job.runId,
    labels: job.labels ?? [],
    logTail: job.logTail,
  };
}

export function createJobStore({ stateDir, getCli }) {
  const jobsFile = path.join(stateDir, 'jobs.json');
  const logsDir = path.join(stateDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  let jobs = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
    jobs = Array.isArray(parsed?.jobs) ? parsed.jobs : [];
  } catch {
    jobs = [];
  }
  let changed = false;
  for (const job of jobs) {
    if (job.status === 'running') {
      job.status = 'failed';
      job.errorCode = 'JOB_INTERRUPTED';
      job.message = '服务已重启，任务中断；请重新发起';
      job.finishedAt = job.finishedAt ?? nowIso();
      changed = true;
    }
  }

  function save() {
    jobs = jobs.slice(0, KEEP_JOBS);
    try {
      const tmp = `${jobsFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ jobs }, null, 2), 'utf8');
      fs.renameSync(tmp, jobsFile);
    } catch { /* 状态文件写入失败不能影响运行中的子进程 */ }
  }

  function pruneLogs() {
    const keep = new Set(jobs.map((job) => job.id));
    try {
      for (const name of fs.readdirSync(logsDir)) {
        const id = name.replace(/\.log$/, '');
        if (!keep.has(id)) fs.rmSync(path.join(logsDir, name), { force: true });
      }
    } catch { /* 清理失败无碍 */ }
  }

  if (changed) save();

  function list(workspace) {
    const target = path.resolve(workspace);
    return jobs
      .filter((job) => path.resolve(job.workspace) === target)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 30)
      .map(publicJob);
  }

  function findRunning(dedupeKey) {
    return jobs.find((job) => job.status === 'running' && job.dedupeKey === dedupeKey) ?? null;
  }

  function recordChunk(job, chunk, isErr) {
    const text = chunk.toString('utf8');
    const logFile = path.join(logsDir, `${job.id}.log`);
    try {
      const stat = fs.statSync(logFile);
      if (stat.size < LOG_FILE_LIMIT) fs.appendFileSync(logFile, text, 'utf8');
    } catch {
      try { fs.writeFileSync(logFile, text, 'utf8'); } catch { /* 日志文件失败可忽略 */ }
    }
    job.tail = (job.tail + text).slice(-16000);
    job.logTail = redactText(job.tail, LOG_TAIL_LIMIT);
    if (isErr) job.stderr = (job.stderr + text).slice(-8000);
  }

  async function start({ kind, title, workspace, args, params = {}, dedupeKey }) {
    const cli = await getCli();
    const cliPath = cli.path;
    const isJs = /\.(?:mjs|cjs|js)$/i.test(cliPath);
    if (/\.cmd$/i.test(cliPath)) {
      const err = new Error('teamai CLI 是 .cmd 包装脚本，无法以后台任务方式启动');
      err.code = 'CLI_CMD_SHIM';
      throw err;
    }
    const resolved = path.resolve(workspace);
    const key = dedupeKey || `${kind}|${resolved}|${JSON.stringify(params)}`;
    const running = findRunning(key);
    if (running) {
      const err = new Error('相同任务正在运行，请等待完成后再提交');
      err.code = 'JOB_IN_PROGRESS';
      err.job = publicJob(running);
      throw err;
    }
    const id = crypto.randomBytes(8).toString('hex');
    const job = {
      id,
      kind,
      title,
      workspace: resolved,
      params,
      dedupeKey: key,
      status: 'running',
      createdAt: nowIso(),
      startedAt: nowIso(),
      finishedAt: null,
      exitCode: null,
      errorCode: null,
      message: '任务运行中…',
      runId: null,
      labels: [],
      logTail: '',
      tail: '',
      stderr: '',
    };
    jobs.unshift(job);
    save();

    try {
      const executable = isJs ? process.execPath : cliPath;
      const argv = isJs ? [cliPath, ...args] : args;
      const child = spawn(executable, argv, {
        cwd: resolved,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
      job.pid = child.pid;
      let finished = false;
      const finish = (code, signal, spawnError) => {
        if (finished) return;
        finished = true;
        job.finishedAt = nowIso();
        if (spawnError) {
          job.status = 'failed';
          job.errorCode = 'CLI_SPAWN_FAILED';
          job.message = `执行失败：${redactText(spawnError.message, 300)}`;
          save();
          return;
        }
        const logFile = path.join(logsDir, `${job.id}.log`);
        let fullLog = '';
        try {
          const buf = fs.readFileSync(logFile);
          fullLog = buf.slice(-Math.min(buf.length, 512 * 1024)).toString('utf8');
        } catch { /* 日志不可读时退回内存尾部 */ }
        const combined = fullLog || `${job.tail}\n${job.stderr}`;
        const envelope = lastEnvelope(combined) || lastJsonObject(job.tail);
        const result = classify(kind, code, signal, envelope, combined);
        job.status = result.status;
        job.errorCode = result.errorCode;
        job.message = result.message;
        job.exitCode = code;
        job.labels = collectLabels(envelope);
        job.runId = (envelope?.data?.done && typeof envelope.data.done.run === 'string' ? envelope.data.done.run : null)
          || (envelope?.data && typeof envelope.data.run === 'string' ? envelope.data.run : null)
          || (combined.match(/\br[0-9a-f]{8,}\b/i)?.[0] ?? null);
        save();
        pruneLogs();
      };
      child.stdout.on('data', (chunk) => recordChunk(job, chunk, false));
      child.stderr.on('data', (chunk) => recordChunk(job, chunk, true));
      child.on('error', (err) => finish(null, null, err));
      child.on('close', (code, signal) => finish(code, signal, null));
    } catch (err) {
      job.status = 'failed';
      job.errorCode = 'CLI_SPAWN_FAILED';
      job.message = `执行失败：${redactText(err.message, 300)}`;
      job.finishedAt = nowIso();
      save();
    }
    return publicJob(job);
  }

  return { list, start, findRunning };
}
