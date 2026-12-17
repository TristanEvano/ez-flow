// The mod's options (plugin.json userConfig), checked: an invalid option falls back to its default.
// Empty Atlassian server and Jira site are detected from the session's connectors.

export type Preprod = { branch: string; label: string }

export type Config = {
  gitlabHost: string
  mainBranch: string
  developBranch: string
  hotfixPrefix: string
  releasePrefix: string
  preprods: Preprod[]
  // Path of the MR description template in the repository; empty: .gitlab/merge_request_templates/ if any.
  mrTemplate: string
  atlassianServer: string
  jiraSite: string
  // Jira state names or transitions, in order (« A > B » in the option).
  prodStatus: string[]
  preprodStatus: string[]
}

export const DEFAULTS: Config = {
  gitlabHost: '',
  mainBranch: 'main',
  developBranch: 'develop',
  hotfixPrefix: 'hotfix/',
  releasePrefix: 'release/',
  preprods: [],
  mrTemplate: '',
  atlassianServer: '',
  jiraSite: '',
  prodStatus: ['Terminé'],
  preprodStatus: ['A recetter'],
}

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
const SERVER = /^[\w .:-]{1,100}$/
const BRANCH = /^[\w][\w./-]{0,199}$/
const TEMPLATE = /^[\w][\w./ -]{0,199}$/
const CONTROL = /[\u0000-\u001F\u007F]/g

function isBranch(value: string): boolean {
  return BRANCH.test(value) && !value.includes('..')
}

function pick(value: unknown, isValid: (raw: string) => boolean, fallback: string, lower = false): string {
  if (typeof value !== 'string') return fallback
  const raw = lower ? value.trim().toLowerCase() : value.trim()
  return isValid(raw) ? raw : fallback
}

function statusesOr(value: unknown, fallback: string[]): string[] {
  const names = statusNames(value)
  return names.length > 0 ? names : fallback
}

// The options of one repository: the global ones, each given by its .git/claude-mods/ez-flow.json (a JSON object with
// the options' names and their /config values) replaced. Unreadable or not an object: the global options alone.
export function withProject(options: Readonly<Record<string, unknown>>, file: string | null): Readonly<Record<string, unknown>> {
  if (file === null) return options
  try {
    const parsed: unknown = JSON.parse(file)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return options
    const own = Object.entries(parsed).filter(([key, value]) => key in DEFAULTS && typeof value === 'string')
    return { ...options, ...Object.fromEntries(own) }
  } catch {
    return options
  }
}

export function readConfig(options: Readonly<Record<string, unknown>>): Config {
  const host = (raw: string) => HOST.test(raw)
  const server = (raw: string) => SERVER.test(raw)
  const template = (raw: string) => TEMPLATE.test(raw) && !raw.includes('..')
  const mainBranch = pick(options.mainBranch, isBranch, DEFAULTS.mainBranch)
  const developBranch = pick(options.developBranch, isBranch, DEFAULTS.developBranch)
  const preprods = typeof options.preprods === 'string' ? parsePreprods(options.preprods) : []
  return {
    gitlabHost: pick(options.gitlabHost, host, DEFAULTS.gitlabHost, true),
    mainBranch,
    developBranch,
    hotfixPrefix: pick(options.hotfixPrefix, isBranch, DEFAULTS.hotfixPrefix),
    releasePrefix: pick(options.releasePrefix, isBranch, DEFAULTS.releasePrefix),
    preprods: preprodsApart(preprods, [mainBranch, developBranch]),
    mrTemplate: pick(options.mrTemplate, template, DEFAULTS.mrTemplate),
    atlassianServer: pick(options.atlassianServer, server, DEFAULTS.atlassianServer),
    jiraSite: pick(options.jiraSite, host, DEFAULTS.jiraSite, true),
    prodStatus: statusesOr(options.prodStatus, DEFAULTS.prodStatus),
    preprodStatus: statusesOr(options.preprodStatus, DEFAULTS.preprodStatus),
  }
}

// The preprods without the main or develop branch, each branch kept once (the first).
function preprodsApart(preprods: Preprod[], reserved: string[]): Preprod[] {
  const seen = new Set(reserved)
  const kept: Preprod[] = []
  for (const preprod of preprods) {
    if (seen.has(preprod.branch)) continue
    seen.add(preprod.branch)
    kept.push(preprod)
  }
  return kept
}

// « branch=label, other=label »: the label may be empty, an invalid branch name is left out.
export function parsePreprods(raw: string): Preprod[] {
  const preprods: Preprod[] = []
  for (const entry of raw.split(',')) {
    const at = entry.indexOf('=')
    const branch = (at < 0 ? entry : entry.slice(0, at)).trim()
    const label = at < 0 ? '' : entry.slice(at + 1).replace(CONTROL, '').trim()
    if (isBranch(branch)) preprods.push({ branch, label })
  }
  return preprods
}

// Lower case, accents left out.
export function plain(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
}

// Words shaped like ticket keys that are not tickets.
const NOT_TICKETS = new Set(['UTF', 'ISO', 'SHA', 'RFC', 'CVE', 'PSR', 'HTTP', 'TLS', 'SSL', 'ECMA', 'IEC', 'MD', 'X', 'GPL', 'AES', 'RSA'])

// Every ticket key in a text, whatever its project prefix.
export function ticketKeys(value: string): string[] {
  return [...value.matchAll(/\b([A-Z][A-Z0-9]{1,9}-\d+)\b/g)]
    .map(match => match[1] ?? '')
    .filter(key => key !== '' && !NOT_TICKETS.has(key.split('-')[0] ?? ''))
}

// State names from an option: « A > B > C », each a short plain label.
export function statusNames(value: unknown): string[] {
  if (typeof value !== 'string') return []
  return value
    .split('>')
    .map(one => one.replace(CONTROL, '').trim())
    .filter(one => one !== '' && one.length <= 60)
}

// A Jira name compared loosely: case, accents, emojis and punctuation left out.
export function sameStatus(name: string, wanted: string): boolean {
  const plain = (value: string) =>
    value
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  const left = plain(name)
  const right = plain(wanted)
  // Equal only: « A recetter » must not match « à recetter UX 🎨 ».
  return right !== '' && left === right
}

export function isJiraOn(config: Config): boolean {
  return config.atlassianServer !== '' && config.jiraSite !== ''
}

// The server of the first tool named mcp__<server>__getJiraIssue among the session's tools, null if none.
export function jiraServerFrom(toolNames: readonly string[]): string | null {
  for (const name of toolNames) {
    const server = /^mcp__(.+)__getJiraIssue$/.exec(name)?.[1] ?? ''
    if (SERVER.test(server)) return server
  }
  return null
}

type Resource = { url?: unknown; products?: unknown; scopes?: unknown }

// Jira is among a resource's products (or scopes), or the resource lists neither.
function hasJira(resource: Resource): boolean {
  const products = Array.isArray(resource.products) ? resource.products : null
  const scopes = Array.isArray(resource.scopes) ? resource.scopes : null
  if (products === null && scopes === null) return true
  const named = [...(products ?? []).map(one => (one as { id?: unknown } | null)?.id), ...(scopes ?? [])]
  return named.some(one => typeof one === 'string' && one.includes('jira'))
}

// The site host of the first Jira resource in a getAccessibleAtlassianResources answer, null if none.
export function jiraSiteFrom(body: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  const wrapped = parsed as { data?: { resources?: unknown }; resources?: unknown } | null
  const list = Array.isArray(parsed) ? parsed : (wrapped?.data?.resources ?? wrapped?.resources)
  for (const resource of Array.isArray(list) ? (list as Resource[]) : []) {
    if (resource === null || typeof resource.url !== 'string' || !hasJira(resource)) continue
    const host = /^https:\/\/([^/]+)/i.exec(resource.url)?.[1]?.toLowerCase() ?? ''
    if (HOST.test(host)) return host
  }
  return null
}

// The config with a detected Atlassian server and Jira site, the options winning; unchanged unless both are known.
export function withJira(config: Config, server: string, site: string): Config {
  if (server === '' || site === '') return config
  return { ...config, atlassianServer: config.atlassianServer || server, jiraSite: config.jiraSite || site }
}
