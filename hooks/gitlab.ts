// GitLab through glab: the project, its candidate MRs, MR and branch changes. JSON bodies go on stdin.

import type { EngineInterface } from 'claude-code'

import type { Config } from './config'
import type { Done } from './git'
import { errorLine } from './git'
import type { Mr } from './mrs'
import { canPush, isCandidate, targetsOf, toMr } from './mrs'
import type { Kind } from './version'

type Glab = { ok: boolean; out: string; err: string }
type Json = Record<string, unknown>

const MAX_PAGES = 5
const REREADS = 6
const NOT_FOUND = /HTTP 404|\b404\b/
const UNSAFE = /[\u0000-\u0008\u000B-\u001F\u007F]|\u001B\[[0-9;]*[A-Za-z]/g
const JSON_BODY = ['--input', '-', '-H', 'Content-Type: application/json']

export async function glab($: EngineInterface, root: string, args: string[], stdin?: string): Promise<Glab> {
  const init = stdin === undefined ? { cwd: root, timeoutMs: 20_000 } : { cwd: root, timeoutMs: 20_000, stdin }
  const run = await $.process
    .run(['glab', ...args], init)
    .catch(error => ({ exitCode: 1, stdout: '', stderr: String(error) }))
  return { ok: run.exitCode === 0, out: run.stdout, err: run.stderr.replace(UNSAFE, '').trim() }
}

// What to do when glab is missing or not signed in, read from its error; null for any other error.
export function glabSetup(err: string, host: string): string | null {
  const login = host ? `glab auth login --hostname ${host}` : 'glab auth login'
  if (/ENOENT|executable file not found|command not found|cannot start|no such file/i.test(err)) {
    return `glab introuvable : installez-le (https://gitlab.com/gitlab-org/cli), puis ${login}`
  }
  if (/401|unauthori[sz]ed|not (logged|authenticated)|authentication required|token/i.test(err)) {
    return `glab n'est pas connecté${host ? ` à ${host}` : ''} : ${login}`
  }
  return null
}

function parse(out: string): unknown {
  try {
    return JSON.parse(out)
  } catch {
    return null
  }
}

function object(out: string): Json | null {
  const parsed = parse(out)
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Json) : null
}

function failed(run: Glab): Done {
  return { ok: false, error: errorLine(run.err) || 'GitLab : échec' }
}

async function send($: EngineInterface, root: string, method: string, path: string, body: Json): Promise<Glab> {
  return glab($, root, ['api', '-X', method, path, ...JSON_BODY], JSON.stringify(body))
}

export async function projectId($: EngineInterface, root: string): Promise<number | null> {
  const run = await glab($, root, ['repo', 'view', '-F', 'json'])
  const id = run.ok ? object(run.out)?.id : null
  return typeof id === 'number' ? id : null
}

// A GitLab list, page by page (100 a page, MAX_PAGES at most); err is glab's error on a failed page.
async function list($: EngineInterface, root: string, path: string): Promise<{ items: Json[]; err: string | null }> {
  const items: Json[] = []
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const separator = path.includes('?') ? '&' : '?'
    const run = await glab($, root, ['api', `${path}${separator}per_page=100&page=${page}`])
    const batch = run.ok ? parse(run.out) : null
    if (!Array.isArray(batch)) return { items, err: run.ok ? 'réponse illisible' : run.err }
    items.push(...(batch as Json[]))
    if (batch.length < 100) return { items, err: null }
  }
  return { items, err: null }
}

type Reread = { mr: Mr | null; err: string | null }

// The MR read alone (the list's merge status is often still unchecked), kept if isCandidate and not from a fork.
async function candidate($: EngineInterface, root: string, project: number, iid: unknown, config: Config, kind: Kind): Promise<Reread> {
  if (typeof iid !== 'number') return { mr: null, err: null }
  const base = `projects/${project}/merge_requests/${iid}`
  const read = await glab($, root, ['api', base])
  const approvals = await glab($, root, ['api', `${base}/approvals`])
  const raw = read.ok ? object(read.out) : null
  if (raw === null || !approvals.ok) return { mr: null, err: (read.ok ? approvals.err : read.err) || 'réponse illisible' }
  const status = {
    state: String(raw.state ?? ''),
    draft: raw.draft === true || raw.work_in_progress === true,
    detailed_merge_status: String(raw.detailed_merge_status ?? ''),
    target_branch: String(raw.target_branch ?? ''),
    source_branch: String(raw.source_branch ?? ''),
  }
  const isOwn = raw.source_project_id === project
  const mr = isOwn && isCandidate(status, object(approvals.out)?.approved === true, config, kind) ? toMr(raw) : null
  return { mr, err: null }
}

// Each MR read again, REREADS at a time (two glab calls each), in the list's order.
async function reread($: EngineInterface, root: string, project: number, listed: Json[], config: Config, kind: Kind): Promise<Reread[]> {
  const found: Reread[] = []
  for (let at = 0; at < listed.length; at += REREADS) {
    const batch = listed.slice(at, at + REREADS)
    found.push(...(await Promise.all(batch.map(raw => candidate($, root, project, raw.iid, config, kind)))))
  }
  return found
}

// Open MRs towards the path's targets (any in preprod), approved and mergeable; error says what could not be read.
export async function candidates(
  $: EngineInterface,
  root: string,
  project: number,
  config: Config,
  kind: Kind,
): Promise<{ mrs: Mr[]; error: string | null }> {
  const listed: Json[] = []
  const targets = targetsOf(kind, config)
  const filters = targets === null ? [''] : targets.map(target => `&target_branch=${encodeURIComponent(target)}`)
  for (const filter of filters) {
    const path = `projects/${project}/merge_requests?state=opened${filter}`
    const page = await list($, root, path)
    if (page.err !== null) return { mrs: [], error: glabSetup(page.err, config.gitlabHost) ?? `GitLab : ${errorLine(page.err)}` }
    listed.push(...page.items)
  }
  const open = kind === 'preprod' ? listed : listed.filter(raw => raw.draft !== true && raw.work_in_progress !== true)
  const found = await reread($, root, project, open, config, kind)
  const failures = found.filter(one => one.err !== null)
  const mrs = found.map(one => one.mr).filter((mr): mr is Mr => mr !== null)
  const error = failures.length > 0 ? `${failures.length} MR non ${failures.length > 1 ? 'relues' : 'relue'} : ${errorLine(failures[0]?.err ?? '')}` : null
  return { mrs, error }
}

async function updateMr($: EngineInterface, root: string, project: number, iid: number, body: Json): Promise<Done> {
  const run = await send($, root, 'PUT', `projects/${project}/merge_requests/${iid}`, body)
  return run.ok ? { ok: true } : failed(run)
}

export async function retarget($: EngineInterface, root: string, project: number, iid: number, branch: string): Promise<Done> {
  return updateMr($, root, project, iid, { target_branch: branch })
}

export async function addLabel($: EngineInterface, root: string, project: number, iid: number, label: string): Promise<Done> {
  if (label === '') return { ok: true }
  return updateMr($, root, project, iid, { add_labels: label })
}

export async function setDescription(
  $: EngineInterface,
  root: string,
  project: number,
  iid: number,
  description: string,
): Promise<Done> {
  return updateMr($, root, project, iid, { description })
}

export async function findMr(
  $: EngineInterface,
  root: string,
  project: number,
  source: string,
  target: string,
): Promise<{ iid: number; webUrl: string; description: string } | null> {
  const query = `state=opened&source_branch=${encodeURIComponent(source)}&target_branch=${encodeURIComponent(target)}`
  const run = await glab($, root, ['api', `projects/${project}/merge_requests?${query}`])
  const found = run.ok ? parse(run.out) : null
  const first = (Array.isArray(found) ? found[0] : null) as Json | null | undefined
  if (!first || typeof first.iid !== 'number') return null
  const text = (value: unknown) => (typeof value === 'string' ? value : '')
  return { iid: first.iid, webUrl: text(first.web_url), description: text(first.description) }
}

export type Pipeline = { status: string; webUrl: string }

// The MR's head commit and its head pipeline (GitLab's merge request pipeline), kept only when run on that commit:
// a branch pipeline made before the MR, or one on an older head, does not count.
export async function headPipeline(
  $: EngineInterface,
  root: string,
  project: number,
  iid: number,
): Promise<{ sha: string; pipeline: Pipeline | null } | { error: string }> {
  const run = await glab($, root, ['api', `projects/${project}/merge_requests/${iid}`])
  const mr = run.ok ? object(run.out) : null
  if (mr === null) return { error: errorLine(run.err) || 'réponse illisible' }
  const sha = typeof mr.sha === 'string' ? mr.sha : ''
  const head = mr.head_pipeline !== null && typeof mr.head_pipeline === 'object' ? (mr.head_pipeline as Json) : null
  if (head === null || sha === '' || head.sha !== sha) return { sha, pipeline: null }
  return { sha, pipeline: { status: String(head.status ?? ''), webUrl: typeof head.web_url === 'string' ? head.web_url : '' } }
}

// The signed-in user's id, null when glab cannot read it.
async function myId($: EngineInterface, root: string): Promise<number | null> {
  const run = await glab($, root, ['api', 'user'])
  const id = run.ok ? object(run.out)?.id : null
  return typeof id === 'number' ? id : null
}

// Assigned to the signed-in user, when glab can read who it is.
export async function createMr(
  $: EngineInterface,
  root: string,
  project: number,
  mr: { source: string; target: string; title: string; description: string; draft: boolean },
): Promise<{ iid: number; webUrl: string } | { error: string }> {
  const title = mr.draft && !/^draft:/i.test(mr.title) ? `Draft: ${mr.title}` : mr.title
  const me = await myId($, root)
  const assignee = me === null ? {} : { assignee_ids: [me] }
  const body = { source_branch: mr.source, target_branch: mr.target, title, description: mr.description, ...assignee }
  const run = await send($, root, 'POST', `projects/${project}/merge_requests`, body)
  const created = run.ok ? object(run.out) : null
  if (created === null || typeof created.iid !== 'number') return { error: errorLine(run.err) || 'GitLab : MR non créée' }
  return { iid: created.iid, webUrl: typeof created.web_url === 'string' ? created.web_url : '' }
}

// A branch already gone (404) counts as deleted.
export async function deleteBranch($: EngineInterface, root: string, project: number, branch: string): Promise<Done> {
  const path = `projects/${project}/repository/branches/${encodeURIComponent(branch)}`
  const run = await glab($, root, ['api', '-X', 'DELETE', path])
  return run.ok || NOT_FOUND.test(run.err) ? { ok: true } : failed(run)
}

function accessLevel(project: Json): number {
  const permissions = (project.permissions ?? {}) as { project_access?: Json | null; group_access?: Json | null }
  const level = (access: Json | null | undefined) => (typeof access?.access_level === 'number' ? access.access_level : 0)
  return Math.max(level(permissions.project_access), level(permissions.group_access))
}

// A protected branch name, * matching any run of characters.
function matches(pattern: string, branch: string): boolean {
  const escaped = pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(`^${escaped.join('.*')}$`).test(branch)
}

function pushLevelsOf(protection: Json): number[] {
  const levels = Array.isArray(protection.push_access_levels) ? (protection.push_access_levels as Json[]) : []
  return levels.map(one => one.access_level).filter((level): level is number => typeof level === 'number')
}

// The push levels of the branch's protection: by its name, else by a wildcard one; null if unprotected, false if unread.
async function protectionOf($: EngineInterface, root: string, project: number, branch: string): Promise<number[] | null | false> {
  const named = await glab($, root, ['api', `projects/${project}/protected_branches/${encodeURIComponent(branch)}`])
  if (named.ok) return pushLevelsOf(object(named.out) ?? {})
  if (!NOT_FOUND.test(named.err)) return false
  const all = await list($, root, `projects/${project}/protected_branches`)
  if (all.err !== null) return false
  const wildcards = all.items.filter(one => typeof one.name === 'string' && one.name.includes('*') && matches(one.name, branch))
  return wildcards.length > 0 ? wildcards.flatMap(pushLevelsOf) : null
}

// The user's access level against the branch's push levels; an unprotected branch needs a developer.
export async function pushRights($: EngineInterface, root: string, project: number, branch: string): Promise<boolean> {
  const read = await glab($, root, ['api', `projects/${project}`])
  const data = read.ok ? object(read.out) : null
  if (data === null) return false
  const levels = await protectionOf($, root, project, branch)
  return levels !== false && canPush(accessLevel(data), levels)
}
