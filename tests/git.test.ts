import { expect, test } from 'claude-code/testing'
import type { EngineInterface, ProcessRunInit, ProcessRunResult } from 'claude-code'

import { broughtAlong, cleanWorktree, concludeMerge, detachAt, dropWorktree, errorLine, fetchAll, fetchBranches, mergedAt, mergeInto, prepareWorktree, pushHead, pushTag, remoteHas, tagHead, tags } from '../hooks/git'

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
  const { engine, calls } = world([['git rev-parse --verify --quiet --end-of-options refs/remotes/origin/hotfix/3.12.1', ran('', 1)]])
  expect(await mergeInto(engine, WT, 'hotfix/3.12.1', 'main')).toEqual({ ok: false, error: 'origin/hotfix/3.12.1 introuvable' })
  expect(calls.some(call => call.line.startsWith('git merge'))).toBe(false)
})

test('mergeInto merges the commit given, missing locally refused', async () => {
  const { engine, calls } = world([['git rev-parse --verify --quiet --end-of-options dead000^{commit}', ran('', 1)]])
  expect(await mergeInto(engine, WT, 'feature/x', 'hotfix/3.12.1', 'a1b2c3d')).toEqual({ ok: true })
  expect(calls.at(-1)?.line).toBe("git merge --no-ff -m Merge branch 'feature/x' into 'hotfix/3.12.1' --end-of-options a1b2c3d")
  expect(await mergeInto(engine, WT, 'feature/x', 'hotfix/3.12.1', 'dead000')).toEqual({ ok: false, error: 'dead000 introuvable' })
})

test('fetchBranches fetches each branch origin has once into refs/remotes/origin, without tags', async () => {
  const both = ran('a\trefs/heads/main\nb\trefs/heads/hotfix/3.12.1\n')
  const { engine, calls } = world([['git ls-remote', both]])
  expect(await fetchBranches(engine, ROOT, ['main', 'hotfix/3.12.1', 'main'])).toEqual({ ok: true })
  expect(calls.map(call => call.line)).toEqual([
    'git ls-remote --heads origin refs/heads/main refs/heads/hotfix/3.12.1',
    'git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main +refs/heads/hotfix/3.12.1:refs/remotes/origin/hotfix/3.12.1',
  ])
})

test('fetchBranches keeps the last ref of a branch deleted from origin, names one never fetched', async () => {
  const kept = world([['git ls-remote', ran('a\trefs/heads/main\n')]])
  expect(await fetchBranches(kept.engine, ROOT, ['main', 'hotfix/3.12.1'])).toEqual({ ok: true })
  expect(kept.calls.at(-1)?.line).toBe('git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main')
  const gone = world([['git ls-remote', ran('a\trefs/heads/main\n')], ['git rev-parse --verify --quiet refs/remotes/origin/hotfix/3.12.1', ran('', 1)]])
  expect(await fetchBranches(gone.engine, ROOT, ['main', 'hotfix/3.12.1'])).toEqual({
    ok: false,
    error: "hotfix/3.12.1 supprimée d'origin : recréez-la ou abandonnez le parcours",
  })
  expect(gone.calls.some(call => call.line.startsWith('git fetch'))).toBe(false)
})

test('mergedAt gives the oldest commit between what is merged and HEAD, else that commit', async () => {
  const path = world([['git rev-list', ran('m1\nh2\n')]])
  expect(await mergedAt(path.engine, WT, 'origin/hotfix/3.12.1')).toBe('m1')
  expect(path.calls[0]?.line).toBe('git rev-list --ancestry-path --topo-order --reverse --end-of-options origin/hotfix/3.12.1..HEAD')
  const forward = world([['git rev-parse', ran('h1\n')]])
  expect(await mergedAt(forward.engine, WT, 'origin/hotfix/3.12.1')).toBe('h1')
})

test('a push refused as origin moved says Reprendre fetches again', async () => {
  const { engine } = world([['git push', ran('', 1, ' ! [rejected]        HEAD -> main (fetch first)\n')]])
  expect(await pushHead(engine, WT, 'main')).toEqual({
    ok: false,
    error: '! [rejected]        HEAD -> main (fetch first) — origin a avancé : Reprendre relira la branche',
  })
})

test('remoteHas asks origin, its last fetched ref when origin does not answer', async () => {
  const listed = world([['git ls-remote --heads origin refs/heads/hotfix/3.12.1', ran('abc\trefs/heads/hotfix/3.12.1\n')]])
  expect(await remoteHas(listed.engine, ROOT, 'hotfix/3.12.1')).toBe(true)
  expect(await remoteHas(world([]).engine, ROOT, 'hotfix/3.12.1')).toBe(false)
  const offline = world([['git ls-remote', ran('', 128, 'fatal: unable to access')]])
  expect(await remoteHas(offline.engine, ROOT, 'hotfix/3.12.1')).toBe(true)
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

test('concludeMerge commits the merge under way, nothing when it is already committed', async () => {
  const underWay = world([['git rev-parse --verify --quiet MERGE_HEAD', ran('abc\n')]])
  expect(await concludeMerge(underWay.engine, WT)).toEqual({ ok: true })
  expect(underWay.calls.at(-1)).toMatchObject({ line: 'git commit -a --no-edit', cwd: WT })
  const committed = world([['git rev-parse --verify --quiet MERGE_HEAD', ran('', 1)]])
  expect(await concludeMerge(committed.engine, WT)).toEqual({ ok: true })
  expect(committed.calls.some(call => call.line.startsWith('git commit'))).toBe(false)
})

test('detachAt, pushHead, pushTag and tags: no local branch named', async () => {
  const { engine, calls } = world([
    ['git for-each-ref --format=%(refname:strip=3) --merged origin/main refs/ez-flow/tags', ran('3.12.0\n')],
    ['git for-each-ref --format=%(refname:strip=3) refs/ez-flow/tags', ran('3.12.0\n3.13.0-rc1\n')],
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

const SSH_WARNING = [
  '** WARNING: connection is not using a post-quantum key exchange algorithm.',
  '** This session may be vulnerable to "store now, decrypt later" attacks.',
]

test('fetchAll fetches the branches without tags, then origin\'s tags into refs/ez-flow/tags', async () => {
  const { engine, calls } = world([])
  expect(await fetchAll(engine, ROOT)).toEqual({ ok: true })
  expect(calls.map(call => call.line)).toEqual(['git fetch --prune --no-tags origin', 'git fetch --prune --no-tags origin +refs/tags/*:refs/ez-flow/tags/*'])
  expect(calls.every(call => call.cwd === ROOT && call.timeoutMs === 120_000)).toBe(true)
})

test('fetchAll stops at a failed branch fetch, past the SSH warning to the fatal line', async () => {
  const { engine, calls } = world([['git fetch --prune', ran('', 128, [...SSH_WARNING, "fatal: Impossible de lire le dépôt distant."].join('\n'))]])
  expect(await fetchAll(engine, ROOT)).toEqual({ ok: false, error: 'fatal: Impossible de lire le dépôt distant.' })
  expect(calls).toHaveLength(1)
})

test('tags never reads the local tags', async () => {
  const { engine, calls } = world([])
  await tags(engine, ROOT, 'main')
  expect(calls.some(call => call.line.startsWith('git tag'))).toBe(false)
})

test('errorLine skips the warnings and takes the line that explains', () => {
  const rejected = ' ! [rejeté]          3.12.0     -> 3.12.0  (écraserait l\'étiquette existante)'
  expect(errorLine([...SSH_WARNING, 'Depuis gitlab.example.com:group/app', rejected].join('\n'))).toBe(rejected.trim())
  expect(errorLine(['warning: redirecting to https://gitlab.example.com/group/app.git/', 'error: failed to push some refs'].join('\n'))).toBe('error: failed to push some refs')
  expect(errorLine([...SSH_WARNING, 'Connection closed by remote host'].join('\n'))).toBe('Connection closed by remote host')
  expect(errorLine(SSH_WARNING.join('\n'))).toBe(SSH_WARNING[0])
  expect(errorLine('\n\n')).toBe('')
})

test('broughtAlong counts the commits of the other branch, not those of the MR', async () => {
  const count = 'git rev-list --count --no-merges refs/remotes/origin/feature/x ^refs/remotes/origin/main'
  const { engine } = world([
    [`${count} ^refs/remotes/origin/develop`, ran('2\n')],
    [count, ran('5\n')],
  ])
  expect(await broughtAlong(engine, ROOT, 'feature/x', 'develop', 'main')).toBe(3)
  const unknown = world([[count, ran('', 128, 'fatal: bad revision')]])
  expect(await broughtAlong(unknown.engine, ROOT, 'feature/x', 'develop', 'main')).toBeNull()
})
