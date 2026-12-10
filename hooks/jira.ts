// Jira through the Atlassian connector: detection, a ticket's title, moving a ticket along a path of states.

import type { EngineInterface } from 'claude-code'

import type { Config } from './config'
import { isJiraOn, jiraServerFrom, jiraSiteFrom, sameStatus, withJira } from './config'
import { firstLine } from './git'

export type JiraEngine = { mcp: Pick<EngineInterface['mcp'], 'call'> }
export type DetectEngine = JiraEngine & { tool: Pick<EngineInterface['tool'], 'list'> }
export type Move = { from: string; to: string | null; error: string | null }
export type Moved = Move & { key: string }

type Json = Record<string, unknown>
type Answer = { data: Json | null; error: string | null }
type Transition = { id: string; name: string; to: string; toCategory: string }

// A missing connector, read from a thrown error, or from an isError body (where « server » or « not found » is the tool's own error).
const GONE_THROWN = /unknown|not (found|connected)|no such|disconnected|server/i
const GONE_BODY = /unknown|not connected|no such|disconnected/i

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const json = (value: unknown): Json => (value !== null && typeof value === 'object' ? (value as Json) : {})

function missing(config: Config): string {
  const name = config.atlassianServer ? ` « ${config.atlassianServer} »` : ''
  return `connecteur Atlassian${name} indisponible : connectez-le via /mcp, ou réglez son nom dans les options d'ez-flow (/plugin configure ez-flow@claude-mods)`
}

function bodyOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content.map(block => (block.type === 'text' ? (block.text ?? '') : '')).join('')
}

// One call on the Atlassian connector; never throws.
async function atlassian($: JiraEngine, config: Config, tool: string, args: Json): Promise<Answer> {
  if (!isJiraOn(config)) return { data: null, error: missing(config) }
  try {
    const result = await $.mcp.call(config.atlassianServer, tool, { cloudId: config.jiraSite, ...args })
    const body = bodyOf(result)
    if (result.isError) return { data: null, error: GONE_BODY.test(body) ? missing(config) : firstLine(body) || 'erreur du connecteur Atlassian' }
    return answerOf(JSON.parse(body))
  } catch (error) {
    return { data: null, error: GONE_THROWN.test(String(error)) ? missing(config) : `connecteur Atlassian : ${firstLine(String(error))}` }
  }
}

function answerOf(parsed: unknown): Answer {
  const data = json(parsed)
  const failure = json(data.data)
  if (typeof failure.error === 'string') return { data: null, error: firstLine(text(failure.message) || failure.error) }
  return { data, error: null }
}

// The connector's server and Jira site when the options leave them empty; the config unchanged if either stays unknown.
export async function detectJira($: DetectEngine, config: Config): Promise<Config> {
  if (isJiraOn(config)) return config
  const names = await $.tool
    .list()
    .then(tools => tools.map(tool => tool.name))
    .catch(() => [] as string[])
  const server = config.atlassianServer || jiraServerFrom(names) || ''
  if (server === '') return config
  const site = config.jiraSite || (await accessibleSite($, server))
  return withJira(config, server, site)
}

async function accessibleSite($: JiraEngine, server: string): Promise<string> {
  const result = await $.mcp.call(server, 'getAccessibleAtlassianResources', {}).catch(() => null)
  if (result === null || result.isError) return ''
  return jiraSiteFrom(bodyOf(result)) ?? ''
}

// getJiraIssue answers { issues: { nodes: [issue] } } or the issue itself.
function fieldsOf(data: Json | null): Json | null {
  const node = json((json(json(data).issues).nodes as unknown[] | undefined)?.[0])
  const fields = node.fields ?? json(data).fields
  return fields === undefined ? null : json(fields)
}

export async function ticketTitle($: JiraEngine, config: Config, key: string): Promise<{ title: string; url: string } | null> {
  const read = await atlassian($, config, 'getJiraIssue', { issueIdOrKey: key, fields: ['summary'] })
  const title = text(fieldsOf(read.data)?.summary)
  return title === '' ? null : { title, url: `https://${config.jiraSite}/browse/${key}` }
}

async function statusOf($: JiraEngine, config: Config, key: string): Promise<{ name: string; category: string; error: string | null }> {
  const read = await atlassian($, config, 'getJiraIssue', { issueIdOrKey: key, fields: ['status'] })
  const status = json(fieldsOf(read.data)?.status)
  const name = text(status.name)
  const error = read.error ?? (name === '' ? 'ticket introuvable' : null)
  return { name, category: text(json(status.statusCategory).key), error }
}

async function transitionsOf($: JiraEngine, config: Config, key: string): Promise<{ list: Transition[]; error: string | null }> {
  const listed = await atlassian($, config, 'executeRead', { name: 'listJiraIssueTransitions', inputs: { issueIdOrKey: key } })
  const raw = (json(listed.data?.data).transitions as unknown[] | undefined) ?? []
  const list = raw.map(json).filter(one => one.isAvailable !== false).map(toTransition)
  return { list, error: listed.error }
}

function toTransition(one: Json): Transition {
  const to = json(one.to)
  return { id: text(one.id), name: text(one.name), to: text(to.name), toCategory: text(json(to.statusCategory).key) }
}

// Path states are status names; a transition name is only a fallback.
function matchTransition(list: Transition[], step: string): Transition | undefined {
  return list.find(one => sameStatus(one.to, step)) ?? list.find(one => sameStatus(one.name, step))
}

// Names a workflow gives its closed state: one asked for, absent from the workflow, falls back on another of them.
const CLOSED_NAMES = ['termine', 'ferme', 'clos', 'cloture', 'done', 'closed', 'livre']

const isClosedName = (name: string): boolean => CLOSED_NAMES.some(word => sameStatus(name, word))

// The state asked for, else, for a closed one, the workflow's own closed state.
function matchStep(list: Transition[], step: string): Transition | undefined {
  const asked = matchTransition(list, step)
  if (asked !== undefined || !isClosedName(step)) return asked
  return list.find(one => one.toCategory === 'done' && isClosedName(one.to))
}

function noTransition(step: string, list: Transition[]): string {
  const offered = [...new Set(list.map(one => one.to || one.name).filter(one => one !== ''))]
  const label = `Pas de transition vers ${step}`
  return offered.length === 0 ? label : `${label} (proposés : ${offered.join(', ')})`
}

// Done tickets never go back: only the path's last state is tried, and only when it is itself done.
async function moveDone($: JiraEngine, config: Config, key: string, from: string, last: string): Promise<Move> {
  const { list, error } = await transitionsOf($, config, key)
  if (error !== null) return { from, to: null, error }
  const chosen = matchStep(list, last)
  if (chosen?.toCategory !== 'done') return { from, to: null, error: null }
  const moved = await atlassian($, config, 'transitionJiraIssue', { issueIdOrKey: key, transitionId: chosen.id })
  return { from, to: moved.error === null ? chosen.to || last : null, error: moved.error }
}

// Through every state of the path after the ticket's own; to null when the ticket is left as it is.
export async function moveTicket($: JiraEngine, config: Config, key: string, path: string[]): Promise<Move> {
  const status = await statusOf($, config, key)
  if (status.error !== null) return { from: status.name, to: null, error: status.error }
  const steps = path.slice(path.findLastIndex(step => sameStatus(status.name, step)) + 1)
  const last = path.at(-1) ?? ''
  if (steps.length === 0) return { from: status.name, to: null, error: null }
  if (status.category === 'done') return moveDone($, config, key, status.name, last)
  return followSteps($, config, key, status.name, steps)
}

async function followSteps($: JiraEngine, config: Config, key: string, from: string, steps: string[]): Promise<Move> {
  let reached: string | null = null
  for (const step of steps) {
    const taken = await takeStep($, config, key, step)
    if (taken.error !== null) return { from, to: reached, error: taken.error }
    reached = taken.to
  }
  return { from, to: reached, error: null }
}

async function takeStep($: JiraEngine, config: Config, key: string, step: string): Promise<{ to: string; error: string | null }> {
  const { list, error } = await transitionsOf($, config, key)
  const chosen = matchStep(list, step)
  if (chosen === undefined) return { to: '', error: error ?? noTransition(step, list) }
  const moved = await atlassian($, config, 'transitionJiraIssue', { issueIdOrKey: key, transitionId: chosen.id })
  return { to: chosen.to || step, error: moved.error }
}

// Each ticket on its own: a failure stops only its ticket.
export async function moveTickets($: JiraEngine, config: Config, keys: string[], path: string[]): Promise<Moved[]> {
  const moved: Moved[] = []
  for (const key of keys) moved.push({ key, ...(await moveTicket($, config, key, path)) })
  return moved
}
