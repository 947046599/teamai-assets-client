import { app, BrowserWindow, dialog, shell } from 'electron';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWindowOptions, parseDesktopArgs } from './config.mjs';
import {
  isAllowedAppUrl,
  isExternalHttpUrl,
  startDesktopBackend,
} from './runtime.mjs';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let mainWindow = null;
let backend = null;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', focusMainWindow);
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && backend) createMainWindow(backend);
  });
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
  app.on('before-quit', () => {
    if (backend) {
      void backend.close();
      backend = null;
    }
  });
  app.whenReady().then(bootstrap).catch(showStartupError);
}

async function bootstrap() {
  const rawArgs = process.argv.slice(app.isPackaged ? 1 : 2);
  const options = parseDesktopArgs(rawArgs, {
    homedir: os.homedir(),
    env: process.env,
  });
  backend = await startDesktopBackend(options);
  createMainWindow(backend);
}

function createMainWindow(appBackend) {
  const iconPath = path.join(appRoot, 'desktop', 'assets', 'icon.png');
  mainWindow = new BrowserWindow(buildWindowOptions(iconPath));
  mainWindow.setMenuBarVisibility(false);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalHttpUrl(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isAllowedAppUrl(url, appBackend.url)) return;
    event.preventDefault();
    if (isExternalHttpUrl(url)) void shell.openExternal(url);
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  void mainWindow.loadURL(appBackend.url).catch(showStartupError);
}

function focusMainWindow() {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function showStartupError(error) {
  const message = error instanceof Error ? error.message : '未知错误';
  dialog.showErrorBox('TeamAI 资产客户端启动失败', `无法启动桌面客户端：${message}`);
  app.quit();
}
