/**
 * GitHub Actions provenance for evaluation runs: which repository, commit and
 * pull request a run came from. Detection reads the variables GitHub Actions
 * sets on every job and never throws, so it can never fail a run.
 */

import { readFileSync } from 'node:fs';

/** The provenance an evaluation run carries when it comes from GitHub. */
export type GitHubContext = {
  repository?: string;
  commitSha?: string;
  pullRequestNumber?: number;
};

/** The environment detection reads: `process.env` outside tests. */
export type GitHubEnv = Readonly<Record<string, string | undefined>>;

/** Reads the event payload file at `GITHUB_EVENT_PATH`. May throw. */
export type ReadEventFile = (path: string) => string;

const PULL_REQUEST_REF = /^refs\/pull\/(\d+)\/merge$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REPOSITORY_MAX_LENGTH = 200;
const COMMIT_SHA_PATTERN = /^[0-9a-f]{7,64}$/;
/** Largest value the server's Postgres `integer` column holds. */
const PULL_REQUEST_NUMBER_MAX = 2_147_483_647;

/** True when `value` is an `owner/name` repository LaunchDarkly accepts. */
export function isRepository(value: unknown): value is string {
  return typeof value === 'string' && value.length <= REPOSITORY_MAX_LENGTH && REPOSITORY_PATTERN.test(value);
}

/** True when `value` is a lowercase hex commit SHA of 7 to 64 characters. */
export function isCommitSha(value: unknown): value is string {
  return typeof value === 'string' && COMMIT_SHA_PATTERN.test(value);
}

/** True when `value` is a pull request number: an integer from 1 to 2147483647. */
export function isPullRequestNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= PULL_REQUEST_NUMBER_MAX;
}

/** Reads a file as UTF-8. The default {@link ReadEventFile}. */
export const readEventFileUtf8: ReadEventFile = (path) => readFileSync(path, 'utf8');

function pullRequestFromEvent(path: string | undefined, readEventFile: ReadEventFile): number | undefined {
  if (!path) return undefined;
  try {
    const event: unknown = JSON.parse(readEventFile(path));
    const pullRequest = (event as { pull_request?: unknown } | null)?.pull_request;
    const number = (pullRequest as { number?: unknown } | null | undefined)?.number;
    return isPullRequestNumber(number) ? number : undefined;
  } catch {
    // A missing or unreadable event file only costs the PR number.
    return undefined;
  }
}

/**
 * Detect the GitHub Actions job this process runs in. Returns `undefined`
 * outside GitHub Actions (`GITHUB_ACTIONS` is not `'true'`), and otherwise
 * the values it found. A value that LaunchDarkly would reject is dropped
 * rather than sent, so detection never fails a run.
 *
 * The pull request number comes from `GITHUB_REF` (`refs/pull/<n>/merge`) and
 * otherwise from `pull_request.number` in the event payload at
 * `GITHUB_EVENT_PATH`, which covers `pull_request_target`.
 */
export function detectGitHubContext(
  env: GitHubEnv,
  readEventFile: ReadEventFile = readEventFileUtf8,
): GitHubContext | undefined {
  if (env.GITHUB_ACTIONS?.trim() !== 'true') return undefined;
  const context: GitHubContext = {};
  const repository = env.GITHUB_REPOSITORY?.trim();
  if (isRepository(repository)) context.repository = repository;
  const commitSha = env.GITHUB_SHA?.trim();
  if (isCommitSha(commitSha)) context.commitSha = commitSha;
  const refMatch = PULL_REQUEST_REF.exec(env.GITHUB_REF?.trim() ?? '');
  const refNumber = refMatch ? Number(refMatch[1]) : undefined;
  const pullRequestNumber = isPullRequestNumber(refNumber)
    ? refNumber
    : pullRequestFromEvent(env.GITHUB_EVENT_PATH?.trim(), readEventFile);
  if (pullRequestNumber !== undefined) context.pullRequestNumber = pullRequestNumber;
  return context;
}

/**
 * Merge detected provenance with the caller's `github` run option. A field
 * the caller sets wins over the detected one; `false` turns GitHub
 * provenance off. Returns `undefined` when no field resolved, so the run is
 * an ordinary API run.
 */
export function resolveGitHubContext(
  option: GitHubContext | false | undefined,
  detected: GitHubContext | undefined,
): GitHubContext | undefined {
  if (option === false) return undefined;
  const merged: GitHubContext = {};
  const repository = option?.repository ?? detected?.repository;
  if (repository !== undefined) merged.repository = repository;
  const commitSha = option?.commitSha ?? detected?.commitSha;
  if (commitSha !== undefined) merged.commitSha = commitSha;
  const pullRequestNumber = option?.pullRequestNumber ?? detected?.pullRequestNumber;
  if (pullRequestNumber !== undefined) merged.pullRequestNumber = pullRequestNumber;
  return Object.keys(merged).length > 0 ? merged : undefined;
}
