import React, { useEffect, useState } from 'react';
import { MousePointerClick } from 'lucide-react';
import { SchemaSettingsForm, type BuiltinPluginPackage, type ClientPluginModule } from '../../kernel/client';
import { handV2ControlConfigSchema, handV2ControlManifest, type PendingConfirmation } from './manifest';

const button = 'rounded-lg border border-[var(--border)] px-3 py-1.5 text-xs hover:bg-[var(--surface)] disabled:opacity-50';

export const handV2ControlClient: ClientPluginModule = {
  activate(ctx) {
    const HandSettings: React.FC = () => {
      const values = ctx.config.useConfig();
      const [pending, setPending] = useState<PendingConfirmation[]>([]);
      const [result, setResult] = useState('');
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        // Read the authoritative queue on mount and after decisions in other windows.
        let revision = 0;
        const refresh = () => {
          const current = ++revision;
          ctx.rpc.invoke<{ pendingConfirmations: PendingConfirmation[] }>('hand-v2:status')
            .then((status) => { if (current === revision) setPending(status.pendingConfirmations); })
            .catch((error) => { if (current === revision) setResult(String(error)); });
        };
        const unsubscribe = ctx.bus.subscribe('hand-v2:confirmation-required', refresh);
        const events = ctx.bus.subscribe<{ type: string }>('hand-v2:event', ({ payload }) => {
          if (payload.type === 'decision' || payload.type === 'reset') refresh();
        });
        refresh();
        return () => { revision++; void unsubscribe(); void events(); };
      }, []);

      async function run(method: string, payload?: unknown) {
        setBusy(true);
        try {
          setResult(JSON.stringify(await ctx.rpc.invoke(method, payload), null, 2));
        } catch (error) {
          setResult(String(error));
        } finally {
          setBusy(false);
        }
      }

      return (
        <div className="space-y-4">
          <SchemaSettingsForm schema={handV2ControlConfigSchema} values={values}
            onChange={(patch) => void ctx.config.set(patch)} />
          <div className="flex flex-wrap gap-2">
            <button className={button} disabled={busy} onClick={() => run('hand-v2:doctor')}>상태/권한 점검(doctor)</button>
            <button className={button} disabled={busy} onClick={() => run('hand-v2:windows')}>열린 창 조회</button>
            <button className={button} disabled={busy} onClick={() => run('hand-v2:unload-models')}>로컬 모델 메모리 해제</button>
          </div>
          {result && <pre className="max-h-48 overflow-auto text-xs" aria-live="polite">{result}</pre>}
          <h4 className="text-sm font-medium">실행 승인 대기 ({pending.length})</h4>
          {pending.map(({ id, command, reason }) => (
            <div key={id} className="space-y-2 text-sm">
              <pre className="whitespace-pre-wrap break-all">{command}</pre>
              <p>{reason}</p>
              <div className="flex gap-2">
                <button className={button} disabled={busy}
                  onClick={() => run('hand-v2:confirm', { pendingId: id, approved: true })}>승인 후 실행</button>
                <button className={button} disabled={busy}
                  onClick={() => run('hand-v2:confirm', { pendingId: id, approved: false })}>거절</button>
              </div>
            </div>
          ))}
        </div>
      );
    };

    ctx.slots.register('settings.section', {
      id: handV2ControlManifest.id,
      group: '알림 · 시스템',
      title: 'hand-v2 로컬 제어',
      description: handV2ControlManifest.description,
      icon: MousePointerClick,
      order: 61,
      schema: handV2ControlConfigSchema,
      Component: HandSettings,
    });
  },
};

export const handV2ControlClientPackage: BuiltinPluginPackage = {
  manifest: handV2ControlManifest,
  client: handV2ControlClient,
};
