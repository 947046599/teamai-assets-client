import path from 'node:path';

const DEFAULT_WINDOW_WIDTH = 1440;
const DEFAULT_WINDOW_HEIGHT = 900;
const DEFAULT_MIN_WIDTH = 1100;
const DEFAULT_MIN_HEIGHT = 700;

export function parseDesktopArgs(argv, { homedir, env = process.env } = {}) {
  if (!homedir) throw new Error('无法确定当前用户主目录');

  const options = {
    workspace: env.TEAMAI_WORKSPACE || homedir,
    port: 0,
    cli: env.TEAMAI_CLI || null,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--workspace' || arg === '--cli' || arg === '--port') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`桌面客户端参数错误：${arg} 缺少参数值`);
      }
      assignArgument(options, arg.slice(2), value);
      index += 1;
      continue;
    }
    if (arg.startsWith('--workspace=')) assignArgument(options, 'workspace', arg.slice('--workspace='.length));
    else if (arg.startsWith('--cli=')) assignArgument(options, 'cli', arg.slice('--cli='.length));
    else if (arg.startsWith('--port=')) assignArgument(options, 'port', arg.slice('--port='.length));
  }

  options.workspace = path.resolve(options.workspace);
  options.cli = options.cli ? path.resolve(options.cli) : null;
  return options;
}

function assignArgument(options, name, value) {
  if (!value) throw new Error(`桌面客户端参数错误：--${name} 不能为空`);
  if (name === 'port') {
    const port = Number(value);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error('桌面客户端参数错误：--port 必须是 0 到 65535 的整数');
    }
    options.port = port;
    return;
  }
  options[name] = value;
}

export function buildWindowOptions(iconPath) {
  return {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    minWidth: DEFAULT_MIN_WIDTH,
    minHeight: DEFAULT_MIN_HEIGHT,
    show: false,
    useContentSize: true,
    autoHideMenuBar: true,
    backgroundColor: '#0a0e14',
    title: 'TeamAI 资产客户端',
    icon: iconPath,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      spellcheck: false,
    },
  };
}
