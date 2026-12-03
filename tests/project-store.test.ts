import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createAntigravityProject,
  decodeProjectFolderUri,
  deleteAntigravityProject,
  listAntigravityProjects,
  updateAntigravityProject,
} from '../electron/plugins/shared/projectStore';

function withTempWorkspace(fn: (root: string, projectsDir: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-desk-project-store-'));
  const projectsDir = path.join(root, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  try {
    fn(root, projectsDir);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('Shared Antigravity project store (~/.gemini/config/projects)', () => {
  it('creates a new project with a brand-new folder on disk using Antigravity schema', () => {
    withTempWorkspace((root, projectsDir) => {
      const created = createAntigravityProject(
        {
          name: '새 한글 프로젝트',
          createNewFolder: { parentDir: root, folderName: '새_프로젝트_폴더' },
        },
        projectsDir
      );

      assert.equal(created.name, '새 한글 프로젝트');
      assert.equal(created.folders.length, 1);
      const expectedDir = path.join(root, '새_프로젝트_폴더');
      assert.equal(fs.existsSync(expectedDir), true);
      assert.equal(fs.statSync(expectedDir).isDirectory(), true);

      const jsonPath = path.join(projectsDir, `${created.id}.json`);
      assert.equal(fs.existsSync(jsonPath), true);
      const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as {
        id: string;
        name: string;
        projectResources: { resources: Array<{ folderUri: string }> };
        permissionGrants: { v2Migrated: boolean };
        isWorkspaceOnly: boolean;
      };
      assert.equal(raw.id, created.id);
      assert.equal(raw.name, '새 한글 프로젝트');
      assert.equal(raw.permissionGrants.v2Migrated, true);
      assert.equal(raw.isWorkspaceOnly, false);
      assert.equal(raw.projectResources.resources.length, 1);
      assert.ok(raw.projectResources.resources[0].folderUri.startsWith('file://'));
      assert.equal(
        fs.realpathSync(decodeProjectFolderUri(raw.projectResources.resources[0].folderUri)!),
        fs.realpathSync(expectedDir)
      );
    });
  });

  it('supports multi-folder projects, filters system/sidecar/archived files, and blocks duplicate names', () => {
    withTempWorkspace((root, projectsDir) => {
      const dirA = path.join(root, 'alpha');
      const dirB = path.join(root, 'beta');
      fs.mkdirSync(dirA);
      fs.mkdirSync(dirB);

      // Seed non-user Antigravity files that must be excluded from sidebar projects
      fs.writeFileSync(
        path.join(projectsDir, 'default-cli-project.json'),
        JSON.stringify({ id: 'default-cli-project', name: 'CLI Project', projectResources: {} })
      );
      fs.writeFileSync(
        path.join(projectsDir, 'sidecar-1.json'),
        JSON.stringify({
          id: 'sidecar-1',
          name: 'swarm/swarm_board',
          projectResources: {},
          sidecar: { sidecarId: 'swarm/swarm_board' },
        })
      );
      fs.writeFileSync(
        path.join(projectsDir, 'archived-1.json'),
        JSON.stringify({
          id: 'archived-1',
          name: 'Old Archived',
          projectResources: {},
          isArchived: true,
        })
      );

      const proj = createAntigravityProject(
        {
          folders: [dirA, dirB, dirA],
        },
        projectsDir
      );
      assert.equal(proj.name, 'alpha');
      assert.equal(proj.folders.length, 2);

      const listed = listAntigravityProjects(projectsDir);
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, proj.id);

      // Duplicate name (case-insensitive) should throw
      assert.throws(
        () => createAntigravityProject({ name: 'ALPHA', folders: [dirB] }, projectsDir),
        /이미 존재합니다/
      );
    });
  });

  it('preserves unknown fields on update and deletes only metadata without touching disk folders', () => {
    withTempWorkspace((root, projectsDir) => {
      const dirA = path.join(root, 'work-a');
      const dirB = path.join(root, 'work-b');
      fs.mkdirSync(dirA);
      fs.mkdirSync(dirB);

      const created = createAntigravityProject({ name: '초기 이름', folders: [dirA] }, projectsDir);
      const jsonPath = path.join(projectsDir, `${created.id}.json`);
      const seeded = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      seeded.settings = { customFlag: true };
      seeded.projectResources.resources.push({ gitRepoUrl: 'https://example.com/repo.git' });
      fs.writeFileSync(jsonPath, JSON.stringify(seeded, null, 2));

      const updated = updateAntigravityProject(
        { id: created.id, name: '변경된 이름', folders: [dirA, dirB] },
        projectsDir
      );
      assert.equal(updated.name, '변경된 이름');
      assert.equal(updated.folders.length, 2);

      const afterRaw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
      assert.deepEqual(afterRaw.settings, { customFlag: true });
      assert.equal(afterRaw.projectResources.resources.length, 3);
      assert.equal(afterRaw.projectResources.resources[2].gitRepoUrl, 'https://example.com/repo.git');

      const deleted = deleteAntigravityProject(created.id, projectsDir);
      assert.equal(deleted, true);
      assert.equal(fs.existsSync(jsonPath), false);
      assert.equal(fs.existsSync(dirA), true);
      assert.equal(fs.existsSync(dirB), true);
    });
  });

  it('rejects invalid folder names with path traversal characters', () => {
    withTempWorkspace((root, projectsDir) => {
      assert.throws(
        () =>
          createAntigravityProject(
            { name: 'bad', createNewFolder: { parentDir: root, folderName: '../escape' } },
            projectsDir
          ),
        /구분자|잘못된 문자/
      );
    });
  });
});
