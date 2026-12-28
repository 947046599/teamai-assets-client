// 资产客户端 CLI 定位与安全执行。
// 优先使用本克隆仓库的正常构建入口（dist/index.js），全局 teamai 仅作兜底；
// 启动/执行失败一律作为可上报错误返回，绝不静默。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** 解析 CLI：explicit → 本地构建 dist/index.js → PATH 上的 teamai → 缺失。 */
export function resolveCli({ explicitCli, repoRoot }) {
  if (explicitCli) {
    if (!fs.existsSync(explicitCli)) {
      return { kind: 'missing', path: explicitCli, reason: 'explicit' };
    }
    return { kind: 'explicit', path: explicitCli };
  }
  const local = path.join(repoRoot, 'dist', 'index.js');
  if (fs.existsSync(local)) {
    return { kind: 'local-build', path: local };
  }
  const globalPath = findOnPath(process.platform === 'win32'
    ? ['teamai.exe', 'teamai.cmd', 'teamai']
    : ['teamai']);
  if (globalPath) {
    return { kind: 'global', path: globalPath };
  }
  return { kind: 'missing', reason: 'local-build', path: local };
}

function findOnPath(names) {
  const pathEnv = process.env.PATH ?? '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      try {
        const full = path.join(dir, name);
        if (fs.existsSync(full)) return full;
      } catch {
        // 不可读的目录项跳过
      }
    }
  }
  return null;
}

export const CLI_ERROR_CODE = {
  NOT_FOUND: 'CLI_NOT_FOUND',
  BUILD_MISSING: 'CLI_BUILD_MISSING',
  SPAWN_FAILED: 'CLI_SPAWN_FAILED',
  TIMEOUT: 'CLI_TIMEOUT',
};

export function cliErrorOf(resolution) {
  if (resolution.kind === 'missing') {
    return {
      code: resolution.reason === 'explicit' ? CLI_ERROR_CODE.NOT_FOUND : CLI_ERROR_CODE.BUILD_MISSING,
      message: resolution.reason === 'explicit'
        ? `未找到 teamai CLI：${resolution.path}`
        : '本地 CLI 尚未构建，请先在本仓库运行 `npm run build` 生成 dist/index.js',
    };
  }
  return null;
}

/**
 * 执行 CLI 命令。cwd 为目标工作区，env 为服务进程环境（隔离验证时由外部注入）。
 * 不使用 shell，参数直接传 argv，避免注入。
 * onProgress({ elapsedMs, output })：有输出时节流回调，用于写操作状态跟踪。
 * detectInput：写操作启用；一旦输出里出现人工确认提示（如 [y/N]），立即结束进程树并
 * 返回 awaitingInput，避免“提示已出现却仍等满超时”。
 */
export function runCli(resolution, args, { cwd, env, timeoutMs = 30_000, onProgress, detectInput = false }) {
  return new Promise((resolve) => {
    const isJs = /\.(m?js|cjs)$/i.test(resolution.path);
    const isCmdShim = /\.cmd$/i.test(resolution.path);
    let child;
    let timedOut = false;
    let settled = false;
    let awaitingInput = null;
    const startedAt = Date.now();
    let combined = '';
    let lastProgressAt = 0;
    // 计时器必须在 settle 之前初始化：早期拒绝（.cmd 垫片 / spawn 抛错）也会调用 settle。
    let timer = null;
    let hardKillTimer = null;
    let killGuard = null;

    const settle = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      if (killGuard) clearTimeout(killGuard);
      resolve(value);
    };

    /**
     * 结束整棵进程树。Windows 上先对仍存活的父进程执行 taskkill /T /F（异步，
     * 不阻塞事件循环；自身有 5s 时间上限），再 child.kill() 兜底。
     */
    const killTree = () => {
      if (!child) return;
      const pid = child.pid;
      if (process.platform === 'win32' && pid) {
        try {
          const tk = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
          killGuard = setTimeout(() => {
            try { tk.kill(); } catch { /* 已退出 */ }
            killGuard = null;
          }, 5000);
          tk.on('exit', () => { if (killGuard) { clearTimeout(killGuard); killGuard = null; } });
          tk.on('error', () => { if (killGuard) { clearTimeout(killGuard); killGuard = null; } });
        } catch { /* 尽力而为 */ }
      }
      try { child.kill(); } catch { /* 已退出 */ }
    };

    const progress = () => {
      if (!onProgress) return;
      const now = Date.now();
      if (now - lastProgressAt < 300 && combined !== '') return;
      lastProgressAt = now;
      onProgress({ elapsedMs: now - startedAt, output: combined });
    };

    /** 写操作：捕获人工确认提示后立即结束进程树并返回明确错误，不再等待超时。 */
    const maybeAwaitingInput = () => {
      if (!detectInput || settled) return;
      const kind = detectAwaitingInput(combined);
      if (!kind) return;
      awaitingInput = kind;
      timedOut = false;
      killTree();
      settle({ ok: false, timedOut: false, code: null, awaitingInput: kind, stdout, stderr, output: combined });
    };

    try {
      if (isCmdShim) {
        // .cmd 是 cmd.exe 垫片，不经 shell 无法启动；为避免注入拒绝执行。
        settle({ ok: false, timedOut: false, code: null, spawnError: 'cmd-shim-refused', stdout: '', stderr: '', output: '' });
        return;
      }
      const executable = isJs ? process.execPath : resolution.path;
      const execArgs = isJs ? [resolution.path, ...args] : args;
      child = spawn(executable, execArgs, {
        cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
    } catch (err) {
      settle({ ok: false, timedOut: false, code: null, spawnError: err.message, stdout: '', stderr: '', output: '' });
      return;
    }

    let stdout = '';
    let stderr = '';
    timer = setTimeout(() => {
      timedOut = true;
      // 超时：先结束整棵进程树（父进程尚存时才有效），再兜底返回。
      killTree();
      hardKillTimer = setTimeout(() => {
        settle({ ok: false, timedOut: true, code: null, stdout, stderr, output: combined });
      }, 2000);
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString(); combined += d.toString(); maybeAwaitingInput(); progress(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); combined += d.toString(); maybeAwaitingInput(); progress(); });
    child.on('error', (err) => {
      settle({ ok: false, timedOut: false, code: null, spawnError: err.message, stdout, stderr });
    });
    child.on('close', (code) => {
      if (awaitingInput) {
        settle({ ok: false, timedOut: false, code: null, awaitingInput, stdout, stderr, output: combined });
        return;
      }
      if (timedOut) {
        settle({ ok: false, timedOut: true, code: null, stdout, stderr, output: combined });
      } else {
        progress();
        settle({ ok: code === 0, timedOut: false, code, stdout, stderr, output: combined });
      }
    });
  });
}

/**
 * 交互式/被安全策略拦截的检测：CLI 在等待人工确认（如 NVM Firewall 的 [y/N]）。
 * 本客户端绝不代为批准任何信任设置，只如实上报并给出终端处理指引。
 */
export function detectAwaitingInput(text) {
  const s = String(text ?? '');
  if (/NVM Firewall|Do you trust this module/i.test(s)) return 'NVM_TRUST_BLOCKED';
  if (/\[y\/N\]|\[Y\/n\]|do you want to continue|press any key|\(y\/n\)/i.test(s)) return 'CLI_AWAITING_INPUT';
  return null;
}

/** 把 runCli 结果归一化为错误信息（仅安全元数据）。 */
export function cliFailureError(result, { timeoutMs }) {
  if (result.timedOut) {
    return {
      code: CLI_ERROR_CODE.TIMEOUT,
      message: `teamai CLI 执行超时（${Math.round(timeoutMs / 1000)} 秒）`,
      details: { timedOut: true },
    };
  }
  if (result.spawnError) {
    return {
      code: result.spawnError === 'cmd-shim-refused' ? CLI_ERROR_CODE.SPAWN_FAILED : CLI_ERROR_CODE.SPAWN_FAILED,
      message: result.spawnError === 'cmd-shim-refused'
        ? 'teamai CLI 启动失败：检测到 .cmd 垫片，请改用本仓库构建入口（dist/index.js）'
        : `teamai CLI 启动失败：${result.spawnError}`,
      details: {},
    };
  }
  return null;
}

export function cliVersionFrom(result) {
  // `teamai --version` 输出形如 "0.22.0"
  const m = String(result.stdout ?? '').match(/^(\d+\.\d+\.\d+[^\s]*)/m);
  return m ? m[1] : null;
}
