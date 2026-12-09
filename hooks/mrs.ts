// GitLab merge requests: read from the API, their Jira ticket, which ones a release can carry.

import type { Config } from './config'
import { plain, ticketKeys } from './config'

export type Mr = {
  iid: number
  title: string
  description: string
  sourceBranch: string
  targetBranch: string
  webUrl: string
  author: string
  ticket: string | null
}

type RawMr = {
  iid?: unknown
  title?: unknown
  description?: unknown
  source_branch?: unknown
  target_branch?: unknown
  web_url?: unknown
  author?: { username?: unknown } | null
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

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
  return { ...mr, ticket: ticketOf(mr) }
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

export function isCandidate(
  raw: { state: string; draft: boolean; detailed_merge_status: string; target_branch: string },
  approved: boolean,
  config: Config,
): boolean {
  const target = raw.target_branch === config.mainBranch || raw.target_branch === config.developBranch
  return raw.state === 'opened' && !raw.draft && raw.detailed_merge_status === 'mergeable' && approved && target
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
