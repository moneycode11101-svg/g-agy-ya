export interface WorkspaceProjectRecord {
  readonly id: string;
  readonly name: string;
  readonly folders: string[];
  readonly updatedAt: number;
  readonly isWorkspaceOnly?: boolean;
}

export interface CreateWorkspaceProjectInput {
  name?: string;
  folders?: string[];
  createNewFolder?: {
    parentDir: string;
    folderName: string;
  };
}

export interface UpdateWorkspaceProjectInput {
  id: string;
  name?: string;
  folders?: string[];
  createNewFolder?: {
    parentDir: string;
    folderName: string;
  };
}

export interface WorkspaceProjectMutationResult {
  readonly ok: boolean;
  readonly project?: WorkspaceProjectRecord;
  readonly error?: string;
}

export const SIDEBAR_WORKSPACE_RPC = {
  PICK_DIRECTORY: 'sidebar-workspace:pickDirectory',
  PICK_DIRECTORIES: 'sidebar-workspace:pickDirectories',
  SHOW_IN_FOLDER: 'sidebar-workspace:showInFolder',
  GET_DEFAULT_PARENT: 'sidebar-workspace:getDefaultProjectsParent',
  LIST_PROJECTS: 'sidebar-workspace:listProjects',
  CREATE_PROJECT: 'sidebar-workspace:createProject',
  UPDATE_PROJECT: 'sidebar-workspace:updateProject',
  DELETE_PROJECT: 'sidebar-workspace:deleteProject',
} as const;

export const SIDEBAR_WORKSPACE_BUS = {
  PROJECTS_UPDATED: 'sidebar-workspace:projects-updated',
  OPEN_NEW_PROJECT_MODAL: 'sidebar-workspace:open-new-project-modal',
} as const;
