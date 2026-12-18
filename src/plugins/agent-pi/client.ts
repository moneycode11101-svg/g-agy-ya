import type { ClientPluginModule } from '../../kernel/shared/types';
import { PI_ADAPTER } from './manifest';

export const agentPiClientPlugin: ClientPluginModule = {
  activate(ctx) {
    ctx.services.provide('agent-adapter:pi', PI_ADAPTER);
    ctx.services.provide('agent-adapter', PI_ADAPTER);
  },
};
