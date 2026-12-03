import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveTabInitWithInheritedCwd } from '../src/kernel/client/layoutStore';

describe('Sidebar project switch & tab cwd inheritance guard', () => {
  const prevCwd = '/Users/lee/Documents/d4keyhelper/D4KeyHelperMac';

  it('inherits active tab cwd for generic new tabs (terminal, diff, plain chat)', () => {
    assert.deepEqual(resolveTabInitWithInheritedCwd(undefined, prevCwd), { cwd: prevCwd });
    assert.deepEqual(resolveTabInitWithInheritedCwd({ adapterId: 'agent-claude' }, prevCwd), {
      adapterId: 'agent-claude',
      cwd: prevCwd,
    });
  });

  it('never inherits previous tab cwd when switching to CLI Project or any named project', () => {
    const cliWithoutCwd = resolveTabInitWithInheritedCwd({ projectLabel: 'CLI Project' }, prevCwd);
    assert.deepEqual(cliWithoutCwd, { projectLabel: 'CLI Project' });
    assert.equal('cwd' in (cliWithoutCwd || {}), false);

    const cliWithFallback = resolveTabInitWithInheritedCwd(
      { cwd: '/Users/lee', projectLabel: 'CLI Project', inheritCwd: false },
      prevCwd
    );
    assert.deepEqual(cliWithFallback, { cwd: '/Users/lee', projectLabel: 'CLI Project' });
    assert.equal('inheritCwd' in (cliWithFallback || {}), false);
  });

  it('never inherits previous tab cwd when opening an existing session without cwd', () => {
    const opened = resolveTabInitWithInheritedCwd(
      {
        title: '새 프로젝트 생성 기능 구현',
        externalSessionId: '9982824e-ef16-489a-a405-8c97cd80dbe1',
        agyConversationId: '9982824e-ef16-489a-a405-8c97cd80dbe1',
        projectLabel: 'CLI Project',
        inheritCwd: false,
      },
      prevCwd
    );
    assert.equal(opened?.cwd, undefined);
    assert.equal(opened?.projectLabel, 'CLI Project');
    assert.equal('inheritCwd' in (opened || {}), false);

    const standalone = resolveTabInitWithInheritedCwd(
      {
        title: '컴퓨터 성능 질문',
        externalSessionId: '30badbbd-1500-41bd-a963-21b8ba78a244',
      },
      prevCwd
    );
    assert.equal(standalone?.cwd, undefined);
  });

  it('respects explicit cwd and explicit inheritCwd: false', () => {
    assert.deepEqual(
      resolveTabInitWithInheritedCwd({ cwd: '/Users/lee/Documents/golla', projectLabel: 'golla' }, prevCwd),
      { cwd: '/Users/lee/Documents/golla', projectLabel: 'golla' }
    );
    assert.deepEqual(resolveTabInitWithInheritedCwd({ inheritCwd: false }, prevCwd), {});
    assert.deepEqual(resolveTabInitWithInheritedCwd({ cwd: '' }, prevCwd), { cwd: '' });
  });
});
