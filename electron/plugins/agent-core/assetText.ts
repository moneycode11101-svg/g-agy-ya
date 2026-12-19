import fs from 'node:fs';
import type { RuntimeAssetsProjection } from '../../../src/kernel/shared/types';

export type AssetRead = { cwd: string; profileId?: string; id: string; file: string };

// Match a rule or skill from this adapter and profile, never MCP config or arbitrary paths.
export async function assetText(scan: RuntimeAssetsProjection, request: AssetRead) {
  const asset = scan.assets.find(a => a.id === request.id && a.sourcePath === request.file &&
    (a.kind === 'rule' || a.kind === 'skill'));
  if (!asset) throw Error('지침 또는 스킬을 다시 확인하세요.');
  const file = await fs.promises.realpath(asset.sourcePath);
  if (!/\.md$/i.test(file)) throw Error('마크다운 파일을 확인하세요.');
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 512 * 1024) throw Error('파일 크기를 확인하세요.');
    return await handle.readFile('utf8');
  } finally { await handle.close(); }
}
