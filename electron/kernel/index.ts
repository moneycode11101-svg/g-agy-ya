import { ensureJagyaDirs, getJagyaPaths } from '../plugins/shared/jagyaMigration';
import { app, BrowserWindow, dialog, ipcMain, powerMonitor, shell } from 'electron';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KernelServiceRegistry } from '../../src/kernel/shared/serviceRegistry';
import {
  KERNEL_API_VERSION,
  type BuiltinPluginPackage,
  type Disposer,
  type EventEnvelope,
  type IntrospectionCommand,
  type PersistedLayoutWorkspace,
  type PluginErrorRecord,
  type SlotKind,
} from '../../src/kernel/shared/types';
import { attachTrajectoryObserver } from '../plugins/agent-core/trajectoryObserver';
import { buildHarnessSnapshot, saveHarnessConfig, type HarnessPatch } from '../plugins/agent-pi/harnessConfig';
import { discoverPi } from '../plugins/agent-pi/runtime';
import { KernelConfigStore } from './configStore';
import { KernelEffectScope } from './effectScope';
import { KernelEventBus } from './eventBus';
import { HostPluginManager } from './hostPluginManager';
import { KernelIntrospectionHub } from './introspection';
import { LocalPluginCompiler, registerKernelProtocolSchemes, DESK_APP_SCHEME, DESK_PLUGIN_SCHEME } from './localPluginCompiler';
import { KernelRpcRouter, KERNEL_RPC_INVOKE_CHANNEL, KERNEL_RPC_NOTIFY_CHANNEL } from './rpcRouter';
import { KernelWebviewSecurity } from './webviewSecurity';

export {
  KernelConfigStore,
  KernelEffectScope,
  KernelEventBus,
  KernelIntrospectionHub,
  KernelRpcRouter,
  KernelServiceRegistry,
  KernelWebviewSecurity,
  LocalPluginCompiler,
  HostPluginManager,
  registerKernelProtocolSchemes,
  DESK_APP_SCHEME,
  DESK_PLUGIN_SCHEME,
  KERNEL_RPC_INVOKE_CHANNEL,
  KERNEL_RPC_NOTIFY_CHANNEL,
};

/** Fixed kernel IPC channels shared with preload (zero changes required when plugins are added) */
export const KERNEL_IPC = {
  ENV_SYNC: 'kernel:env:sync',
  RPC_INVOKE: KERNEL_RPC_INVOKE_CHANNEL,
  RPC_NOTIFY: KERNEL_RPC_NOTIFY_CHANNEL,
  BUS_PUBLISH: 'kernel:bus:publish',
  BUS_EVENT: 'kernel:bus:event',
  PLUGINS_BOOTSTRAP: 'kernel:plugins:bootstrap',
  PLUGINS_LIFECYCLE: 'kernel:plugins:lifecycle',
  INTROSPECTION_SNAPSHOT: 'kernel:introspection:snapshot',
  INTROSPECTION_SUBSCRIBE: 'kernel:introspection:subscribe',
  INTROSPECTION_UNSUBSCRIBE: 'kernel:introspection:unsubscribe',
  INTROSPECTION_DELTA: 'kernel:introspection:delta',
  INTROSPECTION_COMMAND: 'kernel:introspection:command',
} as const;

export interface HostKernelInstance {
  readonly bus: KernelEventBus;
  readonly rpc: KernelRpcRouter;
  readonly config: KernelConfigStore;
  readonly services: KernelServiceRegistry;
  readonly webviewSecurity: KernelWebviewSecurity;
  readonly compiler: LocalPluginCompiler;
  readonly plugins: HostPluginManager;
  readonly introspection: KernelIntrospectionHub;
  attachWindow(win: BrowserWindow): Disposer;
  boot(builtins: readonly BuiltinPluginPackage[]): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * Factory creating the complete Zero-Feature Electron Main Kernel.
 * Ready to be invoked from `electron/main.ts` during Wave 3 cutover.
 */
export function createHostKernel(opts: {
  appDisplayName?: string;
  appDistDir?: string;
  getMainWindow: () => BrowserWindow | null;
  createOrShowWindow?: () => void;
  requestQuit?: () => void;
}): HostKernelInstance {
  const bus = new KernelEventBus();
  const rpc = new KernelRpcRouter();
  const config = new KernelConfigStore();
  const services = new KernelServiceRegistry();
  const webviewSecurity = new KernelWebviewSecurity();
  const compiler = new LocalPluginCompiler();

  const plugins = new HostPluginManager({
    bus,
    rpc,
    config,
    webviewSecurity,
    compiler,
    services,
    appDisplayName: opts.appDisplayName,
    getMainWindow: opts.getMainWindow,
    createOrShowWindow: opts.createOrShowWindow,
    requestQuit: opts.requestQuit,
  });

  const introspection = new KernelIntrospectionHub({
    manager: plugins,
    bus,
    config,
    services,
  });

  const disposers: Disposer[] = [];
  let lastSuccessfulWorkspaceJson: string | undefined;

  // 1) Attach fixed IPC bridge channels
  disposers.push(rpc.attachToIpc());

  ipcMain.removeAllListeners(KERNEL_IPC.ENV_SYNC);
  ipcMain.on(KERNEL_IPC.ENV_SYNC, (ev) => {
    const paths = ensureJagyaDirs();
    ev.returnValue = {
      platform: process.platform,
      homeDir: os.homedir(),
      jagyaHome: paths.root,
      scratchDir: paths.scratchDir,
      appVersion: app.getVersion(),
      kernelApiVersion: KERNEL_API_VERSION,
      safeMode: plugins.bootMode === 'safe-mode',
    };
  });

  ipcMain.removeAllListeners(KERNEL_IPC.BUS_PUBLISH);
  ipcMain.on(KERNEL_IPC.BUS_PUBLISH, (_ev, topic: string, payload: unknown, sourcePluginId?: string) => {
    if (typeof topic !== 'string' || !topic) return;
    bus.publish(topic, payload, sourcePluginId || 'renderer');
  });

  if (process.env.AGY_DESK_TRAJECTORY_OBSERVER !== '0') {
    disposers.push(attachTrajectoryObserver(bus));
  }

  if (process.platform === 'darwin') {
    let disposed = false;
    let lastPressure = -Infinity;
    const checkMemory = () => {
      execFile('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 2000 }, (err, stdout) => {
        if (err || disposed || suspended || locked) return;
        const level = Number(stdout);
        const now = Date.now();
        if (!Number.isFinite(level) || level < 4 || now - lastPressure < 120_000) return;
        lastPressure = now;
        bus.publish('kernel:os-memory-critical', { reason: 'os-critical', level });
      });
    };

    let watchdog: ReturnType<typeof setInterval> | undefined;
    let onBattery = powerMonitor?.isOnBatteryPower?.() ?? false;
    let suspended = false;
    let locked = false;
    const scheduleWatchdog = () => {
      clearInterval(watchdog);
      watchdog = suspended || locked ? undefined : setInterval(checkMemory, onBattery ? 120_000 : 60_000);
    };
    const battery = () => { onBattery = true; scheduleWatchdog(); };
    const ac = () => { onBattery = false; scheduleWatchdog(); };
    const suspend = () => { suspended = true; scheduleWatchdog(); };
    const resume = () => { suspended = false; scheduleWatchdog(); };
    const lock = () => { locked = true; scheduleWatchdog(); };
    const unlock = () => { locked = false; scheduleWatchdog(); };
    powerMonitor?.on('on-battery', battery);
    powerMonitor?.on('on-ac', ac);
    powerMonitor?.on('suspend', suspend);
    powerMonitor?.on('resume', resume);
    powerMonitor?.on('lock-screen', lock);
    powerMonitor?.on('unlock-screen', unlock);
    scheduleWatchdog();
    disposers.push(() => {
      disposed = true;
      clearInterval(watchdog);
      powerMonitor?.removeListener('on-battery', battery);
      powerMonitor?.removeListener('on-ac', ac);
      powerMonitor?.removeListener('suspend', suspend);
      powerMonitor?.removeListener('resume', resume);
      powerMonitor?.removeListener('lock-screen', lock);
      powerMonitor?.removeListener('unlock-screen', unlock);
    });
  }

  // Chat uses agent:event. Sidebar's AGY compatibility subscription uses
  // the same onDone callback as agent:event. Keep standalone provider events
  // and all host subscriptions; coalesce only identical synchronous pairs.
  const pending = new Set<EventEnvelope>();
  const forward = (env: EventEnvelope) => {
    const win = opts.getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(KERNEL_IPC.BUS_EVENT, env);
  };
  disposers.push(
    bus.subscribe(
      '*',
      (env) => {
        if (/^agent-(agy|codex|claude|pi):event$/.test(env.topic)) {
          pending.add(env);
          queueMicrotask(() => {
            if (pending.delete(env)) forward(env);
          });
          return;
        }
        if (env.topic === 'agent:event') {
          for (const provider of pending) {
            if (provider.source === env.source && provider.payload === env.payload) {
              pending.delete(provider);
              break;
            }
          }
        }
        forward(env);
      },
      'renderer-bridge'
    )
  );

  // Forward plugin lifecycle events to main window
  disposers.push(
    plugins.onLifecycleEvent((ev) => {
      const win = opts.getMainWindow();
      if (win && !win.isDestroyed()) {
        win.webContents.send(KERNEL_IPC.PLUGINS_LIFECYCLE, ev);
      }
    })
  );

  ipcMain.removeHandler(KERNEL_IPC.PLUGINS_BOOTSTRAP);
  ipcMain.handle(KERNEL_IPC.PLUGINS_BOOTSTRAP, () => plugins.getBootstrapBundle());

  ipcMain.removeHandler(KERNEL_IPC.INTROSPECTION_SNAPSHOT);
  ipcMain.handle(KERNEL_IPC.INTROSPECTION_SNAPSHOT, () => introspection.getSnapshot());

  ipcMain.removeHandler(KERNEL_IPC.INTROSPECTION_COMMAND);
  ipcMain.handle(KERNEL_IPC.INTROSPECTION_COMMAND, (_ev, cmd: IntrospectionCommand) =>
    introspection.handleCommand(cmd)
  );

  // Reference-counted introspection delta streaming per webContents
  const activeIntroSubscribers = new Map<number, Disposer>();
  ipcMain.removeAllListeners(KERNEL_IPC.INTROSPECTION_SUBSCRIBE);
  ipcMain.on(KERNEL_IPC.INTROSPECTION_SUBSCRIBE, (ev) => {
    const wc = ev.sender;
    if (activeIntroSubscribers.has(wc.id)) return;
    const unsub = introspection.subscribe((delta) => {
      if (!wc.isDestroyed()) {
        wc.send(KERNEL_IPC.INTROSPECTION_DELTA, delta);
      }
    });
    activeIntroSubscribers.set(wc.id, unsub);
    wc.once('destroyed', () => {
      const stop = activeIntroSubscribers.get(wc.id);
      if (stop) {
        activeIntroSubscribers.delete(wc.id);
        void stop();
      }
    });
  });

  ipcMain.removeAllListeners(KERNEL_IPC.INTROSPECTION_UNSUBSCRIBE);
  ipcMain.on(KERNEL_IPC.INTROSPECTION_UNSUBSCRIBE, (ev) => {
    const stop = activeIntroSubscribers.get(ev.sender.id);
    if (stop) {
      activeIntroSubscribers.delete(ev.sender.id);
      void stop();
    }
  });

  // 2) Core kernel RPCs (shared exports sync, client status report, workspace JSON backup, config update)
  disposers.push(
    rpc.onNotify<Record<string, string[]>>('kernel', 'kernel:shared-exports', (exportMap) => {
      compiler.updateSharedExportMap(exportMap);
    }),
    rpc.onNotify<{
      pluginId: string;
      clientActive?: boolean;
      error?: PluginErrorRecord;
      occupiedSlots?: Array<{ slotId: SlotKind; contributionId: string }>;
      activeOpenTabsCount?: number;
      hiddenPreservedTabsCount?: number;
      clientDisposableCount?: number;
    }>('kernel', 'kernel:client:report-status', (payload) => {
      if (payload?.pluginId) {
        plugins.reportClientStatus(payload.pluginId, payload);
      }
    }),
    rpc.handle<{ pluginId: string; patch: Record<string, unknown> }, Record<string, unknown>>(
      'kernel',
      'kernel:config:update',
      async ({ pluginId, patch }) => plugins.updatePluginConfig(pluginId, patch)
    ),
    rpc.handle<void, string | null>('kernel', 'kernel:dialog:pick-dir', async () => {
      const win = opts.getMainWindow();
      const res = win
        ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
        : await dialog.showOpenDialog({ properties: ['openDirectory'] });
      return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
    }),
    rpc.handle<{ url: string }, boolean>('kernel', 'kernel:shell:open-external', async ({ url }) => {
      if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
        await shell.openExternal(url);
        return true;
      }
      return false;
    }),
    rpc.handle<{ targetPath: string }, boolean>('kernel', 'kernel:shell:show-in-finder', async ({ targetPath }) => {
      if (typeof targetPath === 'string' && targetPath.trim()) {
        shell.showItemInFolder(targetPath);
        return true;
      }
      return false;
    }),
    rpc.handle<{ targetPath: string }, boolean>('kernel', 'kernel:shell:open-path', async ({ targetPath }) => {
      if (typeof targetPath === 'string' && targetPath.trim()) {
        const clean = targetPath.trim().replace(/^~(?=\/|$)/, os.homedir());
        if (path.isAbsolute(clean) && fs.existsSync(clean)) {
          const errMsg = await shell.openPath(clean);
          return !errMsg;
        }
      }
      return false;
    }),
    rpc.handle<void, PersistedLayoutWorkspace | null>('kernel', 'kernel:workspace:load', async () => {
      try {
        const { workspaceBackupPath } = getJagyaPaths();
        if (!fs.existsSync(workspaceBackupPath)) return null;
        const parsed = JSON.parse(fs.readFileSync(workspaceBackupPath, 'utf8')) as PersistedLayoutWorkspace;
        return parsed && parsed.schemaVersion === 4 ? parsed : null;
      } catch {
        return null;
      }
    }),
    rpc.onNotify<PersistedLayoutWorkspace>('kernel', 'kernel:workspace:save', (workspace) => {
      try {
        if (!workspace || workspace.schemaVersion !== 4) return;
        const serialized = JSON.stringify(workspace, null, 2) + '\n';
        if (serialized === lastSuccessfulWorkspaceJson) return;
        const { workspaceBackupPath } = getJagyaPaths();
        fs.mkdirSync(path.dirname(workspaceBackupPath), { recursive: true });
        const tmp = `${workspaceBackupPath}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, serialized, 'utf8');
        fs.renameSync(tmp, workspaceBackupPath);
        lastSuccessfulWorkspaceJson = serialized;
      } catch {
        // non-fatal backup write failure
      }
    }),
    rpc.handle('kernel', 'harness:snapshot', () => buildHarnessSnapshot(discoverPi().version || undefined)),
    rpc.handle<HarnessPatch>('kernel', 'harness:update', (patch) => {
      saveHarnessConfig(patch);
      const updated = buildHarnessSnapshot(discoverPi().version || undefined);
      bus.publish('harness:updated', updated, 'kernel');
      return updated;
    })
  );

  return {
    bus,
    rpc,
    config,
    services,
    webviewSecurity,
    compiler,
    plugins,
    introspection,

    attachWindow(win: BrowserWindow): Disposer {
      const d1 = webviewSecurity.attachToWindow(win);
      const d2 = plugins.attachWindowEvents(win);
      return () => {
        void d1();
        void d2();
      };
    },

    async boot(builtins: readonly BuiltinPluginPackage[]): Promise<void> {
      webviewSecurity.installGlobalGuards();
      compiler.attachProtocolHandlers({ appDistDir: opts.appDistDir });
      disposers.push(config.startExternalWatcher());

      for (const pkg of builtins) {
        plugins.registerBuiltin(pkg);
      }
      await plugins.bootAll();
    },

    async dispose(): Promise<void> {
      for (const stop of activeIntroSubscribers.values()) void stop();
      activeIntroSubscribers.clear();
      introspection.dispose();
      await plugins.disposeAll();
      for (const d of disposers.splice(0).reverse()) {
        await d();
      }
      bus.dispose();
    },
  };
}
