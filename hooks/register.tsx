import { atom, read, update } from 'claude-code'
import type { Elements, EngineInterface, Register, RenderElement, UiPressArgument } from 'claude-code'

import type { Config } from './config'
import { isJiraOn, readConfig } from './config'
import { fetchAll, firstLine, repoRoot, tags } from './git'
import { candidates, glab, glabSetup, projectId } from './gitlab'
import { detectJira } from './jira'
import { matchesFilter } from './mrs'
import { askConflictFix, dropRun, loadRun, runStep, saveRun, writeChangelog } from './run'
import { isFinished, nextStep, planRun, setStep } from './steps'
import { checkTag, parseTag, proposeTag, rcFor } from './version'
import type { Draft, Kind, Mr, Run, Screen, Step, StepState } from '../types'

const PANE = 'ez-flow'
const TITLE = 'ez-flow'
const PATHS: Array<{ kind: Kind; label: string }> = [
  { kind: 'hotfix', label: 'Hotfix → production' },
  { kind: 'release', label: 'Release → production' },
  { kind: 'preprod', label: 'Release → preprod' },
]
const PREPROD_HINT = 'Réglez les branches de preprod (/plugin configure ez-flow@claude-mods)'
const STATE_LABEL: Record<StepState, string> = {
  todo: 'à faire',
  running: 'en cours',
  done: '✓',
  failed: 'en échec',
  conflict: 'en échec',
}
const NO_PROJECT = 'Projet GitLab introuvable'
const NO_REPO = "Dossier hors d'un dépôt git"
const EMPTY: Draft = {
  kind: null,
  preprod: null,
  tag: '',
  tagError: null,
  candidates: [],
  chosen: [],
  filter: '',
  loading: false,
  setup: null,
}

const screen = atom({ plugin: 'ez-flow', key: 'screen' } as const, 'path')
const draft = atom({ plugin: 'ez-flow', key: 'draft' } as const, EMPTY)
const current = atom({ plugin: 'ez-flow', key: 'current' } as const, null)
const busy = atom({ plugin: 'ez-flow', key: 'busy' } as const, false)
const isAbandoning = atom({ plugin: 'ez-flow', key: 'isAbandoning' } as const, false)

type Els = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button' | 'Input' | 'Select' | 'Link'>
type View = { els: Els; draft: Draft; run: Run | null; isBusy: boolean; isAbandoning: boolean }

// Options in force; Jira detected once found; the session's folder, its repository and its tags.
let config: Config = readConfig({})
let detected: Config | null = null
let cwd = ''
let root: string | null = null
let known: { main: string[]; all: string[] } = { main: [], all: [] }
// Taken before any await: two presses in a row never run two actions (the busy atom only draws).
let isLocked = false

async function rootOf($: EngineInterface): Promise<string | null> {
  if (root === null) root = await repoRoot($, cwd)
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

async function startOver($: EngineInterface, setup: string | null): Promise<void> {
  await update($, current, () => null)
  await update($, isAbandoning, () => false)
  await update($, draft, () => ({ ...EMPTY, setup }))
  await update($, screen, () => 'path')
}

// glab missing, signed out or failing: what to do, null when it answers.
async function glabProblem($: EngineInterface, repo: string): Promise<string | null> {
  const probe = await glab($, repo, ['repo', 'view', '-F', 'json'])
  if (probe.ok) return null
  return glabSetup(probe.err, config.gitlabHost) ?? `GitLab : ${firstLine(probe.err) || 'échec'}`
}

// Fills the pane once open: the saved run, else the first screen.
async function loadPane($: EngineInterface): Promise<void> {
  const repo = await rootOf($)
  if (repo === null) return startOver($, NO_REPO)
  const saved = await loadRun($, repo)
  if (saved === null) return startOver($, await glabProblem($, repo))
  await update($, isAbandoning, () => false)
  await update($, current, () => saved)
  await update($, screen, () => 'run')
}

async function choosePath($: EngineInterface, kind: Kind): Promise<void> {
  const repo = await rootOf($)
  if (repo === null) return
  await setDraft($, { loading: true, tagError: null })
  const fetched = await fetchAll($, repo)
  if (!fetched.ok) return setDraft($, { loading: false, tagError: 'error' in fetched ? fetched.error : 'git fetch' })
  known = await tags($, repo, config.mainBranch)
  const preprod = kind === 'preprod' ? ((await read($, draft)).preprod ?? config.preprods[0] ?? null) : null
  const tag = proposeTag(kind, known.main, known.all)
  await setDraft($, { kind, preprod, tag, tagError: checkTag(kind, tag, known.all), loading: false })
  await update($, screen, () => 'tag')
}

// In preprod, a plain X.Y.Z becomes its next release candidate.
function withRc(kind: Kind, value: string): string {
  const version = parseTag(value)
  return kind === 'preprod' && version !== null && version.rc === null ? rcFor(value, known.all) : value
}

// The text as typed; the error is the one the tag will have once Suivant adds its rc.
async function typeTag($: EngineInterface, value: string): Promise<void> {
  const { kind } = await read($, draft)
  if (kind === null) return
  const tag = value.trim()
  await setDraft($, { tag, tagError: checkTag(kind, withRc(kind, tag), known.all) })
}

async function loadCandidates($: EngineInterface): Promise<{ mrs: Mr[]; error: string | null }> {
  const repo = await rootOf($)
  const project = repo === null ? null : await projectId($, repo)
  if (repo === null || project === null) return { mrs: [], error: NO_PROJECT }
  return candidates($, repo, project, config)
}

async function toMrs($: EngineInterface): Promise<void> {
  const { tagError, kind, tag } = await read($, draft)
  if (tagError !== null || kind === null) return
  await setDraft($, { tag: withRc(kind, tag), loading: true, setup: null })
  await update($, screen, () => 'mrs')
  const found = await loadCandidates($)
  await update($, draft, value => ({
    ...value,
    candidates: found.mrs,
    chosen: value.chosen.filter(iid => found.mrs.some(mr => mr.iid === iid)),
    setup: found.error,
    loading: false,
  }))
}

// Back a screen: the tag error stays on the tag screen, the MR list's error on the MR screen.
async function backTo($: EngineInterface, shown: 'path' | 'tag'): Promise<void> {
  await setDraft($, shown === 'path' ? { tagError: null } : { setup: null })
  await update($, screen, () => shown)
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

async function toRecap($: EngineInterface): Promise<void> {
  await jiraConfig($)
  await update($, screen, () => 'recap')
}

async function launch($: EngineInterface): Promise<void> {
  const value = await read($, draft)
  const repo = await rootOf($)
  if (value.kind === null || repo === null) return
  const cfg = await jiraConfig($)
  const run = planRun(value.kind, value.tag, chosenMrs(value), cfg, value.preprod, await $.clock.now())
  await saveRun($, repo, run)
  await update($, current, () => run)
  await update($, draft, () => EMPTY)
  await update($, screen, () => 'run')
}

// The current step: shown running while it runs, then with its outcome (runStep saves it).
async function execute($: EngineInterface): Promise<void> {
  const run = await read($, current)
  const repo = await rootOf($)
  const step = run === null ? null : nextStep(run)
  if (run === null || repo === null || step === null) return
  await update($, isAbandoning, () => false)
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

async function fixConflict($: EngineInterface): Promise<void> {
  const run = await read($, current)
  if (run !== null) await askConflictFix($, run, config)
}

// Forgets the saved run and removes its worktree, undoes nothing.
async function forgetRun($: EngineInterface): Promise<void> {
  const repo = await rootOf($)
  if (repo !== null) await dropRun($, repo, await read($, current))
  await startOver($, null)
}

async function abandon($: EngineInterface): Promise<void> {
  if (isLocked) return
  if (await read($, isAbandoning)) return guarded($, () => forgetRun($))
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

function drawPreprods($: EngineInterface, v: View): RenderElement | null {
  const { Select } = v.els
  if (config.preprods.length < 2) return null
  const options = config.preprods.map(one => ({ value: one.branch }))
  const value = v.draft.preprod?.branch ?? config.preprods[0]?.branch
  const pick = (branch: string) => void setDraft($, { preprod: config.preprods.find(one => one.branch === branch) ?? null })
  return <Select key="preprod" options={options} value={value} onSelect={pick} />
}

function drawPath($: EngineInterface, v: View): RenderElement {
  const { Box, Text } = v.els
  const isOff = (kind: Kind) => v.draft.setup !== null || v.draft.loading || (kind === 'preprod' && config.preprods.length === 0)
  return (
    <Box flexDirection="column">
      {v.draft.setup !== null && <Text color="error">{v.draft.setup}</Text>}
      {v.draft.tagError !== null && <Text color="error">{v.draft.tagError}</Text>}
      {PATHS.map(path => button(v, path.kind, path.label, act($, () => choosePath($, path.kind)), isOff(path.kind)))}
      {v.draft.setup === null && config.preprods.length === 0 && <Text dimColor>{PREPROD_HINT}</Text>}
      {v.draft.setup === null && drawPreprods($, v)}
    </Box>
  )
}

function drawTag($: EngineInterface, v: View): RenderElement {
  const { Box, Input, Text } = v.els
  const submit = (value: string) => void typeTag($, value).then(() => guarded($, () => toMrs($)))
  return (
    <Box flexDirection="column">
      <Input key="tag" label="Tag" value={v.draft.tag} onInput={value => void typeTag($, value)} onSubmit={submit} />
      {v.draft.tagError !== null && <Text color="error">{v.draft.tagError}</Text>}
      <Box flexDirection="row" gap={1}>
        {button(v, 'back', 'Retour', () => backTo($, 'path'))}
        {button(v, 'next', 'Suivant', act($, () => toMrs($)), v.draft.tagError !== null)}
      </Box>
    </Box>
  )
}

function mrLabel(mr: Mr, isChosen: boolean): string {
  const ticket = mr.ticket === null ? '' : ` · ${mr.ticket}`
  return `${isChosen ? '☑' : '☐'} !${mr.iid} ${mr.title} · ${mr.author}${ticket}`
}

function drawMrs($: EngineInterface, v: View): RenderElement {
  const { Box, Input, Text } = v.els
  const shown = v.draft.candidates.filter(mr => matchesFilter(mr, v.draft.filter))
  const isEmpty = !v.draft.loading && v.draft.setup === null && v.draft.candidates.length === 0
  const filter = (value: string) => void setDraft($, { filter: value })
  return (
    <Box flexDirection="column">
      <Input key="filter" label="Filtrer" value={v.draft.filter} onInput={filter} onSubmit={filter} />
      {v.draft.setup !== null && <Text color="error">{v.draft.setup}</Text>}
      {v.draft.loading && <Text dimColor>…</Text>}
      {isEmpty && <Text dimColor>Aucune MR approuvée et mergeable</Text>}
      {shown.map(mr => button(v, `mr-${mr.iid}`, mrLabel(mr, v.draft.chosen.includes(mr.iid)), () => toggleMr($, mr.iid)))}
      <Box flexDirection="row" gap={1}>
        {button(v, 'back', 'Retour', () => backTo($, 'tag'))}
        {button(v, 'next', 'Suivant', act($, () => toRecap($)), v.draft.loading)}
      </Box>
    </Box>
  )
}

function recapLines(value: Draft, kind: Kind): string[] {
  const cfg = detected ?? config
  const preview = planRun(kind, value.tag, chosenMrs(value), cfg, value.preprod, 0)
  const mrs = preview.mrs.map(mr => `MR : !${mr.iid} ${mr.title}`)
  const statuses = kind === 'preprod' ? cfg.preprodStatus : cfg.prodStatus
  const hasJira = preview.steps.some(one => one.id === 'jira')
  const label = value.preprod?.label ?? ''
  return [
    `Parcours : ${PATHS.find(path => path.kind === kind)?.label ?? kind}`,
    `Tag : ${value.tag}`,
    `Branche : ${preview.branch}`,
    ...(mrs.length > 0 ? mrs : ['MR : aucune']),
    ...(hasJira ? [`Jira : ${statuses.at(-1) ?? ''}`] : []),
    ...(kind === 'preprod' && label !== '' ? [`Label : ${label}`] : []),
  ]
}

function drawRecap($: EngineInterface, v: View): RenderElement {
  const { Box, Text } = v.els
  const kind = v.draft.kind
  if (kind === null) return drawPath($, v)
  return (
    <Box flexDirection="column">
      <Text weight="semibold">Récapitulatif</Text>
      {recapLines(v.draft, kind).map(line => (
        <Text>{line}</Text>
      ))}
      <Box flexDirection="row" gap={1}>
        {button(v, 'back', 'Retour', async () => update($, screen, () => 'mrs'))}
        {button(v, 'launch', 'Lancer', act($, () => launch($)))}
      </Box>
    </Box>
  )
}

function drawChangelog($: EngineInterface, v: View, run: Run): RenderElement {
  const { Box, Text } = v.els
  const write = act($, () => draftChangelog($, 'technical'))
  if (run.technical === null) return button(v, 'write-technical', 'Rédiger avec Claude', write)
  const text = run.technical
  return (
    <Box flexDirection="column">
      <Text weight="semibold">Changelog technique</Text>
      <Text>{text}</Text>
      <Box flexDirection="row" gap={1}>
        {button(v, 'regenerate', 'Régénérer', write)}
        {button(v, 'copy-technical', 'Copier', press => copy($, text, press))}
      </Box>
    </Box>
  )
}

function drawActions($: EngineInterface, v: View, run: Run, step: Step): RenderElement {
  const { Box } = v.els
  const isStopped = step.state === 'failed' || step.state === 'conflict' || (step.state === 'running' && !v.isBusy)
  return (
    <Box flexDirection="column">
      {step.id === 'changelog' && drawChangelog($, v, run)}
      <Box flexDirection="row" gap={1}>
        {button(v, 'execute', isStopped ? 'Reprendre' : 'Exécuter', act($, () => execute($)))}
        {step.state === 'conflict' && button(v, 'fix-conflict', '🤖 Corriger le conflit avec Claude', act($, () => fixConflict($)))}
      </Box>
    </Box>
  )
}

function drawStep($: EngineInterface, v: View, run: Run, step: Step, isCurrent: boolean): RenderElement {
  const { Box, Text } = v.els
  return (
    <Box flexDirection="column">
      <Text weight={isCurrent ? 'semibold' : 'regular'}>
        {step.label} · {STATE_LABEL[step.state]}
      </Text>
      {step.detail !== null && <Text dimColor>{step.detail}</Text>}
      {isCurrent && drawActions($, v, run, step)}
    </Box>
  )
}

function drawRun($: EngineInterface, v: View, run: Run): RenderElement {
  const { Box } = v.els
  if (isFinished(run)) return drawEnd($, v, run)
  const step = nextStep(run)
  return (
    <Box flexDirection="column">
      {run.steps.map(one => drawStep($, v, run, one, one.id === step?.id))}
      {button(v, 'abandon', v.isAbandoning ? 'Abandonner ?' : 'Abandonner', () => abandon($))}
    </Box>
  )
}

function endLines(run: Run): string[] {
  const branches = run.kind === 'preprod' ? run.branch : `${run.branch} → ${config.mainBranch}, ${config.developBranch}`
  const moved = run.moved.filter(one => one.to !== null).map(one => `${one.key} : ${one.from} → ${one.to}`)
  const unchanged = run.moved.filter(one => one.to === null).map(one => `${one.key} : ${one.from} (inchangé)`)
  return [`Tag : ${run.tag}`, `Branches : ${branches}`, ...moved, ...unchanged]
}

function drawBusiness($: EngineInterface, v: View, run: Run): RenderElement {
  const { Box, Text } = v.els
  const write = act($, () => draftChangelog($, 'business'))
  const text = run.business
  return (
    <Box flexDirection="column">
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
    <Box flexDirection="column">
      <Text weight="semibold">Terminé</Text>
      {endLines(run).map(line => (
        <Text>{line}</Text>
      ))}
      {run.mrUrl !== null && <Link href={run.mrUrl}>{run.mrUrl}</Link>}
      {drawBusiness($, v, run)}
      {button(v, 'new-release', 'Nouvelle release', act($, () => forgetRun($)))}
    </Box>
  )
}

function drawScreen($: EngineInterface, v: View, shown: Screen): RenderElement {
  if (shown === 'tag') return drawTag($, v)
  if (shown === 'mrs') return drawMrs($, v)
  if (shown === 'recap') return drawRecap($, v)
  if (shown === 'run' && v.run !== null) return drawRun($, v, v.run)
  return drawPath($, v)
}

export const register: Register = (on, options) => {
  config = readConfig(options as Readonly<Record<string, unknown>>)
  detected = null
  root = null

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    cwd = e.cwd
    root = null
    await update($, busy, () => false)
    await update($, isAbandoning, () => false)
    await setDraft($, { loading: false })
    await $.command.register({ name: 'ez-flow', description: 'Guide un hotfix ou une release gitflow, étape par étape' })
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

  on('command.run', { command: 'ez-flow' }, async $ => {
    await $.ui.open({ id: PANE, title: TITLE })
    await loadPane($)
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
    return drawScreen($, v, await read($, screen))
  })
}
