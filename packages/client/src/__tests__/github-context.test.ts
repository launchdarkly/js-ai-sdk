import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectGitHubContext, readEventFileUtf8, resolveGitHubContext } from '../github-context.js';

const SHA = 'f3b1c2d4e5a6978877665544332211aabbccddee';

const actions = (env: Record<string, string> = {}) => ({
  GITHUB_ACTIONS: 'true',
  GITHUB_REPOSITORY: 'launchdarkly/js-ai-sdk',
  GITHUB_SHA: SHA,
  GITHUB_REF: 'refs/heads/main',
  ...env,
});

const noFile = () => {
  throw new Error('ENOENT: no such file or directory');
};

describe('detectGitHubContext', () => {
  it('does nothing outside GitHub Actions', () => {
    expect(detectGitHubContext({ ...actions(), GITHUB_ACTIONS: '' }, noFile)).toBeUndefined();
    expect(detectGitHubContext({ ...actions(), GITHUB_ACTIONS: 'false' }, noFile)).toBeUndefined();
    expect(detectGitHubContext({}, noFile)).toBeUndefined();
  });

  it('trims GITHUB_ACTIONS like the other variables', () => {
    expect(detectGitHubContext({ ...actions(), GITHUB_ACTIONS: ' true\n' }, noFile)).toEqual({
      repository: 'launchdarkly/js-ai-sdk',
      commitSha: SHA,
    });
  });

  it('reads the repository and commit SHA', () => {
    expect(detectGitHubContext(actions(), noFile)).toEqual({ repository: 'launchdarkly/js-ai-sdk', commitSha: SHA });
  });

  it('reads the pull request number from a pull request merge ref', () => {
    const readEventFile = () => JSON.stringify({ pull_request: { number: 99 } });
    expect(
      detectGitHubContext(actions({ GITHUB_REF: 'refs/pull/123/merge', GITHUB_EVENT_PATH: '/e.json' }), readEventFile),
    ).toEqual({ repository: 'launchdarkly/js-ai-sdk', commitSha: SHA, pullRequestNumber: 123 });
  });

  it('falls back to pull_request.number in the event file', () => {
    const paths: string[] = [];
    const readEventFile = (file: string) => {
      paths.push(file);
      return JSON.stringify({ action: 'opened', pull_request: { number: 42, head: { sha: SHA } } });
    };
    expect(detectGitHubContext(actions({ GITHUB_EVENT_PATH: '/github/workflow/event.json' }), readEventFile)).toEqual({
      repository: 'launchdarkly/js-ai-sdk',
      commitSha: SHA,
      pullRequestNumber: 42,
    });
    expect(paths).toEqual(['/github/workflow/event.json']);
  });

  it('sends no pull request number for a non-PR ref and a push event', () => {
    const readEventFile = () => JSON.stringify({ ref: 'refs/tags/v1.0.0', head_commit: { id: SHA } });
    for (const ref of ['refs/heads/main', 'refs/tags/v1.0.0', 'refs/pull/12/head', 'refs/pull/abc/merge']) {
      expect(
        detectGitHubContext(actions({ GITHUB_REF: ref, GITHUB_EVENT_PATH: '/e.json' }), readEventFile),
      ).not.toHaveProperty('pullRequestNumber');
    }
  });

  it('skips the pull request number when the event file is missing or bad', () => {
    const bodies = [
      'not json',
      '',
      'null',
      '[]',
      '{"pull_request":null}',
      '{"pull_request":{"number":"7"}}',
      '{"pull_request":{"number":true}}',
    ];
    for (const body of bodies) {
      expect(detectGitHubContext(actions({ GITHUB_EVENT_PATH: '/e.json' }), () => body)).toEqual({
        repository: 'launchdarkly/js-ai-sdk',
        commitSha: SHA,
      });
    }
    expect(detectGitHubContext(actions({ GITHUB_EVENT_PATH: '/missing.json' }), noFile)).toEqual({
      repository: 'launchdarkly/js-ai-sdk',
      commitSha: SHA,
    });
  });

  it('does not read an event file when GITHUB_EVENT_PATH is unset', () => {
    let reads = 0;
    detectGitHubContext(actions(), () => {
      reads += 1;
      return '{}';
    });
    expect(reads).toBe(0);
  });

  it('drops values LaunchDarkly would reject', () => {
    expect(
      detectGitHubContext(
        actions({ GITHUB_REPOSITORY: 'not a repo', GITHUB_SHA: 'XYZ', GITHUB_REF: 'refs/pull/0/merge' }),
        noFile,
      ),
    ).toEqual({});
  });

  it('drops a pull request number above the Postgres integer max', () => {
    expect(detectGitHubContext(actions({ GITHUB_REF: 'refs/pull/2147483648/merge' }), noFile)).not.toHaveProperty(
      'pullRequestNumber',
    );
    expect(detectGitHubContext(actions({ GITHUB_REF: 'refs/pull/2147483647/merge' }), noFile)).toHaveProperty(
      'pullRequestNumber',
      2_147_483_647,
    );
  });

  describe('with a real event file', () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), 'gh-event-'));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('reads the file from disk by default', () => {
      const file = path.join(dir, 'event.json');
      writeFileSync(file, JSON.stringify({ pull_request: { number: 7 } }));
      expect(detectGitHubContext(actions({ GITHUB_EVENT_PATH: file }), readEventFileUtf8)).toMatchObject({
        pullRequestNumber: 7,
      });
    });

    it('does not throw when the file does not exist', () => {
      expect(detectGitHubContext(actions({ GITHUB_EVENT_PATH: path.join(dir, 'missing.json') }))).toEqual({
        repository: 'launchdarkly/js-ai-sdk',
        commitSha: SHA,
      });
    });
  });
});

describe('resolveGitHubContext', () => {
  const detected = { repository: 'launchdarkly/js-ai-sdk', commitSha: SHA, pullRequestNumber: 5 };

  it('uses the detected values when nothing is overridden', () => {
    expect(resolveGitHubContext(undefined, detected)).toEqual(detected);
    expect(resolveGitHubContext({}, detected)).toEqual(detected);
  });

  it('lets a set field win over the detected one', () => {
    expect(resolveGitHubContext({ pullRequestNumber: 8, repository: 'acme/app' }, detected)).toEqual({
      repository: 'acme/app',
      commitSha: SHA,
      pullRequestNumber: 8,
    });
  });

  it('uses the caller fields alone outside GitHub Actions', () => {
    expect(resolveGitHubContext({ commitSha: SHA }, undefined)).toEqual({ commitSha: SHA });
  });

  it('returns undefined for false or when nothing resolved', () => {
    expect(resolveGitHubContext(false, detected)).toBeUndefined();
    expect(resolveGitHubContext(undefined, undefined)).toBeUndefined();
    expect(resolveGitHubContext({}, {})).toBeUndefined();
  });
});
