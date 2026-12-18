export type Git = (args: string[], timeout?: number) => Promise<{ ok: boolean; stdout: string }>;
export interface GitPatch {
  base: string;
  branch: string;
  target: string;
  merge: boolean;
  canAutoPrepare: boolean;
  docsOnly: boolean;
  manualReason?: string;
}

const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

// Plan against the exact commits displayed. Never run pull against a moving ref.
export async function planPatch(git: Git, branch: string, base: string, target: string, divergent: boolean, slug: string): Promise<GitPatch> {
  if (!sha.test(base) || !sha.test(target) || base === target ||
    !/^[\w][\w./-]*$/.test(branch) || branch.includes('..')) throw Error('패치 대상을 확인할 수 없습니다.');
  const plan = { base, branch, target, merge: divergent, canAutoPrepare: false, docsOnly: false };
  if (divergent) {
    const preview = await git(['merge-tree', '--write-tree', base, target], 15_000);
    if (!preview.ok) return { ...plan, manualReason: '로컬 변경과 충돌하거나 병합을 미리 확인할 수 없습니다. 작업 폴더에서 직접 병합하세요.' };
  }
  const [diff, tracking, origin] = await Promise.all([
    git(['diff', '--name-only', '-z', base + '...' + target]),
    git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
    git(['remote', 'get-url', 'origin']),
  ]);
  const files = diff.stdout.split('\0').filter(Boolean);
  const endpoint = origin.stdout.trim().replace(/\.git$/i, '').toLowerCase();
  const trusted = origin.ok && ['https://github.com/', 'git@github.com:', 'ssh://git@github.com/']
    .some(prefix => endpoint === prefix + slug.toLowerCase());
  const dependencyChange = files.some(f => ['package.json', 'package-lock.json', '.npmrc'].includes(f));
  plan.docsOnly = diff.ok && files.length > 0 && files.every(f => /^README(?:\.[a-z-]+)?\.md$/i.test(f));
  plan.canAutoPrepare = !divergent && trusted && tracking.ok && tracking.stdout.trim() === 'origin/' + branch
    && diff.ok && files.length > 0 && !dependencyChange;
  return plan;
}

export async function applyPatch(git: Git, plan: GitPatch, confirmedMerge: boolean) {
  if (plan.manualReason) throw Error(plan.manualReason);
  if (plan.merge && !confirmedMerge) throw Error('로컬 커밋을 보존하는 병합에 동의한 뒤 실행하세요.');
  const [status, head, branch, remote, merging] = await Promise.all([
    git(['status', '--porcelain', '--untracked-files=normal']), git(['rev-parse', 'HEAD']),
    git(['symbolic-ref', '--short', 'HEAD']), git(['rev-parse', 'refs/remotes/origin/' + plan.branch]),
    git(['rev-parse', '-q', '--verify', 'MERGE_HEAD']),
  ]);
  if (!status.ok || status.stdout.trim() || merging.ok) throw Error('작업 폴더에 변경 사항이 있거나 병합 중입니다. 정리한 뒤 다시 확인하세요.');
  if (!branch.ok || !head.ok || !remote.ok || branch.stdout.trim() !== plan.branch ||
    head.stdout.trim() !== plan.base || remote.stdout.trim() !== plan.target) {
    throw Error('확인 이후 브랜치 또는 패치가 바뀌었습니다. 다시 확인하세요.');
  }
  const result = await git(['merge', '--no-edit', plan.merge ? '--no-ff' : '--ff-only', plan.target], 30_000);
  if (!result.ok) throw Error('패치를 적용하지 못했습니다. Git 상태를 확인하세요. 작업 파일은 자동으로 초기화하지 않습니다.');
}
