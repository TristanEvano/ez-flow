// git commands: read from the user's folder (fetch, tags, worktrees), merges and pushes in the run's worktree.

import type { EngineInterface } from 'claude-code'

export type Done = { ok: true } | { ok: false; error: string } | { ok: false; conflict: string[] }

type Ran = { exitCode: number; stdout: string; stderr: string }

const UNSAFE = /[\u0000-\u0008\u000B-\u001F\u007F]|\u001B\[[0-9;]*[A-Za-z]/g
const LONG = 120_000
// The mod's own copy of origin's tags: the user's tags are never fetched over.
const TAGS = 'refs/ez-flow/tags'
const WARNING = /^(\*\*|warning\s?:|avertissement\s?:)/i
const CAUSE = /^(fatal|error|erreur)\s?:|^!\s*\[/i

async function git($: EngineInterface, cwd: string, args: string[], timeoutMs = 20_000): Promise<Ran> {
  return $.process
    .run(['git', ...args], { cwd, timeoutMs })
    .catch(error => ({ exitCode: 1, stdout: '', stderr: String(error) }))
}

function clip(line: string): string {
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

export function firstLine(value: string): string {
  return clip(value.replace(UNSAFE, '').trim().split('\n')[0] ?? '')
}

// The line that explains a git or glab failure: warnings skipped, a fatal:, error: or ! [rejected] line first.
export function errorLine(value: string): string {
  const all = lines(value.replace(UNSAFE, ''))
  const told = all.filter(line => !WARNING.test(line))
  return clip(told.find(line => CAUSE.test(line)) ?? told[0] ?? all[0] ?? '')
}

function done(run: Ran): Done {
  return run.exitCode === 0 ? { ok: true } : { ok: false, error: errorLine(run.stderr) || `git : code ${run.exitCode}` }
}

function lines(value: string): string[] {
  return value
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
}

export async function repoRoot($: EngineInterface, cwd: string): Promise<string | null> {
  const run = await git($, cwd, ['rev-parse', '--show-toplevel'], 5_000)
  const root = run.stdout.trim()
  return run.exitCode === 0 && root !== '' ? root : null
}

// Branches, then origin's tags into the mod's own refs: a local tag that differs from origin's never fails the fetch.
export async function fetchAll($: EngineInterface, root: string): Promise<Done> {
  const branches = done(await git($, root, ['fetch', '--prune', '--no-tags', 'origin'], LONG))
  if (!branches.ok) return branches
  return done(await git($, root, ['fetch', '--prune', '--no-tags', 'origin', `+refs/tags/*:${TAGS}/*`], LONG))
}

// The branches fetched again into refs/remotes/origin/ by explicit refspecs, just before a step merges or tags.
// Only those origin still has: one deleted there (an MR merged in GitLab with its branch) keeps its last fetched ref.
export async function fetchBranches($: EngineInterface, root: string, branches: string[]): Promise<Done> {
  const wanted = [...new Set(branches)]
  const listed = await git($, root, ['ls-remote', '--heads', 'origin', ...wanted.map(branch => `refs/heads/${branch}`)], LONG)
  if (listed.exitCode !== 0) return done(listed)
  const names = lines(listed.stdout).map(line => line.split('\t')[1] ?? '')
  const present = wanted.filter(branch => names.includes(`refs/heads/${branch}`))
  const gone = await goneOf($, root, wanted.filter(branch => !present.includes(branch)))
  if (gone !== null) return { ok: false, error: `${gone} supprimée d'origin : recréez-la ou abandonnez le parcours` }
  if (present.length === 0) return { ok: true }
  const refspecs = present.map(branch => `+refs/heads/${branch}:refs/remotes/origin/${branch}`)
  return done(await git($, root, ['fetch', '--no-tags', 'origin', ...refspecs], LONG))
}

// The first branch absent from origin with no ref left from an earlier fetch; null if none.
async function goneOf($: EngineInterface, root: string, absent: string[]): Promise<string | null> {
  for (const branch of absent) {
    if (!(await isUpToDate($, root, branch))) return branch
  }
  return null
}

// The commit that brought `from` into HEAD: the oldest on the path between them (the merge, its parents HEAD's base and
// `from`), else `from` itself (already in HEAD by a fast-forward); empty if unknown.
export async function mergedAt($: EngineInterface, wt: string, from: string): Promise<string> {
  const path = await git($, wt, ['rev-list', '--ancestry-path', '--topo-order', '--reverse', '--end-of-options', `${from}..HEAD`])
  const first = lines(path.stdout)[0]
  if (path.exitCode === 0 && first !== undefined) return first
  return (await git($, wt, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${from}^{commit}`])).stdout.trim()
}

// The branch exists on origin, asked to origin; its last fetched ref when origin does not answer.
export async function remoteHas($: EngineInterface, root: string, branch: string): Promise<boolean> {
  const listed = await git($, root, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])
  if (listed.exitCode !== 0) return isUpToDate($, root, branch)
  return listed.stdout.trim() !== ''
}

// origin's tags as last fetched, and those reachable from origin/<main>.
export async function tags($: EngineInterface, root: string, mainBranch: string): Promise<{ main: string[]; all: string[] }> {
  const list = ['for-each-ref', '--format=%(refname:strip=3)']
  const all = await git($, root, [...list, TAGS])
  const main = await git($, root, [...list, '--merged', `origin/${mainBranch}`, TAGS])
  return { main: lines(main.stdout), all: lines(all.stdout) }
}

// How many commits of origin/<from> missing from origin/<base> come with origin/<source>, merge commits left out;
// null when a branch is not known locally.
export async function broughtAlong($: EngineInterface, root: string, source: string, from: string, base: string): Promise<number | null> {
  const ahead = await countOf($, root, source, [base])
  const own = await countOf($, root, source, [base, from])
  return ahead === null || own === null ? null : ahead - own
}

async function countOf($: EngineInterface, root: string, source: string, without: string[]): Promise<number | null> {
  const refs = without.map(branch => `^refs/remotes/origin/${branch}`)
  const run = await git($, root, ['rev-list', '--count', '--no-merges', `refs/remotes/origin/${source}`, ...refs])
  return run.exitCode === 0 ? Number(run.stdout.trim()) : null
}

// origin/<branch> is known locally.
export async function isUpToDate($: EngineInterface, root: string, branch: string): Promise<boolean> {
  const run = await git($, root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])
  return run.exitCode === 0
}

async function worktreePath($: EngineInterface, root: string, tag: string): Promise<string> {
  return `${await commonDir($, root)}/ez-flow/${tag}`
}

// The repository's .git, shared by the clone and its worktrees, as an absolute path.
export async function commonDir($: EngineInterface, root: string): Promise<string> {
  const run = await git($, root, ['rev-parse', '--git-common-dir'])
  const common = run.stdout.trim() || '.git'
  return common.startsWith('/') ? common : `${root}/${common}`
}

// Our entry in `git worktree list --porcelain`: null if not listed, else whether git marks it prunable.
function entryOf(porcelain: string, path: string): { isPrunable: boolean } | null {
  const entry = porcelain.split('\n\n').map(lines).find(block => block[0] === `worktree ${path}`)
  return entry ? { isPrunable: entry.some(line => line.startsWith('prunable')) } : null
}

async function addWorktree($: EngineInterface, root: string, path: string, mainBranch: string): Promise<Ran> {
  const args = ['worktree', 'add', '--detach', path, `origin/${mainBranch}`]
  const added = await git($, root, args, LONG)
  if (added.exitCode === 0 || !/already registered/i.test(added.stderr)) return added
  return git($, root, ['worktree', 'add', '-f', '--detach', path, `origin/${mainBranch}`], LONG)
}

// <git-common-dir>/ez-flow/<tag>, detached on origin/<main>; one left by an earlier run is reused, or replaced if prunable.
export async function prepareWorktree($: EngineInterface, root: string, tag: string, mainBranch: string): Promise<string> {
  const path = await worktreePath($, root, tag)
  const entry = entryOf((await git($, root, ['worktree', 'list', '--porcelain'])).stdout, path)
  if (entry?.isPrunable === false) return path
  if (entry?.isPrunable) await removeWorktree($, root, path)
  const added = await addWorktree($, root, path, mainBranch)
  const error = errorLine(added.stderr) || 'git worktree add a échoué'
  if (added.exitCode !== 0) throw new Error(error.includes(path) ? error : `${error} (${path})`)
  return path
}

export async function removeWorktree($: EngineInterface, root: string, path: string): Promise<void> {
  await git($, root, ['worktree', 'remove', '--force', path])
}

// The run's worktree removed, wherever it is (temporary: nothing is undone on the repository).
export async function dropWorktree($: EngineInterface, root: string, tag: string): Promise<void> {
  await removeWorktree($, root, await worktreePath($, root, tag))
}

// HEAD detached on a commit (the run's own merge, to tag it).
export async function detachOn($: EngineInterface, wt: string, commit: string): Promise<Done> {
  return done(await git($, wt, ['checkout', '--detach', '--end-of-options', commit]))
}

// The commit is in origin/<branch> as last fetched.
export async function isIn($: EngineInterface, root: string, commit: string, branch: string): Promise<boolean> {
  return (await git($, root, ['merge-base', '--is-ancestor', commit, `refs/remotes/origin/${branch}`])).exitCode === 0
}

// HEAD detached on origin/<branch>: no local branch is ever created, moved or left.
export async function detachAt($: EngineInterface, wt: string, branch: string): Promise<Done> {
  return done(await git($, wt, ['checkout', '--detach', '--end-of-options', `origin/${branch}`]))
}

// A worktree left by an earlier try: its merge given up (nothing to give up is fine), its files back to HEAD.
export async function cleanWorktree($: EngineInterface, wt: string): Promise<Done> {
  await git($, wt, ['merge', '--abort'])
  return done(await git($, wt, ['reset', '--hard']))
}

// origin/<source>, or the commit given, merged on HEAD, the message naming the target since HEAD is detached.
export async function mergeInto($: EngineInterface, wt: string, source: string, target: string, commit?: string): Promise<Done> {
  const from = commit ?? `origin/${source}`
  const ref = commit === undefined ? `refs/remotes/origin/${source}` : `${commit}^{commit}`
  const remote = await git($, wt, ['rev-parse', '--verify', '--quiet', '--end-of-options', ref])
  if (remote.exitCode !== 0) return { ok: false, error: `${from} introuvable` }
  const message = `Merge branch '${source}' into '${target}'`
  const merged = await git($, wt, ['merge', '--no-ff', '-m', message, '--end-of-options', from], LONG)
  if (merged.exitCode === 0) return { ok: true }
  const conflict = await unmerged($, wt)
  return conflict.length > 0 ? { ok: false, conflict } : done(merged)
}

export async function unmerged($: EngineInterface, wt: string): Promise<string[]> {
  return lines((await git($, wt, ['diff', '--name-only', '--diff-filter=U'])).stdout)
}

// The merge under way committed, once its conflicts are settled; nothing to do when it already is. Committed here and not
// by Claude: the repository's pre-commit hook fails in this worktree, or checks the main checkout's files instead.
export async function concludeMerge($: EngineInterface, wt: string): Promise<Done> {
  const mergeHead = await git($, wt, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
  return mergeHead.exitCode === 0 ? done(await git($, wt, ['commit', '-a', '--no-edit'], LONG)) : { ok: true }
}

// HEAD pushed onto origin/<branch> by an explicit refspec; refused as origin moved on, Reprendre fetches it again.
export async function pushHead($: EngineInterface, wt: string, branch: string): Promise<Done> {
  const pushed = await git($, wt, ['push', 'origin', `HEAD:refs/heads/${branch}`], LONG)
  const result = done(pushed)
  if (result.ok || !/non-fast-forward|fetch first/.test(pushed.stderr)) return result
  return { ok: false, error: `${'error' in result ? result.error : ''} — origin a avancé : Reprendre relira la branche` }
}

export async function pushTag($: EngineInterface, wt: string, tag: string): Promise<Done> {
  return done(await git($, wt, ['push', 'origin', `refs/tags/${tag}`], LONG))
}

export async function tagHead($: EngineInterface, wt: string, tag: string): Promise<Done> {
  return done(await git($, wt, ['tag', '-a', '-m', tag, '--end-of-options', tag]))
}

export async function head($: EngineInterface, wt: string): Promise<string> {
  return (await git($, wt, ['rev-parse', 'HEAD'])).stdout.trim()
}
