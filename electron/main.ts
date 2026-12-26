import { enableCompileCache } from 'node:module';
try {
  enableCompileCache?.();
} catch {
  // Optional on older or locked-down runtimes.
}
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
}

import { app, BrowserWindow, nativeImage, nativeTheme } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import {
  createHostKernel,
  DESK_APP_SCHEME,
  registerKernelProtocolSchemes,
  type HostKernelInstance,
} from './kernel';
import { bootstrapJagyaHome } from './plugins/shared/jagyaMigration';
import { refreshShellEnvironmentCacheAsync } from './plugins/shared/shellPath';
import { AGENT_HOST_PLUGINS } from './plugins/agent-group';
import { SHELL_HOST_PLUGINS } from './plugins/shell-group';
import { VISUAL_HOST_PLUGINS } from './plugins/visual-group';

const APP_DISPLAY_NAME = '제제이야';
const ICON_PNG_PATH = path.join(__dirname, '../assets/icon.png');
const DIST_DIR = path.join(__dirname, '../dist');

// Preserve existing workspace userData & webview partition regardless of macOS .app bundle name,
// while honoring an explicit `--user-data-dir` CLI override for profile isolation / E2E runs.
app.setName(APP_DISPLAY_NAME);
const legacyAppDataDir = path.join(app.getPath('appData'), 'agy-desk');
const jagyaPaths = bootstrapJagyaHome({ legacyAppDataDir });
if (app.commandLine.hasSwitch('user-data-dir')) {
  const customUserData = app.commandLine.getSwitchValue('user-data-dir');
  if (customUserData) {
    app.setPath('userData', path.resolve(customUserData));
  }
} else {
  app.setPath('userData', jagyaPaths.electronUserDataDir);
}

// Must be registered BEFORE app.whenReady() for privileged `desk-app://` and `desk-plugin://` ESM
registerKernelProtocolSchemes();
// Let Chromium fall back to software rendering before lifting its crash limit.
app.on('child-process-gone', function gpuFallback(_event, details) {
  if (details.type !== 'GPU') return;
  void app.getGPUInfo('basic').catch(() => {
    app.off('child-process-gone', gpuFallback);
    app.commandLine.appendSwitch('disable-gpu-process-crash-limit');
  });
});

let mainWindow: BrowserWindow | null = null;
let kernel: HostKernelInstance | null = null;
let isQuitting = false;

function createWindow() {
  if (isQuitting) return;
  const isDark = nativeTheme.shouldUseDarkColors;

  mainWindow = new BrowserWindow({
    title: APP_DISPLAY_NAME,
    width: 1420,
    height: 900,
    minWidth: 820,
    minHeight: 540,
    icon: fs.existsSync(ICON_PNG_PATH) ? ICON_PNG_PATH : undefined,
    backgroundColor: isDark ? '#111317' : '#ffffff',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? { x: 16, y: 15 } : undefined,
    acceptFirstMouse: true,
    webPreferences: {
      backgroundThrottling: true,
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
    },
  });

  kernel?.attachWindow(mainWindow);

  mainWindow.webContents.on('console-message', (details) => {
    if (details.level === 'warning' || details.level === 'error') {
      console.error(`[renderer:${details.level}] ${details.message} (${details.sourceId}:${details.lineNumber})`);
    }
  });

  mainWindow.webContents.on('did-fail-load', (_ev, code, desc, url) => {
    console.error(`[renderer:fail-load] ${code} ${desc} ${url}`);
  });

  // Prevent accidental file drops on non-droppable surfaces from navigating the app window away
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  mainWindow.webContents.on('will-navigate', (ev, navUrl) => {
    const allowedPrefix = devUrl || `${DESK_APP_SCHEME}://`;
    if (!navUrl.startsWith(allowedPrefix)) {
      ev.preventDefault();
    }
  });

  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    // Load production bundle via privileged `desk-app://app/` origin (avoids `file://` opaque origin CORS)
    void mainWindow.loadURL(`${DESK_APP_SCHEME}://app/index.html`);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const SHUTDOWN_STALL_THRESHOLD_MS = 10_000;
let disposing = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => app.quit());
}
app.on('before-quit', event => {
  isQuitting = true;
  if (!kernel) return;
  event.preventDefault();
  if (disposing) return;
  disposing = true;
  const deadline = setTimeout(() => app.exit(0), SHUTDOWN_STALL_THRESHOLD_MS);
  kernel.plugins.markQuitting();
  for (const window of BrowserWindow.getAllWindows()) {
    try {
      if (!window.isDestroyed()) window.destroy();
    } catch (error) {
      console.error('Failed to destroy window during shutdown', error);
    }
  }
  void kernel.dispose().catch(error => console.error('Kernel shutdown failed', error)).finally(() => {
    clearTimeout(deadline);
    kernel = null;
    app.quit();
  });
});

app.whenReady().then(async () => {
  void refreshShellEnvironmentCacheAsync().catch(() => {});
  if (process.platform === 'darwin' && fs.existsSync(ICON_PNG_PATH)) {
    const dockImg = nativeImage.createFromPath(ICON_PNG_PATH);
    if (!dockImg.isEmpty()) {
      app.dock?.setIcon(dockImg);
    }
  }

  kernel = createHostKernel({
    appDisplayName: APP_DISPLAY_NAME,
    appDistDir: DIST_DIR,
    getMainWindow: () => mainWindow,
    createOrShowWindow: () => {
      if (!mainWindow) createWindow();
      else {
        mainWindow.show();
        mainWindow.focus();
      }
    },
    requestQuit: () => app.quit(),
  });

  await kernel.boot([...AGENT_HOST_PLUGINS, ...SHELL_HOST_PLUGINS, ...VISUAL_HOST_PLUGINS]);
  createWindow();

  app.on('activate', () => {
    if (isQuitting) return;
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    } else {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (!isQuitting && process.platform !== 'darwin') {
    app.quit();
  }
});
