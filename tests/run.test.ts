import { expect, test } from 'claude-code/testing'
import type { EngineInterface, McpToolResult, ModelCompleteRequest, ModelCompleteResult, ProcessRunInit, ProcessRunResult } from 'claude-code'

import type { Config } from '../hooks/config'
import { readConfig } from '../hooks/config'
import type { Mr } from '../hooks/mrs'
import { askConflictFix, loadRun, missingChangelog, mrTitle, readTemplate, runStep, saveRun, writeChangelog } from '../hooks/run'
import type { Run } from '../hooks/steps'
import { nextStep, planRun, setStep, storeKey } from '../hooks/steps'

const ROOT = '/work/app'
const cfg = readConfig({
  atlassianServer: 'atlassian-example',
  jiraSite: 'example.atlassian.net',
  preprods: 'feature/deploy-preprod=In testing - Preprod 1',
})

const MR12: Mr = {
  iid: 12,
  title: 'Connexion',
  description: 'Corrige la connexion',
  sourceBranch: 'feature/PROJ-12-login',
  targetBranch: 'main',
  webUrl: 'https://gitlab.example.com/group/app/-/merge_requests/12',
  author: 'alice',
  ticket: 'PROJ-12',
}

const PIPELINE_URL = 'https://gitlab.example.com/group/app/-/pipelines/500'
const HEAD_SHA = 'abc123'
// An MR as GitLab reads it: its head commit and its head pipeline (null: none yet), on that commit unless told.
const mrHead = (status: string | null, sha = HEAD_SHA) => ({
  state: 'opened',
  target_branch: 'main',
  sha: HEAD_SHA,
  head_pipeline: status === null ? null : { sha, status, web_url: PIPELINE_URL },
})

const ran = (stdout: string, exitCode = 0): ProcessRunResult => ({
  exitCode,
  stdout,
  stderr: exitCode === 0 ? '' : 'error',
  isStdoutTruncated: false,
  isStderrTruncated: false,
})

const reply = (value: unknown): McpToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }], isError: false })

// Jira: from each state, the transitions offered as [id, target state].
const WORKFLOW: Record<string, [string, string][]> = {
  'En cours': [['21', 'A recetter'], ['31', 'Terminé']],
  'A recetter': [['31', 'Terminé']],
  Terminé: [],
}

type GitlabMr = { iid: number; source: string; target: string; web_url: string; description: string }

// A stand-in engine: the test's own hooks cannot reach $.process.run (the scan lists no calls), so runStep gets this one.
// git and glab follow a small repository and GitLab project; Jira follows WORKFLOW; the store, Claude and the prompt are recorded.
function world(conflictOn: string[] = []) {
  const s = {
    lines: [] as string[],
    stdins: [] as Array<{ line: string; body: unknown }>,
    remote: new Set(['main', 'develop', 'feature/PROJ-12-login']),
    tags: ['3.12.0'],
    head: 'HEAD',
    mergeHead: false,
    unmerged: [] as string[],
    commitError: null as string | null,
    commits: { 'refs/remotes/origin/hotfix/3.12.1': HEAD_SHA } as Record<string, string>,
    targets: {} as Record<string, string>,
    sleeps: [] as number[],
    localTags: {} as Record<string, string>,
    // The run's MR (!90) with its head pipeline passed on its head commit.
    read: { '90': mrHead('success') } as Record<string, unknown>,
    mrs: [] as GitlabMr[],
    tickets: { 'PROJ-12': 'En cours' } as Record<string, string>,
    // Worktrees git lists, true once their folder is gone (prunable).
    worktrees: new Map<string, boolean>(),
    // Per branch, how many fetches a third party pushes right after; their push makes ours non-fast-forward until fetched again.
    races: {} as Record<string, number>,
    stale: new Set<string>(),
    fetchError: null as string | null,
    // Commits merge-base finds outside origin's branch.
    outside: new Set<string>(),
    // Refs left by an earlier fetch for branches origin no longer has; the merge path rev-list walks.
    local: new Set<string>(),
    path: [] as string[],
    // MRs as GitLab gives them once a branch is pushed.
    onPush: {} as Record<string, unknown>,
    approved: {} as Record<string, boolean>,
    store: new Map<string, unknown>(),
    prompts: [] as string[],
    asked: [] as ModelCompleteRequest[],
    // The clock as $.clock.now reads it.
    now: 0,
    answer: { isAnswered: true, text: '```markdown\n## 3.12.1\n- PROJ-12\n```' } as unknown as ModelCompleteResult,
  }
  const git = (args: string[]): ProcessRunResult => {
    const line = args.join(' ')
    if (line === 'rev-parse --git-common-dir') return ran('.git\n')
    if (/^rev-parse --verify --quiet refs\/remotes\/origin\/.+\^\{commit\}$/.test(line)) return commit(line.slice(27, -9))
    if (line.startsWith('rev-parse --verify --quiet refs/remotes/origin/')) return ran('', s.remote.has(line.slice(47)) || s.local.has(line.slice(47)) ? 0 : 1)
    if (line.startsWith('ls-remote --heads origin ')) return s.fetchError !== null ? { ...ran('', 128), stderr: s.fetchError } : ran(heads(args.slice(3)))
    if (line.startsWith('rev-list --ancestry-path ')) return ran(s.path.join('\n'))
    if (line === 'rev-parse --verify --quiet MERGE_HEAD') return ran('', s.mergeHead ? 0 : 1)
    if (line === 'rev-parse --abbrev-ref HEAD') return ran(`${s.head}\n`)
    if (line === 'rev-parse HEAD') return ran('abc123\n')
    if (line.startsWith('rev-parse --verify --quiet refs/tags/')) return localTag(line.slice(37, -'^{commit}'.length))
    if (line.startsWith('rev-parse --verify --quiet ') && line.endsWith('^{commit}')) return commit(line.slice(27, -9).replace(/^--end-of-options /, ''))
    if (line === 'diff --name-only --diff-filter=U') return ran(s.unmerged.join('\n'))
    if (line.startsWith('commit ') && s.commitError !== null) return { ...ran('', 128), stderr: s.commitError }
    if (line.startsWith('for-each-ref')) return ran(s.tags.join('\n'))
    if (line === 'worktree list --porcelain') return ran(listed())
    if (line.startsWith('merge-base --is-ancestor ')) return ran('', s.outside.has(args[2] ?? '') ? 1 : 0)
    if (line.startsWith('worktree add ')) s.worktrees.set(args.at(-2) ?? '', false)
    if (line.startsWith('worktree remove --force ')) s.worktrees.delete(args.at(-1) ?? '')
    if (line.startsWith('fetch --no-tags origin ')) return fetched(args.slice(3))
    if (line.startsWith('push origin HEAD:refs/heads/') && s.stale.has(line.slice(28))) return rejected(line.slice(28))
    if (line.startsWith('checkout --detach --end-of-options origin/')) s.head = line.slice(42)
    if (line.startsWith('push origin HEAD:refs/heads/')) pushed(line.slice(28))
    if (line.startsWith('merge ') && conflictOn.some(source => line.endsWith(source))) return conflict()
    return ran('')
  }
  const listed = () => [...s.worktrees].map(([path, isGone]) => `worktree ${path}\nHEAD abc123\ndetached${isGone ? '\nprunable gitdir file points to non-existent location' : ''}\n`).join('\n')
  const heads = (refs: string[]) => refs.filter(ref => s.remote.has(ref.slice('refs/heads/'.length))).map(ref => `abc123\t${ref}`).join('\n')
  const fetched = (refspecs: string[]): ProcessRunResult => {
    if (s.fetchError !== null) return { ...ran('', 128), stderr: s.fetchError }
    const branches = refspecs.map(one => one.slice('+refs/heads/'.length, one.indexOf(':')))
    const missing = branches.find(branch => !s.remote.has(branch))
    if (missing !== undefined) return { ...ran('', 128), stderr: `fatal: couldn't find remote ref refs/heads/${missing}` }
    for (const branch of branches) {
      s.stale.delete(branch)
      if ((s.races[branch] ?? 0) > 0) (s.races[branch] = (s.races[branch] ?? 0) - 1), s.stale.add(branch)
    }
    return ran('')
  }
  const rejected = (branch: string): ProcessRunResult => ({ ...ran('', 1), stderr: ` ! [rejected]        HEAD -> ${branch} (non-fast-forward)` })
  // GitLab marks an MR moved onto a branch merged once that branch is pushed.
  const pushed = (branch: string) => {
    s.remote.add(branch)
    Object.entries(s.targets).filter(([, target]) => target === branch).forEach(([iid]) => (s.read[iid] = { state: 'merged', target_branch: branch }))
    Object.assign(s.read, s.onPush)
  }
  const commit = (ref: string): ProcessRunResult => {
    const sha = ref === 'MERGE_HEAD' && !s.mergeHead ? undefined : s.commits[ref]
    return sha === undefined ? ran('', 1) : ran(`${sha}\n`)
  }
  const localTag = (tag: string): ProcessRunResult => {
    const sha = s.localTags[tag]
    return sha === undefined ? ran('', 1) : ran(`${sha}\n`)
  }
  const conflict = (): ProcessRunResult => {
    s.mergeHead = true
    s.unmerged = ['a.php']
    return ran('', 1)
  }
  const glab = (args: string[], stdin: string | undefined): ProcessRunResult => {
    const line = args.join(' ')
    const body = stdin === undefined ? null : (JSON.parse(stdin) as Record<string, unknown>)
    if (body !== null) s.stdins.push({ line, body })
    if (line === 'repo view -F json') return ran('{"id":7}')
    if (line === 'api user') return ran('{"id":5}')
    const iid = /^api projects\/7\/merge_requests\/(\d+)$/.exec(line)?.[1]
    if (iid !== undefined) return ran(JSON.stringify(s.read[iid] ?? { state: 'opened', target_branch: 'main' }))
    const approving = /^api projects\/7\/merge_requests\/(\d+)\/approvals$/.exec(line)?.[1]
    if (approving !== undefined) return ran(JSON.stringify({ approved: s.approved[approving] ?? true }))
    if (line === 'api projects/7') return ran('{"permissions":{"project_access":{"access_level":40}}}')
    if (line.startsWith('api projects/7/protected_branches/')) return ran('{"push_access_levels":[{"access_level":40}]}')
    if (line.startsWith('api projects/7/merge_requests?state=opened&source_branch=')) return ran(JSON.stringify(found(line)))
    if (line.startsWith('api -X POST projects/7/merge_requests')) return ran(JSON.stringify(created(body ?? {})))
    if (line.startsWith('api -X PUT projects/7/merge_requests/')) described(line, body ?? {})
    return ran('{}')
  }
  const found = (line: string) => {
    const query = new URLSearchParams(line.slice(line.indexOf('?') + 1))
    return s.mrs.filter(mr => mr.source === query.get('source_branch') && mr.target === query.get('target_branch'))
  }
  const created = (body: Record<string, unknown>) => {
    const mr = { iid: 90 + s.mrs.length, source: String(body.source_branch), target: String(body.target_branch), web_url: `https://gitlab.example.com/group/app/-/merge_requests/${90 + s.mrs.length}`, description: String(body.description) }
    s.mrs.push(mr)
    return mr
  }
  const described = (line: string, body: Record<string, unknown>) => {
    const iid = /merge_requests\/(\d+) /.exec(line)?.[1] ?? ''
    if (typeof body.target_branch === 'string') s.targets[iid] = body.target_branch
    const mr = s.mrs.find(one => line.includes(`/merge_requests/${one.iid} `))
    if (mr !== undefined && typeof body.description === 'string') mr.description = body.description
  }
  const run = async (argv: readonly string[], init?: ProcessRunInit) => {
    s.lines.push(argv.join(' '))
    const [tool, ...args] = argv
    return tool === 'git' ? git(args) : glab(args, init?.stdin)
  }
  const call = async (_server: string, tool: string, args: Record<string, unknown> = {}) => {
    const key = String(args.issueIdOrKey ?? (args.inputs as { issueIdOrKey?: string } | undefined)?.issueIdOrKey ?? '')
    const state = s.tickets[key] ?? ''
    const category = state === 'Terminé' ? 'done' : 'indeterminate'
    if (tool === 'getJiraIssue') return reply({ fields: { summary: `Titre ${key}`, status: { name: state, statusCategory: { key: category } } } })
    const offered = WORKFLOW[state] ?? []
    if (tool === 'executeRead') return reply({ data: { transitions: offered.map(([id, to]) => ({ id, name: to, to: { name: to, statusCategory: { key: to === 'Terminé' ? 'done' : 'indeterminate' } } })) } })
    s.tickets[key] = offered.find(([id]) => id === args.transitionId)?.[1] ?? state
    return reply({ success: true })
  }
  const engine = {
    process: { run },
    mcp: { call },
    store: {
      get: async (key: string) => s.store.get(key),
      set: async (key: string, value: unknown) => void s.store.set(key, JSON.parse(JSON.stringify(value))),
      delete: async (key: string) => void s.store.delete(key),
      keys: async () => [...s.store.keys()],
    },
    model: { complete: async (request: ModelCompleteRequest) => (s.asked.push(request), s.answer) },
    prompt: { submit: async (input: { text: string }) => (s.prompts.push(input.text), { text: input.text }) },
    clock: { sleep: async (ms: number) => void s.sleeps.push(ms), now: async () => s.now },
  } as unknown as EngineInterface
  return { engine, s }
}

// Every step pressed in turn, the changelog written by Claude when it waits for it; stops on a step not done.
async function walk(engine: EngineInterface, start: Run, config: Config): Promise<Run> {
  let run = start
  for (let turn = 0; turn < 40; turn += 1) {
    const step = nextStep(run)
    if (step === null || (step.state !== 'todo' && step.state !== 'running')) return run
    for (let which = missingChangelog(run); step.id === 'changelog' && which !== null; which = missingChangelog(run)) {
      const before = run
      run = await writeChangelog(engine, run, config, which)
      if (run[which] === null || run === before) break
    }
    run = await runStep(engine, ROOT, run, config)
  }
  return run
}

// Each needle found after the previous one.
function inOrder(lines: string[], needles: string[]): string[] {
  let from = 0
  const missing: string[] = []
  for (const needle of needles) {
    const at = lines.findIndex((line, index) => index >= from && line.includes(needle))
    if (at < 0) missing.push(needle)
    from = at < 0 ? from : at + 1
  }
  return missing
}

const WT = `${ROOT}/.git/ez-flow/3.12.1`
const hotfix = () => planRun('hotfix', '3.12.1', [MR12], cfg, null, 0)

// The steps before `id` done, the worktree in place.
function doneUntil(run: Run, id: string): Run {
  const at = run.steps.findIndex(step => step.id === id)
  const steps = run.steps.map((step, index) => (index < at ? { ...step, state: 'done' as const } : step))
  return { ...run, steps, worktree: `${ROOT}/.git/ez-flow/${run.tag}`, technical: 'x', business: 'y' }
}

const changes = (s: { lines: string[] }) => s.lines.filter(line => line.startsWith('git checkout') || line.startsWith('git merge'))

test('a whole hotfix with one MR', async () => {
  const { engine, s } = world()
  const run = await walk(engine, hotfix(), cfg)
  expect(run.steps.map(step => step.state).every(state => state === 'done')).toBe(true)
  expect(inOrder(s.lines, [
    `git worktree add --detach ${WT} origin/main`,
    'git merge --abort',
    'git reset --hard',
    'git checkout --detach --end-of-options origin/main',
    'git push origin HEAD:refs/heads/hotfix/3.12.1',
    'git checkout --detach --end-of-options origin/hotfix/3.12.1',
    "git merge --no-ff -m Merge branch 'feature/PROJ-12-login' into 'hotfix/3.12.1' --end-of-options origin/feature/PROJ-12-login",
    'git push origin HEAD:refs/heads/hotfix/3.12.1',
    'git checkout --detach --end-of-options origin/main',
    "git merge --no-ff -m Merge branch 'hotfix/3.12.1' into 'main' --end-of-options origin/hotfix/3.12.1",
    'git push origin HEAD:refs/heads/main',
    'git merge-base --is-ancestor abc123 refs/remotes/origin/main',
    'git checkout --detach --end-of-options abc123',
    'git tag -a -m 3.12.1 --end-of-options 3.12.1',
    'git push origin refs/tags/3.12.1',
    'git checkout --detach --end-of-options origin/develop',
    "git merge --no-ff -m Merge branch 'hotfix/3.12.1' into 'develop' --end-of-options origin/hotfix/3.12.1",
    'git push origin HEAD:refs/heads/develop',
    `git worktree remove --force ${WT}`,
  ])).toEqual([])
  const gits = s.lines.filter(line => line.startsWith('git '))
  expect(gits.filter(line => /^git (checkout|switch) (?!--detach )|^git branch|^git push origin (?!HEAD:refs\/heads\/|refs\/tags\/)/.test(line))).toEqual([])
  const retargeted = s.lines.indexOf('glab api -X PUT projects/7/merge_requests/12 --input - -H Content-Type: application/json')
  const merged = s.lines.findIndex(line => line.includes("Merge branch 'feature/PROJ-12-login'"))
  const deleted = s.lines.indexOf('glab api -X DELETE projects/7/repository/branches/feature%2FPROJ-12-login')
  expect(retargeted).toBeGreaterThan(-1)
  expect(retargeted).toBeLessThan(merged)
  expect(deleted).toBeGreaterThan(merged)
  expect(s.stdins.find(one => one.line.includes('merge_requests/12'))?.body).toEqual({ target_branch: 'hotfix/3.12.1' })
  expect(s.tickets['PROJ-12']).toBe('Terminé')
  expect(run.moved).toEqual([{ key: 'PROJ-12', from: 'En cours', to: 'Terminé' }])
  expect(run.technical).toBe('## 3.12.1\n- PROJ-12')
  expect(run.mrUrl).toBe('https://gitlab.example.com/group/app/-/merge_requests/90')
  expect(s.asked[0]?.model).toBe('sonnet')
  expect(String(s.asked[0]?.prompt)).toContain('PROJ-12 — Titre PROJ-12 — https://example.atlassian.net/browse/PROJ-12')
  expect(s.stdins.find(one => one.line.startsWith('api -X POST'))?.body).toEqual({
    source_branch: 'hotfix/3.12.1',
    target_branch: 'main',
    title: '🔥 Hotfix/3.12.1',
    description: '## 3.12.1\n- PROJ-12\n\n## Changelog métier\n\n```markdown\n## 3.12.1\n- PROJ-12\n```',
    assignee_ids: [5],
  })
  expect(s.store.get(storeKey(ROOT))).toEqual(run)
  expect(run.worktree).toBe(null)
  expect(s.lines).toContain('glab api projects/7/merge_requests/90')
  expect(run.mrAt).toBe(0)
  expect(run.pipelineSha).toBe(HEAD_SHA)
})

const atPipeline = (): Run => ({ ...doneUntil(hotfix(), 'pipeline'), mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/90', mrAt: 0 })
const pipelineOf = (run: Run) => run.steps.find(step => step.id === 'pipeline')

test('the pipeline step reads the MR head pipeline: going is awaited, manual or skipped passes, canceled stops', async () => {
  const { engine, s } = world()
  s.read['90'] = mrHead('running')
  let run = await runStep(engine, ROOT, atPipeline(), cfg)
  expect(pipelineOf(run)).toMatchObject({ state: 'running', detail: null })
  expect(run.pipeline).toEqual({ status: 'running', webUrl: PIPELINE_URL })
  expect(run.pipelineSha).toBeUndefined()
  for (const status of ['manual', 'skipped']) {
    s.read['90'] = mrHead(status)
    run = await runStep(engine, ROOT, atPipeline(), cfg)
    expect(pipelineOf(run)?.state).toBe('done')
    expect(run.pipelineSha).toBe(HEAD_SHA)
  }
  s.read['90'] = mrHead('canceled')
  run = await runStep(engine, ROOT, atPipeline(), cfg)
  expect(pipelineOf(run)).toMatchObject({ state: 'failed', detail: `Pipeline canceled : ${PIPELINE_URL}` })
})

test('a head pipeline on another commit than the MR head, or none, is awaited like no pipeline', async () => {
  const { engine, s } = world()
  s.read['90'] = mrHead('success', 'old456')
  let run = await runStep(engine, ROOT, atPipeline(), cfg)
  expect(pipelineOf(run)?.state).toBe('running')
  expect(run.pipeline).toBe(null)
  s.read['90'] = mrHead(null)
  run = await runStep(engine, ROOT, run, cfg)
  expect(pipelineOf(run)?.state).toBe('running')
})

test('no pipeline: awaited 5 minutes after the MR creation, then the step passes on the MR head', async () => {
  const { engine, s } = world()
  s.read['90'] = mrHead(null)
  s.now = 4 * 60_000
  let run = await runStep(engine, ROOT, atPipeline(), cfg)
  expect(pipelineOf(run)?.state).toBe('running')
  s.now = 5 * 60_000
  run = await runStep(engine, ROOT, run, cfg)
  expect(pipelineOf(run)?.state).toBe('done')
  expect(run.pipeline).toBe(null)
  expect(run.pipelineSha).toBe(HEAD_SHA)
})

test('merge-main refuses a run branch moved since the pipeline passed: the pipeline step is to do again', async () => {
  const { engine, s } = world()
  s.commits['refs/remotes/origin/hotfix/3.12.1'] = 'def789'
  s.remote.add('hotfix/3.12.1')
  const run = await runStep(engine, ROOT, { ...doneUntil(hotfix(), 'merge-main'), pipelineSha: HEAD_SHA }, cfg)
  const detail = 'hotfix/3.12.1 a reçu des commits après le pipeline : Reprendre relira le pipeline'
  expect(run.steps.find(step => step.id === 'merge-main')).toMatchObject({ state: 'failed', detail })
  expect(nextStep(run)).toMatchObject({ id: 'pipeline', state: 'todo', detail })
  expect(run.pipelineSha).toBeUndefined()
  expect(s.lines.some(line => line.startsWith('git merge '))).toBe(false)
})

test('a release to preprod', async () => {
  const { engine, s } = world()
  const preprod = cfg.preprods[0] ?? null
  const start = planRun('preprod', '3.13.0-rc0', [{ ...MR12, targetBranch: 'develop' }], cfg, preprod, 0)
  const run = await walk(engine, start, cfg)
  expect(run.steps.map(step => step.state).every(state => state === 'done')).toBe(true)
  expect(s.lines).not.toContain('git push origin HEAD:refs/heads/main')
  expect(s.lines).not.toContain('git push origin HEAD:refs/heads/develop')
  expect(s.lines.some(line => line.includes(' DELETE '))).toBe(false)
  expect(s.stdins.some(one => 'target_branch' in (one.body as object) && one.line.includes('-X PUT'))).toBe(false)
  expect(s.stdins.find(one => one.line.includes('merge_requests/12'))?.body).toEqual({ add_labels: 'In testing - Preprod 1' })
  expect(s.stdins.find(one => one.line.startsWith('api -X POST'))?.body).toEqual({
    source_branch: 'feature/deploy-preprod',
    target_branch: 'develop',
    title: 'Draft: 👷 Deploy feature/deploy-preprod',
    description: '',
    assignee_ids: [5],
  })
  expect(s.mrs[0]?.description).toBe('\n\n## 3.13.0-rc0\n\n## 3.12.1\n- PROJ-12\n\n## Changelog métier\n\n```markdown\n## 3.12.1\n- PROJ-12\n```')
  expect(inOrder(s.lines, [
    'git checkout --detach --end-of-options origin/develop',
    'git push origin HEAD:refs/heads/feature/deploy-preprod',
    'git checkout --detach --end-of-options origin/feature/deploy-preprod',
    "git merge --no-ff -m Merge branch 'feature/PROJ-12-login' into 'feature/deploy-preprod'",
    'git push origin HEAD:refs/heads/feature/deploy-preprod',
    'git checkout --detach --end-of-options abc123',
    'git tag -a -m 3.13.0-rc0 --end-of-options 3.13.0-rc0',
    'git push origin refs/tags/3.13.0-rc0',
    `git worktree remove --force ${ROOT}/.git/ez-flow/3.13.0-rc0`,
  ])).toEqual([])
  expect(s.tickets['PROJ-12']).toBe('A recetter')
  expect(run.worktree).toBe(null)
})

test('a conflict on an MR, Claude asked, then resumed', async () => {
  const { engine, s } = world(['origin/feature/PROJ-12-login'])
  let run = await walk(engine, hotfix(), cfg)
  expect(nextStep(run)).toEqual({ id: 'mr:12', label: 'Merger !12 dans hotfix/3.12.1 et supprimer sa branche', state: 'conflict', detail: 'a.php' })
  await askConflictFix(engine, run, cfg)
  expect(s.prompts).toEqual([
    [
      `ez-flow : le merge de feature/PROJ-12-login dans hotfix/3.12.1 est en conflit dans le worktree ${WT}.`,
      'Fichiers en conflit : a.php.',
      `Résous les conflits dans ce worktree uniquement, puis indexe-les avec \`git -C ${WT} add\`. Ne commite pas et ne pousse rien : ez-flow s'en charge au clic sur Reprendre.`,
      'Rends compte ensuite : les fichiers touchés et, pour chacun, le choix fait et pourquoi.',
    ].join('\n'),
  ])
  const pushes = () => s.lines.filter(line => line === 'git push origin HEAD:refs/heads/hotfix/3.12.1').length
  expect(pushes()).toBe(1)
  run = await runStep(engine, ROOT, run, cfg)
  expect(nextStep(run)?.state).toBe('conflict')
  expect(nextStep(run)?.detail).toBe('a.php')
  expect(pushes()).toBe(1)
  expect(s.lines).not.toContain(CONCLUDE)
  s.unmerged = []
  s.commits = UNDER_WAY
  const merges = s.lines.filter(line => line.startsWith('git merge')).length
  run = await runStep(engine, ROOT, run, cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  expect(pushes()).toBe(2)
  expect(s.lines.indexOf(CONCLUDE)).toBeLessThan(s.lines.lastIndexOf('git push origin HEAD:refs/heads/hotfix/3.12.1'))
  expect(s.lines).toContain(CONCLUDE)
  expect(s.lines.filter(line => line.startsWith('git merge')).length).toBe(merges)
  expect(s.lines.at(-1)).toBe('glab api -X DELETE projects/7/repository/branches/feature%2FPROJ-12-login')
})

test('a merge git refuses to commit keeps its resolution for the next press, nothing pushed', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.commits = UNDER_WAY
  s.mergeHead = true
  s.commitError = 'fatal: unable to auto-detect email address'
  const run = await runStep(engine, ROOT, setStep(doneUntil(hotfix(), 'mr:12'), 'mr:12', 'conflict'), cfg)
  expect(nextStep(run)).toMatchObject({ id: 'mr:12', state: 'conflict', detail: 'fatal: unable to auto-detect email address' })
  expect(s.lines.some(line => line.startsWith('git push'))).toBe(false)
})

test('a conflicted merge aborted instead of resolved fails on Reprendre, nothing pushed', async () => {
  const { engine, s } = world(['origin/feature/PROJ-12-login'])
  let run = await walk(engine, hotfix(), cfg)
  expect(nextStep(run)?.state).toBe('conflict')
  const pushes = () => s.lines.filter(line => line === 'git push origin HEAD:refs/heads/hotfix/3.12.1').length
  const before = pushes()
  s.mergeHead = false
  s.unmerged = []
  s.commits = { HEAD: 't1', 'origin/hotfix/3.12.1': 't1', 'origin/feature/PROJ-12-login': 's1' }
  run = await runStep(engine, ROOT, run, cfg)
  expect(nextStep(run)).toMatchObject({
    id: 'mr:12',
    state: 'failed',
    detail: "Le merge de feature/PROJ-12-login dans hotfix/3.12.1 n'est plus dans le worktree : relancez l'étape",
  })
  expect(pushes()).toBe(before)
  expect(s.lines.some(line => line.startsWith('glab api -X DELETE'))).toBe(false)
})

test('a saved run resumes on its first step not done', async () => {
  const { engine, s } = world()
  const saved = { ...setStep(setStep(hotfix(), 'check', 'done'), 'branch', 'done'), worktree: WT }
  s.remote.add('hotfix/3.12.1')
  s.head = 'hotfix/3.12.1'
  s.worktrees.set(WT, false)
  await saveRun(engine, ROOT, saved)
  const loaded = await loadRun(engine, ROOT)
  expect(loaded).toEqual(saved)
  const run = await runStep(engine, ROOT, loaded ?? saved, cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  expect(s.lines.some(line => line.startsWith('git worktree add'))).toBe(false)
  expect(s.lines).not.toContain('git checkout --detach --end-of-options origin/main')
  expect(s.lines.some(line => line.startsWith('git fetch --prune'))).toBe(false)
})

test('loadRun gives null for a stored value that is not a run', async () => {
  const { engine, s } = world()
  s.store.set(storeKey(ROOT), { kind: 'hotfix', steps: 'x' })
  expect(await loadRun(engine, ROOT)).toBe(null)
  expect(await loadRun(engine, '/elsewhere')).toBe(null)
})

test('a Claude error leaves the changelog step failed', async () => {
  const { engine, s } = world()
  s.answer = { isAnswered: false, reason: 'api-error', status: 500, error: 'server_error' } as unknown as ModelCompleteResult
  const run = await writeChangelog(engine, hotfix(), cfg, 'technical')
  expect(run.technical).toBe(null)
  expect(run.steps.find(step => step.id === 'changelog')).toMatchObject({ state: 'failed', detail: "Claude n'a pas rédigé le changelog (api-error)" })
})

test('the changelog step waits for its text', async () => {
  const { engine } = world()
  const ready = setStep(setStep(setStep(hotfix(), 'check', 'done'), 'branch', 'done'), 'mr:12', 'done')
  const waiting = await runStep(engine, ROOT, ready, cfg)
  expect(nextStep(waiting)).toMatchObject({ id: 'changelog', state: 'todo' })
  const technical = await runStep(engine, ROOT, { ...waiting, technical: 'texte' }, cfg)
  expect(nextStep(technical)).toMatchObject({ id: 'changelog', state: 'todo' })
  const written = await runStep(engine, ROOT, { ...technical, business: 'métier' }, cfg)
  expect(written.steps.find(step => step.id === 'changelog')?.state).toBe('done')
})

test('a check that finds what is missing', async () => {
  const { engine, s } = world()
  s.remote.delete('develop')
  s.tags.push('3.12.1')
  const run = await runStep(engine, ROOT, hotfix(), cfg)
  expect(nextStep(run)).toMatchObject({ id: 'check', state: 'failed', detail: 'origin/develop introuvable ; Ce tag existe déjà' })
})

test('a check that finds the tag left in the clone, absent from origin', async () => {
  const { engine, s } = world()
  s.localTags['3.12.1'] = 'def456'
  const run = await runStep(engine, ROOT, hotfix(), cfg)
  expect(nextStep(run)).toMatchObject({ id: 'check', state: 'failed', detail: 'Le tag 3.12.1 existe en local, pas sur origin : supprimez-le (git tag -d 3.12.1)' })
})

test('readTemplate picks Default.md, else the option, else nothing', async () => {
  const listing = '.gitlab/merge_request_templates/Bug.md\n.gitlab/merge_request_templates/Default.md\n'
  const lines: string[] = []
  const run = async (argv: readonly string[]) => {
    lines.push(argv.join(' '))
    return ran(argv[1] === 'ls-tree' ? listing : `contenu de ${argv[2]}`)
  }
  const engine = { process: { run } } as unknown as EngineInterface
  expect(await readTemplate(engine, ROOT, cfg)).toBe('contenu de origin/develop:.gitlab/merge_request_templates/Default.md')
  expect(await readTemplate(engine, ROOT, { ...cfg, mrTemplate: 'docs/mr.md' })).toBe('contenu de origin/develop:docs/mr.md')
  const empty = { process: { run: async () => ran('', 128) } } as unknown as EngineInterface
  expect(await readTemplate(empty, ROOT, cfg)).toBe('')
})

test('a tag already put on HEAD is only pushed', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.localTags['3.12.1'] = 'abc123'
  const run = await runStep(engine, ROOT, doneUntil(hotfix(), 'tag'), cfg)
  expect(run.steps.find(step => step.id === 'tag')?.state).toBe('done')
  expect(s.lines.some(line => line.startsWith('git tag -a'))).toBe(false)
  expect(s.lines).toContain('git push origin refs/tags/3.12.1')
})

test('a tag already put on another commit stops the step', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.localTags['3.12.1'] = 'def456'
  const run = await runStep(engine, ROOT, doneUntil(hotfix(), 'tag'), cfg)
  expect(nextStep(run)).toMatchObject({ id: 'tag', state: 'failed', detail: 'Le tag 3.12.1 existe déjà sur def456, HEAD est sur abc123' })
  expect(s.lines.some(line => line.startsWith('git tag -a') || line === 'git push origin refs/tags/3.12.1')).toBe(false)
})

test('an MR step run again after its push does not move the merged MR', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.read['12'] = { state: 'merged', target_branch: 'hotfix/3.12.1' }
  // GitLab deleted the source on merge: fetching it would fail, so it is left out.
  s.remote.delete('feature/PROJ-12-login')
  s.local.add('feature/PROJ-12-login')
  const run = await runStep(engine, ROOT, setStep(doneUntil(hotfix(), 'mr:12'), 'mr:12', 'failed', 'x'), cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  expect(s.lines.filter(line => line.startsWith('git fetch'))).toEqual(['git fetch --no-tags origin +refs/heads/hotfix/3.12.1:refs/remotes/origin/hotfix/3.12.1'])
  expect(s.stdins.some(one => 'target_branch' in (one.body as object))).toBe(false)
})

test('the preprod MR description gets its tag section once', async () => {
  const { engine, s } = world()
  const preprod = cfg.preprods[0] ?? null
  const start = doneUntil(planRun('preprod', '3.13.0-rc0', [{ ...MR12, targetBranch: 'develop' }], cfg, preprod, 0), 'preprod-mr')
  s.mrs.push({ iid: 90, source: 'feature/deploy-preprod', target: 'develop', web_url: 'https://gitlab.example.com/group/app/-/merge_requests/90', description: 'avant\n\n## 3.13.0-rc0\n\nx' })
  const run = await runStep(engine, ROOT, start, cfg)
  expect(run.steps.find(step => step.id === 'preprod-mr')?.state).toBe('done')
  expect(s.lines.some(line => line.includes('-X PUT'))).toBe(false)
})

test('a new preprod tag replaces the sections of earlier tags, the MR text above them kept', async () => {
  const { engine, s } = world()
  const preprod = cfg.preprods[0] ?? null
  const start = { ...doneUntil(planRun('preprod', '3.13.0-rc2', [{ ...MR12, targetBranch: 'develop' }], cfg, preprod, 0), 'preprod-mr'), technical: 'tech', business: 'métier' }
  const earlier = 'avant\n\n## 3.13.0-rc0\n\nx\n\n## Commandes à jouer :\n- a\n\n## 3.13.0-rc1\n\ny\n\n## Changelog métier\n\n```markdown\nz\n```'
  s.mrs.push({ iid: 90, source: 'feature/deploy-preprod', target: 'develop', web_url: 'https://gitlab.example.com/group/app/-/merge_requests/90', description: earlier })
  const run = await runStep(engine, ROOT, start, cfg)
  expect(run.steps.find(step => step.id === 'preprod-mr')?.state).toBe('done')
  expect(s.mrs[0]?.description).toBe('avant\n\n## 3.13.0-rc2\n\ntech\n\n## Changelog métier\n\n```markdown\nmétier\n```')
})

// The merge of !12's branch into hotfix/3.12.1, as the detached worktree holds it.
const UNDER_WAY = { HEAD: 't1', 'origin/hotfix/3.12.1': 't1', MERGE_HEAD: 's1', 'origin/feature/PROJ-12-login': 's1' }
const CONCLUDE = 'git commit -a --no-edit'
const COMMITTED = { 'HEAD^1': 't1', 'origin/hotfix/3.12.1': 't1', 'HEAD^2': 's1', 'origin/feature/PROJ-12-login': 's1' }

test('a merge step left running with its merge under way is resumed, not redone', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.commits = UNDER_WAY
  s.mergeHead = true
  s.unmerged = ['a.php']
  const run = await runStep(engine, ROOT, setStep(doneUntil(hotfix(), 'mr:12'), 'mr:12', 'running'), cfg)
  expect(nextStep(run)).toMatchObject({ id: 'mr:12', state: 'conflict', detail: 'a.php' })
  expect(changes(s)).toEqual([])
})

test('a merge step left running with its merge done but not pushed goes on with the push', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.commits = COMMITTED
  s.targets['12'] = 'hotfix/3.12.1'
  const run = await runStep(engine, ROOT, setStep(doneUntil(hotfix(), 'mr:12'), 'mr:12', 'running'), cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  expect(s.lines).toContain('git push origin HEAD:refs/heads/hotfix/3.12.1')
  expect(changes(s)).toEqual([])
})

test('merge-develop left running on the head merge-main pushed is redone, its head not pushed onto develop', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.commits = { 'HEAD^1': 'm0', 'HEAD^2': 'h1', 'origin/main': 'm1', 'origin/hotfix/3.12.1': 'h1', 'origin/develop': 'd1' }
  const run = await runStep(engine, ROOT, setStep(doneUntil(hotfix(), 'merge-develop'), 'merge-develop', 'running'), cfg)
  expect(run.steps.find(step => step.id === 'merge-develop')?.state).toBe('done')
  expect(changes(s)).toEqual([
    'git checkout --detach --end-of-options origin/develop',
    "git merge --no-ff -m Merge branch 'hotfix/3.12.1' into 'develop' --end-of-options origin/hotfix/3.12.1",
  ])
})

test('an MR GitLab does not mark merged keeps its branch, the step failed', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.read['12'] = { state: 'opened', target_branch: 'hotfix/3.12.1' }
  const run = await runStep(engine, ROOT, doneUntil(hotfix(), 'mr:12'), cfg)
  expect(nextStep(run)).toMatchObject({
    id: 'mr:12',
    state: 'failed',
    detail: 'GitLab ne marque pas encore !12 mergée : feature/PROJ-12-login est gardée, reprenez plus tard',
  })
  expect(s.lines).toContain('git push origin HEAD:refs/heads/hotfix/3.12.1')
  expect(s.lines.some(line => line.includes(' DELETE '))).toBe(false)
  expect(s.sleeps).toEqual([1500, 1500, 1500, 1500])
})

test('an MR step without a worktree saves the one it prepares, so Claude can be asked about its conflict', async () => {
  const { engine, s } = world(['origin/feature/PROJ-12-login'])
  s.remote.add('hotfix/3.12.1')
  const run = await runStep(engine, ROOT, { ...doneUntil(hotfix(), 'mr:12'), worktree: null }, cfg)
  expect(nextStep(run)?.state).toBe('conflict')
  expect(run.worktree).toBe(WT)
  await askConflictFix(engine, run, cfg)
  expect(s.prompts[0]).toContain(`le merge de feature/PROJ-12-login dans hotfix/3.12.1 est en conflit dans le worktree ${WT}`)
})

test('a Claude error on the business changelog during the run fails the changelog step', async () => {
  const { engine, s } = world()
  s.answer = { isAnswered: false, reason: 'api-error' } as unknown as ModelCompleteResult
  const run = await writeChangelog(engine, { ...hotfix(), technical: 'texte' }, cfg, 'business')
  expect(run.business).toBe(null)
  expect(run.steps.find(step => step.id === 'changelog')).toMatchObject({ state: 'failed', detail: "Claude n'a pas rédigé le changelog (api-error)" })
})

test('a business changelog with a code block gets a longer fence in the MR description', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  const ready = { ...doneUntil(hotfix(), 'branch-mr'), technical: 'tech', business: 'a\n```sh\nb\n```' }
  await runStep(engine, ROOT, ready, cfg)
  const created = s.stdins.find(one => one.body !== null && (one.body as { description?: string }).description !== undefined)
  expect((created?.body as { description: string }).description).toBe('tech\n\n## Changelog métier\n\n````markdown\na\n```sh\nb\n```\n````')
})

test('a Claude error on the business changelog is kept apart, the changelog step untouched', async () => {
  const { engine, s } = world()
  s.answer = { isAnswered: false, reason: 'api-error', status: 500, error: 'server_error' } as unknown as ModelCompleteResult
  const finished = { ...hotfix(), steps: hotfix().steps.map(step => ({ ...step, state: 'done' as const })) }
  const run = await writeChangelog(engine, finished, cfg, 'business')
  expect(run.business).toBe(null)
  expect(run.businessError).toBe("Claude n'a pas rédigé le changelog (api-error)")
  expect(run.steps.find(step => step.id === 'changelog')).toMatchObject({ state: 'done', detail: null })
  s.answer = { isAnswered: true, text: 'Texte métier' } as unknown as ModelCompleteResult
  const again = await writeChangelog(engine, run, cfg, 'business')
  expect(again).toMatchObject({ business: 'Texte métier', businessError: null })
})

test('the MR template is read from the repository when the worktree is gone', async () => {
  const listing = '.gitlab/merge_request_templates/Default.md\n'
  const prompts: string[] = []
  const run = async (argv: readonly string[], init?: ProcessRunInit) => {
    if (init?.cwd !== ROOT) return ran('', 128)
    return ran(argv[1] === 'ls-tree' ? listing : 'Modèle du dépôt')
  }
  const complete = async (request: ModelCompleteRequest) => (prompts.push(String(request.prompt)), { isAnswered: true, text: 'ok' })
  const engine = { process: { run }, model: { complete } } as unknown as EngineInterface
  const written = await writeChangelog(engine, { ...hotfix(), worktree: WT }, readConfig({}), 'technical', ROOT)
  expect(written.technical).toBe('ok')
  expect(prompts[0]).toContain('Modèle du dépôt')
})

test('a preprod Jira step run again without a worktree adds none', async () => {
  const { engine, s } = world()
  const preprod = cfg.preprods[0] ?? null
  const start = doneUntil(planRun('preprod', '3.13.0-rc0', [{ ...MR12, targetBranch: 'develop' }], cfg, preprod, 0), 'jira')
  const run = await runStep(engine, ROOT, { ...start, worktree: null }, cfg)
  expect(run.steps.find(step => step.id === 'jira')?.state).toBe('done')
  expect(s.lines.some(line => line.startsWith('git worktree'))).toBe(false)
})

test('a delete-branch step run again without a worktree adds none', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  const run = await runStep(engine, ROOT, { ...doneUntil(hotfix(), 'delete-branch'), worktree: null }, cfg)
  expect(run.steps.find(step => step.id === 'delete-branch')?.state).toBe('done')
  expect(s.lines).toContain('glab api -X DELETE projects/7/repository/branches/hotfix%2F3.12.1')
  expect(s.lines.some(line => line.startsWith('git worktree'))).toBe(false)
})

const MAIN_FETCH = 'git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main +refs/heads/hotfix/3.12.1:refs/remotes/origin/hotfix/3.12.1'

test('a push refused because origin moved after the fetch succeeds on Reprendre, which fetches again', async () => {
  const { engine, s } = world()
  s.races.main = 1
  s.remote.add('hotfix/3.12.1')
  let run = await runStep(engine, ROOT, doneUntil(hotfix(), 'merge-main'), cfg)
  expect(nextStep(run)).toMatchObject({ id: 'merge-main', state: 'failed', detail: '! [rejected]        HEAD -> main (non-fast-forward) — origin a avancé : Reprendre relira la branche' })
  run = await runStep(engine, ROOT, run, cfg)
  expect(run.steps.find(step => step.id === 'merge-main')?.state).toBe('done')
  expect(s.lines.filter(line => line === MAIN_FETCH)).toHaveLength(2)
  expect(inOrder(s.lines, [MAIN_FETCH, 'git checkout --detach --end-of-options origin/main', MAIN_FETCH, 'git checkout --detach --end-of-options origin/main', 'git push origin HEAD:refs/heads/main'])).toEqual([])
})

test('an MR step and the tag step fetch their branches first', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.races['hotfix/3.12.1'] = 1
  let run = await runStep(engine, ROOT, doneUntil(hotfix(), 'mr:12'), cfg)
  expect(nextStep(run)?.state).toBe('failed')
  run = await runStep(engine, ROOT, run, cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  const mrFetch = 'git fetch --no-tags origin +refs/heads/hotfix/3.12.1:refs/remotes/origin/hotfix/3.12.1 +refs/heads/feature/PROJ-12-login:refs/remotes/origin/feature/PROJ-12-login'
  expect(s.lines.filter(line => line === mrFetch)).toHaveLength(2)
  await runStep(engine, ROOT, doneUntil(hotfix(), 'tag'), cfg)
  expect(inOrder(s.lines, ['git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main', 'git tag -a'])).toEqual([])
})

test('a failed fetch fails the step with its cause, nothing merged', async () => {
  const { engine, s } = world()
  s.fetchError = 'fatal: unable to access origin'
  s.remote.add('hotfix/3.12.1')
  const run = await runStep(engine, ROOT, doneUntil(hotfix(), 'merge-develop'), cfg)
  expect(nextStep(run)).toMatchObject({ id: 'merge-develop', state: 'failed', detail: 'fatal: unable to access origin' })
  expect(changes(s)).toEqual([])
})

const SEEN = { ...MR12, sha: 'a1b2c3d' }
const withSeen = () => doneUntil(planRun('hotfix', '3.12.1', [SEEN], cfg, null, 0), 'mr:12')

test('an MR unchanged since the form has the head seen there merged', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.read['12'] = { state: 'opened', target_branch: 'main', sha: 'a1b2c3d' }
  s.commits['a1b2c3d'] = 'a1b2c3d'
  const run = await runStep(engine, ROOT, withSeen(), cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  expect(s.lines).toContain("git merge --no-ff -m Merge branch 'feature/PROJ-12-login' into 'hotfix/3.12.1' --end-of-options a1b2c3d")
})

test('an MR pushed to since the form stops its step, its new head merged on the next press', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.read['12'] = { state: 'opened', target_branch: 'main', sha: 'f00d000' }
  s.commits['f00d000'] = 'f00d000'
  let run = await runStep(engine, ROOT, withSeen(), cfg)
  expect(nextStep(run)).toMatchObject({ id: 'mr:12', state: 'failed', detail: "!12 a changé depuis le lancement : vérifiez-la puis relancez l'étape" })
  expect(changes(s)).toEqual([])
  expect(s.lines.some(line => line.includes('-X PUT'))).toBe(false)
  expect(run.mrs[0]?.sha).toBe('f00d000')
  run = await runStep(engine, ROOT, run, cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  expect(s.lines.some(line => line.startsWith('git merge') && line.endsWith('--end-of-options f00d000'))).toBe(true)
})

test('an MR closed, back to draft or no longer approved stops its step', async () => {
  const changed = [{ state: 'closed' }, { state: 'opened', draft: true }, { state: 'opened', approved: false }]
  for (const { approved, ...read } of changed) {
    const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
    s.read['12'] = { target_branch: 'main', sha: 'a1b2c3d', ...read }
    if (approved === false) s.approved['12'] = false
    const run = await runStep(engine, ROOT, withSeen(), cfg)
    expect(nextStep(run)).toMatchObject({ state: 'failed', detail: "!12 a changé depuis le lancement : vérifiez-la puis relancez l'étape" })
    expect(run.mrs[0]?.sha).toBe('a1b2c3d')
    expect(changes(s)).toEqual([])
  }
})

test('a worktree whose folder is gone is made again, the step done', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.worktrees.set(WT, true)
  const run = await runStep(engine, ROOT, doneUntil(hotfix(), 'mr:12'), cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  expect(inOrder(s.lines, [`git worktree remove --force ${WT}`, `git worktree add --detach ${WT} origin/main`, 'git merge --no-ff'])).toEqual([])
  expect(run.worktree).toBe(WT)
})

test('the check refuses a run branch already on origin, not a preprod branch', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  const run = await runStep(engine, ROOT, hotfix(), cfg)
  expect(nextStep(run)).toMatchObject({ id: 'check', state: 'failed', detail: 'hotfix/3.12.1 existe déjà sur origin : supprimez-la ou choisissez un autre tag' })
  s.remote.add('feature/deploy-preprod')
  const preprod = planRun('preprod', '3.13.0-rc0', [], cfg, cfg.preprods[0] ?? null, 0)
  expect((await runStep(engine, ROOT, preprod, cfg)).steps[0]?.state).toBe('done')
})

test('a third party pushing to main between its merge and the tag: the tag goes on our merge', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  let run = await runStep(engine, ROOT, doneUntil(hotfix(), 'merge-main'), cfg)
  expect(run.tagAt).toBe('abc123')
  s.races.main = 1
  run = await runStep(engine, ROOT, run, cfg)
  expect(run.steps.find(step => step.id === 'tag')?.state).toBe('done')
  const tagging = s.lines.slice(s.lines.indexOf('git push origin HEAD:refs/heads/main'))
  expect(tagging.filter(line => line.startsWith('git checkout'))).toEqual(['git checkout --detach --end-of-options abc123'])
  expect(inOrder(tagging, ['git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main', 'git merge-base --is-ancestor abc123 refs/remotes/origin/main', 'git tag -a'])).toEqual([])
})

test('our merge no longer in origin/main stops the tag step, nothing tagged', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.outside.add('abc123')
  const run = await runStep(engine, ROOT, { ...doneUntil(hotfix(), 'tag'), tagAt: 'abc123' }, cfg)
  expect(nextStep(run)).toMatchObject({ id: 'tag', state: 'failed', detail: 'abc123 introuvable dans origin/main : branche réécrite, posez le tag à la main ou abandonnez' })
  expect(s.lines.some(line => line.startsWith('git tag') || line.startsWith('git checkout'))).toBe(false)
})

test('approval is checked before the MR is moved onto the run branch only', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.approved['12'] = false
  s.read['12'] = { state: 'opened', target_branch: 'hotfix/3.12.1', sha: 'a1b2c3d' }
  s.commits['a1b2c3d'] = 'a1b2c3d'
  s.targets['12'] = 'hotfix/3.12.1'
  const run = await runStep(engine, ROOT, withSeen(), cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  expect(s.lines.some(line => line.endsWith('/approvals'))).toBe(false)
})

test('the run branch deleted from origin (its MR merged in GitLab) keeps its last ref, merge-main done', async () => {
  const { engine, s } = world()
  s.local.add('hotfix/3.12.1')
  const run = await runStep(engine, ROOT, doneUntil(hotfix(), 'merge-main'), cfg)
  expect(run.steps.find(step => step.id === 'merge-main')?.state).toBe('done')
  expect(s.lines).toContain('git fetch --no-tags origin +refs/heads/main:refs/remotes/origin/main')
})

test('the run branch deleted from origin and never fetched stops the step, saying what to do', async () => {
  const { engine, s } = world()
  const run = await runStep(engine, ROOT, doneUntil(hotfix(), 'merge-develop'), cfg)
  expect(nextStep(run)).toMatchObject({ state: 'failed', detail: "hotfix/3.12.1 supprimée d'origin : recréez-la ou abandonnez le parcours" })
  expect(changes(s)).toEqual([])
})

test('merge-main with nothing to merge tags the merge that brought the branch in, not a third party head', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.path = ['m1', 'x2']
  const run = await runStep(engine, ROOT, doneUntil(hotfix(), 'merge-main'), cfg)
  expect(run.tagAt).toBe('m1')
  expect(s.lines).toContain('git rev-list --ancestry-path --topo-order --reverse --end-of-options origin/hotfix/3.12.1..HEAD')
})

test('an MR whose head GitLab does not give stops its step, nothing kept', async () => {
  for (const sha of [undefined, '', '--upload-pack=x']) {
    const { engine, s } = world()
    s.remote.add('hotfix/3.12.1')
    s.read['12'] = { state: 'opened', target_branch: 'main', sha }
    const run = await runStep(engine, ROOT, withSeen(), cfg)
    expect(nextStep(run)).toMatchObject({ state: 'failed', detail: 'GitLab : commit de tête de !12 illisible' })
    expect(run.mrs[0]?.sha).toBe('a1b2c3d')
    expect(changes(s)).toEqual([])
  }
})

test('an MR pushed to while GitLab marks it merged stops the wait, its new head kept, its branch kept', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.read['12'] = { state: 'opened', target_branch: 'main', sha: 'a1b2c3d' }
  s.commits['a1b2c3d'] = 'a1b2c3d'
  s.onPush = { 12: { state: 'opened', target_branch: 'hotfix/3.12.1', sha: 'f00d000' } }
  const run = await runStep(engine, ROOT, withSeen(), cfg)
  expect(nextStep(run)).toMatchObject({ id: 'mr:12', state: 'failed', detail: "!12 a changé depuis le lancement : vérifiez-la puis relancez l'étape" })
  expect(run.mrs[0]?.sha).toBe('f00d000')
  expect(s.sleeps).toEqual([])
  expect(s.lines.some(line => line.includes(' DELETE '))).toBe(false)
})

test('a hotfix merges an MR aimed at develop, moved onto its branch', async () => {
  const { engine, s } = world()
  s.remote.add('hotfix/3.12.1')
  s.read['12'] = { state: 'opened', target_branch: 'develop', sha: 'a1b2c3d' }
  s.commits['a1b2c3d'] = 'a1b2c3d'
  const run = await runStep(engine, ROOT, withSeen(), cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  expect(s.targets['12']).toBe('hotfix/3.12.1')
})

test('mrTitle follows the repository style for each path', () => {
  expect(mrTitle({ kind: 'hotfix', branch: 'hotfix/3.12.3' })).toBe('🔥 Hotfix/3.12.3')
  expect(mrTitle({ kind: 'release', branch: 'release/3.13.0' })).toBe('🚀 Release/3.13.0')
  expect(mrTitle({ kind: 'preprod', branch: 'feature/deploy-preprod' })).toBe('👷 Deploy feature/deploy-preprod')
})

test('a preprod merges a draft, unapproved MR aimed at another branch', async () => {
  const { engine, s } = world()
  s.read['12'] = { state: 'opened', draft: true, target_branch: 'feature/refonte' }
  s.approved['12'] = false
  const preprod = cfg.preprods[0] ?? null
  const start = planRun('preprod', '3.13.0-rc0', [{ ...MR12, targetBranch: 'feature/refonte' }], cfg, preprod, 0)
  const run = await walk(engine, start, cfg)
  expect(run.steps.find(step => step.id === 'mr:12')?.state).toBe('done')
  expect(s.lines).toContain('git push origin HEAD:refs/heads/feature/deploy-preprod')
})
