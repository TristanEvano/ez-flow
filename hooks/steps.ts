// A run's path and progress: the steps of a hotfix or a release, their state, pure functions only.

import type { Config, Preprod } from './config'
import { isJiraOn } from './config'
import type { Mr } from './mrs'
import type { Kind } from './version'

export type StepState = 'todo' | 'running' | 'done' | 'failed' | 'conflict'

export type StepId =
  | 'check'
  | 'branch'
  | 'preprod-branch'
  | `mr:${number}`
  | 'changelog'
  | 'branch-mr'
  | 'pipeline'
  | 'preprod-mr'
  | 'merge-main'
  | 'tag'
  | 'merge-develop'
  | 'delete-branch'
  | 'jira'

export type Step = { id: StepId; label: string; state: StepState; detail: string | null }

export type Run = {
  kind: Kind
  tag: string
  branch: string
  preprod: Preprod | null
  mrs: Mr[]
  steps: Step[]
  technical: string | null
  business: string | null
  // Why Claude did not write the business changelog (end screen); absent from runs saved before it.
  businessError?: string | null
  mrUrl: string | null
  // When the run's MR was created or found (prod), for the pipeline step's wait; absent from runs saved before it.
  mrAt?: number
  // The MR's last pipeline as last read (pipeline step); absent from runs saved before it.
  pipeline?: { status: string; webUrl: string } | null
  // The MR's head commit the pipeline passed on: merge-main stops if the branch moved since; absent from runs saved before it.
  pipelineSha?: string
  // Commit the tag goes on: the merge pushed to main, or the preprod branch's last push; absent from runs saved before it.
  tagAt?: string
  worktree: string | null
  moved: Array<{ key: string; from: string; to: string | null; error?: string }>
  startedAt: number
}

const KINDS: readonly string[] = ['hotfix', 'release', 'preprod']
const STATES: readonly string[] = ['todo', 'running', 'done', 'failed', 'conflict']
const IDS: readonly string[] = [
  'check',
  'branch',
  'preprod-branch',
  'changelog',
  'branch-mr',
  'pipeline',
  'preprod-mr',
  'merge-main',
  'tag',
  'merge-develop',
  'delete-branch',
  'jira',
]

const step = (id: StepId, label: string): Step => ({ id, label, state: 'todo', detail: null })

function branchOf(kind: Kind, tag: string, config: Config, preprod: Preprod | null): string {
  if (kind === 'preprod') return preprod?.branch ?? ''
  return `${kind === 'hotfix' ? config.hotfixPrefix : config.releasePrefix}${tag}`
}

// None when Jira is not set up (server or site unknown) or no MR has a ticket.
function jiraSteps(mrs: Mr[], statuses: string[], config: Config): Step[] {
  if (!isJiraOn(config) || !mrs.some(mr => mr.ticket !== null)) return []
  return [step('jira', `Passer les tickets à ${statuses[statuses.length - 1] ?? ''}`)]
}

function prodSteps(kind: Kind, tag: string, b: string, mrs: Mr[], config: Config): Step[] {
  const m = config.mainBranch
  const d = config.developBranch
  return [
    step('check', `Vérifier ${m}, ${d}, le tag et les droits`),
    step('branch', `Créer ${b} depuis ${kind === 'hotfix' ? m : d}`),
    ...mrs.map(mr => step(`mr:${mr.iid}`, `Merger !${mr.iid} dans ${b} et supprimer sa branche`)),
    step('changelog', 'Rédiger les changelogs technique et métier'),
    step('branch-mr', `Créer la MR ${b} → ${m}`),
    step('pipeline', `Attendre le pipeline de la MR ${b} → ${m}`),
    step('merge-main', `Merger ${b} dans ${m}`),
    step('tag', `Poser le tag ${tag}`),
    step('merge-develop', `Merger ${b} dans ${d}`),
    step('delete-branch', `Supprimer ${b}`),
    ...jiraSteps(mrs, config.prodStatus, config),
  ]
}

function preprodSteps(tag: string, b: string, mrs: Mr[], config: Config, label: string): Step[] {
  const labelled = label === '' ? '' : ` (label ${label})`
  return [
    step('check', `Vérifier ${config.developBranch} et le tag`),
    step('preprod-branch', `Préparer ${b} et sa MR`),
    ...mrs.map(mr => step(`mr:${mr.iid}`, `Merger la branche de !${mr.iid} dans ${b}${labelled}`)),
    step('changelog', 'Rédiger les changelogs technique et métier'),
    step('preprod-mr', `Compléter la description de la MR ${b}`),
    step('tag', `Poser le tag ${tag}`),
    ...jiraSteps(mrs, config.preprodStatus, config),
  ]
}

// Each MR once, by iid, the first kept.
function uniqueMrs(mrs: Mr[]): Mr[] {
  return mrs.filter((mr, at) => mrs.findIndex(one => one.iid === mr.iid) === at)
}

export function planRun(
  kind: Kind,
  tag: string,
  chosen: Mr[],
  config: Config,
  preprod: Preprod | null,
  startedAt: number,
): Run {
  if (kind === 'preprod' && preprod === null) throw new Error('A preprod run needs its preprod branch')
  const mrs = uniqueMrs(chosen)
  const branch = branchOf(kind, tag, config, preprod)
  const steps =
    kind === 'preprod'
      ? preprodSteps(tag, branch, mrs, config, preprod?.label ?? '')
      : prodSteps(kind, tag, branch, mrs, config)
  return {
    kind,
    tag,
    branch,
    preprod: kind === 'preprod' ? preprod : null,
    mrs,
    steps,
    technical: null,
    business: null,
    mrUrl: null,
    worktree: null,
    moved: [],
    startedAt,
  }
}

export function nextStep(run: Run): Step | null {
  return run.steps.find(one => one.state !== 'done') ?? null
}

// detail left out: kept; null: cleared.
export function setStep(run: Run, id: StepId, state: StepState, detail?: string | null): Run {
  const steps = run.steps.map(one =>
    one.id === id ? { ...one, state, detail: detail === undefined ? one.detail : detail } : one,
  )
  return { ...run, steps }
}

// The pipeline step left running: its MR's pipeline is awaited, checked again later.
export function isAwaitingPipeline(run: Run): boolean {
  const step = nextStep(run)
  return step?.id === 'pipeline' && step.state === 'running'
}

export function isFinished(run: Run): boolean {
  return run.steps.every(one => one.state === 'done')
}

export function storeKey(repoRoot: string): string {
  return `run:${repoRoot}`
}

function isStepId(value: unknown): boolean {
  if (typeof value !== 'string') return false
  return IDS.includes(value) || /^mr:\d+$/.test(value)
}

function isStep(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  const data = value as Record<string, unknown>
  return isStepId(data.id) && typeof data.label === 'string' && STATES.includes(String(data.state))
}

function hasPreprod(data: Record<string, unknown>): boolean {
  return data.kind !== 'preprod' || (data.preprod !== null && typeof data.preprod === 'object')
}

export function isRun(value: unknown): value is Run {
  if (value === null || typeof value !== 'object') return false
  const data = value as Record<string, unknown>
  const isNamed = KINDS.includes(String(data.kind)) && typeof data.tag === 'string' && hasPreprod(data)
  const hasBranch = typeof data.branch === 'string' && data.branch !== ''
  const hasLists = Array.isArray(data.mrs) && Array.isArray(data.moved) && typeof data.startedAt === 'number'
  return isNamed && hasBranch && hasLists && Array.isArray(data.steps) && data.steps.every(isStep)
}
