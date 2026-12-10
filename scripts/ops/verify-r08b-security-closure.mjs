import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authorizeB2 } from './r08b/entry-guard.mjs';
import { A_GROUPS, B_GROUPS, PHASES } from './r08b/campaign.mjs';
import { LIMITS, SAFETY_MARGIN_MS, WINDOW_MS, COOLDOWN_MS, requireB2 } from './r08b/rate-windows.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));

export function offlinePlan() {
  requireB2(PHASES.length === 14 && new Set(PHASES).size === 14 && A_GROUPS.length === 6
    && B_GROUPS.length === 8 && SAFETY_MARGIN_MS === 2000, 'R08B2_PLAN_INVALID');
  return { evidenceLevel: 'E0', liveRun: 'NOT_RUN', authorizationStatus: 'PENDING_WALKER_AUTHORIZATION',
    entry: '--run-r08-b2', phases: PHASES, fixtureGroups: { A: A_GROUPS, B: B_GROUPS }, rateLimits: LIMITS,
    windowMs: WINDOW_MS, cooldownMs: COOLDOWN_MS, safetyMarginMs: SAFETY_MARGIN_MS,
    topology: 'R08_DUAL_UDS_REUSE', recoveryRoute: 'PROXIED_DUAL', blockers: [] };
}

const git = (args) => {
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
    return execFileSync('git.exe', ['--no-optional-locks', ...args], { cwd: repo, env, encoding: 'utf8',
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, maxBuffer: 128 * 1024 });
  } catch { requireB2(false, 'R08B2_FROZEN_CHECKOUT_REQUIRED'); }
};

export async function main(args, { env = process.env, readGit = git, root = repo, platform, deps } = {}) {
  if (args.length === 0) return offlinePlan();
  requireB2(args.length === 1 && args[0] === '--run-r08-b2', 'R08B2_INVALID_OPTIONS');
  const authorized = await authorizeB2({ env, git: readGit, repo: root, platform });
  const { runRealB2Closure } = await import('./r08b/real-adapter.mjs');
  return runRealB2Closure({ authorized, repo: root, deps });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const result = await main(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (result.result === 'FAIL') process.exitCode = 1;
  }
  catch (error) {
    const code = /^R08B2_[A-Z0-9_]{1,80}$/u.test(error?.code ?? '') ? error.code : 'R08B2_CHECK_FAILED';
    console.error(JSON.stringify({ code, liveRun: 'NOT_RUN', authorizationStatus: 'PENDING_WALKER_AUTHORIZATION' }));
    process.exitCode = 1;
  }
}
