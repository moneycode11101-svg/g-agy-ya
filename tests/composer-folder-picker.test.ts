import assert from 'node:assert/strict';
import { it } from 'node:test';
import {
  formatShortPath, getFolderBaseName, loadRecentFolders, mergeCandidateFolders, recordRecentFolder, shouldAutoRestoreRecentFolder,
} from '../src/plugins/pane-chat/WorkspaceFolderPopover';

const key = 'desk.composer.recentFolders.v1';

function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: k => data.get(k) ?? null,
    key: i => [...data.keys()][i] ?? null,
    removeItem: k => { data.delete(k); },
    setItem: (k, value) => { data.set(k, value); },
  };
}

it('shortens only the home directory and its descendants', () => {
  assert.equal(formatShortPath('/Users/me/', '/Users/me'), '~');
  assert.equal(formatShortPath('/Users/me/dev/app/', '/Users/me/'), '~/dev/app');
  assert.equal(formatShortPath('/Users/me2', '/Users/me'), '/Users/me2');
  assert.equal(formatShortPath('C:\\Users\\me\\app', 'C:/Users/me'), '~/app');
  assert.equal(formatShortPath('/'), '/');
});

it('extracts names across path separators and preserves roots', () => {
  assert.equal(getFolderBaseName('/dev/app///'), 'app');
  assert.equal(getFolderBaseName('D:\\dev\\tools\\'), 'tools');
  assert.equal(getFolderBaseName('/'), '/');
  assert.equal(getFolderBaseName(''), '');
});

it('persists eight most recent unique paths and promotes repeated selections', () => {
  const storage = memoryStorage();
  for (let i = 0; i < 10; i++) recordRecentFolder('/p/' + i, storage);
  assert.deepEqual(loadRecentFolders(storage), [9, 8, 7, 6, 5, 4, 3, 2].map(i => '/p/' + i));
  assert.deepEqual(recordRecentFolder('/P/4///', storage, 3), ['/P/4', '/p/9', '/p/8']);
  assert.deepEqual(JSON.parse(storage.getItem(key)!), ['/P/4', '/p/9', '/p/8']);
});

it('recovers from corrupt JSON and ignores invalid entries', () => {
  const storage = memoryStorage();
  storage.setItem(key, '{');
  assert.deepEqual(loadRecentFolders(storage), []);
  recordRecentFolder('/valid', storage);
  assert.deepEqual(loadRecentFolders(storage), ['/valid']);
  storage.setItem(key, JSON.stringify([null, 3, '', ' ', '/foo/', '/FOO']));
  assert.deepEqual(loadRecentFolders(storage), ['/foo']);
});

it('tolerates missing or blocked browser storage', () => {
  const storage = memoryStorage();
  storage.getItem = storage.setItem = () => { throw new Error('blocked'); };
  assert.deepEqual(loadRecentFolders(storage), []);
  assert.deepEqual(recordRecentFolder('/dev', storage), ['/dev']);
  assert.deepEqual(loadRecentFolders(), []);
});

it('merges current, recent and tab folders without duplicates or the scratch root', () => {
  assert.deepEqual(mergeCandidateFolders(
    ['/dev/app/', '/old', '/Scratch'], ['/OLD/', '/tab', '/scratch/sub'], '/DEV/app', '/scratch/',
  ), ['/DEV/app', '/old', '/tab', '/scratch/sub']);
  assert.deepEqual(mergeCandidateFolders([], [], '/scratch/', '/scratch'), []);
});

it('keeps explicit scratch on remount after another tab selects a project', () => {
  const storage = memoryStorage();
  const handled = new Set<string>();
  const mayRestore = (id: string) => shouldAutoRestoreRecentFolder(handled, id, '/scratch', '/scratch', true);
  assert.equal(mayRestore('A'), true);
  handled.add('A');
  recordRecentFolder('/scratch', storage);
  recordRecentFolder('/project-b', storage);
  assert.equal(loadRecentFolders(storage)[0], '/project-b');
  assert.equal(mayRestore('A'), false);
  assert.equal(mayRestore('C'), true);
});
