import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock, Plugin } from 'claude-code/testing'
import type { CommandRunInput, ModelCompleteResult, On, ProcessRunResult, ToolInfo } from 'claude-code'

import { cleanReply } from '../hooks/changelog'
import { readConfig } from '../hooks/config'
import type { Mr } from '../hooks/mrs'
import type { Run } from '../hooks/steps'
import { planRun, setStep, storeKey } from '../hooks/steps'

const ROOT = '/work/app'
const PREPRODS = { preprods: 'feature/deploy-preprod=In testing - Preprod 1' }
const BUSINESS = 'La connexion fonctionne de nouveau.'
// The MR description when Claude answers BUSINESS to both changelogs.
const WITH_BUSINESS = `${BUSINESS}\n\n## Changelog métier\n\n\`\`\`markdown\n${BUSINESS}\n\`\`\``
const PIPELINE_URL = 'https://gitlab.example.com/group/app/-/pipelines/500'
// The run's MR as GitLab reads it: its head commit and its head pipeline (null: none yet).
const MR90 = 'api projects/42/merge_requests/90'
const HEAD = 'abc123'
const mr90 = (status: string | null, sha = HEAD) => ({ sha: HEAD, head_pipeline: status === null ? null : { sha, status, web_url: PIPELINE_URL } })
const JIRA = { atlassianServer: 'atlassian-example', jiraSite: 'example.atlassian.net' }

const PANE = {
  plugin: 'ez-flow',
  component: 'Pane',
  requestId: 'ez-flow',
  props: {
    title: 'ez-flow',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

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

const rawMr = (iid: number, source: string, target: string, title: string, author: string) => ({
  iid,
  title,
  description: '',
  source_branch: source,
  target_branch: target,
  web_url: `https://gitlab.example.com/group/app/-/merge_requests/${iid}`,
  author: { username: author },
  state: 'opened',
  draft: false,
  detailed_merge_status: 'mergeable',
  source_project_id: 42,
})

const GITLAB: Record<string, unknown> = {
  'repo view -F json': { id: 42 },
  'api projects/42/merge_requests?state=opened&per_page=100&page=1': [{ iid: 12, draft: false }, { iid: 13, draft: false }],
  'api projects/42/merge_requests/12': rawMr(12, 'feature/PROJ-12-login', 'main', 'Connexion', 'alice'),
  'api projects/42/merge_requests/13': rawMr(13, 'feature/PROJ-13-export', 'develop', 'Export', 'bob'),
  'api projects/42/merge_requests/12/approvals': { approved: true },
  'api projects/42/merge_requests/13/approvals': { approved: true },
  'api projects/42': { id: 42, permissions: { project_access: { access_level: 40 } } },
  'api projects/42/protected_branches/main': { push_access_levels: [{ access_level: 40 }] },
  'api projects/42/protected_branches/develop': { push_access_levels: [{ access_level: 30 }] },
  [MR90]: mr90('success'),
}
const BRANCH_FETCH = 'git fetch --prune --no-tags origin'
const TAG_FETCH = 'git fetch --prune --no-tags origin +refs/tags/*:refs/ez-flow/tags/*'
const FETCH_ERROR = [
  '** WARNING: connection is not using a post-quantum key exchange algorithm.',
  '** This session may be vulnerable to "store now, decrypt later" attacks.',
  'fatal: unable to access origin',
].join('\n')

const ran = (stdout: string, exitCode = 0, stderr = ''): { value: ProcessRunResult } => ({
  value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
})

// The repository and GitLab the commands meet; `lines` records every command run.
type World = {
  lines: string[]
  copied: string[]
  hasGlab: boolean
  fetchFails: number
  gitlab: Record<string, unknown>
  store: Map<string, unknown>
  tools: ToolInfo[]
  isModelDown: boolean
  opened: string[]
  // While set, the branch fetch waits for it.
  gate: Promise<void> | null
  // origin's tags: those on main, and all of them.
  tags: { main: string; all: string }
  // The app restores the ez-flow pane at start.
  isRestored: boolean
  clock: MockClock
  // Run branches absent from origin, as the check reads them; branches ls-remote lists.
  taken: string[]
  onOrigin: string[]
  toasts: string[]
  // Merges of these source branches stop in conflict; isMerging while one waits for its resolution.
  conflictOn: string[]
  isMerging: boolean
  // MRs moved onto a branch (iid → branch): GitLab marks them merged once that branch is pushed.
  moved: Record<string, string>
  // Bodies of the MRs created.
  posted: Array<Record<string, unknown>>
  // Branch heads on origin as last fetched (default HEAD).
  heads: Record<string, string>
  // While set, ls-remote waits for it.
  lsGate: Promise<void> | null
  // The next state writes refused.
  refusedWrites: number
  // Commits of develop missing from main that every MR brings along.
  ahead: number
}

function gitAnswer(w: World, args: string): { value: ProcessRunResult } {
  if (args === 'rev-parse --show-toplevel') return ran(`${ROOT}\n`)
  if (args.startsWith('rev-parse --verify --quiet refs/tags/')) return ran('', 1)
  if (w.taken.some(branch => args === `rev-parse --verify --quiet refs/remotes/origin/${branch}`)) return ran('', 1)
  if (args.startsWith('ls-remote --heads origin ')) return ran(w.onOrigin.map(branch => `abc123\trefs/heads/${branch}`).join('\n'))
  if (args === 'fetch --prune --no-tags origin') return w.fetchFails-- > 0 ? ran('', 128, FETCH_ERROR) : ran('')
  if (args === 'for-each-ref --format=%(refname:strip=3) --merged origin/main refs/ez-flow/tags') return ran(w.tags.main)
  if (args === 'for-each-ref --format=%(refname:strip=3) refs/ez-flow/tags') return ran(w.tags.all)
  const fetchedHead = /^rev-parse --verify --quiet refs\/remotes\/origin\/(.+)\^\{commit\}$/.exec(args)?.[1]
  if (fetchedHead !== undefined) return ran(`${w.heads[fetchedHead] ?? HEAD}\n`)
  if (args === 'rev-parse --verify --quiet MERGE_HEAD') return ran('', w.isMerging ? 0 : 1)
  if (args === 'diff --name-only --diff-filter=U') return ran(w.isMerging ? 'a.php' : '')
  if (args.startsWith('merge ') && w.conflictOn.some(source => args.endsWith(`origin/${source}`))) return conflicted(w)
  if (args.startsWith('rev-list --count ')) return ran(args.includes('^refs/remotes/origin/develop') ? '1' : String(1 + w.ahead))
  if (args.startsWith('push origin HEAD:refs/heads/')) pushed(w, args.slice('push origin HEAD:refs/heads/'.length))
  return ran('')
}

function conflicted(w: World): { value: ProcessRunResult } {
  w.isMerging = true
  return ran('', 1)
}

// A branch pushed is on origin from then on.
function pushed(w: World, branch: string): void {
  w.taken = w.taken.filter(one => one !== branch)
  if (!w.onOrigin.includes(branch)) w.onOrigin.push(branch)
  const merged = Object.entries(w.moved).filter(([, target]) => target === branch)
  for (const [iid] of merged) w.gitlab[`api projects/42/merge_requests/${iid}`] = { state: 'merged', target_branch: branch }
}

// GitLab's writes: an MR moved onto a branch is recorded, an MR created answers its number and URL.
function glabWrite(w: World, args: string, stdin: string | undefined): { value: ProcessRunResult } {
  const body = JSON.parse(stdin ?? '{}') as Record<string, unknown>
  const iid = /^api -X PUT projects\/42\/merge_requests\/(\d+) /.exec(args)?.[1]
  if (iid !== undefined && typeof body.target_branch === 'string') w.moved[iid] = body.target_branch
  if (!args.startsWith('api -X POST projects/42/merge_requests ')) return ran('{}')
  w.posted.push(body)
  return ran(JSON.stringify({ iid: 90, web_url: 'https://gitlab.example.com/group/app/-/merge_requests/90' }))
}

function glabAnswer(w: World, args: string, stdin?: string): { value: ProcessRunResult } {
  if (!w.hasGlab) return ran('', 127, 'exec: "glab": executable file not found in $PATH')
  if (args.startsWith('api -X ')) return glabWrite(w, args, stdin)
  const body = w.gitlab[args]
  return body === undefined ? ran('', 1, 'HTTP 404') : ran(JSON.stringify(body))
}

function world(on: On, stored: Record<string, unknown> = {}, w: Partial<World> = {}): World {
  const state: World = {
    lines: [],
    copied: [],
    hasGlab: true,
    fetchFails: 0,
    gitlab: { ...GITLAB },
    store: new Map(Object.entries(stored)),
    tools: [],
    isModelDown: false,
    opened: [],
    gate: null,
    tags: { main: '3.12.0\n', all: '3.12.0\n4.0.0-rc6\n4.0.10-rc6\n' },
    isRestored: false,
    clock: undefined as unknown as MockClock,
    taken: ['hotfix/3.12.1', 'release/3.13.0'],
    onOrigin: [],
    toasts: [],
    conflictOn: [],
    isMerging: false,
    moved: {},
    posted: [],
    heads: {},
    lsGate: null,
    refusedWrites: 0,
    ahead: 0,
    ...w,
  }
  if (state.isRestored) on('ui.panes', () => ({ value: [{ id: 'ez-flow', title: 'ez-flow', isShown: true, isFocused: false, isPlaced: true }] }))
  state.clock = mock.clock(on, { now: Date.parse('2026-12-09T10:00:00Z') })
  on('store.get', (_, e) => ({ value: state.store.get(e.key) }))
  on('store.set', (_, e) => {
    state.store.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    state.store.delete(e.key)
    return { value: undefined }
  })
  on('command.register', () => ({ value: { command: 'ez-flow' } }))
  on('ui.open', (_, e) => {
    state.opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: ROOT }))
  on('tool.list', () => ({ value: state.tools }))
  on('state.set', (_, e, next) => (state.refusedWrites-- > 0 ? { deny: 'refusé' } : next(e)))
  on('ui.toast', (_, e) => {
    state.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.copy', (_, e) => {
    state.copied.push(e.text)
    return { value: { isCopied: true } }
  })
  on('model.complete', () => ({
    value: (state.isModelDown
      ? { isAnswered: false, reason: 'api-error', status: 500, error: 'server_error' }
      : { isAnswered: true, text: BUSINESS, usage: { input_tokens: 1, output_tokens: 1 } }) as ModelCompleteResult,
  }))
  on('process.run', async (_, e) => {
    const [tool, ...rest] = e.argv
    const args = rest.join(' ')
    state.lines.push(e.argv.join(' '))
    if (args === 'fetch --prune --no-tags origin' && state.gate !== null) await state.gate
    if (args.startsWith('ls-remote ') && state.lsGate !== null) await state.lsGate
    // Out of the session's folder, git finds no repository
    if (args === 'rev-parse --show-toplevel' && e.init?.cwd !== ROOT) return ran('', 128, 'not a git repository')
    return tool === 'glab' ? glabAnswer(state, args, e.init?.stdin) : gitAnswer(state, args)
  })
  return state
}

async function open($: Engine) {
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  await $.command.run({ command: 'ez-flow', args: '' } as CommandRunInput)
  return $.ui.mount({ ...PANE, surface: 'desktop' })
}

// A gate the branch fetch waits on, and how to open it.
function gated(): { gate: Promise<void>; release: () => void } {
  let release = () => {}
  const gate = new Promise<void>(resolve => (release = resolve))
  return { gate, release }
}

async function until(isMet: () => boolean): Promise<void> {
  for (let tries = 0; tries < 10_000 && !isMet(); tries++) await Promise.resolve()
}

function textOf(node: unknown): string {
  if (typeof node === 'string') return node
  const children = (node as { children?: unknown[] } | null)?.children ?? []
  return children.map(textOf).join(' ')
}

type Mounted = Pick<Awaited<ReturnType<typeof open>>, 'find'>

const tagOf = async (ui: Mounted) => (await ui.find({ type: 'Input', key: 'tag' }))?.props.value
const isLaunchOff = async (ui: Mounted) => (await ui.find({ type: 'Button', key: 'launch' }))?.props.dimColor
// A summary line: its texts joined.
const infoOf = async (ui: Mounted, key: string) => {
  const found = await ui.find({ key })
  return found === undefined ? undefined : textOf(found).replace(/\s+/g, ' ').trim()
}
const labelOf = async (ui: Mounted, key: string) => (await ui.find({ type: 'Button', key }))?.props.label
// The progress bar as a surface without it draws it: its label, then the steps done.
const progressOf = async (ui: Mounted) => (await ui.find({ key: 'progress' }))?.text
const isEnded = async (ui: Mounted) => (await ui.find({ type: 'Text', text: 'Terminé' })) !== undefined

// Jira as the connector answers it: each ticket from En cours to Terminé; the states reached, by ticket.
function jira(on: On): Record<string, string> {
  const statuses: Record<string, string> = {}
  on('mcp.call', (_, e) => {
    const body = (value: unknown) => ({ value: { content: [{ type: 'text' as const, text: JSON.stringify(value) }], isError: false } })
    const inputs = e.args.inputs as { issueIdOrKey?: string } | undefined
    const key = String(e.args.issueIdOrKey ?? inputs?.issueIdOrKey ?? '')
    const status = statuses[key] ?? 'En cours'
    if (e.tool === 'getAccessibleAtlassianResources') return body([{ url: 'https://example.atlassian.net' }])
    if (e.tool === 'getJiraIssue') return body({ fields: { summary: key, status: { name: status, statusCategory: { key: status === 'Terminé' ? 'done' : 'indeterminate' } } } })
    if (e.tool === 'executeRead') return body({ data: { transitions: [{ id: '31', name: 'Terminé', to: { name: 'Terminé', statusCategory: { key: 'done' } } }] } })
    statuses[key] = 'Terminé'
    return body({ success: true })
  })
  return statuses
}

test('a mod loaded after the session started still finds the repository', async ($, on) => {
  const state = world(on)
  await $.command.run({ command: 'ez-flow', args: '' } as CommandRunInput)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /hors d'un dépôt git/ })).toBeUndefined()
  expect(state.lines).toContain('git rev-parse --show-toplevel')
  await ui.unmount()
})

test('Hotfix → production proposes the next tag, an existing tag greys Lancer', async ($, on) => {
  world(on)
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  await $.command.run({ command: 'ez-flow', args: '' } as CommandRunInput)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    if (surface === 'terminal') expect(await tagOf(ui)).toBe('3.12.1')
    await ui.input({ key: 'tag', text: '3.12.1', kind: 'change' })
    expect(await isLaunchOff(ui)).toBe(false)
    await ui.input({ key: 'tag', text: '3.12.0', kind: 'change' })
    expect((await ui.find({ type: 'Text', text: /Ce tag existe déjà/ }))?.text).toBe('Ce tag existe déjà')
    expect(await isLaunchOff(ui)).toBe(true)
    await ui.press({ key: 'launch' })
    expect(await ui.find({ type: 'Button', key: 'resume' })).toBeUndefined()
    expect(await tagOf(ui)).toBe('3.12.0')
    await ui.unmount()
  }
})

test('the form opens on Hotfix → production, its tag and MRs loaded', async ($, on) => {
  world(on)
  const ui = await open($)
  const path = await ui.find({ type: 'Select', key: 'path' })
  expect(path?.props.label).toBe('Parcours')
  expect(path?.props.value).toBe('hotfix')
  expect(await tagOf(ui)).toBe('3.12.1')
  expect(await labelOf(ui, 'mr-12')).toBe('☐ !12 Connexion · alice · PROJ-12')
  expect(await isLaunchOff(ui)).toBe(false)
  expect((await ui.find({ type: 'Input', key: 'filter' }))?.props.label).toBe('MR')
  expect((await ui.find({ type: 'Text', text: 'Résumé' }))?.text).toBe('Résumé')
  expect(await ui.find({ type: 'Select', key: 'preprod' })).toBeUndefined()
  await ui.unmount()
})

test('a hotfix offers an MR aimed at develop, the summary tells the commits of develop it brings along', async ($, on) => {
  world(on, {}, { ahead: 3 })
  const ui = await open($)
  expect(await ui.find({ type: 'Text', text: /embarque/ })).toBeUndefined()
  await ui.press({ key: 'mr-13' })
  expect((await ui.find({ type: 'Text', text: /embarque/ }))?.text).toBe('⚠️ embarque 3 commits de develop absents de main')
  expect(await isLaunchOff(ui)).toBe(false)
  await ui.select({ key: 'path', value: 'release' })
  expect(await ui.find({ type: 'Text', text: /embarque/ })).toBeUndefined()
  await ui.unmount()
})

test('in preprod, a plain X.Y.Z becomes its next release candidate on Enter', { options: PREPRODS }, async ($, on) => {
  world(on)
  const ui = await open($)
  await ui.select({ key: 'path', value: 'preprod' })
  expect((await ui.find({ type: 'Select', key: 'preprod' }))?.props.value).toBe('feature/deploy-preprod')
  expect(await tagOf(ui)).toBe('3.13.0-rc0')
  await ui.input({ key: 'tag', text: '4.0.0', kind: 'change' })
  expect(await tagOf(ui)).toBe('4.0.0')
  expect(await ui.find({ type: 'Text', text: /Tag invalide/ })).toBeUndefined()
  expect(await infoOf(ui, 'sum-tag')).toBe('🏷️ Tag : 4.0.0-rc7')
  expect(await infoOf(ui, 'sum-label')).toBe('🔖 Label : In testing - Preprod 1')
  await ui.input({ key: 'tag', text: '4.0.0' })
  expect(await tagOf(ui)).toBe('4.0.0-rc7')
  await ui.select({ key: 'preprod', value: 'feature/deploy-preprod' })
  expect(await tagOf(ui)).toBe('3.13.0-rc0')
  await ui.unmount()
})

test('in preprod, the rc is added at Lancer, not at each keystroke', { options: PREPRODS }, async ($, on) => {
  const w = world(on)
  const ui = await open($)
  await ui.select({ key: 'path', value: 'preprod' })
  for (const text of ['4', '4.', '4.0', '4.0.', '4.0.1', '4.0.10']) {
    await ui.input({ key: 'tag', text, kind: 'change' })
  }
  expect(await tagOf(ui)).toBe('4.0.10')
  expect(await isLaunchOff(ui)).toBe(false)
  await ui.press({ key: 'launch' })
  expect((w.store.get(storeKey(ROOT)) as Run).tag).toBe('4.0.10-rc7')
  expect((await ui.find({ type: 'Text', text: /^👷 Release / }))?.text).toBe('👷 Release 4.0.10-rc7')
  expect(await progressOf(ui)).toMatch(/ \d\/5$/)
  await ui.unmount()
})

test('without the preprods option, Release → preprod is not offered, with its hint', async ($, on) => {
  world(on)
  const ui = await open($)
  const options = (await ui.find({ type: 'Select', key: 'path' }))?.props.options as Array<{ value: string }>
  expect(options.map(option => option.value)).toEqual(['hotfix', 'release'])
  expect((await ui.find({ type: 'Text', text: /Réglez/ }))?.text).toBe(
    'Réglez les branches de preprod (/plugin configure ez-flow@claude-mods)',
  )
  await ui.unmount()
})

test("the repository's .git/claude-mods/ez-flow.json replaces the options it gives", { options: PREPRODS }, async ($, on) => {
  const read: string[] = []
  world(on)
  on('fs.read', (_, e) => {
    read.push(e.path)
    return { value: '{"preprods": "", "unknown": "x", "mainBranch": 3}' }
  })
  const ui = await open($)
  const options = (await ui.find({ type: 'Select', key: 'path' }))?.props.options as Array<{ value: string }>
  expect(options.map(option => option.value)).toEqual(['hotfix', 'release'])
  expect(read).toEqual([`${ROOT}/.git/claude-mods/ez-flow.json`])
  await ui.unmount()
})

test('the MR list filters on a ticket, Lancer then runs the whole path', async ($, on) => {
  const w = world(on)
  const ui = await open($)
  await ui.select({ key: 'path', value: 'release' })
  expect(await labelOf(ui, 'mr-13')).toBe('☐ !13 Export · bob · PROJ-13')
  await ui.select({ key: 'path', value: 'hotfix' })
  expect(await labelOf(ui, 'mr-12')).toBe('☐ !12 Connexion · alice · PROJ-12')
  await ui.input({ key: 'filter', text: 'PROJ-12', kind: 'change' })
  expect(await ui.find({ type: 'Button', key: 'mr-12' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'mr-13' })).toBeUndefined()
  await ui.press({ key: 'mr-12' })
  expect(await labelOf(ui, 'mr-12')).toBe('☑ !12 Connexion · alice · PROJ-12')
  expect(await infoOf(ui, 'sum-branch')).toBe('🌿 Branche : hotfix/3.12.1')
  expect(await infoOf(ui, 'sum-mrs')).toBe('🔀 MR (1) : !12 Connexion')
  expect(await infoOf(ui, 'sum-jira')).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^3\.12\.1$/ }))?.props).toMatchObject({ weight: 'bold', color: 'success' })
  expect((await ui.find({ type: 'Text', text: /^!12$/ }))?.props.weight).toBe('bold')
  expect((await ui.find({ type: 'Text', text: '· alice · PROJ-12' }))?.props.dimColor).toBe(true)
  await ui.press({ key: 'launch' })
  expect(await isEnded(ui)).toBe(true)
  expect(w.lines).toContain(BRANCH_FETCH)
  expect(w.lines).toContain(TAG_FETCH)
  const saved = w.store.get(storeKey(ROOT)) as Run
  expect(saved.steps.every(step => step.state === 'done')).toBe(true)
  expect(saved.startedAt).toBe(Date.parse('2026-12-09T10:00:00Z'))
  await ui.unmount()
})

test('changing the path proposes its tag again and keeps the checked MRs still listed', async ($, on) => {
  const w = world(on)
  const ui = await open($)
  await ui.select({ key: 'path', value: 'release' })
  await ui.press({ key: 'mr-12' })
  await ui.press({ key: 'mr-13' })
  await ui.input({ key: 'tag', text: '3.13.5', kind: 'change' })
  const mr13 = 'api projects/42/merge_requests/13'
  w.gitlab[mr13] = { ...rawMr(13, 'feature/PROJ-13-export', 'develop', 'Export', 'bob'), detailed_merge_status: 'conflict' }
  await ui.select({ key: 'path', value: 'hotfix' })
  expect(await tagOf(ui)).toBe('3.12.1')
  expect(await labelOf(ui, 'mr-12')).toBe('☑ !12 Connexion · alice · PROJ-12')
  expect(await ui.find({ type: 'Button', key: 'mr-13' })).toBeUndefined()
  expect(await infoOf(ui, 'sum-branch')).toBe('🌿 Branche : hotfix/3.12.1')
  expect(await infoOf(ui, 'sum-mrs')).toBe('🔀 MR (1) : !12 Connexion')
  w.gitlab[mr13] = GITLAB[mr13]
  await ui.select({ key: 'path', value: 'release' })
  expect(await tagOf(ui)).toBe('3.13.0')
  expect(await labelOf(ui, 'mr-12')).toBe('☑ !12 Connexion · alice · PROJ-12')
  expect(await labelOf(ui, 'mr-13')).toBe('☐ !13 Export · bob · PROJ-13')
  expect(w.lines.filter(line => line === BRANCH_FETCH)).toHaveLength(1)
  await ui.unmount()
})

const cfg = readConfig({})
const planned = planRun('hotfix', '3.12.1', [MR12], cfg, null, 1)

const doneUntil = (run: Run, id: string): Run => {
  const at = run.steps.findIndex(step => step.id === id)
  return { ...run, steps: run.steps.map((step, index) => ({ ...step, state: index < at ? ('done' as const) : step.state })) }
}

test('a saved run reopens stopped: the progress, the groups done, current and to come, Reprendre', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: doneUntil(planned, 'mr:12') })
  const ui = await open($)
  expect(await progressOf(ui)).toBe('Arrêté : !12 Connexion 2/10')
  const phone = await $.ui.mount({ ...PANE, surface: 'mobile' })
  expect((await phone.find({ type: 'Progress' }))?.props).toMatchObject({ label: 'Arrêté : !12 Connexion', value: 0.2, valueText: '2/10', color: 'error' })
  await phone.unmount()
  expect((await ui.find({ type: 'Text', text: '✓ Préparation' }))?.props.color).toBe('success')
  expect(await ui.find({ type: 'Text', text: /^Vérifi/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: '◐ MR' }))?.props.weight).toBe('semibold')
  expect(await infoOf(ui, 'step-pipeline')).toBe('○ Pipeline')
  expect((await ui.find({ type: 'Text', text: '○ Livraison' }))?.text).toBe('○ Livraison')
  expect(await infoOf(ui, 'step-tag')).toBeUndefined()
  expect(await labelOf(ui, 'resume')).toBe('Reprendre')
  expect(await labelOf(ui, 'abandon')).toBe('Abandonner')
  expect(await ui.find({ type: 'Button', key: 'fix-conflict' })).toBeUndefined()
  expect(w.lines.some(line => line.startsWith('git fetch'))).toBe(false)
  await ui.unmount()
})

test('while the steps run, the progress names the action under way and only a greyed Abandonner shows', async ($, on) => {
  const { gate, release } = gated()
  const w = world(on, { [storeKey(ROOT)]: planned })
  const ui = await open($)
  w.gate = gate
  const resuming = ui.press({ key: 'resume' })
  await until(() => w.lines.includes(BRANCH_FETCH))
  expect(await progressOf(ui)).toBe('Vérifications 0/10')
  const phone = await $.ui.mount({ ...PANE, surface: 'mobile' })
  expect((await phone.find({ type: 'Progress' }))?.props.color).toBeUndefined()
  await phone.unmount()
  expect(await ui.find({ type: 'Button', key: 'resume' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'abandon' }))?.props.dimColor).toBe(true)
  release()
  await resuming
  expect(await isEnded(ui)).toBe(true)
  await ui.unmount()
})

const MR13: Mr = { ...MR12, iid: 13, title: 'Export', sourceBranch: 'feature/PROJ-13-export', webUrl: 'https://gitlab.example.com/group/app/-/merge_requests/13', ticket: 'PROJ-13' }
const GITLAB_MAIN = { ...GITLAB, 'api projects/42/merge_requests/13': rawMr(13, 'feature/PROJ-13-export', 'main', 'Export', 'bob') }
// Both MRs aim at main: a hotfix can take them.
const GITLAB_TWO = { ...GITLAB_MAIN, 'api projects/42/merge_requests?state=opened&per_page=100&page=1': [{ iid: 12, draft: false }, { iid: 13, draft: false }] }
// The run branch and the MRs' branches on origin, as the merge steps fetch them.
const ON_ORIGIN: Partial<World> = { taken: [], onOrigin: ['hotfix/3.12.1', 'feature/PROJ-12-login', 'feature/PROJ-13-export'] }
const mergesOf = (w: World, source: string) => w.lines.filter(line => line.startsWith('git merge ') && line.endsWith(`origin/${source}`))
const pipelineReads = (w: World) => w.lines.filter(line => line === `glab ${MR90}`).length

// The form filled for a hotfix of both MRs, then Lancer.
async function launchTwo(ui: Mounted & Pick<Awaited<ReturnType<typeof open>>, 'press'>): Promise<void> {
  await ui.press({ key: 'mr-12' })
  await ui.press({ key: 'mr-13' })
  await ui.press({ key: 'launch' })
}

test('a hotfix of 2 MRs: one press on Lancer goes to the end screen, MR created, tag put, tickets moved', { options: JIRA }, async ($, on) => {
  const w = world(on, {}, { gitlab: { ...GITLAB_TWO }, tools: [{ name: 'mcp__atlassian-example__getJiraIssue' } as ToolInfo] })
  const statuses = jira(on)
  const ui = await open($)
  await launchTwo(ui)
  expect(await isEnded(ui)).toBe(true)
  expect(mergesOf(w, 'feature/PROJ-12-login')).toHaveLength(1)
  expect(mergesOf(w, 'feature/PROJ-13-export')).toHaveLength(1)
  expect(w.posted.map(body => body.description)).toEqual([WITH_BUSINESS])
  expect(pipelineReads(w)).toBe(1)
  expect(w.lines).toContain('git push origin refs/tags/3.12.1')
  expect(statuses).toEqual({ 'PROJ-12': 'Terminé', 'PROJ-13': 'Terminé' })
  expect((await ui.find({ type: 'Text', text: /^PROJ-13/ }))?.text).toBe('PROJ-13 : En cours → Terminé')
  const saved = w.store.get(storeKey(ROOT)) as Run
  expect(saved.mrUrl).toBe('https://gitlab.example.com/group/app/-/merge_requests/90')
  expect(saved.pipeline).toEqual({ status: 'success', webUrl: PIPELINE_URL })
  await ui.unmount()
})

test('a running pipeline stops the chain off the lock, the check 30 s later goes on to the end', async ($, on) => {
  const w = world(on, {}, { gitlab: { ...GITLAB_TWO, [MR90]: mr90('running') } })
  const ui = await open($)
  await launchTwo(ui)
  expect(await isEnded(ui)).toBe(false)
  expect(await progressOf(ui)).toBe('En attente du pipeline 6/11')
  expect((await ui.find({ type: 'Text', text: 'running' }))?.props.dimColor).toBe(true)
  expect((await ui.find({ type: 'Link', text: PIPELINE_URL }))?.props.href).toBe(PIPELINE_URL)
  expect((await ui.find({ type: 'Link', text: 'MR hotfix/3.12.1 → main' }))?.props.href).toBe('https://gitlab.example.com/group/app/-/merge_requests/90')
  expect(await infoOf(ui, 'step-pipeline')).toBe('◐ Pipeline')
  expect(await ui.find({ type: 'Button', key: 'resume' })).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'abandon' }))?.props.dimColor).toBe(false)
  await ui.press({ key: 'abandon' })
  expect(await labelOf(ui, 'abandon')).toBe('Abandonner ?')
  w.gitlab[MR90] = mr90('pending')
  await w.clock.advance(30_000)
  expect(pipelineReads(w)).toBe(2)
  expect((await ui.find({ type: 'Text', text: 'pending' }))?.text).toBe('pending')
  expect(await labelOf(ui, 'abandon')).toBe('Abandonner ?')
  w.gitlab[MR90] = mr90('success')
  await w.clock.advance(30_000)
  expect(pipelineReads(w)).toBe(3)
  expect(await isEnded(ui)).toBe(true)
  await ui.unmount()
})

test('Abandonner during the wait drops the run, the check due then does nothing', async ($, on) => {
  const w = world(on, {}, { gitlab: { ...GITLAB_TWO, [MR90]: mr90('running') } })
  const ui = await open($)
  await launchTwo(ui)
  await ui.press({ key: 'abandon' })
  await ui.press({ key: 'abandon' })
  expect(w.store.get(storeKey(ROOT))).toBeUndefined()
  await w.clock.advance(30_000)
  expect(pipelineReads(w)).toBe(1)
  expect((await ui.find({ type: 'Select', key: 'path' }))?.props.label).toBe('Parcours')
  await ui.unmount()
})

test('a failed pipeline stops with its link, Reprendre reads it again', async ($, on) => {
  const w = world(on, {}, { gitlab: { ...GITLAB_TWO, [MR90]: mr90('failed') } })
  const ui = await open($)
  await launchTwo(ui)
  expect(await infoOf(ui, 'step-pipeline')).toBe('✗ Pipeline')
  expect((await ui.find({ type: 'Text', text: `Pipeline failed : ${PIPELINE_URL}` }))?.props.dimColor).toBe(true)
  expect(await progressOf(ui)).toBe('Arrêté : Pipeline 6/11')
  expect(await labelOf(ui, 'resume')).toBe('Reprendre')
  await w.clock.advance(30_000)
  expect(pipelineReads(w)).toBe(1)
  w.gitlab[MR90] = mr90('success')
  await ui.press({ key: 'resume' })
  expect(pipelineReads(w)).toBe(2)
  expect(await isEnded(ui)).toBe(true)
  await ui.unmount()
})

test('no pipeline 5 minutes after the MR creation: the step passes and the chain ends', async ($, on) => {
  const w = world(on, {}, { gitlab: { ...GITLAB_TWO, [MR90]: mr90(null) } })
  const ui = await open($)
  await launchTwo(ui)
  expect(await progressOf(ui)).toBe('En attente du pipeline 6/11')
  await w.clock.advance(4 * 60_000)
  expect(await isEnded(ui)).toBe(false)
  await w.clock.advance(60_000)
  expect(await isEnded(ui)).toBe(true)
  expect(pipelineReads(w)).toBe(11)
  await ui.unmount()
})

test('a green branch pipeline does not count: an MR without head pipeline is awaited', async ($, on) => {
  const branchPipelines = 'api projects/42/merge_requests/90/pipelines'
  const w = world(on, {}, { gitlab: { ...GITLAB_TWO, [MR90]: mr90(null), [branchPipelines]: [{ status: 'success', web_url: PIPELINE_URL }] } })
  const ui = await open($)
  await launchTwo(ui)
  expect(await progressOf(ui)).toBe('En attente du pipeline 6/11')
  expect(w.lines).not.toContain(`glab ${branchPipelines}`)
  w.gitlab[MR90] = mr90('success', 'old456')
  await w.clock.advance(30_000)
  expect(await progressOf(ui)).toBe('En attente du pipeline 6/11')
  w.gitlab[MR90] = mr90('success')
  await w.clock.advance(30_000)
  expect(await isEnded(ui)).toBe(true)
  await ui.unmount()
})

test('commits on the run branch after the pipeline: the merge into main is refused, Reprendre awaits the pipeline again', async ($, on) => {
  const w = world(on, {}, { gitlab: { ...GITLAB_TWO }, heads: { 'hotfix/3.12.1': 'def456' } })
  const ui = await open($)
  await launchTwo(ui)
  const detail = 'hotfix/3.12.1 a reçu des commits après le pipeline : Reprendre relira le pipeline'
  expect(await progressOf(ui)).toBe('Arrêté : Pipeline 6/11')
  expect((await ui.find({ type: 'Text', text: detail }))?.props.dimColor).toBe(true)
  expect(mergesOf(w, 'hotfix/3.12.1')).toEqual([])
  w.gitlab[MR90] = { sha: 'def456', head_pipeline: { sha: 'def456', status: 'running', web_url: PIPELINE_URL } }
  await ui.press({ key: 'resume' })
  expect(await progressOf(ui)).toBe('En attente du pipeline 6/11')
  expect(mergesOf(w, 'hotfix/3.12.1')).toEqual([])
  w.gitlab[MR90] = { sha: 'def456', head_pipeline: { sha: 'def456', status: 'success', web_url: PIPELINE_URL } }
  await w.clock.advance(30_000)
  expect(await isEnded(ui)).toBe(true)
  await ui.unmount()
})

test('a check that throws still schedules the next one; Vérifier reads the pipeline at once', async ($, on) => {
  const w = world(on, {}, { gitlab: { ...GITLAB_TWO, [MR90]: mr90('running') } })
  const ui = await open($)
  await launchTwo(ui)
  expect(await labelOf(ui, 'check-pipeline')).toBe('Vérifier')
  w.refusedWrites = 1
  await w.clock.advance(30_000)
  expect(w.refusedWrites).toBeLessThan(1)
  expect(await progressOf(ui)).toBe('En attente du pipeline 6/11')
  const reads = pipelineReads(w)
  await w.clock.advance(30_000)
  expect(pipelineReads(w)).toBe(reads + 1)
  w.gitlab[MR90] = mr90('success')
  await ui.press({ key: 'check-pipeline' })
  expect(pipelineReads(w)).toBe(reads + 2)
  expect(await isEnded(ui)).toBe(true)
  await w.clock.advance(60_000)
  expect(pipelineReads(w)).toBe(reads + 2)
  await ui.unmount()
})

test('a run awaiting its pipeline is taken up at the start even with its pane hidden', async ($, on) => {
  const awaiting = { ...setStep(doneUntil(planned, 'pipeline'), 'pipeline', 'running'), mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/90', mrAt: 1 }
  const w = world(on, { [storeKey(ROOT)]: awaiting }, { ...ON_ORIGIN })
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  await w.clock.settle()
  expect(pipelineReads(w)).toBe(1)
  expect((w.store.get(storeKey(ROOT)) as Run).steps.every(step => step.state === 'done')).toBe(true)
  expect(w.opened).toEqual([])
})

test('Abandonner while a check falls due: nothing reads the pipeline or saves the run afterwards', async ($, on) => {
  const { gate, release } = gated()
  const w = world(on, {}, { gitlab: { ...GITLAB_TWO, [MR90]: mr90('running') } })
  const ui = await open($)
  await launchTwo(ui)
  await ui.press({ key: 'abandon' })
  w.lsGate = gate
  const abandoning = ui.press({ key: 'abandon' })
  await until(() => w.lines.some(line => line.startsWith('git ls-remote')))
  await w.clock.advance(30_000)
  release()
  await abandoning
  w.lsGate = null
  w.gitlab[MR90] = mr90('success')
  await w.clock.advance(90_000)
  expect(pipelineReads(w)).toBe(1)
  expect(w.store.get(storeKey(ROOT))).toBeUndefined()
  expect((await ui.find({ type: 'Select', key: 'path' }))?.props.label).toBe('Parcours')
  await ui.unmount()
})

test('/ez-flow while steps run brings the pane forward without reloading the run from the store', async ($, on) => {
  const { gate, release } = gated()
  const w = world(on, { [storeKey(ROOT)]: planned })
  const ui = await open($)
  w.gate = gate
  const resuming = ui.press({ key: 'resume' })
  await until(() => w.lines.includes(BRANCH_FETCH))
  w.store.set(storeKey(ROOT), { ...planned, tag: '3.12.9' })
  await $.command.run({ command: 'ez-flow', args: '' } as CommandRunInput)
  expect((await ui.find({ type: 'Text', text: /^🔥 Hotfix / }))?.text).toBe('🔥 Hotfix 3.12.1')
  release()
  await resuming
  expect(await isEnded(ui)).toBe(true)
  expect((w.store.get(storeKey(ROOT)) as Run).tag).toBe('3.12.1')
  await ui.unmount()
})

test('a conflict on the second MR stops the chain, one press on Reprendre ends the path', async ($, on) => {
  const w = world(on, {}, { gitlab: { ...GITLAB_TWO }, conflictOn: ['feature/PROJ-13-export'] })
  const ui = await open($)
  await launchTwo(ui)
  expect(await infoOf(ui, 'step-mr:12')).toBe('✓ !12 Connexion')
  expect(await infoOf(ui, 'step-mr:13')).toBe('✗ !13 Export')
  expect((await ui.find({ type: 'Text', text: 'a.php' }))?.props.dimColor).toBe(true)
  expect(await progressOf(ui)).toBe('Arrêté : !13 Export 3/11')
  expect(await labelOf(ui, 'resume')).toBe('Reprendre')
  expect(await labelOf(ui, 'fix-conflict')).toBe('🤖 Corriger le conflit avec Claude')
  expect(w.posted).toEqual([])
  w.isMerging = false
  w.conflictOn = []
  await ui.press({ key: 'resume' })
  expect(mergesOf(w, 'feature/PROJ-12-login')).toHaveLength(1)
  expect(mergesOf(w, 'feature/PROJ-13-export')).toHaveLength(1)
  expect(w.posted).toHaveLength(1)
  expect(await isEnded(ui)).toBe(true)
  await ui.unmount()
})

test('Claude down stops the chain at the changelog, Reprendre drafts it again and goes on', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: doneUntil(planned, 'mr:12') }, { ...ON_ORIGIN, isModelDown: true })
  const ui = await open($)
  await ui.press({ key: 'resume' })
  expect(await infoOf(ui, 'step-mr:12')).toBe('✓ !12 Connexion')
  expect(await infoOf(ui, 'step-changelog')).toBe('✗ Changelogs')
  expect((await ui.find({ type: 'Text', text: /^Claude n'a pas/ }))?.text).toBe("Claude n'a pas rédigé le changelog (api-error)")
  expect(await progressOf(ui)).toBe('Arrêté : Changelogs 3/10')
  expect(await labelOf(ui, 'resume')).toBe('Reprendre')
  expect(w.posted).toEqual([])
  w.isModelDown = false
  await ui.press({ key: 'resume' })
  expect(w.posted.map(body => body.description)).toEqual([WITH_BUSINESS])
  expect(await isEnded(ui)).toBe(true)
  await ui.unmount()
})

test('a run saved by 1.5 without the pipeline step, stopped at the merge into main, reloads stopped and ends without a pipeline', async ($, on) => {
  const legacy = { ...planned, steps: planned.steps.filter(step => step.id !== 'pipeline') }
  const stopped = setStep(doneUntil(legacy, 'merge-main'), 'merge-main', 'failed', 'push refusé')
  const w = world(on, { [storeKey(ROOT)]: JSON.parse(JSON.stringify(stopped)) }, { ...ON_ORIGIN })
  const ui = await open($)
  expect(await progressOf(ui)).toBe('Arrêté : Merge dans main 5/9')
  expect(await labelOf(ui, 'resume')).toBe('Reprendre')
  await w.clock.settle()
  expect(w.lines.some(line => line.startsWith('git fetch') || line.startsWith('glab'))).toBe(false)
  await ui.press({ key: 'resume' })
  expect(await isEnded(ui)).toBe(true)
  expect(pipelineReads(w)).toBe(0)
  await ui.unmount()
})

test('a run reloaded while its pipeline was awaited checks it again on its own after a restart', async ($, on) => {
  const awaiting = { ...setStep(doneUntil(planned, 'pipeline'), 'pipeline', 'running'), mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/90', mrAt: 1 }
  const w = world(on, { [storeKey(ROOT)]: awaiting }, { ...ON_ORIGIN, isRestored: true })
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  await w.clock.settle()
  expect(pipelineReads(w)).toBe(1)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await isEnded(ui)).toBe(true)
  await ui.unmount()
})

test('preprod: no pipeline step, one press on Lancer goes to the end', { options: PREPRODS }, async ($, on) => {
  const found = 'api projects/42/merge_requests?state=opened&source_branch=feature%2Fdeploy-preprod&target_branch=develop'
  const gitlab = { ...GITLAB, [found]: [{ iid: 90, web_url: 'https://gitlab.example.com/group/app/-/merge_requests/90', description: '' }] }
  const w = world(on, {}, { gitlab })
  const ui = await open($)
  await ui.select({ key: 'path', value: 'preprod' })
  await ui.press({ key: 'mr-13' })
  await ui.press({ key: 'launch' })
  expect(await isEnded(ui)).toBe(true)
  const saved = w.store.get(storeKey(ROOT)) as Run
  expect(saved.steps.map(step => step.id)).toEqual(['check', 'preprod-branch', 'mr:13', 'changelog', 'preprod-mr', 'tag'])
  expect(mergesOf(w, 'feature/PROJ-13-export')).toHaveLength(1)
  expect(w.lines).toContain('git push origin refs/tags/3.13.0-rc0')
  expect(pipelineReads(w)).toBe(0)
  await ui.unmount()
})

test('a run saved with the former long labels shows the short ones, each MR a link', async ($, on) => {
  const saved = { ...doneUntil(planned, 'mr:12'), mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/90' }
  world(on, { [storeKey(ROOT)]: saved })
  const ui = await open($)
  expect(saved.steps.find(step => step.id === 'mr:12')?.label).toBe('Merger !12 dans hotfix/3.12.1 et supprimer sa branche')
  expect(await ui.find({ type: 'Text', text: /supprimer sa branche/ })).toBeUndefined()
  expect(await infoOf(ui, 'step-mr:12')).toBe('○ !12 Connexion')
  expect((await ui.find({ type: 'Link', text: '!12 Connexion' }))?.props.href).toBe(MR12.webUrl)
  expect(await infoOf(ui, 'step-changelog')).toBe('○ Changelogs')
  expect(await infoOf(ui, 'step-branch-mr')).toBe('○ MR hotfix/3.12.1 → main')
  expect((await ui.find({ type: 'Link', text: 'MR hotfix/3.12.1 → main' }))?.props.href).toBe(saved.mrUrl)
  await ui.unmount()
})

test('a saved run reopens on its failed step with Reprendre', async ($, on) => {
  const failed = setStep(setStep(planned, 'check', 'done'), 'branch', 'failed', 'push refusé')
  world(on, { [storeKey(ROOT)]: failed })
  const ui = await open($)
  expect(await infoOf(ui, 'step-branch')).toBe('✗ Branche hotfix/3.12.1')
  expect((await ui.find({ type: 'Text', text: /^✗ Branche/ }))?.props).toMatchObject({ color: 'error', weight: 'semibold' })
  expect((await ui.find({ type: 'Text', text: /^✓ Vérifications/ }))?.props.color).toBe('success')
  expect((await ui.find({ type: 'Text', text: 'push refusé' }))?.text).toBe('push refusé')
  expect(await progressOf(ui)).toBe('Arrêté : Branche hotfix/3.12.1 1/10')
  expect(await labelOf(ui, 'resume')).toBe('Reprendre')
  await ui.unmount()
})

test('a step left running by a dead session offers Reprendre', async ($, on) => {
  world(on, { [storeKey(ROOT)]: setStep(planned, 'check', 'running') })
  const ui = await open($)
  expect(await labelOf(ui, 'resume')).toBe('Reprendre')
  await ui.unmount()
})

test('Abandonner asks a second press, then forgets the saved run', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: planned })
  const ui = await open($)
  await ui.press({ key: 'abandon' })
  expect((await ui.find({ type: 'Button', key: 'abandon' }))?.props.label).toBe('Abandonner ?')
  expect(w.store.get(storeKey(ROOT))).toBeDefined()
  await ui.press({ key: 'abandon' })
  expect(w.store.get(storeKey(ROOT))).toBeUndefined()
  expect(w.lines).toContain(`git worktree remove --force ${ROOT}/.git/ez-flow/3.12.1`)
  expect((await ui.find({ type: 'Select', key: 'path' }))?.props.label).toBe('Parcours')
  expect(w.lines).toContain(BRANCH_FETCH)
  await ui.unmount()
})

test('the check refuses a run branch already on origin, left by a run abandoned on the same tag', async ($, on) => {
  world(on, { [storeKey(ROOT)]: planned }, { taken: [] })
  const ui = await open($)
  await ui.press({ key: 'resume' })
  expect((await ui.find({ type: 'Text', text: /^hotfix\/3\.12\.1 existe/ }))?.text).toBe(
    'hotfix/3.12.1 existe déjà sur origin : supprimez-la ou choisissez un autre tag',
  )
  await ui.unmount()
})

test('Abandonner confirmed lists in a toast the run branch on origin, the MRs moved onto it and those merged in it', async ($, on) => {
  const two = planRun('hotfix', '3.12.1', [MR12, { ...MR12, iid: 13 }, { ...MR12, iid: 14 }], cfg, null, 1)
  const moved = setStep(setStep(doneUntil(two, 'mr:13'), 'mr:13', 'failed', 'push refusé'), 'mr:14', 'todo')
  const gitlab = {
    ...GITLAB,
    'api projects/42/merge_requests/12': { state: 'merged', target_branch: 'hotfix/3.12.1' },
    'api projects/42/merge_requests/13': { state: 'opened', target_branch: 'hotfix/3.12.1' },
  }
  const w = world(on, { [storeKey(ROOT)]: moved }, { onOrigin: ['hotfix/3.12.1'], gitlab })
  const ui = await open($)
  await ui.press({ key: 'abandon' })
  expect(w.toasts).toEqual([])
  await ui.press({ key: 'abandon' })
  expect(w.store.get(storeKey(ROOT))).toBeUndefined()
  expect(w.toasts).toEqual([
    'À nettoyer : branche hotfix/3.12.1 sur origin ; MR redirigée vers hotfix/3.12.1 : !13 ; MR mergée dans hotfix/3.12.1 : !12',
  ])
  expect(w.lines).not.toContain('glab api projects/42/merge_requests/14')
  await ui.unmount()
})

test('Abandonner confirmed before anything was pushed leaves no toast', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: planned })
  const ui = await open($)
  await ui.press({ key: 'abandon' })
  await ui.press({ key: 'abandon' })
  expect(w.lines).toContain('git ls-remote --heads origin refs/heads/hotfix/3.12.1')
  expect(w.toasts).toEqual([])
  await ui.unmount()
})

test('glab missing: the install message and no path to choose', async ($, on) => {
  const w = world(on, {}, { hasGlab: false })
  const ui = await open($)
  expect((await ui.find({ type: 'Text', text: /glab introuvable/ }))?.text).toBe(
    'glab introuvable : installez-le (https://gitlab.com/gitlab-org/cli), puis glab auth login',
  )
  expect(await ui.find({ type: 'Text', text: /Réglez/ })).toBeUndefined()
  expect(await ui.find({ type: 'Select', key: 'path' })).toBeUndefined()
  expect(w.lines.some(line => line.startsWith('git fetch'))).toBe(false)
  await ui.unmount()
})

test('a failed fetch shows its cause past the SSH warning, Réessayer fetches again', async ($, on) => {
  const w = world(on, {}, { fetchFails: 1 })
  const ui = await open($)
  expect((await ui.find({ type: 'Text', text: /unable to access/ }))?.text).toBe('fatal: unable to access origin')
  expect(await ui.find({ type: 'Text', text: /WARNING/ })).toBeUndefined()
  expect(await isLaunchOff(ui)).toBe(true)
  expect(await labelOf(ui, 'retry-fetch')).toBe('Réessayer')
  await ui.select({ key: 'path', value: 'hotfix' })
  expect(w.lines.filter(line => line === BRANCH_FETCH)).toHaveLength(1)
  await ui.press({ key: 'retry-fetch' })
  expect(await ui.find({ type: 'Text', text: /unable to access/ })).toBeUndefined()
  expect(await ui.find({ type: 'Button', key: 'retry-fetch' })).toBeUndefined()
  expect(await tagOf(ui)).toBe('3.12.1')
  expect(await isLaunchOff(ui)).toBe(false)
  expect(w.lines.filter(line => line === BRANCH_FETCH)).toHaveLength(2)
  await ui.unmount()
})

test('a failed MR list greys Lancer, Réessayer loads it again', async ($, on) => {
  const w = world(on)
  const mainMrs = 'api projects/42/merge_requests?state=opened&per_page=100&page=1'
  delete w.gitlab[mainMrs]
  const ui = await open($)
  expect((await ui.find({ type: 'Text', text: /^GitLab/ }))?.text).toBe('GitLab : HTTP 404')
  expect(await isLaunchOff(ui)).toBe(true)
  w.gitlab[mainMrs] = GITLAB[mainMrs]
  await ui.press({ key: 'retry-mrs' })
  expect(await ui.find({ type: 'Text', text: /^GitLab/ })).toBeUndefined()
  expect(await labelOf(ui, 'mr-12')).toBe('☐ !12 Connexion · alice · PROJ-12')
  expect(await isLaunchOff(ui)).toBe(false)
  await ui.unmount()
})

test('while the opening fetch runs, no tag is proposed and Lancer is greyed', async ($, on) => {
  const { gate, release } = gated()
  const w = world(on, {}, { gate })
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  const opening = $.command.run({ command: 'ez-flow', args: '' } as CommandRunInput)
  await until(() => w.lines.includes(BRANCH_FETCH))
  expect(w.lines.filter(line => line === BRANCH_FETCH).length).toBeGreaterThan(0)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Input', key: 'tag' })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: '…' }))?.text).toBe('…')
  expect(await isLaunchOff(ui)).toBe(true)
  release()
  await opening
  expect(await tagOf(ui)).toBe('3.12.1')
  expect(await isLaunchOff(ui)).toBe(false)
  await ui.unmount()
})

test('a tag typed while the form fetches again is kept once the fetch ends', async ($, on) => {
  const { gate, release } = gated()
  // The run branch on origin already: the check stops the run, Abandonner stays.
  const w = world(on, {}, { taken: [] })
  const ui = await open($)
  await ui.press({ key: 'launch' })
  w.gate = gate
  await ui.press({ key: 'abandon' })
  const abandoning = ui.press({ key: 'abandon' })
  await until(() => w.lines.filter(line => line === BRANCH_FETCH).length === 3)
  expect(w.lines.filter(line => line === BRANCH_FETCH)).toHaveLength(3)
  await ui.input({ key: 'tag', text: '3.12.7', kind: 'change' })
  release()
  await abandoning
  expect(await tagOf(ui)).toBe('3.12.7')
  await ui.unmount()
})

test('a pane the app restores at start is filled after the start, which does not wait for the fetch', async ($, on) => {
  const { gate, release } = gated()
  const w = world(on, {}, { isRestored: true, gate })
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  await w.clock.settle()
  expect(w.lines).toContain(BRANCH_FETCH)
  release()
  await w.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: '…' })).toBeUndefined()
  expect(await tagOf(ui)).toBe('3.12.1')
  expect(await labelOf(ui, 'mr-12')).toBe('☐ !12 Connexion · alice · PROJ-12')
  await ui.unmount()
})

test('a pane the app restores with its saved run reopens on that run', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: planned }, { isRestored: true })
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  await w.clock.settle()
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await labelOf(ui, 'resume')).toBe('Reprendre')
  expect(w.lines.some(line => line.startsWith('git fetch'))).toBe(false)
  await ui.unmount()
})

test('no pane shown at start: nothing is loaded', async ($, on) => {
  const w = world(on)
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  await w.clock.settle()
  expect(w.lines.some(line => line.startsWith('git fetch') || line.startsWith('glab'))).toBe(false)
})

test('a pane drawn but never filled loads on the first choice', { options: PREPRODS }, async ($, on) => {
  const w = world(on, {}, { tags: { main: '3.12.2\n', all: '3.12.2\n3.13.0-rc0\n3.13.0-rc1\n' } })
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.select({ key: 'path', value: 'preprod' })
  expect(w.lines).toContain(BRANCH_FETCH)
  expect(await tagOf(ui)).toBe('3.13.0-rc2')
  await ui.unmount()
})

test('preprod chosen during the fetch gets its tag from the tags once read', { options: PREPRODS }, async ($, on) => {
  const { gate, release } = gated()
  const w = world(on, {}, { gate, tags: { main: '3.12.2\n', all: '3.12.2\n3.13.0-rc0\n3.13.0-rc1\n' } })
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  const opening = $.command.run({ command: 'ez-flow', args: '' } as CommandRunInput)
  await until(() => w.lines.includes(BRANCH_FETCH))
  expect(w.lines.filter(line => line === BRANCH_FETCH).length).toBeGreaterThan(0)
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.select({ key: 'path', value: 'preprod' })
  expect(await ui.find({ type: 'Input', key: 'tag' })).toBeUndefined()
  release()
  await opening
  expect(await tagOf(ui)).toBe('3.13.0-rc2')
  expect(await infoOf(ui, 'sum-tag')).toBe('🏷️ Tag : 3.13.0-rc2')
  await ui.unmount()
})

test('a path chosen while the form reloads after Abandonner is kept', async ($, on) => {
  const { gate, release } = gated()
  const w = world(on, { [storeKey(ROOT)]: planned })
  const ui = await open($)
  w.gate = gate
  await ui.press({ key: 'abandon' })
  const abandoning = ui.press({ key: 'abandon' })
  await until(() => w.lines.includes(BRANCH_FETCH))
  expect(w.lines.filter(line => line === BRANCH_FETCH).length).toBeGreaterThan(0)
  await ui.select({ key: 'path', value: 'release' })
  release()
  await abandoning
  expect((await ui.find({ type: 'Select', key: 'path' }))?.props.value).toBe('release')
  expect(await tagOf(ui)).toBe('3.13.0')
  await ui.unmount()
})

test('the end screen drafts the business changelog, Copier copies it', async ($, on) => {
  const finished = {
    ...planned,
    steps: planned.steps.map(step => ({ ...step, state: 'done' as const })),
    mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/14',
    moved: [
      { key: 'PROJ-12', from: 'En cours', to: 'Terminé' },
      { key: 'PROJ-13', from: 'Terminé', to: null },
    ],
  }
  const w = world(on, { [storeKey(ROOT)]: finished })
  const ui = await open($)
  expect((await ui.find({ type: 'Text', text: 'Terminé' }))?.text).toBe('Terminé')
  expect((await ui.find({ type: 'Text', text: /^PROJ-12/ }))?.text).toBe('PROJ-12 : En cours → Terminé')
  expect((await ui.find({ type: 'Text', text: /^PROJ-13/ }))?.text).toBe('PROJ-13 : Terminé (inchangé)')
  await ui.press({ key: 'write-business' })
  expect((await ui.find({ type: 'Text', text: BUSINESS }))?.text).toBe(cleanReply(BUSINESS))
  await ui.press({ key: 'copy-business' })
  expect(w.copied).toEqual([cleanReply(BUSINESS)])
  await ui.press({ key: 'new-release' })
  expect(w.store.get(storeKey(ROOT))).toBeUndefined()
  expect((await ui.find({ type: 'Select', key: 'path' }))?.props.label).toBe('Parcours')
  await ui.unmount()
})

test('the end screen shows why the business changelog was not written', async ($, on) => {
  const finished = { ...planned, steps: planned.steps.map(step => ({ ...step, state: 'done' as const })) }
  world(on, { [storeKey(ROOT)]: finished }, { isModelDown: true })
  const ui = await open($)
  await ui.press({ key: 'write-business' })
  expect((await ui.find({ type: 'Text', text: /^Claude n'a pas/ }))?.text).toBe("Claude n'a pas rédigé le changelog (api-error)")
  expect((await ui.find({ type: 'Button', key: 'write-business' }))?.props.label).toBe('Rédiger avec Claude')
  await ui.unmount()
})

test('two quick presses on Reprendre run the steps once', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: planned })
  const ui = await open($)
  await Promise.all([ui.press({ key: 'resume' }), ui.press({ key: 'resume' })])
  expect(w.lines.filter(line => line === BRANCH_FETCH)).toHaveLength(1)
  expect(w.posted).toHaveLength(1)
  expect(await isEnded(ui)).toBe(true)
  await ui.unmount()
})

test('a ticket the jira step cannot move ends the run all the same, told in a toast and on the end screen', async ($, on) => {
  const withJira = readConfig({ atlassianServer: 'atlassian-example', jiraSite: 'example.atlassian.net' })
  const jiraRun = planRun('hotfix', '3.12.1', [MR12], withJira, null, 1)
  const left = { ...jiraRun, steps: jiraRun.steps.map(step => ({ ...step, state: step.id === 'jira' ? ('todo' as const) : ('done' as const) })) }
  const w = world(on, { [storeKey(ROOT)]: left })
  w.tools = [{ name: 'mcp__atlassian-example__getJiraIssue' } as ToolInfo]
  on('mcp.call', (_, e) => {
    const body = (value: unknown) => ({ value: { content: [{ type: 'text' as const, text: JSON.stringify(value) }], isError: false } })
    if (e.tool === 'getAccessibleAtlassianResources') return body([{ url: 'https://example.atlassian.net' }])
    if (e.tool === 'getJiraIssue') return body({ fields: { status: { name: 'En cours', statusCategory: { key: 'indeterminate' } } } })
    if (e.tool === 'executeRead') return body({ data: { transitions: [{ id: '81', name: 'Bloquer', to: { name: 'Bloqué', statusCategory: { key: 'indeterminate' } } }] } })
    return body({})
  })
  const ui = await open($)
  await ui.press({ key: 'resume' })
  const error = 'Pas de transition vers Terminé (proposés : Bloqué)'
  expect(w.toasts).toContain(`Tickets → Terminé : PROJ-12 : ${error}`)
  expect(await isEnded(ui)).toBe(true)
  expect((await ui.find({ type: 'Text', text: /^PROJ-12/ }))?.text).toBe(`PROJ-12 : En cours — ${error}`)
  expect((w.store.get(storeKey(ROOT)) as Run).moved).toEqual([{ key: 'PROJ-12', from: 'En cours', to: null, error }])
  await ui.unmount()
})

// Another mod, as session-manager's button does: /ez-flow opens the pane, $.ezflow closes it once shown.
const CALLER: Plugin = {
  name: 'caller',
  register: on => {
    on('ui.render', { component: 'Pane', requestId: 'caller' }, async ($, e) => {
      const { Button, Text } = $.ui.resolve(e)
      return (
      <Button
        key="toggle"
        label="ez-flow"
        onPress={async () => {
          if (await $.ezflow.isPaneShown()) await $.ezflow.closePane()
          else await $.command.run({ command: 'ez-flow' })
        }}
      >
        <Text>ez-flow</Text>
      </Button>
      )
    })
  },
}

test('another mod opens the pane through /ez-flow with the saved run, then closes it with $.ezflow', { plugins: [CALLER] }, async ($, on) => {
  const failed = setStep(setStep(planned, 'check', 'done'), 'branch', 'failed', 'push refusé')
  const w = world(on, { [storeKey(ROOT)]: failed })
  const calls: string[] = []
  const shown = () => w.opened.length > calls.length
  on('ui.close', (_, e) => {
    calls.push(`close ${e.id}`)
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: shown() ? [{ id: 'ez-flow', title: 'ez-flow', isShown: true, isFocused: false, isPlaced: true }] : [] }))
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  const caller = await $.ui.mount({ ...PANE, plugin: 'caller', requestId: 'caller', surface: 'desktop' })
  await caller.press({ key: 'toggle' })
  expect(w.opened).toEqual(['ez-flow'])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await labelOf(ui, 'resume')).toBe('Reprendre')
  await ui.unmount()
  await caller.press({ key: 'toggle' })
  expect(calls).toEqual(['close ez-flow'])
  await caller.unmount()
})

test('/ez-flow brings its pane forward from behind another tab, and only opens it when closed', async ($, on) => {
  const w = world(on)
  const closed: string[] = []
  // Open behind another tab until closed; shown once opened again.
  let isOpen = true
  on('ui.panes', () => ({ value: isOpen ? [{ id: 'ez-flow', title: 'ez-flow', isShown: w.opened.length > 0, isFocused: false, isPlaced: true }] : [] }))
  on('ui.close', (_, e) => {
    closed.push(e.id)
    isOpen = false
    return { value: undefined }
  })
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  await $.command.run({ command: 'ez-flow', args: '' } as CommandRunInput)
  expect(closed).toEqual(['ez-flow'])
  expect(w.opened).toEqual(['ez-flow'])
  await $.command.run({ command: 'ez-flow', args: '' } as CommandRunInput)
  expect(closed).toEqual(['ez-flow'])
  expect(w.opened).toEqual(['ez-flow', 'ez-flow'])
})

test('Reprendre on the branch deletion moves the tickets in the same run', async ($, on) => {
  const withJira = readConfig({ atlassianServer: 'atlassian-example', jiraSite: 'example.atlassian.net' })
  const jiraRun = planRun('hotfix', '3.12.1', [MR12], withJira, null, 1)
  const todo = new Set(['delete-branch', 'jira'])
  const left = { ...jiraRun, steps: jiraRun.steps.map(step => ({ ...step, state: todo.has(step.id) ? ('todo' as const) : ('done' as const) })) }
  const w = world(on, { [storeKey(ROOT)]: left })
  w.tools = [{ name: 'mcp__atlassian-example__getJiraIssue' } as ToolInfo]
  let status = 'En cours'
  on('mcp.call', (_, e) => {
    const body = (value: unknown) => ({ value: { content: [{ type: 'text' as const, text: JSON.stringify(value) }], isError: false } })
    if (e.tool === 'getAccessibleAtlassianResources') return body([{ url: 'https://example.atlassian.net' }])
    if (e.tool === 'getJiraIssue') return body({ fields: { status: { name: status, statusCategory: { key: status === 'Fermé 🏁' ? 'done' : 'indeterminate' } } } })
    if (e.tool === 'executeRead') return body({ data: { transitions: [{ id: '61', name: 'Fermer', to: { name: 'Fermé 🏁', statusCategory: { key: 'done' } } }] } })
    status = 'Fermé 🏁'
    return body({ success: true })
  })
  const ui = await open($)
  expect(await progressOf(ui)).toMatch(/^Arrêté : Suppression de hotfix\/3\.12\.1 /)
  await ui.press({ key: 'resume' })
  expect((w.store.get(storeKey(ROOT)) as Run).moved).toEqual([{ key: 'PROJ-12', from: 'En cours', to: 'Fermé 🏁' }])
  expect((await ui.find({ type: 'Text', text: /^PROJ-12/ }))?.text).toBe('PROJ-12 : En cours → Fermé 🏁')
  await ui.unmount()
})
