import { atom, read, update } from 'claude-code'
import type { Elements, EngineInterface, Register, RenderElement, Timer, UiPressArgument } from 'claude-code'

import type { Config } from './config'
import { isJiraOn, readConfig, withProject } from './config'
import { broughtAlong, commonDir, errorLine, fetchAll, repoRoot, tags } from './git'
import { candidates, glab, glabSetup, projectId } from './gitlab'
import { detectJira } from './jira'
import { matchesFilter, originOf } from './mrs'
import { askConflictFix, dropRun, leftovers, loadRun, missingChangelog, runStep, saveRun, writeChangelog } from './run'
import { isAwaitingPipeline, nextStep, planRun, setStep } from './steps'
import { checkTag, parseTag, proposeTag, rcFor } from './version'
import type { Brought, Draft, Kind, Mr, Run, Step, StepState } from '../types'

const PANE = 'ez-flow'
const TITLE = 'ez-flow'
const PATHS: Array<{ kind: Kind; label: string }> = [
  { kind: 'hotfix', label: '🔥 Hotfix → production' },
  { kind: 'release', label: '🚀 Release → production' },
  { kind: 'preprod', label: '👷 Release → preprod' },
]
const PREPROD_HINT = 'Réglez les branches de preprod (/plugin configure ez-flow@claude-mods)'
const STATE_MARK: Record<StepState, string> = {
  todo: '○',
  running: '◐',
  done: '✓',
  failed: '✗',
  conflict: '✗',
}
const STATE_COLOR: Record<StepState, 'success' | 'error' | undefined> = {
  todo: undefined,
  running: undefined,
  done: 'success',
  failed: 'error',
  conflict: 'error',
}
const NO_PROJECT = 'Projet GitLab introuvable'
const NO_REPO = "Dossier hors d'un dépôt git"
const LEFTOVERS_MS = 15_000
const GROUPS = ['Préparation', 'MR', 'Livraison', 'Suivi']
const GROUP_OF: Record<string, string> = {
  check: 'Préparation',
  branch: 'Préparation',
  'preprod-branch': 'Préparation',
  changelog: 'MR',
  'branch-mr': 'MR',
  pipeline: 'MR',
  'preprod-mr': 'MR',
  'merge-main': 'Livraison',
  tag: 'Livraison',
  'merge-develop': 'Livraison',
  'delete-branch': 'Livraison',
  jira: 'Suivi',
}
// The pipeline read again this often while it runs.
const PIPELINE_MS = 30_000
const EMPTY: Draft = {
  kind: 'hotfix',
  preprod: null,
  tag: '',
  tagError: null,
  candidates: [],
  brought: [],
  chosen: [],
  filter: '',
  isFetching: true,
  fetchError: null,
  isLoadingMrs: false,
  mrError: null,
  setup: null,
}

const draft = atom({ plugin: 'ez-flow', key: 'draft' } as const, EMPTY)
const current = atom({ plugin: 'ez-flow', key: 'current' } as const, null)
const busy = atom({ plugin: 'ez-flow', key: 'busy' } as const, false)
const isAbandoning = atom({ plugin: 'ez-flow', key: 'isAbandoning' } as const, false)

type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button' | 'Input' | 'Select' | 'Link' | 'Progress'>
// going: steps under way; awaiting: the pipeline's wait; stopped: a press on Reprendre needed.
type Phase = 'going' | 'awaiting' | 'stopped'
type View = { els: Els; draft: Draft; run: Run | null; isBusy: boolean; isAbandoning: boolean }

// Options in force; Jira detected once found; the session's repository and its tags.
let config: Config = readConfig({})
// The options as /config sets them, before the repository's own file.
let globalOptions: Readonly<Record<string, unknown>> = {}
let detected: Config | null = null
let root: string | null = null
type Tags = { main: string[]; all: string[]; isRead: boolean }

let known: Tags = { main: [], all: [], isRead: false }
// The pane filled once this session (by /ez-flow, a restored pane, or a form action that found it empty).
let hasLoaded = false
// Taken before any await: two presses in a row never run two actions (the busy atom only draws).
let isLocked = false
// The latest MR list asked for: an older answer arriving after it is dropped.
let mrLoads = 0
// The pipeline check scheduled, and for which run: one at a time.
let pending: { key: string; timer: Timer } | null = null

async function rootOf($: EngineInterface): Promise<string | null> {
  // Read when needed, not at session.start: a mod enabled during the session never sees that event.
  if (root !== null) return root
  root = await repoRoot($, await $.session.root())
  if (root !== null) {
    const file = await $.fs.read(`${await commonDir($, root)}/claude-mods/ez-flow.json`).catch(() => null)
    config = readConfig(withProject(globalOptions, typeof file === 'string' ? file : null))
    detected = null
  }
  return root
}

// Kept for the session, even when not found; retry: a miss is tried again (the jira step, connector maybe connected since).
async function jiraConfig($: EngineInterface, retry = false): Promise<Config> {
  if (retry && detected !== null && !isJiraOn(detected)) detected = null
  detected ??= await detectJira($, config)
  return detected
}

// A long action: one at a time, busy cleared whatever happens.
async function guarded($: EngineInterface, work: () => Promise<void>): Promise<void> {
  if (isLocked) return
  isLocked = true
  try {
    await update($, busy, () => true)
    await work()
  } finally {
    isLocked = false
    await update($, busy, () => false)
  }
}

async function setDraft($: EngineInterface, patch: Partial<Draft>): Promise<void> {
  await update($, draft, value => ({ ...value, ...patch }))
}

// A new form on Hotfix → production: branches and tags fetched, its tag and MRs loaded, unless something blocks it.
async function startOver($: EngineInterface, setup: string | null): Promise<void> {
  await update($, current, () => null)
  await update($, isAbandoning, () => false)
  await update($, draft, () => ({ ...EMPTY, ...proposal(EMPTY.kind), setup, isFetching: setup === null }))
  if (setup !== null) return
  await refreshTags($)
  await loadMrs($)
}

// glab missing, signed out or failing: what to do, null when it answers.
async function glabProblem($: EngineInterface, repo: string): Promise<string | null> {
  const probe = await glab($, repo, ['repo', 'view', '-F', 'json'])
  if (probe.ok) return null
  return glabSetup(probe.err, config.gitlabHost) ?? `GitLab : ${errorLine(probe.err) || 'échec'}`
}

// Fills the pane once open: the saved run, else the form.
async function loadPane($: EngineInterface): Promise<void> {
  hasLoaded = true
  const repo = await rootOf($)
  if (repo === null) return startOver($, NO_REPO)
  const saved = await loadRun($, repo)
  if (saved === null) return startOver($, await glabProblem($, repo))
  await update($, isAbandoning, () => false)
  await update($, current, () => saved)
  if (isAwaitingPipeline(saved)) schedulePipelineCheck($, saved, 0)
}

// A pane drawn but never filled (restored at start) is filled first; false when a saved run shows instead.
async function ensureLoaded($: EngineInterface): Promise<boolean> {
  if (!hasLoaded) await loadPane($)
  return (await read($, current)) === null
}

// The ez-flow pane shown already (restored by the app at start).
// Opens the pane, or brings it forward from behind another pane's tab: an open of an open id only retitles it.
async function showPane($: EngineInterface): Promise<void> {
  const panes = await $.ui.panes().catch(() => [])
  if (panes.some(pane => pane.id === PANE && !pane.isShown)) await $.ui.close({ id: PANE })
  await $.ui.open({ id: PANE, title: TITLE })
}

async function isPaneShown($: EngineInterface): Promise<boolean> {
  const panes = await $.ui.panes().catch(() => [])
  return panes.some(pane => pane.id === PANE && pane.isShown)
}

// A restored pane filled off the session's start, which never waits for glab or the fetch; a run awaiting its pipeline
// is loaded even with its pane hidden, so the wait goes on.
async function loadRestored($: EngineInterface): Promise<void> {
  if (!hasLoaded && ((await isPaneShown($)) || (await isSavedAwaiting($)))) await loadPane($)
}

async function isSavedAwaiting($: EngineInterface): Promise<boolean> {
  const repo = await rootOf($)
  const saved = repo === null ? null : await loadRun($, repo)
  return saved !== null && isAwaitingPipeline(saved)
}

function isOffered(kind: Kind): boolean {
  return kind !== 'preprod' || config.preprods.length > 0
}

// The tag proposed for the path, with its error; none until the tags are read.
function proposal(kind: Kind): Partial<Draft> {
  if (!known.isRead) return { tag: '', tagError: null }
  const tag = proposeTag(kind, known.main, known.all)
  return { tag, tagError: checkTag(kind, tag, known.all) }
}

// The tag is still the one proposed from the tags known before (or none): nobody typed it.
function isUntouched(value: Draft, before: Tags): boolean {
  return value.tag === '' || !before.isRead || value.tag === proposeTag(value.kind, before.main, before.all)
}

// Fetch then tags; once read, the tag is proposed again unless typed in the meantime.
async function refreshTags($: EngineInterface): Promise<void> {
  const repo = await rootOf($)
  if (repo === null) return
  await setDraft($, { isFetching: true, fetchError: null })
  const before = known
  const fetched = await fetchAll($, repo)
  if (fetched.ok) known = { ...(await tags($, repo, config.mainBranch)), isRead: true }
  const fetchError = fetched.ok ? null : 'error' in fetched ? fetched.error : 'git fetch'
  await update($, draft, value => {
    const tag = fetched.ok && isUntouched(value, before) ? proposal(value.kind) : {}
    return { ...value, isFetching: false, fetchError, ...tag }
  })
}

async function retryFetch($: EngineInterface): Promise<void> {
  if (isLocked || !hasLoaded) return void (await ensureLoaded($))
  await refreshTags($)
  // The commits the MRs bring along are counted on the branches just fetched.
  await loadMrs($)
}

async function retryMrs($: EngineInterface): Promise<void> {
  if (isLocked || !hasLoaded) return void (await ensureLoaded($))
  await loadMrs($)
}

async function choosePath($: EngineInterface, value: string): Promise<void> {
  const kind = PATHS.find(path => path.kind === value)?.kind
  if (!(await ensureLoaded($))) return
  const { setup, fetchError, preprod, kind: shown } = await read($, draft)
  if (isLocked || kind === undefined || kind === shown || setup !== null || !isOffered(kind)) return
  const picked = kind === 'preprod' ? (preprod ?? config.preprods[0] ?? null) : null
  await setDraft($, { kind, preprod: picked, ...proposal(kind) })
  if (fetchError !== null) await refreshTags($)
  await loadMrs($)
}

async function choosePreprod($: EngineInterface, branch: string): Promise<void> {
  const preprod = config.preprods.find(one => one.branch === branch) ?? null
  if (!(await ensureLoaded($)) || isLocked || preprod === null) return
  await setDraft($, { preprod, ...proposal('preprod') })
}

// In preprod, a plain X.Y.Z becomes its next release candidate.
function withRc(kind: Kind, value: string): string {
  const version = parseTag(value)
  return kind === 'preprod' && version !== null && version.rc === null ? rcFor(value, known.all) : value
}

// The text as typed; the error is the one the tag will have once its rc is added (Enter or Lancer).
async function typeTag($: EngineInterface, value: string): Promise<void> {
  const { kind } = await read($, draft)
  const tag = value.trim()
  await setDraft($, { tag, tagError: checkTag(kind, withRc(kind, tag), known.all) })
}

async function submitTag($: EngineInterface, value: string): Promise<void> {
  const { kind } = await read($, draft)
  const tag = withRc(kind, value.trim())
  await setDraft($, { tag, tagError: checkTag(kind, tag, known.all) })
}

async function loadCandidates($: EngineInterface): Promise<{ mrs: Mr[]; brought: Brought[]; error: string | null }> {
  const repo = await rootOf($)
  const project = repo === null ? null : await projectId($, repo)
  if (repo === null || project === null) return { mrs: [], brought: [], error: NO_PROJECT }
  const { kind } = await read($, draft)
  const found = await candidates($, repo, project, config, kind)
  return { ...found, brought: await broughtBy($, repo, found.mrs, kind) }
}

// The MRs that would deliver commits of another branch along with their own, or whose commits could not be counted.
async function broughtBy($: EngineInterface, repo: string, mrs: Mr[], kind: Kind): Promise<Brought[]> {
  const found: Brought[] = []
  for (const mr of mrs) {
    const origin = originOf(mr, kind, config)
    if (origin === null) continue
    const count = await broughtAlong($, repo, mr.sourceBranch, origin.from, origin.base)
    if (count !== 0) found.push({ iid: mr.iid, ...origin, count })
  }
  return found
}

// The MR list again; the MRs checked stay checked while they are still listed.
async function loadMrs($: EngineInterface): Promise<void> {
  const ask = ++mrLoads
  await setDraft($, { isLoadingMrs: true, mrError: null })
  const found = await loadCandidates($)
  await jiraConfig($)
  if (ask !== mrLoads) return
  await update($, draft, value => ({
    ...value,
    candidates: found.mrs,
    brought: found.brought,
    chosen: value.chosen.filter(iid => found.mrs.some(mr => mr.iid === iid)),
    mrError: found.error,
    isLoadingMrs: false,
  }))
}

async function toggleMr($: EngineInterface, iid: number): Promise<void> {
  await update($, draft, value => {
    const chosen = value.chosen.includes(iid) ? value.chosen.filter(one => one !== iid) : [...value.chosen, iid]
    return { ...value, chosen }
  })
}

function chosenMrs(value: Draft): Mr[] {
  return value.candidates.filter(mr => value.chosen.includes(mr.iid))
}

// Every field valid, nothing loading.
function canLaunch(value: Draft): boolean {
  const isReady = !value.isFetching && !value.isLoadingMrs && value.fetchError === null && value.mrError === null
  return isReady && value.tagError === null && parseTag(withRc(value.kind, value.tag)) !== null
}

// The run planned and saved; false when nothing was launched.
async function launch($: EngineInterface): Promise<boolean> {
  const value = await read($, draft)
  const repo = await rootOf($)
  if (repo === null || !canLaunch(value) || (await read($, current)) !== null) return false
  const cfg = await jiraConfig($)
  const run = planRun(value.kind, withRc(value.kind, value.tag), chosenMrs(value), cfg, value.preprod, await $.clock.now())
  await saveRun($, repo, run)
  await update($, current, () => run)
  await update($, draft, () => EMPTY)
  return true
}

// The current step: shown running while it runs, then with its outcome (runStep saves it).
async function execute($: EngineInterface): Promise<void> {
  const run = await read($, current)
  const repo = await rootOf($)
  const step = run === null ? null : nextStep(run)
  if (run === null || repo === null || step === null) return
  // A pipeline read again keeps a first press on Abandonner.
  if (!isAwaitingPipeline(run)) await update($, isAbandoning, () => false)
  await update($, current, () => setStep(run, step.id, 'running'))
  const cfg = await jiraConfig($, step.id === 'jira')
  const after = await runStep($, repo, run, cfg)
  await update($, current, () => after)
}

async function draftChangelog($: EngineInterface, which: 'technical' | 'business'): Promise<void> {
  const run = await read($, current)
  const repo = await rootOf($)
  if (run === null || repo === null) return
  const after = await writeChangelog($, run, await jiraConfig($), which, repo)
  await saveRun($, repo, after)
  await update($, current, () => after)
}

// The steps one after another, up to the end, the first that stops, or the pipeline's wait.
async function drive($: EngineInterface): Promise<void> {
  let isGoing = true
  while (isGoing) isGoing = await advance($)
}

// The next step, its changelogs drafted by Claude first when it waits for them; true once it is done.
async function advance($: EngineInterface): Promise<boolean> {
  const run = await read($, current)
  const step = run === null ? null : nextStep(run)
  if (run === null || step === null) return false
  const missing = missingChangelog(run)
  if (step.id === 'changelog' && missing !== null) return draftMissing($, missing)
  await execute($)
  const after = await read($, current)
  if (after !== null && isAwaitingPipeline(after)) schedulePipelineCheck($, after, PIPELINE_MS)
  return after?.steps.find(one => one.id === step.id)?.state === 'done'
}

async function draftMissing($: EngineInterface, which: 'technical' | 'business'): Promise<boolean> {
  await draftChangelog($, which)
  const after = await read($, current)
  return after !== null && after[which] !== null
}

async function launchAndDrive($: EngineInterface): Promise<void> {
  if (await launch($)) await drive($)
}

const runKey = (run: Run): string => `${run.tag}@${run.startedAt}`

// The pipeline read again in ms, off the lock: Abandonner stays usable meanwhile.
function schedulePipelineCheck($: EngineInterface, run: Run, ms: number): void {
  const key = runKey(run)
  if (pending?.key === key) return
  pending?.timer.cancel()
  pending = { key, timer: $.clock.after(ms, () => void checkPipeline($, key).catch(() => undefined)) }
}

function cancelPipelineCheck(): void {
  pending?.timer.cancel()
  pending = null
}

// One check; the next one scheduled whatever happens, as long as the run still awaits its pipeline.
async function checkPipeline($: EngineInterface, key: string): Promise<void> {
  if (pending?.key === key) pending = null
  try {
    await checkOnce($, key)
  } finally {
    await keepChecking($, key)
  }
}

// The chain taken up again if the run shown is still the one awaited, neither abandoned nor finished.
async function checkOnce($: EngineInterface, key: string): Promise<void> {
  const run = await read($, current)
  if (run === null || runKey(run) !== key || !isAwaitingPipeline(run) || isLocked) return
  await guarded($, () => drive($))
}

async function keepChecking($: EngineInterface, key: string): Promise<void> {
  const run = await read($, current)
  if (run !== null && runKey(run) === key && isAwaitingPipeline(run)) schedulePipelineCheck($, run, PIPELINE_MS)
}

// Vérifier: the pipeline read now, the check scheduled replaced.
async function checkPipelineNow($: EngineInterface): Promise<void> {
  const run = await read($, current)
  if (run === null || isLocked) return
  cancelPipelineCheck()
  await checkPipeline($, runKey(run))
}

async function fixConflict($: EngineInterface): Promise<void> {
  const run = await read($, current)
  if (run !== null) await askConflictFix($, run, config)
}

// The run dropped, its pipeline check cancelled and the pane emptied before the lock is given back.
async function dropSaved($: EngineInterface): Promise<void> {
  const repo = await rootOf($)
  if (repo !== null) await dropRun($, repo, await read($, current))
  cancelPipelineCheck()
  await update($, current, () => null)
}

// Forgets the saved run and removes its worktree (undoes nothing) under the lock; the form reloads outside it.
async function forgetRun($: EngineInterface): Promise<void> {
  if (isLocked) return
  await guarded($, () => dropSaved($))
  await startOver($, null)
}

// Like forgetRun, what the run leaves on origin and GitLab told in a toast for the user to tidy.
async function abandonRun($: EngineInterface): Promise<void> {
  if (isLocked) return
  await guarded($, async () => {
    const repo = await rootOf($)
    const run = await read($, current)
    const notice = repo === null || run === null ? null : await leftovers($, repo, run)
    await dropSaved($)
    if (notice !== null) $.ui.toast(notice, { timeoutMs: LEFTOVERS_MS })
  })
  await startOver($, null)
}

async function abandon($: EngineInterface): Promise<void> {
  if (isLocked) return
  if (await read($, isAbandoning)) return abandonRun($)
  await update($, isAbandoning, () => true)
}

async function copy($: EngineInterface, text: string, press: UiPressArgument): Promise<void> {
  await $.ui.copy({ text, surface: press.surface })
}

function noop(): void {}

// A greyed button: drawn dim, its press does nothing.
function button(v: View, key: string, label: string, onPress: (press: UiPressArgument) => Promise<unknown>, isOff = false): RenderElement {
  const off = isOff || v.isBusy
  return <v.els.Button key={key} label={label} dimColor={off} onPress={off ? noop : onPress} />
}

function act($: EngineInterface, work: () => Promise<void>): () => Promise<void> {
  return () => guarded($, work)
}

function pathLabel(kind: Kind): string {
  return PATHS.find(path => path.kind === kind)?.label ?? kind
}

function drawPathField($: EngineInterface, v: View): RenderElement {
  const { Box, Select, Text } = v.els
  const options = PATHS.filter(path => isOffered(path.kind)).map(path => ({ value: path.kind, label: path.label }))
  return (
    <Box flexDirection="column">
      <Select key="path" label="Parcours" options={options} value={v.draft.kind} onSelect={value => void choosePath($, value)} />
      {config.preprods.length === 0 && <Text dimColor>{PREPROD_HINT}</Text>}
      {v.draft.isFetching && <Text dimColor>…</Text>}
      {v.draft.fetchError !== null && <Text color="error">{v.draft.fetchError}</Text>}
      {v.draft.fetchError !== null && button(v, 'retry-fetch', 'Réessayer', () => retryFetch($))}
    </Box>
  )
}

function drawPreprodField($: EngineInterface, v: View): RenderElement {
  const options = config.preprods.map(one => ({ value: one.branch }))
  const value = v.draft.preprod?.branch ?? config.preprods[0]?.branch
  return <v.els.Select key="preprod" label="Preprod" options={options} value={value} onSelect={branch => void choosePreprod($, branch)} />
}

function drawTagField($: EngineInterface, v: View): RenderElement | null {
  const { Box, Input, Text } = v.els
  if (!known.isRead) return null
  return (
    <Box flexDirection="column">
      <Input key="tag" label="Tag" value={v.draft.tag} onInput={value => void typeTag($, value)} onSubmit={value => void submitTag($, value)} />
      {v.draft.tagError !== null && <Text color="error">{v.draft.tagError}</Text>}
    </Box>
  )
}

const TITLE_MAX = 60

function mrLabel(mr: Mr, isChosen: boolean): string {
  const ticket = mr.ticket === null ? '' : ` · ${mr.ticket}`
  return `${isChosen ? '☑' : '☐'} !${mr.iid} ${mr.title} · ${mr.author}${ticket}`
}

function shortTitle(title: string): string {
  return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title
}

// One MR: its box, !iid in bold, the title, author and ticket dimmed; the label names the whole row.
function drawMrRow($: EngineInterface, v: View, mr: Mr): RenderElement {
  const { Button, Text } = v.els
  const isChosen = v.draft.chosen.includes(mr.iid)
  const ticket = mr.ticket === null ? '' : ` · ${mr.ticket}`
  const press = v.isBusy ? noop : () => toggleMr($, mr.iid)
  return (
    <Button key={`mr-${mr.iid}`} label={mrLabel(mr, isChosen)} dimColor={v.isBusy} onPress={press}>
      {`${isChosen ? '☑' : '☐'} `}
      <Text weight="bold">{`!${mr.iid}`}</Text>
      {` ${shortTitle(mr.title)} `}
      <Text dimColor>{`· ${mr.author}${ticket}`}</Text>
    </Button>
  )
}

function drawMrField($: EngineInterface, v: View): RenderElement {
  const { Box, Input, Text } = v.els
  const shown = v.draft.candidates.filter(mr => matchesFilter(mr, v.draft.filter))
  const isEmpty = !v.draft.isLoadingMrs && v.draft.mrError === null && v.draft.candidates.length === 0
  const filter = (value: string) => void setDraft($, { filter: value })
  return (
    <Box flexDirection="column">
      <Input key="filter" label="MR" placeholder="Filtrer" value={v.draft.filter} onInput={filter} onSubmit={filter} />
      {v.draft.mrError !== null && <Text color="error">{v.draft.mrError}</Text>}
      {v.draft.mrError !== null && button(v, 'retry-mrs', 'Réessayer', () => retryMrs($))}
      {v.draft.isLoadingMrs && <Text dimColor>…</Text>}
      {isEmpty && <Text dimColor>Aucune MR approuvée et mergeable</Text>}
      <Box flexDirection="column" gap={1} marginTop={1}>
        {shown.map(mr => drawMrRow($, v, mr))}
      </Box>
    </Box>
  )
}

function drawInfo(v: View, key: string, name: string, value: string, color?: 'success'): RenderElement {
  const { Box, Text } = v.els
  return (
    <Box key={key} flexDirection="row" gap={1}>
      <Text>{name}</Text>
      <Text weight="bold" color={color}>
        {value}
      </Text>
    </Box>
  )
}

function broughtText({ from, base, count }: Brought): string {
  if (count === null) return `⚠️ commits de ${from} absents de ${base} : non vérifiés`
  return `⚠️ embarque ${count} commit${count > 1 ? 's' : ''} de ${from} absent${count > 1 ? 's' : ''} de ${base}`
}

function drawSummaryMrs(v: View, mrs: Mr[]): RenderElement {
  const { Box, Text } = v.els
  if (mrs.length === 0) return drawInfo(v, 'sum-mrs', '🔀 MR :', 'aucune')
  return (
    <Box key="sum-mrs" flexDirection="column">
      <Text>{`🔀 MR (${mrs.length}) :`}</Text>
      <Box flexDirection="column" paddingLeft={3}>
        {mrs.map(mr => (
          <Box flexDirection="column">
            <Box flexDirection="row" gap={1}>
              <Text weight="bold">{`!${mr.iid}`}</Text>
              <Text wrap="truncate-end">{mr.title}</Text>
            </Box>
            {v.draft.brought.filter(one => one.iid === mr.iid).map(one => <Text color="warning">{broughtText(one)}</Text>)}
          </Box>
        ))}
      </Box>
    </Box>
  )
}

// Live: branch, tag (green once valid), MRs, Jira status, preprod label.
function drawSummary(v: View, kind: Kind): RenderElement | null {
  const { Box, Text } = v.els
  const value = v.draft
  if (kind === 'preprod' && value.preprod === null) return null
  const cfg = detected ?? config
  const preview = planRun(kind, withRc(kind, value.tag), chosenMrs(value), cfg, value.preprod, 0)
  const statuses = kind === 'preprod' ? cfg.preprodStatus : cfg.prodStatus
  const hasJira = preview.steps.some(one => one.id === 'jira')
  const label = value.preprod?.label ?? ''
  const tagColor = canLaunch(value) ? 'success' : undefined
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text weight="bold">Résumé</Text>
      {drawInfo(v, 'sum-branch', '🌿 Branche :', preview.branch)}
      {drawInfo(v, 'sum-tag', '🏷️ Tag :', preview.tag, tagColor)}
      {drawSummaryMrs(v, preview.mrs)}
      {hasJira && drawInfo(v, 'sum-jira', '🎫 Jira :', statuses.at(-1) ?? '')}
      {kind === 'preprod' && label !== '' && drawInfo(v, 'sum-label', '🔖 Label :', label)}
    </Box>
  )
}

// One screen: each field recomputed from the ones above it.
function drawForm($: EngineInterface, v: View): RenderElement {
  const { Box, Text } = v.els
  const kind = v.draft.kind
  if (v.draft.setup !== null) return <Text color="error">{v.draft.setup}</Text>
  return (
    <Box flexDirection="column" gap={1}>
      {drawPathField($, v)}
      {kind === 'preprod' && drawPreprodField($, v)}
      {drawTagField($, v)}
      {drawMrField($, v)}
      {drawSummary(v, kind)}
      {button(v, 'launch', 'Lancer', act($, () => launchAndDrive($)), !canLaunch(v.draft))}
    </Box>
  )
}

function mrOfStep(run: Run, step: Step): Mr | undefined {
  return run.mrs.find(mr => `mr:${mr.iid}` === step.id)
}

function jiraLabel(run: Run): string {
  const cfg = detected ?? config
  const last = (run.kind === 'preprod' ? cfg.preprodStatus : cfg.prodStatus).at(-1)
  return last === undefined || last === '' ? 'Tickets Jira' : `Tickets → ${last}`
}

// A short label from the step's id: runs saved earlier keep their own long step.label.
function stepLabel(run: Run, step: Step): string {
  const mr = mrOfStep(run, step)
  if (step.id.startsWith('mr:')) return mr === undefined ? `!${step.id.slice(3)}` : `!${mr.iid} ${shortTitle(mr.title)}`
  const b = run.branch
  const labels: Record<string, string> = {
    check: 'Vérifications',
    branch: `Branche ${b}`,
    'preprod-branch': `Branche ${b}`,
    changelog: 'Changelogs',
    'branch-mr': `MR ${b} → ${config.mainBranch}`,
    'preprod-mr': `MR ${b}`,
    'merge-main': `Merge dans ${config.mainBranch}`,
    tag: `Tag ${run.tag}`,
    'merge-develop': `Merge dans ${config.developBranch}`,
    'delete-branch': `Suppression de ${b}`,
    pipeline: 'Pipeline',
    jira: jiraLabel(run),
  }
  return labels[step.id] ?? step.label
}

// What the run is doing at this step, for the progress bar.
function actionOf(run: Run, step: Step): string {
  if (step.id.startsWith('mr:')) return `Merge de !${step.id.slice(3)}`
  const b = run.branch
  const actions: Record<string, string> = {
    check: 'Vérifications',
    branch: `Création de ${b}`,
    'preprod-branch': `Création de ${b}`,
    changelog: 'Rédaction des changelogs',
    'branch-mr': 'Création de la MR',
    'preprod-mr': 'Description de la MR',
    pipeline: 'En attente du pipeline',
    'merge-main': `Merge dans ${config.mainBranch}`,
    tag: `Tag ${run.tag}`,
    'merge-develop': `Merge dans ${config.developBranch}`,
    'delete-branch': `Suppression de ${b}`,
    jira: 'Tickets Jira',
  }
  return actions[step.id] ?? stepLabel(run, step)
}

// Where the step's label leads: its MR, the run's MR once known, or its last pipeline.
function stepHref(run: Run, step: Step): string | null {
  if (step.id.startsWith('mr:')) return mrOfStep(run, step)?.webUrl ?? null
  if (step.id === 'pipeline') return run.pipeline?.webUrl ?? null
  return step.id === 'branch-mr' || step.id === 'preprod-mr' ? run.mrUrl : null
}

function drawStep(v: View, run: Run, step: Step, isCurrent: boolean): RenderElement {
  const { Box, Link, Text } = v.els
  const label = stepLabel(run, step)
  const href = stepHref(run, step)
  return (
    <Box flexDirection="column">
      <Box key={`step-${step.id}`}>
        <Text weight={isCurrent ? 'semibold' : 'regular'} color={STATE_COLOR[step.state]}>
          {`${STATE_MARK[step.state]} `}
          {href === null || href === '' ? label : <Link href={href}>{label}</Link>}
        </Text>
      </Box>
      {step.detail !== null && <Text dimColor>{step.detail}</Text>}
    </Box>
  )
}

function groupOf(step: Step): string {
  return step.id.startsWith('mr:') ? 'MR' : (GROUP_OF[step.id] ?? 'Suivi')
}

// A group done folds into one ✓ line, one to come into one ○ line; the current one shows its steps.
function drawGroup(v: View, run: Run, name: string, current: Step): RenderElement | null {
  const { Box, Text } = v.els
  const steps = run.steps.filter(one => groupOf(one) === name)
  if (steps.length === 0) return null
  if (steps.every(one => one.state === 'done')) return <Text key={`group-${name}`} color="success">{`✓ ${name}`}</Text>
  if (groupOf(current) !== name) return <Text key={`group-${name}`}>{`○ ${name}`}</Text>
  return (
    <Box key={`group-${name}`} flexDirection="column">
      <Text weight="semibold">{`◐ ${name}`}</Text>
      {steps.map(one => drawStep(v, run, one, one.id === current.id))}
    </Box>
  )
}

// The path's name without its target: 🔥 Hotfix, 🚀 Release, 👷 Release.
function pathName(kind: Kind): string {
  return pathLabel(kind).split(' → ')[0] ?? kind
}

function phaseOf(v: View, run: Run): Phase {
  if (isAwaitingPipeline(run)) return 'awaiting'
  return v.isBusy ? 'going' : 'stopped'
}

// The action under way and the steps done; while the pipeline is awaited, its status and link beside it.
function drawProgress(v: View, run: Run, step: Step, phase: Phase): RenderElement {
  const { Box, Link, Progress, Text } = v.els
  const done = run.steps.filter(one => one.state === 'done').length
  const total = run.steps.length
  const isStopped = phase === 'stopped'
  const label = isStopped ? `Arrêté : ${stepLabel(run, step)}` : actionOf(run, step)
  const pipeline = phase === 'awaiting' ? (run.pipeline ?? null) : null
  return (
    <Box flexDirection="column">
      <Box key="progress" flexDirection="column">
        <Progress label={label} value={done} max={total} valueText={`${done}/${total}`} color={isStopped ? 'error' : undefined} />
      </Box>
      {pipeline !== null && (
        <Box key="pipeline" flexDirection="row" gap={1}>
          <Text dimColor>{pipeline.status}</Text>
          {pipeline.webUrl !== '' && <Link href={pipeline.webUrl}>{pipeline.webUrl}</Link>}
        </Box>
      )}
    </Box>
  )
}

// The run's MR, once created or found.
function drawRunMr(v: View, run: Run): RenderElement | null {
  if (run.mrUrl === null || run.mrUrl === '') return null
  const target = run.kind === 'preprod' ? config.developBranch : config.mainBranch
  return <v.els.Link href={run.mrUrl}>{`MR ${run.branch} → ${target}`}</v.els.Link>
}

// Reprendre and the conflict's fix only once the run stopped, Vérifier while the pipeline is awaited; Abandonner always.
function drawButtons($: EngineInterface, v: View, step: Step, phase: Phase): RenderElement {
  const isStopped = phase === 'stopped'
  return (
    <v.els.Box flexDirection="row" gap={1} marginTop={1}>
      {isStopped && button(v, 'resume', 'Reprendre', act($, () => drive($)))}
      {isStopped && step.state === 'conflict' && button(v, 'fix-conflict', '🤖 Corriger le conflit avec Claude', act($, () => fixConflict($)))}
      {phase === 'awaiting' && button(v, 'check-pipeline', 'Vérifier', () => checkPipelineNow($))}
      {button(v, 'abandon', v.isAbandoning ? 'Abandonner ?' : 'Abandonner', () => abandon($))}
    </v.els.Box>
  )
}

function drawRun($: EngineInterface, v: View, run: Run): RenderElement {
  const { Box, Text } = v.els
  const step = nextStep(run)
  if (step === null) return drawEnd($, v, run)
  const phase = phaseOf(v, run)
  return (
    <Box flexDirection="column" gap={1}>
      <Box flexDirection="column">
        <Text weight="bold">{`${pathName(run.kind)} ${run.tag}`}</Text>
        {drawProgress(v, run, step, phase)}
        {drawRunMr(v, run)}
      </Box>
      <Box flexDirection="column">{GROUPS.map(name => drawGroup(v, run, name, step))}</Box>
      {drawButtons($, v, step, phase)}
    </Box>
  )
}

function endLines(run: Run): string[] {
  const branches = run.kind === 'preprod' ? run.branch : `${run.branch} → ${config.mainBranch}, ${config.developBranch}`
  const moved = run.moved.filter(one => one.to !== null && one.error === undefined).map(one => `${one.key} : ${one.from} → ${one.to}`)
  const unchanged = run.moved.filter(one => one.to === null && one.error === undefined).map(one => `${one.key} : ${one.from} (inchangé)`)
  const left = run.moved.filter(one => one.error !== undefined).map(one => `${one.key} : ${one.to === null ? one.from : `${one.from} → ${one.to}`} — ${one.error}`)
  return [pathLabel(run.kind), `Tag : ${run.tag}`, `Branches : ${branches}`, ...moved, ...unchanged, ...left]
}

function drawBusiness($: EngineInterface, v: View, run: Run): RenderElement {
  const { Box, Text } = v.els
  const write = act($, () => draftChangelog($, 'business'))
  const text = run.business
  return (
    <Box flexDirection="column" gap={1}>
      <Text weight="semibold">Changelog métier</Text>
      {typeof run.businessError === 'string' && <Text color="error">{run.businessError}</Text>}
      {text === null && button(v, 'write-business', 'Rédiger avec Claude', write)}
      {text !== null && <Text>{text}</Text>}
      {text !== null && button(v, 'copy-business', 'Copier', press => copy($, text, press))}
    </Box>
  )
}

function drawEnd($: EngineInterface, v: View, run: Run): RenderElement {
  const { Box, Link, Text } = v.els
  return (
    <Box flexDirection="column" gap={1}>
      <Text weight="semibold">Terminé</Text>
      <Box flexDirection="column">
        {endLines(run).map(line => (
          <Text>{line}</Text>
        ))}
        {run.mrUrl !== null && <Link href={run.mrUrl}>{run.mrUrl}</Link>}
      </Box>
      {drawBusiness($, v, run)}
      {button(v, 'new-release', 'Nouvelle release', () => forgetRun($))}
    </Box>
  )
}

function drawPane($: EngineInterface, v: View): RenderElement {
  return v.run === null ? drawForm($, v) : drawRun($, v, v.run)
}

export const register: Register = (on, options) => {
  globalOptions = options as Readonly<Record<string, unknown>>
  config = readConfig(globalOptions)
  detected = null
  root = null
  hasLoaded = false

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    root = null
    await update($, busy, () => false)
    await update($, isAbandoning, () => false)
    await update($, draft, () => EMPTY)
    hasLoaded = false
    cancelPipelineCheck()
    await $.command.register({ name: 'ez-flow', description: 'Mène un hotfix ou une release gitflow de bout en bout' })
    $.clock.after(0, () => void loadRestored($).catch(() => undefined))
    return started
  })

  // Lends other mods `$.ezflow`: a mod cannot close another one's pane. To open it, they run /ez-flow
  // ($.command.run), whose hook fills the pane with the saved run: this layer's own calls would skip that hook.
  on('engine.create', async (_$, e, next) => {
    const beneath = await next(e)
    // Whether the pane is the one the surface shows.
    const isPaneShown = async (): Promise<boolean> => (await beneath.ui.panes()).some(pane => pane.id === PANE && pane.isShown)
    const closePane = async (): Promise<void> => {
      await beneath.ui.close({ id: PANE })
    }
    return { ...beneath, ezflow: { isPaneShown, closePane } }
  })

  // While steps run, the pane is only brought forward: the run shown is the chain's, not the store's.
  on('command.run', { command: 'ez-flow' }, async $ => {
    await showPane($)
    if (!isLocked) await loadPane($)
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const v: View = {
      els: $.ui.resolve(e),
      draft: await read($, draft),
      run: await read($, current),
      isBusy: await read($, busy),
      isAbandoning: await read($, isAbandoning),
    }
    return drawPane($, v)
  })
}
