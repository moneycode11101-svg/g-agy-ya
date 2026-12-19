import React, { useEffect, useState } from 'react';
import { ComposeIcon } from './SidebarIcons';
import { FolderKanban } from 'lucide-react';
import type { ClientPluginModule, DeskClientContext } from '../../kernel/shared/types';
import { SIDEBAR_WORKSPACE_MANIFEST, type SidebarWorkspaceConfig } from './manifest';
import { ProjectEditorModal, type ProjectModalRequest } from './ProjectEditorModal';
import { SidebarWorkspaceView } from './SidebarWorkspaceView';
import { SIDEBAR_WORKSPACE_BUS } from './types';

const ProjectModalOverlay: React.FC<{ ctx: DeskClientContext<SidebarWorkspaceConfig> }> = ({ ctx }) => {
  const [request, setRequest] = useState<ProjectModalRequest | null>(null);

  useEffect(() => {
    const unsub = ctx.bus.subscribe<ProjectModalRequest>(
      SIDEBAR_WORKSPACE_BUS.OPEN_NEW_PROJECT_MODAL,
      (env) => {
        setRequest(env.payload || { mode: 'create' });
      }
    );
    return () => {
      void unsub();
    };
  }, [ctx.bus]);

  if (!request) return null;

  return (
    <ProjectEditorModal
      ctx={ctx}
      request={request}
      onClose={() => setRequest(null)}
      onSaved={(project, { openNewChat }) => {
        const isEdit = request.mode === 'edit';
        setRequest(null);
        ctx.ui.toast(
          isEdit ? `프로젝트 저장됨: ${project.name}` : `새 프로젝트 생성됨: ${project.name}`,
          'info'
        );
        if (openNewChat && project.folders[0]) {
          const extras = project.folders.slice(1);
          ctx.workspace.openTab('chat', {
            cwd: project.folders[0],
            inheritCwd: false,
            ...(extras.length > 0 ? { addDirs: extras } : {}),
            projectLabel: project.name,
          });
        }
      }}
    />
  );
};

export const sidebarWorkspaceClientPlugin: ClientPluginModule<SidebarWorkspaceConfig> = {
  activate(ctx: DeskClientContext<SidebarWorkspaceConfig>) {
    const BoundSidebar: React.FC = () => <SidebarWorkspaceView ctx={ctx} />;
    const BoundModalOverlay: React.FC = () => <ProjectModalOverlay ctx={ctx} />;

    ctx.slots.register('sidebar.section', {
      id: 'sidebar-workspace:new-chat', zone: 'top', order: 1,
      Component: () => (
        <button type="button" className="desk-nav-row" style={{ color: 'var(--fg)' }} title="새 채팅 (⌘N)" onClick={() => ctx.workspace.openTab('chat')}>
          <ComposeIcon size={15} />새 채팅<kbd>⌘N</kbd>
        </button>
      ),
    });

    ctx.slots.register('sidebar.section', {
      id: 'sidebar-workspace:body',
      zone: 'body',
      title: '워크스페이스 · 대화',
      order: 20,
      Component: BoundSidebar,
    });

    ctx.slots.register('overlay.layer', {
      id: 'sidebar-workspace:project-modal',
      zLayer: 'modal',
      order: 60,
      Component: BoundModalOverlay,
    });

    ctx.slots.register('settings.section', {
      id: 'sidebar-workspace-settings',
      group: '일반 · 입력',
      title: '사이드바 · 프로젝트 폴더',
      description: '사이드바에 고정할 프로젝트 폴더 목록과 최근 대화 표시 개수를 관리합니다.',
      icon: FolderKanban,
      order: 15,
      schema: SIDEBAR_WORKSPACE_MANIFEST.configSchema,
    });

    ctx.commands.register({
      id: 'sidebar-workspace:new-project',
      title: '새 프로젝트 만들기',
      shortcut: 'Mod+Shift+N',
      run: () => {
        ctx.bus.publish(SIDEBAR_WORKSPACE_BUS.OPEN_NEW_PROJECT_MODAL, {
          mode: 'create',
        } satisfies ProjectModalRequest);
      },
    });
  },
};
