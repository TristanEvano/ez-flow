// Runs a run's steps one at a time: git in the run's worktree, GitLab, Jira, Claude for the changelogs.

import type { EngineInterface, ModelCompleteResult } from 'claude-code'

import type { ChangelogInput } from './changelog'
import { businessPrompt, cleanReply, technicalPrompt } from './changelog'
import type { Config } from './config'
import { isJiraOn } from './config'
import type { Done } from './git'
import {
  cleanWorktree,
  concludeMerge,
  detachAt,
  detachOn,
  dropWorktree,
  errorLine,
  fetchAll,
  fetchBranches,
  firstLine,
  head,
  isIn,
  isUpToDate,
  mergedAt,
  mergeInto,
  prepareWorktree,
  pushHead,
  pushTag,
  remoteHas,
  removeWorktree,
  tagHead,
  unmerged,
  tags,
} from './git'
import type { Pipeline } from './gitlab'
import { addLabel, createMr, deleteBranch, findMr, glab, headPipeline, projectId, pushRights, retarget, setDescription } from './gitlab'
import { moveTickets, ticketTitle } from './jira'
import type { Mr } from './mrs'
import { isSha } from './mrs'
import type { Run, Step, StepId, StepState } from './steps'
import { isRun, nextStep, setStep, storeKey } from './steps'
import { checkTag, parseTag } from './version'

type Ctx = { root: string; run: Run; config: Config }
// from: what is merged, the MR's head seen in the form or origin/<source>.
type Merge = { source: string; target: string; from: string }
type Ended = { state: StepState; detail: string | null; patch?: Partial<Run> }

const DONE: Ended = { state: 'done', detail: null }
const TICKETS_MS = 20_000
const NO_PROJECT = 'Projet GitLab introuvable'
const TEMPLATES = '.gitlab/merge_request_templates/'
const MERGED_PAUSES = 4
const MERGED_PAUSE_MS = 1_500
const PASSED = ['success', 'skipped', 'manual']
const BROKEN = ['failed', 'canceled']
// No pipeline this long after the MR's creation: the repository has no CI.
const NO_CI_MS = 5 * 60_000

const failed = (detail: string): Ended => ({ state: 'failed', detail })

export async function loadRun($: EngineInterface, root: string): Promise<Run | null> {
  const stored = await $.store.get(storeKey(root)).catch(() => undefined)
  return isRun(stored) ? stored : null
}

export async function saveRun($: EngineInterface, root: string, run: Run): Promise<void> {
  await $.store.set(storeKey(root), run).catch(() => undefined)
}

// The run forgotten and its worktree removed (temporary): nothing is undone on the repository.
export async function dropRun($: EngineInterface, root: string, run: Run | null): Promise<void> {
  if (run !== null) await dropWorktree($, root, run.tag)
  await $.store.delete(storeKey(root)).catch(() => undefined)
}

// The next step, saved as running, then with its outcome; a step in conflict is resumed after its merge.
export async function runStep($: EngineInterface, root: string, run: Run, config: Config): Promise<Run> {
  const step = nextStep(run)
  if (step === null) return run
  const started = setStep(run, step.id, 'running')
  await saveRun($, root, started)
  const ctx = { root, run: started, config }
  const ended = await settle(async () => ((await isResumable($, ctx, step)) ? resume($, ctx, step) : perform($, ctx, step)))
  const after = setStep({ ...started, ...ended.patch }, step.id, ended.state, ended.detail)
  await saveRun($, root, after)
  return after
}

async function settle(work: () => Promise<Ended>): Promise<Ended> {
  return work().catch(error => failed(firstLine(error instanceof Error ? error.message : String(error))))
}

function ended(done: Done): Ended {
  if (done.ok) return DONE
  return 'conflict' in done ? { state: 'conflict', detail: done.conflict.join(', ') } : failed(done.error)
}

// Each command in turn, up to the first that does not succeed.
async function chain(commands: Array<() => Promise<Done>>): Promise<Done> {
  for (const command of commands) {
    const done = await command()
    if (!done.ok) return done
  }
  return { ok: true }
}

async function perform($: EngineInterface, ctx: Ctx, step: Step): Promise<Ended> {
  if (step.id.startsWith('mr:')) return mergeMr($, ctx, step.id)
  const work: Record<string, (one: Ctx) => Promise<Ended>> = {
    check: one => check($, one),
    branch: one => createBranch($, one),
    'preprod-branch': one => preprodBranch($, one),
    changelog: async one => (missingChangelog(one.run) === null ? DONE : { state: 'todo', detail: null }),
    'branch-mr': one => branchMr($, one),
    pipeline: one => awaitPipeline($, one),
    'preprod-mr': one => preprodMr($, one),
    'merge-main': one => mergeBranch($, one, one.config.mainBranch, 'merge-main'),
    tag: one => putTag($, one),
    'merge-develop': one => mergeBranch($, one, one.config.developBranch, 'merge-develop'),
    'delete-branch': one => deleteRunBranch($, one),
    jira: one => moveRunTickets($, one),
  }
  return work[step.id]?.(ctx) ?? failed(step.id)
}

// A conflict, or a merge step left running (session gone) whose merge is under way or done but not pushed.
async function isResumable($: EngineInterface, ctx: Ctx, step: Step): Promise<boolean> {
  if (step.state === 'conflict') return true
  const merge = mergeOf(ctx.run, ctx.config, step.id)
  if (step.state !== 'running' || merge === null || ctx.run.worktree === null) return false
  return holdsMerge($, ctx.run.worktree, merge)
}

// What a step merges; null for a step without a merge.
function mergeOf(run: Run, config: Config, id: StepId): Merge | null {
  const from = `origin/${run.branch}`
  if (id.startsWith('mr:')) return mrMerge(mrOf(run, id), run.branch)
  if (id === 'merge-main') return { source: run.branch, target: config.mainBranch, from }
  return id === 'merge-develop' ? { source: run.branch, target: config.developBranch, from } : null
}

function mrMerge(mr: Mr, target: string): Merge {
  return { source: mr.sourceBranch, target, from: mr.sha ?? `origin/${mr.sourceBranch}` }
}

// HEAD detached: the worktree holds this merge under way (HEAD on origin/<target>, MERGE_HEAD on what is merged)
// or committed and not pushed (its parents on them). Ahead of origin/<target> alone would also match the previous step's head.
async function holdsMerge($: EngineInterface, wt: string, merge: Merge): Promise<boolean> {
  const isUnderWay = (await commitOf($, wt, 'MERGE_HEAD')) !== null
  const [base, other] = isUnderWay ? ['HEAD', 'MERGE_HEAD'] : ['HEAD^1', 'HEAD^2']
  return (await isSame($, wt, base, `origin/${merge.target}`)) && (await isSame($, wt, other, merge.from))
}

async function isSame($: EngineInterface, wt: string, one: string, other: string): Promise<boolean> {
  const sha = await commitOf($, wt, one)
  return sha !== null && sha === (await commitOf($, wt, other))
}

async function commitOf($: EngineInterface, wt: string, ref: string): Promise<string | null> {
  return git($, wt, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
}

async function resume($: EngineInterface, ctx: Ctx, step: Step): Promise<Ended> {
  const wt = await worktreeOf($, ctx)
  const files = await unmerged($, wt)
  if (files.length > 0) return withWorktree({ state: 'conflict', detail: files.join(', ') }, wt)
  // No conflict left is not enough: an aborted merge leaves none either, and its push would mark the step done unmerged.
  const merge = mergeOf(ctx.run, ctx.config, step.id)
  if (merge !== null && !(await holdsMerge($, wt, merge))) {
    return withWorktree(failed(`Le merge de ${merge.source} dans ${merge.target} n'est plus dans le worktree : relancez l'étape`), wt)
  }
  const concluded = await concludeMerge($, wt)
  // Still a conflict, not a failure: a failed step starts its merge over and loses the resolution.
  if (!concluded.ok) return withWorktree({ ...ended(concluded), state: 'conflict' }, wt)
  return withWorktree(await afterMerge($, ctx, step.id, wt), wt)
}

// What follows a step's merge: push, then label (preprod) or branch deletion (prod).
async function afterMerge($: EngineInterface, ctx: Ctx, id: StepId, wt: string): Promise<Ended> {
  const { run, config } = ctx
  if (id === 'merge-main') return mainPushed($, wt, `origin/${run.branch}`, await pushHead($, wt, config.mainBranch))
  if (id === 'merge-develop') return ended(await pushHead($, wt, config.developBranch))
  const project = await projectId($, ctx.root)
  if (project === null) return failed(NO_PROJECT)
  const mr = mrOf(run, id)
  if (run.kind === 'preprod') {
    return withHead($, wt, await chain([() => pushHead($, wt, run.branch), () => addLabel($, ctx.root, project, mr.iid, run.preprod?.label ?? '')]))
  }
  const pushed = await pushHead($, wt, run.branch)
  if (!pushed.ok) return ended(pushed)
  return (await waitMerged($, ctx, project, mr)) ?? ended(await deleteBranch($, ctx.root, project, mr.sourceBranch))
}

// A push to the preprod branch: the commit pushed kept, the tag put on it and on nothing a third party pushed since.
async function withHead($: EngineInterface, wt: string, done: Done): Promise<Ended> {
  return done.ok ? { ...DONE, patch: { tagAt: await head($, wt) } } : ended(done)
}

// The push to main: the tag goes on the merge that brought the run's branch in, not on HEAD (a third party's commit
// when the merge had nothing to do, the branch merged in GitLab already).
async function mainPushed($: EngineInterface, wt: string, from: string, done: Done): Promise<Ended> {
  if (!done.ok) return ended(done)
  return { ...DONE, patch: { tagAt: (await mergedAt($, wt, from)) || (await head($, wt)) } }
}

// GitLab marks a moved MR merged a moment after the push: its branch is deleted only then, or kept.
// Null once merged; a new head on the MR stops the wait, GitLab will not mark it merged.
async function waitMerged($: EngineInterface, ctx: Ctx, project: number, mr: Mr): Promise<Ended | null> {
  for (let pause = 0; pause <= MERGED_PAUSES; pause += 1) {
    if (pause > 0) await $.clock.sleep(MERGED_PAUSE_MS)
    const live = await readMr($, ctx.root, project, mr.iid)
    if (live.state === 'merged') return null
    if (mr.sha !== undefined && isSha(live.sha) && live.sha !== mr.sha) return changedMr(ctx.run, mr, live.sha)
  }
  return failed(`GitLab ne marque pas encore !${mr.iid} mergée : ${mr.sourceBranch} est gardée, reprenez plus tard`)
}

const changedText = (mr: Mr): string => `!${mr.iid} a changé depuis le lancement : vérifiez-la puis relancez l'étape`

// The MR's new head kept: the next press merges it.
function changedMr(run: Run, mr: Mr, sha: string): Ended {
  return { ...failed(changedText(mr)), patch: { mrs: withSha(run.mrs, mr.iid, sha) } }
}

async function readMr($: EngineInterface, root: string, project: number, iid: number): Promise<Record<string, unknown>> {
  const read = await glab($, root, ['api', `projects/${project}/merge_requests/${iid}`])
  return read.ok ? jsonObject(read.out) : {}
}

function withWorktree(end: Ended, wt: string): Ended {
  return { ...end, patch: { ...end.patch, worktree: wt } }
}

function mrOf(run: Run, id: StepId): Run['mrs'][number] {
  const mr = run.mrs.find(one => `mr:${one.iid}` === id)
  if (mr === undefined) throw new Error(`MR introuvable : ${id}`)
  return mr
}

// The run's worktree: reused as it stands while git lists it, made again when gone.
async function worktreeOf($: EngineInterface, ctx: Ctx): Promise<string> {
  return prepareWorktree($, ctx.root, ctx.run.tag, ctx.config.mainBranch)
}

async function check($: EngineInterface, ctx: Ctx): Promise<Ended> {
  const { root, run, config } = ctx
  const fetched = await fetchAll($, root)
  if (!fetched.ok) return ended(fetched)
  const missing: string[] = []
  for (const branch of [config.mainBranch, config.developBranch]) {
    if (!(await isUpToDate($, root, branch))) missing.push(`origin/${branch} introuvable`)
  }
  const known = (await tags($, root, config.mainBranch)).all
  const tagError = checkTag(run.kind, run.tag, known) ?? (await localTagError($, root, run.tag, known))
  if (tagError !== null) missing.push(tagError)
  if (run.kind !== 'preprod' && (await isUpToDate($, root, run.branch))) missing.push(branchTaken(run.branch))
  if (run.kind !== 'preprod') missing.push(...(await missingRights($, ctx)))
  return missing.length === 0 ? DONE : failed(missing.join(' ; '))
}

// A run abandoned and launched again on the same tag would build on the branch it left.
function branchTaken(branch: string): string {
  return `${branch} existe déjà sur origin : supprimez-la ou choisissez un autre tag`
}

// A tag left in the clone by an earlier try, absent from origin: the tag step would stop on it after main is pushed.
async function localTagError($: EngineInterface, root: string, tag: string, known: string[]): Promise<string | null> {
  if (known.includes(tag)) return null
  const local = await git($, root, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`])
  return local === null ? null : `Le tag ${tag} existe en local, pas sur origin : supprimez-le (git tag -d ${tag})`
}

async function missingRights($: EngineInterface, ctx: Ctx): Promise<string[]> {
  const project = await projectId($, ctx.root)
  if (project === null) return [NO_PROJECT]
  const missing: string[] = []
  for (const branch of [ctx.config.mainBranch, ctx.config.developBranch]) {
    if (!(await pushRights($, ctx.root, project, branch))) missing.push(`Pas de droit de push sur ${branch}`)
  }
  return missing
}

async function createBranch($: EngineInterface, ctx: Ctx): Promise<Ended> {
  const { run, config } = ctx
  const wt = await prepareWorktree($, ctx.root, run.tag, config.mainBranch)
  const from = run.kind === 'hotfix' ? config.mainBranch : config.developBranch
  const done = await chain([() => cleanWorktree($, wt), () => detachAt($, wt, from), () => pushHead($, wt, run.branch)])
  return withWorktree(ended(done), wt)
}

async function preprodBranch($: EngineInterface, ctx: Ctx): Promise<Ended> {
  const { root, run, config } = ctx
  const wt = await prepareWorktree($, root, run.tag, config.mainBranch)
  const exists = await isUpToDate($, root, run.branch)
  const commands = exists
    ? [() => cleanWorktree($, wt), () => detachAt($, wt, run.branch)]
    : [() => cleanWorktree($, wt), () => detachAt($, wt, config.developBranch), () => pushHead($, wt, run.branch)]
  const done = await chain(commands)
  if (!done.ok) return withWorktree(ended(done), wt)
  const mr = await preprodMrOf($, ctx)
  return withWorktree({ ...mr, patch: { tagAt: await head($, wt) } }, wt)
}

const TITLE_EMOJI: Record<Run['kind'], string> = { hotfix: '🔥', release: '🚀', preprod: '👷' }

// The repository's style: 🔥 Hotfix/3.12.3, 🚀 Release/3.13.0, 👷 Deploy <preprod branch>.
export function mrTitle(run: Pick<Run, 'kind' | 'branch'>): string {
  const name = run.kind === 'preprod' ? `Deploy ${run.branch}` : `${run.branch.charAt(0).toUpperCase()}${run.branch.slice(1)}`
  return `${TITLE_EMOJI[run.kind]} ${name}`
}

// The preprod branch's MR towards develop, opened as a draft when there is none.
async function preprodMrOf($: EngineInterface, ctx: Ctx): Promise<Ended> {
  const { root, run, config } = ctx
  const project = await projectId($, root)
  if (project === null) return failed(NO_PROJECT)
  if ((await findMr($, root, project, run.branch, config.developBranch)) !== null) return DONE
  const mr = { source: run.branch, target: config.developBranch, title: mrTitle(run), description: '', draft: true }
  const created = await createMr($, root, project, mr)
  return 'error' in created ? failed(created.error) : DONE
}

// Prod: the MR moved onto the run's branch first, so GitLab marks it merged once the push lands.
// The head seen in the form is merged, once GitLab confirms the MR has not changed since.
async function mergeMr($: EngineInterface, ctx: Ctx, id: StepId): Promise<Ended> {
  const { run } = ctx
  const mr = mrOf(run, id)
  const live = await liveMr($, ctx, mr)
  if ('end' in live) return live.end
  // An MR merged by an earlier try may have lost its source branch: only the run's branch is fetched then.
  const fetched = await fetchBranches($, ctx.root, live.isMerged ? [run.branch] : [run.branch, mr.sourceBranch])
  if (!fetched.ok) return ended(fetched)
  const wt = await worktreeOf($, ctx)
  const done = await chain([
    () => moveOnto($, ctx, mr.iid),
    () => detachAt($, wt, run.branch),
    () => mergeInto($, wt, mr.sourceBranch, run.branch, mr.sha),
  ])
  return withWorktree(done.ok ? await afterMerge($, ctx, id, wt) : ended(done), wt)
}

// Goes on while the MR is open, not a draft, approved, its head the one seen in the form (unchecked for runs saved without it).
// Already merged onto the run's branch: the step's own push, run again. A new head is kept: the next press merges it.
async function liveMr($: EngineInterface, ctx: Ctx, mr: Mr): Promise<{ isMerged: boolean } | { end: Ended }> {
  const project = await projectId($, ctx.root)
  if (project === null) return { end: failed(NO_PROJECT) }
  const base = `projects/${project}/merge_requests/${mr.iid}`
  const read = await glab($, ctx.root, ['api', base])
  if (!read.ok) return { end: failed(`GitLab : ${errorLine(read.err) || 'échec'}`) }
  const live = jsonObject(read.out)
  if (live.state === 'merged' && live.target_branch === ctx.run.branch) return { isMerged: true }
  const sha = isSha(live.sha) ? live.sha : ''
  if (mr.sha !== undefined && sha === '') return { end: failed(`GitLab : commit de tête de !${mr.iid} illisible`) }
  const approved = await isApproved($, ctx, base, live.target_branch)
  if (typeof approved === 'string') return { end: failed(approved) }
  const isSame = mr.sha === undefined || sha === mr.sha
  const isPreprod = ctx.run.kind === 'preprod'
  const isDraft = !isPreprod && (live.draft === true || live.work_in_progress === true)
  if (live.state === 'opened' && !isDraft && (approved || isPreprod) && isSame) return { isMerged: false }
  return { end: isSame ? failed(changedText(mr)) : changedMr(ctx.run, mr, sha) }
}

// Approval checked before the MR is moved onto the run's branch only: GitLab may judge it again by the new target's rules.
// A string: GitLab's error.
async function isApproved($: EngineInterface, ctx: Ctx, base: string, target: unknown): Promise<boolean | string> {
  if (target === ctx.run.branch || ctx.run.kind === 'preprod') return true
  const approvals = await glab($, ctx.root, ['api', `${base}/approvals`])
  if (!approvals.ok) return `GitLab : ${errorLine(approvals.err) || 'échec'}`
  return jsonObject(approvals.out).approved === true
}

function withSha(mrs: Mr[], iid: number, sha: string): Mr[] {
  return mrs.map(one => (one.iid === iid ? { ...one, sha } : one))
}

// Prod only: the MR's target set to the run's branch; a preprod MR keeps its own.
// An MR already merged (its commits pushed) or already aimed at the run's branch is left as it is.
async function moveOnto($: EngineInterface, ctx: Ctx, iid: number): Promise<Done> {
  if (ctx.run.kind === 'preprod') return { ok: true }
  const project = await projectId($, ctx.root)
  if (project === null) return { ok: false, error: NO_PROJECT }
  const mr = await readMr($, ctx.root, project, iid)
  if (mr.state === 'merged' || mr.target_branch === ctx.run.branch) return { ok: true }
  return retarget($, ctx.root, project, iid, ctx.run.branch)
}

function jsonObject(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

async function mergeBranch($: EngineInterface, ctx: Ctx, target: string, id: StepId): Promise<Ended> {
  const fetched = await fetchBranches($, ctx.root, [target, ctx.run.branch])
  if (!fetched.ok) return ended(fetched)
  const moved = id === 'merge-main' ? await movedSincePipeline($, ctx) : null
  if (moved !== null) return moved
  const wt = await worktreeOf($, ctx)
  const done = await chain([() => detachAt($, wt, target), () => mergeInto($, wt, ctx.run.branch, target)])
  return withWorktree(done.ok ? await afterMerge($, ctx, id, wt) : ended(done), wt)
}

async function branchMr($: EngineInterface, ctx: Ctx): Promise<Ended> {
  const { root, run, config } = ctx
  const project = await projectId($, root)
  if (project === null) return failed(NO_PROJECT)
  const found = await findMr($, root, project, run.branch, config.mainBranch)
  if (found !== null) return { ...DONE, patch: { mrUrl: found.webUrl, mrAt: await $.clock.now() } }
  const mr = { source: run.branch, target: config.mainBranch, title: mrTitle(run), description: changelogs(run), draft: false }
  const created = await createMr($, root, project, mr)
  return 'error' in created ? failed(created.error) : { ...DONE, patch: { mrUrl: created.webUrl, mrAt: await $.clock.now() } }
}

// The run's MR's head pipeline: passed, broken, or still going (the step left running, read again later).
// The head commit it passed on is kept: merge-main checks the run's branch has not moved since.
async function awaitPipeline($: EngineInterface, ctx: Ctx): Promise<Ended> {
  const { root, run, config } = ctx
  const project = await projectId($, root)
  if (project === null) return failed(NO_PROJECT)
  const iid = /\/merge_requests\/(\d+)/.exec(run.mrUrl ?? '')?.[1]
  if (iid === undefined) return failed(`MR ${run.branch} → ${config.mainBranch} introuvable`)
  const read = await headPipeline($, root, project, Number(iid))
  if ('error' in read) return failed(`GitLab : ${read.error}`)
  const end = read.pipeline === null ? await noPipeline($, run) : pipelineEnded(read.pipeline)
  return end.state === 'done' && read.sha !== '' ? { ...end, patch: { ...end.patch, pipelineSha: read.sha } } : end
}

function pipelineEnded(pipeline: Pipeline): Ended {
  const patch = { pipeline }
  if (PASSED.includes(pipeline.status)) return { ...DONE, patch }
  if (BROKEN.includes(pipeline.status)) return { ...failed(`Pipeline ${pipeline.status} : ${pipeline.webUrl}`), patch }
  return { state: 'running', detail: null, patch }
}

// None on the MR's head yet: awaited NO_CI_MS after the MR's creation, then the step passes.
async function noPipeline($: EngineInterface, run: Run): Promise<Ended> {
  const now = await $.clock.now()
  const since = run.mrAt ?? now
  const patch = { mrAt: since, pipeline: null }
  return now - since >= NO_CI_MS ? { ...DONE, patch } : { state: 'running', detail: null, patch }
}

// The run's branch on origin moved past the commit the pipeline passed on: the pipeline step to do again.
// Null when it has not, or for a run saved without that commit.
async function movedSincePipeline($: EngineInterface, ctx: Ctx): Promise<Ended | null> {
  const { root, run } = ctx
  if (run.pipelineSha === undefined) return null
  const at = await git($, root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${run.branch}^{commit}`])
  if (at?.trim() === run.pipelineSha) return null
  const detail = `${run.branch} a reçu des commits après le pipeline : Reprendre relira le pipeline`
  return { ...failed(detail), patch: { steps: setStep(run, 'pipeline', 'todo', detail).steps, pipelineSha: undefined } }
}

async function preprodMr($: EngineInterface, ctx: Ctx): Promise<Ended> {
  const { root, run, config } = ctx
  const project = await projectId($, root)
  if (project === null) return failed(NO_PROJECT)
  const found = await findMr($, root, project, run.branch, config.developBranch)
  if (found === null) return failed(`MR ${run.branch} → ${config.developBranch} introuvable`)
  const isWritten = found.description.split('\n').some(line => line.trim() === `## ${run.tag}`)
  if (isWritten) return { ...DONE, patch: { mrUrl: found.webUrl } }
  // The MR's own text kept, the sections of earlier tags replaced by this one.
  const own = found.description.split('\n')
  const firstTag = own.findIndex(line => parseTag(/^##\s+(\S+)\s*$/.exec(line)?.[1] ?? '') !== null)
  const kept = (firstTag < 0 ? own : own.slice(0, firstTag)).join('\n').trimEnd()
  const description = `${kept}\n\n## ${run.tag}\n\n${changelogs(run)}`
  const done = await setDescription($, root, project, found.iid, description)
  return { ...ended(done), patch: { mrUrl: found.webUrl } }
}

// Prod: on the merge pushed to main; preprod: on the preprod branch's last push, the worktree removed when no Jira step follows.
// That commit must still be in origin/<branch>; a run saved without it tags the branch's head.
async function putTag($: EngineInterface, ctx: Ctx): Promise<Ended> {
  const { run, config } = ctx
  const on = run.kind === 'preprod' ? run.branch : config.mainBranch
  const fetched = await fetchBranches($, ctx.root, [on])
  if (!fetched.ok) return ended(fetched)
  const at = run.tagAt
  if (at !== undefined && !(await isIn($, ctx.root, at, on))) return failed(notIn(at, on))
  const wt = await worktreeOf($, ctx)
  const detach = () => (at === undefined ? detachAt($, wt, on) : detachOn($, wt, at))
  const done = await chain([detach, () => tagOnHead($, wt, run.tag), () => pushTag($, wt, run.tag)])
  const isLast = run.kind === 'preprod' && !run.steps.some(one => one.id === 'jira')
  if (!done.ok || !isLast) return withWorktree(ended(done), wt)
  await removeWorktree($, ctx.root, wt)
  return { ...DONE, patch: { worktree: null } }
}

function notIn(commit: string, branch: string): string {
  return `${commit.slice(0, 9)} introuvable dans origin/${branch} : branche réécrite, posez le tag à la main ou abandonnez`
}

// A tag left by an earlier try on HEAD is kept (only pushed); one on another commit stops the step.
async function tagOnHead($: EngineInterface, wt: string, tag: string): Promise<Done> {
  const tagged = ((await git($, wt, ['rev-parse', '--verify', '--quiet', `refs/tags/${tag}^{commit}`])) ?? '').trim()
  if (tagged === '') return tagHead($, wt, tag)
  const at = await head($, wt)
  return tagged === at ? { ok: true } : { ok: false, error: `Le tag ${tag} existe déjà sur ${tagged}, HEAD est sur ${at}` }
}

async function deleteRunBranch($: EngineInterface, ctx: Ctx): Promise<Ended> {
  const { root, run } = ctx
  const project = await projectId($, root)
  if (project === null) return failed(NO_PROJECT)
  const done = await deleteBranch($, root, project, run.branch)
  if (!done.ok) return ended(done)
  if (run.worktree !== null) await removeWorktree($, root, run.worktree)
  return { ...DONE, patch: { worktree: null } }
}

// Tickets already moved are not tried again; those in error are named, the others stay moved.
async function moveRunTickets($: EngineInterface, ctx: Ctx): Promise<Ended> {
  const { run, config } = ctx
  const tried = new Set(run.moved.map(one => one.key))
  const keys = [...new Set(run.mrs.map(mr => mr.ticket))].filter((key): key is string => key !== null && !tried.has(key))
  const path = run.kind === 'preprod' ? config.preprodStatus : config.prodStatus
  const results = await moveTickets($, config, keys, path)
  const moved = [...run.moved, ...results.map(({ key, from, to, error }) => (error === null ? { key, from, to } : { key, from, to, error }))]
  const errors = results.filter(one => one.error !== null).map(one => `${one.key} : ${one.error}`)
  const patch = run.kind === 'preprod' ? { moved, worktree: null } : { moved }
  if (run.kind === 'preprod' && run.worktree !== null) await removeWorktree($, ctx.root, run.worktree)
  // A ticket left behind does not hold the delivery back: the run ends, the user is told.
  if (errors.length > 0) $.ui.toast(`Tickets → ${path.at(-1) ?? ''} : ${errors.join(' ; ')}`, { timeoutMs: TICKETS_MS })
  return { state: 'done', detail: errors.length === 0 ? null : errors.join(' ; '), patch }
}

// What an abandoned prod run leaves for the user to tidy: its branch on origin, the MRs moved onto it or merged in it;
// null if nothing.
export async function leftovers($: EngineInterface, root: string, run: Run): Promise<string | null> {
  if (run.kind === 'preprod') return null
  const { redirected, merged } = await movedMrs($, root, run)
  const parts = (await remoteHas($, root, run.branch)) ? [`branche ${run.branch} sur origin`] : []
  if (redirected.length > 0) parts.push(`MR ${agreed('redirigée', redirected)} vers ${run.branch} : ${redirected.join(', ')}`)
  if (merged.length > 0) parts.push(`MR ${agreed('mergée', merged)} dans ${run.branch} : ${merged.join(', ')}`)
  return parts.length === 0 ? null : `À nettoyer : ${parts.join(' ; ')}`
}

function agreed(word: string, list: string[]): string {
  return list.length > 1 ? `${word}s` : word
}

// The run's MRs whose step started, as GitLab has them now: open on the run's branch, or merged in it.
async function movedMrs($: EngineInterface, root: string, run: Run): Promise<{ redirected: string[]; merged: string[] }> {
  const found = { redirected: [] as string[], merged: [] as string[] }
  const started = run.mrs.filter(mr => run.steps.some(one => one.id === `mr:${mr.iid}` && one.state !== 'todo'))
  const project = started.length === 0 ? null : await projectId($, root)
  if (project === null) return found
  for (const mr of started) {
    const live = await readMr($, root, project, mr.iid)
    if (live.target_branch === run.branch) bucketOf(found, live.state)?.push(`!${mr.iid}`)
  }
  return found
}

function bucketOf(found: { redirected: string[]; merged: string[] }, state: unknown): string[] | null {
  if (state === 'merged') return found.merged
  return state === 'opened' ? found.redirected : null
}

async function git($: EngineInterface, cwd: string, args: string[]): Promise<string | null> {
  const ran = await $.process.run(['git', ...args], { cwd, timeoutMs: 20_000 }).catch(() => null)
  return ran !== null && ran.exitCode === 0 ? ran.stdout : null
}

// The MR template on origin/<develop>: the option's path, else Default.md or the first .md of the templates folder.
export async function readTemplate($: EngineInterface, root: string, config: Config): Promise<string> {
  const develop = `origin/${config.developBranch}`
  const path = config.mrTemplate || templateIn((await git($, root, ['ls-tree', '--name-only', develop, TEMPLATES])) ?? '')
  if (path === '') return ''
  return (await git($, root, ['show', `${develop}:${path}`])) ?? ''
}

function templateIn(listing: string): string {
  const names = listing.split('\n').map(line => line.trim()).filter(line => line.endsWith('.md'))
  return names.find(name => name.endsWith('/Default.md') || name === 'Default.md') ?? names[0] ?? ''
}

// Claude's draft of a changelog (decision: $.model.complete); an empty or failed reply leaves the changelog step failed.
export async function writeChangelog(
  $: EngineInterface,
  run: Run,
  config: Config,
  which: 'technical' | 'business',
  root?: string,
): Promise<Run> {
  const input = await changelogInput($, run, config, which, root)
  const prompt = which === 'technical' ? technicalPrompt(input) : businessPrompt(input)
  const reply = await $.model.complete({ model: 'sonnet', prompt, maxTokens: 8192 }).catch(() => null)
  const text = reply?.isAnswered ? cleanReply(reply.text) : ''
  const changelog = run.steps.find(one => one.id === 'changelog')
  // Asked from the end screen, for a run whose step ended before the business changelog was part of it.
  const isLate = changelog === undefined || changelog.state === 'done'
  if (text === '' && which === 'business' && isLate) return { ...run, businessError: notWritten(reasonOf(reply)) }
  if (text === '') return changelogFailed(run, reasonOf(reply))
  const written = which === 'technical' ? { ...run, technical: text } : { ...run, business: text, businessError: null }
  return isLate ? written : setStep(written, 'changelog', 'todo', null)
}

// The changelog Claude has still to write for the changelog step, technical first.
export function missingChangelog(run: Run): 'technical' | 'business' | null {
  if (run.technical === null) return 'technical'
  return run.business === null ? 'business' : null
}

// The MR's description: the technical changelog, then the business one in a code block GitLab offers to copy.
// A run saved before 1.9.0 past its changelog step has no business changelog: the technical one alone.
function changelogs(run: Run): string {
  const { technical, business } = run
  if (business === null) return technical ?? ''
  const longest = Math.max(2, ...(business.match(/`+/g) ?? []).map(ticks => ticks.length))
  const fence = '`'.repeat(longest + 1)
  return `${technical ?? ''}\n\n## Changelog métier\n\n${fence}markdown\n${business}\n${fence}`
}

function reasonOf(reply: ModelCompleteResult | null): string {
  if (reply === null) return 'appel refusé'
  return reply.isAnswered ? 'empty-reply' : reply.reason
}

function notWritten(reason: string): string {
  return `Claude n'a pas rédigé le changelog (${reason})`
}

// Why a changelog was not written, on its step, a step already done keeping its state.
function changelogFailed(run: Run, reason: string): Run {
  const state = run.steps.find(one => one.id === 'changelog')?.state === 'done' ? 'done' : 'failed'
  return setStep(run, 'changelog', state, notWritten(reason))
}

async function changelogInput($: EngineInterface, run: Run, config: Config, which: string, root?: string): Promise<ChangelogInput> {
  const template = which === 'technical' ? await templateFrom($, [run.worktree, root ?? null], config) : ''
  const mrs: ChangelogInput['mrs'] = []
  for (const mr of run.mrs) {
    const ticket = mr.ticket !== null && isJiraOn(config) ? await ticketTitle($, config, mr.ticket) : null
    mrs.push({ mr, ticketTitle: ticket?.title ?? null, jiraUrl: ticket?.url ?? null })
  }
  return { tag: run.tag, kind: run.kind, template, mrs }
}

// The template read from the run's worktree, else from the repository (worktree gone).
async function templateFrom($: EngineInterface, folders: Array<string | null>, config: Config): Promise<string> {
  for (const folder of folders) {
    const template = folder === null ? '' : await readTemplate($, folder, config)
    if (template !== '') return template
  }
  return ''
}

// Claude asked, in a turn of the conversation, to settle the conflict in the worktree and finish the merge there.
export async function askConflictFix($: EngineInterface, run: Run, config: Config): Promise<void> {
  const step = run.steps.find(one => one.state === 'conflict')
  const merge = step === undefined ? null : mergeOf(run, config, step.id)
  if (step === undefined || merge === null || run.worktree === null) return
  const wt = run.worktree
  const text = [
    `ez-flow : le merge de ${merge.source} dans ${merge.target} est en conflit dans le worktree ${wt}.`,
    `Fichiers en conflit : ${step.detail ?? ''}.`,
    `Résous les conflits dans ce worktree uniquement, puis indexe-les avec \`git -C ${wt} add\`. Ne commite pas et ne pousse rien : ez-flow s'en charge au clic sur Reprendre.`,
    'Rends compte ensuite : les fichiers touchés et, pour chacun, le choix fait et pourquoi.',
  ].join('\n')
  await $.prompt.submit({ text })
}
