import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  DeskKernelBridge,
  EventEnvelope,
  IntrospectionCommand,
  IntrospectionDelta,
  KernelPluginLifecycleEvent,
} from '../src/kernel/shared/types';

// Fixed 5-Primitive Preload Bridge — NEVER needs modification when adding/removing plugins.
const IPC = {
  ENV_SYNC: 'kernel:env:sync',
  RPC_INVOKE: 'kernel:rpc:invoke',
  RPC_NOTIFY: 'kernel:rpc:notify',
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

function matchesTopicPattern(pattern: string, topic: string): boolean {
  if (pattern === '*' || pattern === topic) return true;
  if (pattern.endsWith('*')) {
    return topic.startsWith(pattern.slice(0, -1));
  }
  return false;
}

const envInfo = (ipcRenderer.sendSync(IPC.ENV_SYNC) as DeskKernelBridge['env'] | undefined) || {
  platform: process.platform,
  homeDir: '',
  appVersion: '0.1.0',
  kernelApiVersion: '1.0.0',
  safeMode: false,
};

const busSubscribers = new Set<{ pattern: string; handler: (env: EventEnvelope) => void }>();
const dispatchBusEvent = (_ev: Electron.IpcRendererEvent, env: EventEnvelope) => {
  if (!env) return;
  for (const sub of Array.from(busSubscribers)) {
    if (matchesTopicPattern(sub.pattern, env.topic)) {
      try {
        sub.handler(env);
      } catch {
        // Isolate subscriber errors so remaining listeners still receive events
      }
    }
  }
};

const lifecycleSubscribers = new Set<{ handler: (ev: KernelPluginLifecycleEvent) => void }>();
const dispatchLifecycleEvent = (_ev: Electron.IpcRendererEvent, ev: KernelPluginLifecycleEvent) => {
  for (const sub of Array.from(lifecycleSubscribers)) {
    try {
      sub.handler(ev);
    } catch {
      // Isolate subscriber errors
    }
  }
};

const introspectionSubscribers = new Set<{ handler: (delta: IntrospectionDelta) => void }>();
const dispatchIntrospectionDelta = (_ev: Electron.IpcRendererEvent, delta: IntrospectionDelta) => {
  for (const sub of Array.from(introspectionSubscribers)) {
    try {
      sub.handler(delta);
    } catch {
      // Isolate subscriber errors
    }
  }
};

const deskKernel: DeskKernelBridge = {
  env: Object.freeze(envInfo),

  rpc: {
    invoke: <TRes = unknown>(method: string, payload?: unknown) =>
      ipcRenderer.invoke(IPC.RPC_INVOKE, method, payload) as Promise<TRes>,
    notify: (method: string, payload?: unknown) => {
      ipcRenderer.send(IPC.RPC_NOTIFY, method, payload);
    },
  },

  bus: {
    publish: (topic: string, payload?: unknown, sourcePluginId?: string) => {
      ipcRenderer.send(IPC.BUS_PUBLISH, topic, payload, sourcePluginId);
    },
    subscribe: (pattern: string, handler: (env: EventEnvelope) => void) => {
      const entry = { pattern, handler };
      if (busSubscribers.size === 0) {
        ipcRenderer.on(IPC.BUS_EVENT, dispatchBusEvent);
      }
      busSubscribers.add(entry);
      let unsubscribed = false;
      return () => {
        if (unsubscribed) return;
        unsubscribed = true;
        busSubscribers.delete(entry);
        if (busSubscribers.size === 0) {
          ipcRenderer.removeListener(IPC.BUS_EVENT, dispatchBusEvent);
        }
      };
    },
  },

  plugins: {
    getBootstrap: () => ipcRenderer.invoke(IPC.PLUGINS_BOOTSTRAP),
    onLifecycleEvent: (handler: (ev: KernelPluginLifecycleEvent) => void) => {
      const entry = { handler };
      if (lifecycleSubscribers.size === 0) {
        ipcRenderer.on(IPC.PLUGINS_LIFECYCLE, dispatchLifecycleEvent);
      }
      lifecycleSubscribers.add(entry);
      let unsubscribed = false;
      return () => {
        if (unsubscribed) return;
        unsubscribed = true;
        lifecycleSubscribers.delete(entry);
        if (lifecycleSubscribers.size === 0) {
          ipcRenderer.removeListener(IPC.PLUGINS_LIFECYCLE, dispatchLifecycleEvent);
        }
      };
    },
  },

  introspection: {
    getSnapshot: () => ipcRenderer.invoke(IPC.INTROSPECTION_SNAPSHOT),
    subscribe: (handler: (delta: IntrospectionDelta) => void) => {
      const entry = { handler };
      if (introspectionSubscribers.size === 0) {
        ipcRenderer.on(IPC.INTROSPECTION_DELTA, dispatchIntrospectionDelta);
        ipcRenderer.send(IPC.INTROSPECTION_SUBSCRIBE);
      }
      introspectionSubscribers.add(entry);
      let unsubscribed = false;
      return () => {
        if (unsubscribed) return;
        unsubscribed = true;
        introspectionSubscribers.delete(entry);
        if (introspectionSubscribers.size === 0) {
          ipcRenderer.removeListener(IPC.INTROSPECTION_DELTA, dispatchIntrospectionDelta);
          ipcRenderer.send(IPC.INTROSPECTION_UNSUBSCRIBE);
        }
      };
    },
    sendCommand: (cmd: IntrospectionCommand) => ipcRenderer.invoke(IPC.INTROSPECTION_COMMAND, cmd),
  },

  files: {
    getPathForFile: (file: File): string => {
      try {
        return webUtils.getPathForFile(file) || '';
      } catch {
        return '';
      }
    },
  },
};

contextBridge.exposeInMainWorld('deskKernel', deskKernel);
