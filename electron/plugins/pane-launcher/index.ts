import { BrowserWindow } from 'electron';
import type { BuiltinPluginPackage, HostPluginModule } from '../../../src/kernel/shared/types';
import { paneLauncherManifest } from '../../../src/plugins/pane-launcher/manifest';
import { PROJECT_CONTEXT, PROJECT_FILES } from '../../../src/plugins/pane-launcher/types';
import { listProjectFiles, projectContext } from './project';

function requireWindow(id: number) {
  if (!BrowserWindow.getAllWindows().some(w => !w.isDestroyed() && w.webContents.id === id)) {
    throw Error('제제이야 창에서만 열 수 있습니다.');
  }
}

const host: HostPluginModule = {
  activate(ctx) {
    ctx.rpc.handle(PROJECT_FILES, (req: Parameters<typeof listProjectFiles>[0], caller) => {
      requireWindow(caller.webContentsId);
      return listProjectFiles(req);
    });
    ctx.rpc.handle(PROJECT_CONTEXT, ({ cwd }: { cwd: string }, caller) => {
      requireWindow(caller.webContentsId);
      return projectContext(cwd);
    });
  },
};

export const paneLauncherHostPackage: BuiltinPluginPackage = { manifest: paneLauncherManifest, host };
