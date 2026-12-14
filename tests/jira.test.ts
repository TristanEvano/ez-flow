import { expect, test } from 'claude-code/testing'
import type { McpToolResult, ToolInfo } from 'claude-code'

import { readConfig } from '../hooks/config'
import type { DetectEngine } from '../hooks/jira'
import { detectJira, moveTicket, moveTickets, shortestPath, ticketTitle } from '../hooks/jira'

const cfg = readConfig({ atlassianServer: 'atlassian', jiraSite: 'example.atlassian.net' })

type State = { name: string; category: string }
type Call = { server: string; tool: string; args: Record<string, unknown> }

const STATES: Record<string, State> = {
  Backlog: { name: 'Backlog', category: 'new' },
  'En cours': { name: 'En cours', category: 'indeterminate' },
  'MR validée': { name: 'MR validée', category: 'indeterminate' },
  'A recetter': { name: 'A recetter', category: 'indeterminate' },
  Terminé: { name: 'Terminé', category: 'done' },
  Abandonné: { name: 'Abandonné', category: 'done' },
  'A DÉPLOYER': { name: 'A DÉPLOYER', category: 'indeterminate' },
  'Résolu ✅': { name: 'Résolu ✅', category: 'done' },
  'Fermé 🏁': { name: 'Fermé 🏁', category: 'done' },
}

// From each state, the transitions offered: [id, target state].
const WORKFLOW: Record<string, [string, string][]> = {
  Backlog: [['71', 'En cours']],
  'En cours': [['11', 'MR validée'], ['31', 'Terminé']],
  'MR validée': [['21', 'A recetter'], ['31', 'Terminé']],
  'A recetter': [['31', 'Terminé']],
  Terminé: [['41', 'En cours'], ['21', 'A recetter']],
  Abandonné: [['41', 'En cours'], ['21', 'A recetter'], ['31', 'Terminé']],
  // A workflow without Terminé: its closed state is Fermé.
  'A DÉPLOYER': [['51', 'Résolu ✅'], ['61', 'Fermé 🏁'], ['41', 'En cours']],
  'Résolu ✅': [['61', 'Fermé 🏁'], ['41', 'En cours']],
}

// The project's past tickets, by key: the state changes each went through, oldest first.
const HISTORY: Record<string, [string, string][]> = {
  'PROJ-1': [['Backlog', 'En cours'], ['En cours', 'MR validée'], ['MR validée', 'A recetter']],
}

const reply = (value: unknown, isError = false): McpToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
  isError,
})

const transitions = (state: string) => ({
  data: {
    transitions: (WORKFLOW[state] ?? []).map(([id, to]) => ({
      id,
      name: `Vers ${to}`,
      to: { name: to, statusCategory: { key: STATES[to]?.category } },
    })),
  },
})

// A stand-in engine: the test's own hooks cannot reach $.mcp.call, so the adapter gets this one.
// Tickets follow WORKFLOW; `broken` makes a tool fail for a ticket (« tool key »), or for one transition (« tool key id »).
function world(tickets: Record<string, string>, broken: Record<string, McpToolResult> = {}) {
  const calls: Call[] = []
  const answer = (tool: string, args: Record<string, unknown>): McpToolResult => {
    const key = String(args.issueIdOrKey ?? (args.inputs as { issueIdOrKey?: string } | undefined)?.issueIdOrKey ?? '')
    const state = tickets[key] ?? ''
    const failure = broken[`${tool} ${key} ${String(args.transitionId)}`] ?? broken[`${tool} ${key}`]
    if (failure) return failure
    if (tool === 'getJiraIssue') return reply({ issues: { nodes: [{ fields: { summary: `Titre ${key}`, status: { name: state, statusCategory: { key: STATES[state]?.category } } } }] } })
    const read = String(args.name ?? '')
    if (read === 'listJiraStatuses') return reply({ data: { statuses: Object.values(STATES) } })
    if (read === 'listJiraIssueChangelogs') return reply({ data: { values: (HISTORY[key] ?? []).map(([from, to]) => ({ items: [{ field: 'status', fromString: from, toString: to }] })) } })
    if (tool === 'searchJiraIssuesUsingJql') return reply({ issues: { nodes: Object.keys(HISTORY).map(one => ({ key: one })) } })
    if (tool === 'executeRead') return reply(transitions(state))
    const target = (WORKFLOW[state] ?? []).find(([id]) => id === args.transitionId)?.[1] ?? state
    tickets[key] = target
    return reply({ success: true })
  }
  const call = async (server: string, tool: string, args: Record<string, unknown> = {}) => {
    calls.push({ server, tool, args })
    return answer(tool, args)
  }
  return { engine: { mcp: { call } }, calls, tickets }
}

const moves = (calls: Call[]) => calls.filter(call => call.tool === 'transitionJiraIssue').map(call => call.args.transitionId)

test('moveTicket follows the path, one transition per state, read again each time', async () => {
  const { engine, calls, tickets } = world({ 'PROJ-12': 'En cours' })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['MR validée', 'A recetter'])).toEqual({ from: 'En cours', to: 'A recetter', error: null })
  expect(moves(calls)).toEqual(['11', '21'])
  expect(tickets['PROJ-12']).toBe('A recetter')
  expect(calls.every(call => call.server === 'atlassian' && call.args.cloudId === 'example.atlassian.net')).toBe(true)
  expect(calls[0]?.args).toEqual({ cloudId: 'example.atlassian.net', issueIdOrKey: 'PROJ-12', fields: ['status'] })
})

test('moveTicket matches the target state whatever its case and accents', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'MR validée' })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['a RECETTER'])).toEqual({ from: 'MR validée', to: 'A recetter', error: null })
  expect(moves(calls)).toEqual(['21'])
})

test('moveTicket: a ticket already in the last state is left as it is', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'A recetter' })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['MR validée', 'A recetter'])).toEqual({ from: 'A recetter', to: null, error: null })
  expect(moves(calls)).toEqual([])
})

test('moveTicket: a done ticket never goes back to a state that is not done', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'Terminé' })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['A recetter'])).toEqual({ from: 'Terminé', to: null, error: null })
  expect(moves(calls)).toEqual([])
})

test('moveTicket: no transition to the state gives the error and the states offered', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'A recetter' })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['MR validée'])).toEqual({
    from: 'A recetter',
    to: null,
    error: 'Pas de transition vers MR validée (proposés : Terminé)',
  })
  expect(moves(calls)).toEqual([])
  const closed = world({ 'PROJ-12': 'Inconnu' })
  expect((await moveTicket(closed.engine, cfg, 'PROJ-12', ['A recetter'])).error).toBe('Pas de transition vers A recetter')
})

test('moveTicket: a refused transition gives the connector message', async () => {
  const { engine } = world({ 'PROJ-12': 'En cours' }, { 'transitionJiraIssue PROJ-12': reply('Transition refused by workflow validator', true) })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['MR validée', 'A recetter'])).toEqual({
    from: 'En cours',
    to: null,
    error: 'Transition refused by workflow validator',
  })
})

test('moveTicket: a missing connector gives a clear message, no call made without one', async () => {
  const down = async (): Promise<McpToolResult> => {
    throw new Error('MCP server "atlassian" not connected')
  }
  const missing = "connecteur Atlassian « atlassian » indisponible : connectez-le via /mcp, ou réglez son nom dans les options d'ez-flow (/plugin configure ez-flow@claude-mods)"
  expect(await moveTicket({ mcp: { call: down } }, cfg, 'PROJ-12', ['A recetter'])).toEqual({ from: '', to: null, error: missing })
  const { engine, calls } = world({ 'PROJ-12': 'En cours' })
  const off = await moveTicket(engine, readConfig({}), 'PROJ-12', ['A recetter'])
  expect(off.error).toBe("connecteur Atlassian indisponible : connectez-le via /mcp, ou réglez son nom dans les options d'ez-flow (/plugin configure ez-flow@claude-mods)")
  expect(calls).toEqual([])
})

test('moveTicket: an error the connector reports in data is given as is', async () => {
  const { engine } = world({ 'PROJ-12': 'En cours' }, { 'getJiraIssue PROJ-12': reply({ data: { error: 'NOT_FOUND', message: 'Issue does not exist' } }) })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['A recetter'])).toEqual({ from: '', to: null, error: 'Issue does not exist' })
})

test('moveTickets: a failing ticket is reported by key, the others are moved', async () => {
  const { engine, tickets } = world(
    { 'PROJ-12': 'MR validée', 'PROJ-13': 'MR validée', 'PROJ-14': 'Terminé' },
    { 'transitionJiraIssue PROJ-13': reply('You do not have permission to transition this issue', true) },
  )
  expect(await moveTickets(engine, cfg, ['PROJ-12', 'PROJ-13', 'PROJ-14'], ['A recetter'])).toEqual([
    { key: 'PROJ-12', from: 'MR validée', to: 'A recetter', error: null },
    { key: 'PROJ-13', from: 'MR validée', to: null, error: 'You do not have permission to transition this issue' },
    { key: 'PROJ-14', from: 'Terminé', to: null, error: null },
  ])
  expect(tickets).toEqual({ 'PROJ-12': 'A recetter', 'PROJ-13': 'MR validée', 'PROJ-14': 'Terminé' })
})

test('moveTicket: stopped halfway, the state reached is given with the error', async () => {
  const { engine, calls, tickets } = world({ 'PROJ-12': 'En cours' }, { 'transitionJiraIssue PROJ-12 21': reply('Transition refused by workflow validator', true) })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['MR validée', 'A recetter'])).toEqual({
    from: 'En cours',
    to: 'MR validée',
    error: 'Transition refused by workflow validator',
  })
  expect(moves(calls)).toEqual(['11', '21'])
  expect(tickets['PROJ-12']).toBe('MR validée')
})

test('moveTicket: a server error in an isError body is given as is, not as a missing connector', async () => {
  const { engine } = world({ 'PROJ-12': 'En cours' }, { 'getJiraIssue PROJ-12': reply('Internal server error', true) })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['A recetter'])).toEqual({ from: '', to: null, error: 'Internal server error' })
})

test('moveTicket: a ticket not found in an isError body is given as is, not as a missing connector', async () => {
  const { engine } = world({ 'PROJ-12': 'En cours' }, { 'getJiraIssue PROJ-12': reply('Issue PROJ-12 not found', true) })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['A recetter'])).toEqual({ from: '', to: null, error: 'Issue PROJ-12 not found' })
})

test('moveTicket: a done ticket only tries the path last state, never the ones before', async () => {
  const { engine, calls, tickets } = world({ 'PROJ-12': 'Abandonné' })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['A recetter', 'Terminé'])).toEqual({ from: 'Abandonné', to: 'Terminé', error: null })
  expect(moves(calls)).toEqual(['31'])
  expect(tickets['PROJ-12']).toBe('Terminé')
})

test('moveTicket: a done ticket whose transitions cannot be read gives the error', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'Terminé' }, { 'executeRead PROJ-12': reply('Rate limit exceeded', true) })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['A recetter'])).toEqual({ from: 'Terminé', to: null, error: 'Rate limit exceeded' })
  expect(moves(calls)).toEqual([])
})

test('ticketTitle gives the summary and the ticket link, null when it cannot be read', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'En cours' })
  expect(await ticketTitle(engine, cfg, 'PROJ-12')).toEqual({ title: 'Titre PROJ-12', url: 'https://example.atlassian.net/browse/PROJ-12' })
  expect(calls[0]?.args.fields).toEqual(['summary'])
  const broken = world({}, { 'getJiraIssue PROJ-12': reply('Issue does not exist', true) })
  expect(await ticketTitle(broken.engine, cfg, 'PROJ-12')).toBeNull()
})

const tool = (name: string): ToolInfo => ({ name, description: '', mcp: true }) as ToolInfo

test('detectJira fills the server and the site from the session connectors', async () => {
  const calls: Call[] = []
  const engine: DetectEngine = {
    tool: { list: async () => [tool('Read'), tool('mcp__atlassian-example__getJiraIssue')] },
    mcp: {
      call: async (server, name, args = {}) => {
        calls.push({ server, tool: name, args })
        return reply([{ id: 'c1', url: 'https://example.atlassian.net', name: 'example', scopes: ['read:jira-work'] }])
      },
    },
  }
  const found = await detectJira(engine, readConfig({}))
  expect([found.atlassianServer, found.jiraSite]).toEqual(['atlassian-example', 'example.atlassian.net'])
  expect(calls.map(call => [call.server, call.tool])).toEqual([['atlassian-example', 'getAccessibleAtlassianResources']])
  expect(await detectJira(engine, cfg)).toBe(cfg)
})

test('detectJira leaves the config unchanged without a Jira connector', async () => {
  const engine: DetectEngine = {
    tool: { list: async () => [tool('Read')] },
    mcp: { call: async () => reply('unused') },
  }
  const empty = readConfig({})
  expect(await detectJira(engine, empty)).toEqual(empty)
})

test('moveTicket: Terminé absent from the workflow falls back on its closed state, never on another done one', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'A DÉPLOYER', 'PROJ-13': 'Résolu ✅' })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['Terminé'])).toEqual({ from: 'A DÉPLOYER', to: 'Fermé 🏁', error: null })
  expect(await moveTicket(engine, cfg, 'PROJ-13', ['Terminé'])).toEqual({ from: 'Résolu ✅', to: 'Fermé 🏁', error: null })
  expect(moves(calls)).toEqual(['61', '61'])
})

test('moveTicket: a state that is not a closed one has no fallback', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'A DÉPLOYER' })
  expect((await moveTicket(engine, cfg, 'PROJ-12', ['A recetter'])).error).toBe('Pas de transition vers A recetter (proposés : Résolu ✅, Fermé 🏁, En cours)')
  expect(moves(calls)).toEqual([])
})

test('moveTicket: no direct transition follows the path the project tickets already took', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'Backlog' })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['A recetter'])).toEqual({ from: 'Backlog', to: 'A recetter', error: null })
  expect(moves(calls)).toEqual(['71', '11', '21'])
  const searched = calls.find(call => call.tool === 'searchJiraIssuesUsingJql')
  expect(searched?.args.jql).toBe('project = "PROJ" AND status CHANGED TO "A recetter" ORDER BY updated DESC')
})

test('moveTickets learns the path once for all the tickets of a project', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'Backlog', 'PROJ-13': 'Backlog' })
  const moved = await moveTickets(engine, cfg, ['PROJ-12', 'PROJ-13'], ['A recetter'])
  expect(moved.map(one => one.to)).toEqual(['A recetter', 'A recetter'])
  expect(calls.filter(call => call.tool === 'searchJiraIssuesUsingJql')).toHaveLength(1)
})

test('moveTicket: a learned path stopped halfway gives the state reached and the path', async () => {
  const { engine } = world({ 'PROJ-12': 'Backlog' }, { 'transitionJiraIssue PROJ-12 11': reply('Transition refusée', true) })
  expect(await moveTicket(engine, cfg, 'PROJ-12', ['A recetter'])).toEqual({ from: 'Backlog', to: 'En cours', error: 'Transition refusée' })
})

test('shortestPath takes the fewest states, never through a done one but the last', () => {
  const edges = [
    { from: 'En cours 🏃', to: 'En relecture' },
    { from: 'En relecture', to: 'Résolu' },
    { from: 'Résolu', to: 'A recetter🔍' },
    { from: 'En cours', to: 'Résolu' },
    { from: 'En cours', to: 'Fermé' },
    { from: 'Fermé', to: 'A recetter' },
  ]
  expect(shortestPath(edges, ['Fermé'], 'En cours', 'A recetter')).toEqual(['Résolu', 'A recetter🔍'])
  expect(shortestPath(edges, ['Fermé', 'Résolu'], 'En cours', 'A recetter')).toBeNull()
  expect(shortestPath(edges, [], 'Inconnu', 'A recetter')).toBeNull()
})

test('moveTicket never takes a state whose name only starts like the one asked for', async () => {
  const { engine, calls } = world({ 'PROJ-12': 'MR validée' })
  WORKFLOW['MR validée'] = [['22', 'à recetter UX 🎨'], ['21', 'A recetter🔍']]
  STATES['à recetter UX 🎨'] = { name: 'à recetter UX 🎨', category: 'indeterminate' }
  STATES['A recetter🔍'] = { name: 'A recetter🔍', category: 'indeterminate' }
  expect((await moveTicket(engine, cfg, 'PROJ-12', ['A recetter'])).to).toBe('A recetter🔍')
  expect(moves(calls)).toEqual(['21'])
  WORKFLOW['MR validée'] = [['21', 'A recetter'], ['31', 'Terminé']]
})
