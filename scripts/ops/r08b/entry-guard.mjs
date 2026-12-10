import { resolve } from 'node:path';
import { R08_MYSQL } from '../r08a/r08-mysql.mjs';
import { requireB2 } from './rate-windows.mjs';

export const BRANCH = 'personal/walker/face-auth/r08-b-security-closure';
export const FROZEN_BASE = '942bd53339536c6c9a08c93952b60b4bd7b11e82';
const sha40 = /^[0-9a-f]{40}$/u;
const preserved = new Set([' M .gitignore', ' M scripts/windows/start_all.bat']);

export async function authorizeB2({ env, git, repo, platform = process.platform }) {
  const frozen = env.R08_B2_FROZEN_SHA;
  requireB2(env.R08_B2_AUTHORIZED === '1' && sha40.test(frozen ?? ''), 'R08B2_AUTHORIZATION_REQUIRED');
  const target = { host: env.R08_B2_DB_HOST ?? R08_MYSQL.host,
    port: env.R08_B2_DB_PORT ?? String(R08_MYSQL.port), schema: env.R08_B2_DB_SCHEMA ?? R08_MYSQL.schema };
  requireB2(target.host === '127.0.0.1' && target.port === '13328' && target.schema === 'face_d2_app_r08', 'R08B2_DATABASE_TARGET');
  requireB2(platform === 'win32', 'R08B2_WINDOWS_CHECKOUT_REQUIRED');
  const head = (await git(['rev-parse', '--verify', 'HEAD'])).trim();
  requireB2(head === frozen, 'R08B2_FROZEN_HEAD_MISMATCH');
  requireB2(frozen !== FROZEN_BASE, 'R08B2_FROZEN_ANCESTOR_REQUIRED');
  const branch = (await git(['branch', '--show-current'])).trim();
  requireB2(branch === BRANCH, 'R08B2_BRANCH_MISMATCH');
  const root = (await git(['rev-parse', '--show-toplevel'])).trim();
  requireB2(root && resolve(root).toLowerCase() === resolve(repo).toLowerCase(), 'R08B2_FROZEN_CHECKOUT_REQUIRED');
  const index = await git(['diff', '--cached', '--name-only', '-z']);
  const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  requireB2(index === '' && status.split('\0').filter(Boolean).every((line) => preserved.has(line)
    || /^\?\? \.agent-teams\/.+/u.test(line)), 'R08B2_DIRTY_CHECKOUT');
  try { requireB2(await git(['merge-base', '--is-ancestor', FROZEN_BASE, frozen]) === '', 'R08B2_FROZEN_ANCESTOR_REQUIRED'); }
  catch { requireB2(false, 'R08B2_FROZEN_ANCESTOR_REQUIRED'); }
  return Object.freeze({ head, branch, target: Object.freeze(target) });
}
