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
  'api projects/42/merge_requests?state=opened&target_branch=main&per_page=100&page=1': [{ iid: 12, draft: false }],
  'api projects/42/merge_requests?state=opened&target_branch=develop&per_page=100&page=1': [{ iid: 13, draft: false }],
  'api projects/42/merge_requests/12': rawMr(12, 'feature/PROJ-12-login', 'main', 'Connexion', 'alice'),
  'api projects/42/merge_requests/13': rawMr(13, 'feature/PROJ-13-export', 'develop', 'Export', 'bob'),
  'api projects/42/merge_requests/12/approvals': { approved: true },
  'api projects/42/merge_requests/13/approvals': { approved: true },
  'api projects/42': { id: 42, permissions: { project_access: { access_level: 40 } } },
  'api projects/42/protected_branches/main': { push_access_levels: [{ access_level: 40 }] },
  'api projects/42/protected_branches/develop': { push_access_levels: [{ access_level: 30 }] },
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
}

function gitAnswer(w: World, args: string): { value: ProcessRunResult } {
  if (args === 'rev-parse --show-toplevel') return ran(`${ROOT}\n`)
  if (args.startsWith('rev-parse --verify --quiet refs/tags/')) return ran('', 1)
  if (w.taken.some(branch => args === `rev-parse --verify --quiet refs/remotes/origin/${branch}`)) return ran('', 1)
  if (args.startsWith('ls-remote --heads origin ')) return ran(w.onOrigin.map(branch => `abc123\trefs/heads/${branch}`).join('\n'))
  if (args === 'fetch --prune --no-tags origin') return w.fetchFails-- > 0 ? ran('', 128, FETCH_ERROR) : ran('')
  if (args === 'for-each-ref --format=%(refname:strip=3) --merged origin/main refs/ez-flow/tags') return ran(w.tags.main)
  if (args === 'for-each-ref --format=%(refname:strip=3) refs/ez-flow/tags') return ran(w.tags.all)
  if (args === 'rev-parse --verify --quiet MERGE_HEAD') return ran('', w.isMerging ? 0 : 1)
  if (args === 'diff --name-only --diff-filter=U') return ran(w.isMerging ? 'a.php' : '')
  if (args.startsWith('merge ') && w.conflictOn.some(source => args.endsWith(`origin/${source}`))) return conflicted(w)
  if (args.startsWith('push origin HEAD:refs/heads/')) pushed(w, args.slice('push origin HEAD:refs/heads/'.length))
  return ran('')
}

function conflicted(w: World): { value: ProcessRunResult } {
  w.isMerging = true
  return ran('', 1)
}

function pushed(w: World, branch: string): void {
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
  on('tool.list', () => ({ value: state.tools }))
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
    expect(await ui.find({ type: 'Button', key: 'execute' })).toBeUndefined()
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
  expect((await ui.find({ type: 'Text', text: /étapes/ }))?.text).toBe('0/5 étapes · 0 MR')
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

test('the MR list filters on a ticket, Lancer then the step button passes check to ✓', async ($, on) => {
  const w = world(on)
  const ui = await open($)
  await ui.select({ key: 'path', value: 'release' })
  expect(await labelOf(ui, 'mr-13')).toBe('☐ !13 Export · bob · PROJ-13')
  await ui.select({ key: 'path', value: 'hotfix' })
  expect(await labelOf(ui, 'mr-12')).toBe('☐ !12 Connexion · alice · PROJ-12')
  expect(await ui.find({ type: 'Button', key: 'mr-13' })).toBeUndefined()
  expect(w.lines.filter(line => line.includes('target_branch=develop'))).toHaveLength(1)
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
  expect((await ui.find({ type: 'Text', text: /^🔥 Hotfix / }))?.props.weight).toBe('bold')
  expect((await ui.find({ type: 'Text', text: /^🔥 Hotfix / }))?.text).toBe('🔥 Hotfix 3.12.1')
  expect((await ui.find({ type: 'Text', text: /étapes/ }))?.props.dimColor).toBe(true)
  expect((await ui.find({ type: 'Text', text: /étapes/ }))?.text).toBe('0/9 étapes · 1 MR')
  expect(await ui.find({ type: 'Text', text: /^Étape/ })).toBeUndefined()
  expect(await infoOf(ui, 'step-check')).toBe('○ Vérifications')
  expect(await labelOf(ui, 'execute')).toBe('Vérifier')
  await ui.press({ key: 'execute' })
  expect(await infoOf(ui, 'step-check')).toBe('✓ Vérifications')
  expect(await infoOf(ui, 'step-branch')).toBe('○ Branche hotfix/3.12.1')
  expect(await labelOf(ui, 'execute')).toBe('Créer la branche')
  expect(w.lines).toContain(BRANCH_FETCH)
  expect(w.lines).toContain(TAG_FETCH)
  const saved = w.store.get(storeKey(ROOT)) as Run
  expect(saved.steps[0]?.state).toBe('done')
  expect(saved.startedAt).toBe(Date.parse('2026-12-09T10:00:00Z'))
  expect((await ui.find({ type: 'Button', key: 'execute' }))?.props.dimColor).toBe(false)
  await ui.unmount()
})

test('changing the path proposes its tag again and keeps the checked MRs still listed', async ($, on) => {
  const w = world(on)
  const ui = await open($)
  await ui.select({ key: 'path', value: 'release' })
  await ui.press({ key: 'mr-12' })
  await ui.press({ key: 'mr-13' })
  await ui.input({ key: 'tag', text: '3.13.5', kind: 'change' })
  await ui.select({ key: 'path', value: 'hotfix' })
  expect(await tagOf(ui)).toBe('3.12.1')
  expect(await labelOf(ui, 'mr-12')).toBe('☑ !12 Connexion · alice · PROJ-12')
  expect(await ui.find({ type: 'Button', key: 'mr-13' })).toBeUndefined()
  expect(await infoOf(ui, 'sum-branch')).toBe('🌿 Branche : hotfix/3.12.1')
  expect(await infoOf(ui, 'sum-mrs')).toBe('🔀 MR (1) : !12 Connexion')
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

test('the steps come in groups, a group done folds into one line, with the step count', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: doneUntil(planned, 'mr:12') })
  const ui = await open($)
  expect((await ui.find({ type: 'Text', text: '✓ Préparation' }))?.text).toBe('✓ Préparation')
  expect(await ui.find({ type: 'Text', text: /^Vérifier/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /^MR$/ }))?.text).toBe('MR')
  expect((await ui.find({ type: 'Text', text: 'Livraison' }))?.text).toBe('Livraison')
  expect((await ui.find({ type: 'Text', text: /étapes/ }))?.text).toBe('2/9 étapes · 1 MR')
  expect(await labelOf(ui, 'execute')).toBe('Merger 1 MR et créer la MR')
  expect(w.lines.some(line => line.startsWith('git fetch'))).toBe(false)
  await ui.unmount()
})

test('the step button names the action of the step', async ($, on) => {
  world(on, { [storeKey(ROOT)]: doneUntil(planned, 'delete-branch') })
  const ui = await open($)
  expect((await ui.find({ type: 'Text', text: '✓ MR' }))?.text).toBe('✓ MR')
  expect((await ui.find({ type: 'Text', text: /étapes/ }))?.text).toBe('8/9 étapes · 1 MR')
  expect(await labelOf(ui, 'execute')).toBe('Supprimer la branche')
  await ui.unmount()
})

const MR13: Mr = { ...MR12, iid: 13, title: 'Export', sourceBranch: 'feature/PROJ-13-export', webUrl: 'https://gitlab.example.com/group/app/-/merge_requests/13', ticket: 'PROJ-13' }
const twoMrs = planRun('hotfix', '3.12.1', [MR12, MR13], cfg, null, 1)
const GITLAB_MAIN = { ...GITLAB, 'api projects/42/merge_requests/13': rawMr(13, 'feature/PROJ-13-export', 'main', 'Export', 'bob') }
// The run branch and the MRs' branches on origin, as the merge steps fetch them.
const ON_ORIGIN: Partial<World> = { taken: [], onOrigin: ['hotfix/3.12.1', 'feature/PROJ-12-login', 'feature/PROJ-13-export'] }
const mergesOf = (w: World, source: string) => w.lines.filter(line => line.startsWith('git merge ') && line.endsWith(`origin/${source}`))

test('one press on the MR group merges both MRs, has Claude write the changelog and creates the MR with it', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: doneUntil(twoMrs, 'mr:12') }, { ...ON_ORIGIN, gitlab: { ...GITLAB_MAIN } })
  const ui = await open($)
  expect(await labelOf(ui, 'execute')).toBe('Merger les 2 MR et créer la MR')
  await ui.press({ key: 'execute' })
  expect(mergesOf(w, 'feature/PROJ-12-login')).toHaveLength(1)
  expect(mergesOf(w, 'feature/PROJ-13-export')).toHaveLength(1)
  expect(w.posted.map(body => body.description)).toEqual([cleanReply(BUSINESS)])
  expect((await ui.find({ type: 'Text', text: '✓ MR' }))?.text).toBe('✓ MR')
  expect(await infoOf(ui, 'step-merge-main')).toBe('○ Merge dans main')
  expect(await labelOf(ui, 'execute')).toBe('Merger dans main')
  const saved = w.store.get(storeKey(ROOT)) as Run
  expect(saved.technical).toBe(cleanReply(BUSINESS))
  expect(saved.mrUrl).toBe('https://gitlab.example.com/group/app/-/merge_requests/90')
  await ui.unmount()
})

test('a conflict on the second MR stops the chain, Reprendre goes on from that MR', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: doneUntil(twoMrs, 'mr:12') }, { ...ON_ORIGIN, gitlab: { ...GITLAB_MAIN }, conflictOn: ['feature/PROJ-13-export'] })
  const ui = await open($)
  await ui.press({ key: 'execute' })
  expect(await infoOf(ui, 'step-mr:12')).toBe('✓ !12 Connexion')
  expect(await infoOf(ui, 'step-mr:13')).toBe('✗ !13 Export')
  expect((await ui.find({ type: 'Text', text: 'a.php' }))?.props.dimColor).toBe(true)
  expect(await labelOf(ui, 'execute')).toBe('Reprendre')
  expect(await labelOf(ui, 'fix-conflict')).toBe('🤖 Corriger le conflit avec Claude')
  expect(w.posted).toEqual([])
  w.isMerging = false
  w.conflictOn = []
  await ui.press({ key: 'execute' })
  expect(mergesOf(w, 'feature/PROJ-12-login')).toHaveLength(1)
  expect(mergesOf(w, 'feature/PROJ-13-export')).toHaveLength(1)
  expect(w.posted).toHaveLength(1)
  expect((await ui.find({ type: 'Text', text: '✓ MR' }))?.text).toBe('✓ MR')
  await ui.unmount()
})

test('Claude down stops the chain at the changelog, Réessayer drafts it again and goes on', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: doneUntil(planned, 'mr:12') }, { ...ON_ORIGIN, isModelDown: true })
  const ui = await open($)
  await ui.press({ key: 'execute' })
  expect(await infoOf(ui, 'step-mr:12')).toBe('✓ !12 Connexion')
  expect(await infoOf(ui, 'step-changelog')).toBe('✗ Changelog technique')
  expect((await ui.find({ type: 'Text', text: /^Claude n'a pas/ }))?.text).toBe("Claude n'a pas rédigé le changelog (api-error)")
  expect(await labelOf(ui, 'execute')).toBe('Réessayer')
  expect(w.posted).toEqual([])
  w.isModelDown = false
  await ui.press({ key: 'execute' })
  expect(w.posted.map(body => body.description)).toEqual([cleanReply(BUSINESS)])
  expect((await ui.find({ type: 'Text', text: '✓ MR' }))?.text).toBe('✓ MR')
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
  expect(await infoOf(ui, 'step-changelog')).toBe('○ Changelog technique')
  expect(await infoOf(ui, 'step-branch-mr')).toBe('○ MR hotfix/3.12.1 → main')
  expect((await ui.find({ type: 'Link', text: 'MR hotfix/3.12.1 → main' }))?.props.href).toBe(saved.mrUrl)
  expect(await infoOf(ui, 'step-tag')).toBe('○ Tag 3.12.1')
  expect(await infoOf(ui, 'step-merge-develop')).toBe('○ Merge dans develop')
  expect(await infoOf(ui, 'step-delete-branch')).toBe('○ Suppression de hotfix/3.12.1')
  await ui.unmount()
})

test('a saved run reopens on its failed step with Reprendre', async ($, on) => {
  const failed = setStep(setStep(planned, 'check', 'done'), 'branch', 'failed', 'push refusé')
  world(on, { [storeKey(ROOT)]: failed })
  const ui = await open($)
  expect(await infoOf(ui, 'step-branch')).toBe('✗ Branche hotfix/3.12.1')
  expect((await ui.find({ type: 'Text', text: /Branche/ }))?.props).toMatchObject({ color: 'error', weight: 'semibold' })
  expect((await ui.find({ type: 'Text', text: /Vérifications/ }))?.props.color).toBe('success')
  expect((await ui.find({ type: 'Text', text: 'push refusé' }))?.text).toBe('push refusé')
  expect((await ui.find({ type: 'Button', key: 'execute' }))?.props.label).toBe('Reprendre')
  await ui.unmount()
})

test('a step left running by a dead session offers Reprendre', async ($, on) => {
  world(on, { [storeKey(ROOT)]: setStep(planned, 'check', 'running') })
  const ui = await open($)
  expect((await ui.find({ type: 'Button', key: 'execute' }))?.props.label).toBe('Reprendre')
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
  await ui.press({ key: 'execute' })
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
  const mainMrs = 'api projects/42/merge_requests?state=opened&target_branch=main&per_page=100&page=1'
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
  const w = world(on)
  const ui = await open($)
  await ui.press({ key: 'launch' })
  w.gate = gate
  await ui.press({ key: 'abandon' })
  const abandoning = ui.press({ key: 'abandon' })
  await until(() => w.lines.filter(line => line === BRANCH_FETCH).length === 2)
  expect(w.lines.filter(line => line === BRANCH_FETCH)).toHaveLength(2)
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
  expect(await labelOf(ui, 'execute')).toBe('Vérifier')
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

test('two quick presses on Exécuter run the step once', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: planned })
  const ui = await open($)
  await Promise.all([ui.press({ key: 'execute' }), ui.press({ key: 'execute' })])
  expect(w.lines.filter(line => line === BRANCH_FETCH)).toHaveLength(1)
  expect(await infoOf(ui, 'step-check')).toBe('✓ Vérifications')
  await ui.unmount()
})

test('the jira step tries the detection again: a connector connected since moves the ticket', async ($, on) => {
  const withJira = readConfig({ atlassianServer: 'atlassian-example', jiraSite: 'example.atlassian.net' })
  const jiraRun = planRun('hotfix', '3.12.1', [MR12], withJira, null, 1)
  const left = { ...jiraRun, steps: jiraRun.steps.map(step => ({ ...step, state: step.id === 'jira' ? ('todo' as const) : ('done' as const) })) }
  const w = world(on, { [storeKey(ROOT)]: left })
  let status = 'En cours'
  on('mcp.call', (_, e) => {
    const body = (value: unknown) => ({ value: { content: [{ type: 'text' as const, text: JSON.stringify(value) }], isError: false } })
    if (e.tool === 'getAccessibleAtlassianResources') return body([{ url: 'https://example.atlassian.net' }])
    if (e.tool === 'getJiraIssue') return body({ fields: { status: { name: status, statusCategory: { key: status === 'Terminé' ? 'done' : 'indeterminate' } } } })
    if (e.tool === 'executeRead') return body({ data: { transitions: [{ id: '31', name: 'Terminé', to: { name: 'Terminé', statusCategory: { key: 'done' } } }] } })
    status = 'Terminé'
    return body({ success: true })
  })
  const ui = await open($)
  await ui.press({ key: 'execute' })
  expect(await infoOf(ui, 'step-jira')).toBe('✗ Tickets → Terminé')
  w.tools = [{ name: 'mcp__atlassian-example__getJiraIssue' } as ToolInfo]
  await ui.press({ key: 'execute' })
  expect((await ui.find({ type: 'Text', text: 'Terminé' }))?.text).toBe('Terminé')
  expect((await ui.find({ type: 'Text', text: /^PROJ-12/ }))?.text).toBe('PROJ-12 : En cours → Terminé')
  expect((w.store.get(storeKey(ROOT)) as Run).moved).toEqual([{ key: 'PROJ-12', from: 'En cours', to: 'Terminé' }])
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
  expect((await ui.find({ type: 'Button', key: 'execute' }))?.props.label).toBe('Reprendre')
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

test('the tickets move on their own once the branch is deleted', async ($, on) => {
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
  expect(await labelOf(ui, 'execute')).toBe('Supprimer la branche')
  await ui.press({ key: 'execute' })
  expect((w.store.get(storeKey(ROOT)) as Run).moved).toEqual([{ key: 'PROJ-12', from: 'En cours', to: 'Fermé 🏁' }])
  expect((await ui.find({ type: 'Text', text: /^PROJ-12/ }))?.text).toBe('PROJ-12 : En cours → Fermé 🏁')
  await ui.unmount()
})
