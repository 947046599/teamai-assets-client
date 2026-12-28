import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';
import fs from 'node:fs/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageJson = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const outputRoot = path.join(root, 'dist');

const outputPaths = await packager({
  dir: root,
  name: 'TeamAI-Assets-Client',
  executableName: 'TeamAI-Assets-Client',
  appVersion: packageJson.version,
  platform: 'win32',
  arch: 'x64',
  out: outputRoot,
  overwrite: true,
  asar: true,
  prune: true,
  icon: path.join(root, 'desktop', 'assets', 'icon.ico'),
  win32metadata: {
    CompanyName: '947046599',
    FileDescription: 'TeamAI 资产客户端',
    ProductName: 'TeamAI 资产客户端',
    OriginalFilename: 'TeamAI-Assets-Client.exe',
  },
  ignore: [
    /^\/dist($|\/)/,
    /^\/\.git($|\/)/,
    /^\/node_modules($|\/)/,
    /^\/desktop\/.*\.test\.mjs$/,
    /^\/desktop\/(?:package|lint)\.mjs$/,
  ],
});

process.stdout.write(`DESKTOP_BUILD_OK ${outputPaths[0]}\n`);
