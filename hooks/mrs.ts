// GitLab merge requests: read from the API, their Jira ticket, which ones a release can carry.

import type { Config } from './config'
import { plain, ticketKeys } from './config'
import type { Kind } from './version'

export type Mr = {
  iid: number
  title: string
  description: string
  sourceBranch: string
  targetBranch: string
  webUrl: string
  author: string
  ticket: string | null
  // Head commit seen in the form, merged as it is; absent from runs saved before it.
  sha?: string
}

type RawMr = {
  iid?: unknown
  title?: unknown
  description?: unknown
  source_branch?: unknown
  target_branch?: unknown
  web_url?: unknown
  sha?: unknown
  author?: { username?: unknown } | null
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const SHA = /^[0-9a-f]{7,64}$/

export function isSha(value: unknown): value is string {
  return typeof value === 'string' && SHA.test(value)
}

// An MR of the GitLab API, null when its number, title or branches are missing.
export function toMr(raw: unknown): Mr | null {
  if (raw === null || typeof raw !== 'object') return null
  const data = raw as RawMr
  const fields = [data.title, data.source_branch, data.target_branch]
  if (typeof data.iid !== 'number' || fields.some(field => typeof field !== 'string')) return null
  const mr = {
    iid: data.iid,
    title: text(data.title),
    description: text(data.description).replace(/\r\n?/g, '\n'),
    sourceBranch: text(data.source_branch),
    targetBranch: text(data.target_branch),
    webUrl: text(data.web_url),
    author: text(data.author?.username),
  }
  return isSha(data.sha) ? { ...mr, ticket: ticketOf(mr), sha: data.sha } : { ...mr, ticket: ticketOf(mr) }
}

// The branch, then the title, then a changelog [#KEY] of the description, then its first key.
export function ticketOf(mr: Pick<Mr, 'sourceBranch' | 'title' | 'description'>): string | null {
  const changelog = /\[#([A-Z][A-Z0-9]*-\d+)\]/.exec(mr.description)?.[1] ?? ''
  return (
    ticketKeys(mr.sourceBranch)[0] ??
    ticketKeys(mr.title)[0] ??
    ticketKeys(changelog)[0] ??
    ticketKeys(mr.description)[0] ??
    null
  )
}

// The branch whose commits an MR may bring along, and the one the path starts from; null when nothing can slip in.
// An MR towards main may still have been branched off develop.
export function originOf(mr: Mr, kind: Kind, config: Config): { from: string; base: string } | null {
  if (kind === 'preprod') return null
  const base = kind === 'hotfix' ? config.mainBranch : config.developBranch
  const from = mr.targetBranch === config.mainBranch ? config.developBranch : mr.targetBranch
  return from === base ? null : { from, base }
}

// A gitflow branch (main, develop, a preprod, a hotfix or release branch) is never carried as an MR's source.
function isFlowBranch(branch: string, config: Config): boolean {
  const named = [config.mainBranch, config.developBranch, ...config.preprods.map(one => one.branch)]
  return named.includes(branch) || branch.startsWith(config.hotfixPrefix) || branch.startsWith(config.releasePrefix)
}

export function isCandidate(
  raw: { state: string; draft: boolean; detailed_merge_status: string; source_branch: string },
  approved: boolean,
  config: Config,
  kind: Kind,
): boolean {
  if (raw.state !== 'opened') return false
  // A preprod deletes no branch and deploys work still under way: any source but main, develop and the preprod
  // branches themselves (the one deployed would be merged into itself), drafts, unapproved MRs, any target or status.
  if (kind === 'preprod') return ![config.mainBranch, config.developBranch, ...config.preprods.map(one => one.branch)].includes(raw.source_branch)
  if (isFlowBranch(raw.source_branch, config)) return false
  // Whatever its target: the run moves the MR onto its own branch.
  return !raw.draft && raw.detailed_merge_status === 'mergeable' && approved
}

export function matchesFilter(mr: Mr, text: string): boolean {
  const wanted = plain(text.trim())
  const fields = [`!${mr.iid}`, mr.title, mr.sourceBranch, mr.author, mr.ticket ?? '']
  return fields.some(field => plain(field).includes(wanted))
}

// GitLab access levels: 30 developer, 40 maintainer; 0 in push_access_levels means no one.
export function canPush(accessLevel: number, pushLevels: number[] | null): boolean {
  if (pushLevels === null) return accessLevel >= 30
  return pushLevels.some(level => level > 0 && accessLevel >= level)
}
