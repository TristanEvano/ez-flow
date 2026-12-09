import { expect, test } from 'claude-code/testing'
import type { EngineInterface, ProcessRunInit, ProcessRunResult } from 'claude-code'

import { cleanWorktree, detachAt, dropWorktree, isMergeResolved, mergeInto, prepareWorktree, pushHead, pushTag, tagHead, tags } from '../hooks/git'

const ROOT = '/work/app'
const WT = `${ROOT}/.git/ez-flow/3.12.1`

function ran(stdout: string, exitCode = 0, stderr = ''): ProcessRunResult {
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

type Call = { line: string; cwd: string | undefined; timeoutMs: number | undefined }

// A stand-in engine: the test's own hooks cannot reach $.process.run, so the adapters get this one.
// It records every command and answers from the table (first matching prefix), exit 0 with nothing otherwise.
function world(answers: [string, ProcessRunResult][]): { engine: EngineInterface; calls: Call[] } {
  const calls: Call[] = []
  const run = async (argv: readonly string[], init?: ProcessRunInit) => {
    const line = argv.join(' ')
    calls.push({ line, cwd: init?.cwd, timeoutMs: init?.timeoutMs })
    return answers.find(([prefix]) => line.startsWith(prefix))?.[1] ?? ran('')
  }
  return { engine: { process: { run } } as unknown as EngineInterface, calls }
}

test('prepareWorktree adds a detached worktree under the git dir', async () => {
  const { engine, calls } = world([
    ['git rev-parse --git-common-dir', ran('.git\n')],
    ['git worktree list --porcelain', ran(`worktree ${ROOT}\nHEAD abc\nbranch refs/heads/develop\n`)],
  ])
  expect(await prepareWorktree(engine, ROOT, '3.12.1', 'main')).toBe(WT)
  expect(calls.map(call => call.line)).toContain(`git worktree add --detach ${WT} origin/main`)
  expect(calls.every(call => call.cwd === ROOT)).toBe(true)
})

test('prepareWorktree reuses the worktree of an earlier run', async () => {
  const { engine, calls } = world([
    ['git rev-parse --git-common-dir', ran(`${ROOT}/.git\n`)],
    ['git worktree list --porcelain', ran(`worktree ${ROOT}\nHEAD abc\n\nworktree ${WT}\nHEAD def\ndetached\n`)],
  ])
  expect(await prepareWorktree(engine, ROOT, '3.12.1', 'main')).toBe(WT)
  expect(calls.some(call => call.line.startsWith('git worktree add'))).toBe(false)
})

test('prepareWorktree replaces a prunable worktree of ours, without prune', async () => {
  const { engine, calls } = world([
    ['git rev-parse --git-common-dir', ran('.git\n')],
    ['git worktree list --porcelain', ran(`worktree ${ROOT}\nHEAD abc\n\nworktree ${WT}\nHEAD def\ndetached\nprunable gitdir file points to non-existent location\n`)],
  ])
  expect(await prepareWorktree(engine, ROOT, '3.12.1', 'main')).toBe(WT)
  const lines = calls.map(call => call.line)
  const removed = lines.indexOf(`git worktree remove --force ${WT}`)
  expect(removed).toBeGreaterThan(-1)
  expect(lines.indexOf(`git worktree add --detach ${WT} origin/main`)).toBeGreaterThan(removed)
  expect(lines.some(line => line.includes('prune') && !line.includes('prunable'))).toBe(false)
})

test('prepareWorktree forces the add over a missing but registered worktree', async () => {
  const { engine, calls } = world([
    ['git rev-parse --git-common-dir', ran('.git\n')],
    ['git worktree add --detach', ran('', 128, `fatal: '${WT}' is a missing but already registered worktree;\nuse 'add -f' to override, or 'prune' or 'remove' to clear`)],
  ])
  expect(await prepareWorktree(engine, ROOT, '3.12.1', 'main')).toBe(WT)
  expect(calls.map(call => call.line)).toContain(`git worktree add -f --detach ${WT} origin/main`)
})

test('prepareWorktree lets a non-empty unlisted folder fail, naming it', async () => {
  const { engine, calls } = world([
    ['git rev-parse --git-common-dir', ran('.git\n')],
    ['git worktree add --detach', ran('', 128, `fatal: '${WT}' already exists`)],
  ])
  await expect(prepareWorktree(engine, ROOT, '3.12.1', 'main')).rejects.toThrow(`fatal: '${WT}' already exists`)
  expect(calls.some(call => call.line.startsWith('git worktree add -f'))).toBe(false)
})

test('mergeInto reports the conflicting files', async () => {
  const { engine, calls } = world([
    ['git merge', ran('', 1, 'CONFLICT (content): Merge conflict in a.php')],
    ['git diff --name-only --diff-filter=U', ran('a.php\nb.ts\n')],
  ])
  expect(await mergeInto(engine, WT, 'feature/PROJ-12-login', 'hotfix/3.12.1')).toEqual({ ok: false, conflict: ['a.php', 'b.ts'] })
  const merge = calls.find(call => call.line.startsWith('git merge'))
  expect(merge?.line).toBe("git merge --no-ff -m Merge branch 'feature/PROJ-12-login' into 'hotfix/3.12.1' --end-of-options origin/feature/PROJ-12-login")
  expect(calls.every(call => call.cwd === WT)).toBe(true)
  expect(calls.some(call => call.line.includes('--abbrev-ref'))).toBe(false)
})

test('mergeInto refuses a source missing on origin, never a local branch', async () => {
  const { engine, calls } = world([['git rev-parse --verify --quiet refs/remotes/origin/hotfix/3.12.1', ran('', 1)]])
  expect(await mergeInto(engine, WT, 'hotfix/3.12.1', 'main')).toEqual({ ok: false, error: 'origin/hotfix/3.12.1 introuvable' })
  expect(calls.some(call => call.line.startsWith('git merge'))).toBe(false)
})

test('mergeInto failing without conflict gives the error', async () => {
  const { engine } = world([['git merge', ran('', 128, 'fatal: refusing to merge unrelated histories\n')]])
  expect(await mergeInto(engine, WT, 'x', 'main')).toEqual({ ok: false, error: 'fatal: refusing to merge unrelated histories' })
})

test('cleanWorktree gives up a merge left under way, then resets', async () => {
  const { engine, calls } = world([['git merge --abort', ran('', 128, 'fatal: There is no merge to abort (MERGE_HEAD missing).')]])
  expect(await cleanWorktree(engine, WT)).toEqual({ ok: true })
  expect(calls.map(call => call.line)).toEqual(['git merge --abort', 'git reset --hard'])
})

test('dropWorktree removes the run worktree from the repository', async () => {
  const { engine, calls } = world([['git rev-parse --git-common-dir', ran('.git\n')]])
  await dropWorktree(engine, ROOT, '3.12.1')
  expect(calls.map(call => call.line)).toContain(`git worktree remove --force ${WT}`)
  expect(calls.every(call => call.cwd === ROOT)).toBe(true)
})

test('tagHead puts the tag after --end-of-options', async () => {
  const { engine, calls } = world([])
  expect(await tagHead(engine, WT, '3.12.1')).toEqual({ ok: true })
  expect(calls[0]?.line).toBe('git tag -a -m 3.12.1 --end-of-options 3.12.1')
})

test('isMergeResolved waits for MERGE_HEAD to go and every file to be merged', async () => {
  expect(await isMergeResolved(world([['git rev-parse --verify --quiet MERGE_HEAD', ran('abc\n')]]).engine, WT)).toBe(false)
  const unmerged = world([
    ['git rev-parse --verify --quiet MERGE_HEAD', ran('', 1)],
    ['git diff --name-only --diff-filter=U', ran('a.php\n')],
  ])
  expect(await isMergeResolved(unmerged.engine, WT)).toBe(false)
  expect(await isMergeResolved(world([['git rev-parse --verify --quiet MERGE_HEAD', ran('', 1)]]).engine, WT)).toBe(true)
})

test('detachAt, pushHead, pushTag and tags: no local branch named', async () => {
  const { engine, calls } = world([
    ['git tag --list --merged origin/main', ran('3.12.0\n')],
    ['git tag --list', ran('3.12.0\n3.13.0-rc1\n')],
  ])
  expect(await detachAt(engine, WT, 'develop')).toEqual({ ok: true })
  expect(await pushHead(engine, WT, 'main')).toEqual({ ok: true })
  expect(await pushTag(engine, WT, '3.12.1')).toEqual({ ok: true })
  expect(await tags(engine, ROOT, 'main')).toEqual({ main: ['3.12.0'], all: ['3.12.0', '3.13.0-rc1'] })
  const lines = calls.map(call => call.line)
  expect(lines).toContain('git checkout --detach --end-of-options origin/develop')
  expect(calls.find(call => call.line === 'git push origin HEAD:refs/heads/main')?.timeoutMs).toBe(120_000)
  expect(lines).toContain('git push origin refs/tags/3.12.1')
})

test('a git that cannot start reads as a failure', async () => {
  const engine = { process: { run: async () => Promise.reject(new Error('spawn git ENOENT')) } } as unknown as EngineInterface
  expect(await pushHead(engine, WT, 'main')).toEqual({ ok: false, error: 'Error: spawn git ENOENT' })
})
