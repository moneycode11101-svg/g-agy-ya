import type { BuiltinPluginPackage, ClientPluginModule } from '../kernel/shared/types';
import { agentAgyClientPlugin } from './agent-agy/client';
import { AGENT_AGY_MANIFEST } from './agent-agy/manifest';
import { agentClaudeClientPlugin } from './agent-claude/client';
import { AGENT_CLAUDE_MANIFEST } from './agent-claude/manifest';
import { agentCodexClientPlugin } from './agent-codex/client';
import { AGENT_CODEX_MANIFEST } from './agent-codex/manifest';
import { agentPiClientPlugin } from './agent-pi/client';
import { AGENT_PI_MANIFEST } from './agent-pi/manifest';
import { agentOrchestratorClientPlugin } from './agent-orchestrator/client';
import { AGENT_ORCHESTRATOR_MANIFEST } from './agent-orchestrator/manifest';
import { hudTokenBarClientPlugin } from './hud-token-bar/client';
import { HUD_TOKEN_BAR_MANIFEST } from './hud-token-bar/manifest';
import { paneChatClientPlugin } from './pane-chat/client';
import { PANE_CHAT_MANIFEST } from './pane-chat/manifest';
import { runtimeContextInspectorClientPlugin } from './runtime-context-inspector/client';
import { RUNTIME_CONTEXT_INSPECTOR_MANIFEST } from './runtime-context-inspector/manifest';
import { sidebarWorkspaceClientPlugin } from './sidebar-workspace/client';
import { SIDEBAR_WORKSPACE_MANIFEST } from './sidebar-workspace/manifest';


export const AGENT_CLIENT_PLUGINS: BuiltinPluginPackage[] = [
  {
    manifest: AGENT_AGY_MANIFEST,
    client: agentAgyClientPlugin as ClientPluginModule,
  },
  {
    manifest: AGENT_CLAUDE_MANIFEST,
    client: agentClaudeClientPlugin as ClientPluginModule,
  },
  {
    manifest: AGENT_CODEX_MANIFEST,
    client: agentCodexClientPlugin as ClientPluginModule,
  },
  {
    manifest: AGENT_PI_MANIFEST,
    client: agentPiClientPlugin,
  },
  {
    manifest: AGENT_ORCHESTRATOR_MANIFEST,
    client: agentOrchestratorClientPlugin as ClientPluginModule,
  },
  {
    manifest: PANE_CHAT_MANIFEST,
    client: paneChatClientPlugin as ClientPluginModule,
  },
  {
    manifest: HUD_TOKEN_BAR_MANIFEST,
    client: hudTokenBarClientPlugin as ClientPluginModule,
  },
  {
    manifest: SIDEBAR_WORKSPACE_MANIFEST,
    client: sidebarWorkspaceClientPlugin as ClientPluginModule,
  },
  {
    manifest: RUNTIME_CONTEXT_INSPECTOR_MANIFEST,
    client: runtimeContextInspectorClientPlugin as ClientPluginModule,
  },
];
