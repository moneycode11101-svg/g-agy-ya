import type { BuiltinPluginPackage, HostPluginModule } from '../../../src/kernel/shared/types';
import { handV2ControlManifest } from '../../../src/plugins/hand-v2-control/manifest';
import type { ExecOptions } from './bridge';

export const handV2ControlHost: HostPluginModule = {
  async activate(ctx) {
    const { HandV2Bridge } = await import('./bridge');
    function createBridge() {
      const bridge = new HandV2Bridge(ctx.config.get());
      for (const type of ['preempted', 'escalation', 'confirmation_required']) {
        bridge.on(type, (event) => ctx.bus.publish('hand-v2:event', { ...event, type }));
      }
      bridge.on('confirmation-required', (pending) => ctx.bus.publish('hand-v2:confirmation-required', pending));
      return bridge;
    }

    let bridge = createBridge();
    ctx.scope.onDispose(() => bridge.dispose());
    ctx.config.onChange(() => {
      bridge.dispose();
      bridge = createBridge();
      ctx.bus.publish('hand-v2:event', { type: 'reset' });
    });

    ctx.rpc.handle('hand-v2:status', () => bridge.getStatus());
    ctx.rpc.handle('hand-v2:doctor', () => bridge.doctor());
    ctx.rpc.handle('hand-v2:windows', () => bridge.windows());
    ctx.rpc.handle<Record<string, unknown>>('hand-v2:look', (opts) => bridge.look(opts));
    ctx.rpc.handle<Record<string, unknown>>('hand-v2:detect', (opts) => bridge.detect(opts));
    ctx.rpc.handle('hand-v2:unload-models', () => bridge.unloadModels());
    // Only a queued decision may set confirmed; callers cannot relax the user's policy.
    ctx.rpc.handle<ExecOptions>('hand-v2:exec', ({ command, dryRun, requireConfirm }) =>
      bridge.exec({ command, dryRun, requireConfirm: requireConfirm === true ? true : undefined }));
    ctx.rpc.handle<{ pendingId: string; approved: boolean }>('hand-v2:confirm', async ({ pendingId, approved }) => {
      try {
        return await bridge.approvePending(pendingId, approved);
      } finally {
        ctx.bus.publish('hand-v2:event', { type: 'decision', pendingId });
      }
    });
  },
};

export const handV2ControlHostPackage: BuiltinPluginPackage = {
  manifest: handV2ControlManifest,
  host: handV2ControlHost,
};
