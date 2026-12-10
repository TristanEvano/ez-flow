// The two changelogs of a version: the MR descriptions split from their commands, and the prompts for Claude.

import { plain } from './config'
import type { Mr } from './mrs'
import type { Kind } from './version'

export type ChangelogInput = {
  tag: string
  kind: Kind
  template: string
  mrs: Array<{ mr: Mr; ticketTitle: string | null; jiraUrl: string | null }>
}

const COMMANDS_TITLE = 'commandes a jouer'
// Bold lines rank below every Markdown heading.
const BOLD_LEVEL = 7

type Heading = { level: number; title: string }

function headingOf(line: string): Heading | null {
  const markdown = /^(#{1,6})\s+(.*)$/.exec(line)
  if (markdown) return { level: markdown[1]!.length, title: markdown[2]! }
  const bold = /^\s*\*\*(.+?)\*\*\s*:?\s*$/.exec(line)
  return bold ? { level: BOLD_LEVEL, title: bold[1]! } : null
}

const FENCE = /^\s*(```|~~~)/

// Where a line leaves a code fence or an HTML comment open: null outside, else the closing mark.
// A comment opens only when a later line closes it.
function closureAfter(line: string, open: string | null, closedLater: boolean): string | null {
  if (open === '-->') return line.includes('-->') ? null : open
  if (open !== null) return FENCE.test(line) ? null : open
  if (FENCE.test(line)) return 'fence'
  return closedLater && line.lastIndexOf('<!--') > line.lastIndexOf('-->') ? '-->' : null
}

// The heading of each line, null for a plain line or one inside a code fence or an HTML comment.
function headings(lines: string[]): Array<Heading | null> {
  const lastClose = lines.findLastIndex(line => line.includes('-->'))
  let open: string | null = null
  return lines.map((line, at) => {
    const inside = open !== null
    open = closureAfter(line, open, at < lastClose)
    return inside ? null : headingOf(line)
  })
}

// Only HTML comments and empty bullets.
function isEmpty(commands: string): boolean {
  return commands
    .replace(/<!--[\s\S]*?-->/g, '')
    .split('\n')
    .every(line => /^\s*(?:[-*+]|\d+\.)?\s*(?:\[[ xX]?\])?\s*$/.test(line))
}

// The first « Commandes à jouer » section apart from the rest, up to the next heading of its level or higher.
export function splitCommands(description: string): { body: string; commands: string } {
  const lines = description.replace(/\r\n?/g, '\n').split('\n')
  const found = headings(lines)
  const start = found.findIndex(heading => heading !== null && plain(heading.title).includes(COMMANDS_TITLE))
  if (start < 0) return { body: lines.join('\n').trim(), commands: '' }
  const level = found[start]!.level
  const after = found.findIndex((heading, at) => at > start && heading !== null && heading.level <= level)
  const end = after < 0 ? lines.length : after
  const commands = lines.slice(start + 1, end).join('\n').trim()
  const body = [...lines.slice(0, start), ...lines.slice(end)].join('\n').trim()
  return { body, commands: isEmpty(commands) ? '' : commands }
}

// MR text cannot close the data block.
const asData = (value: string): string => value.replace(/<\s*\/\s*donn(?:é|e[\u0300-\u036f]*)es\s*>/gi, '</ données>')

function dataBlock(entries: string[]): string {
  return `<données>\n${asData(entries.join('\n\n'))}\n</données>`
}

function technicalEntry(entry: ChangelogInput['mrs'][number]): string {
  const { mr, ticketTitle, jiraUrl } = entry
  const { commands } = splitCommands(mr.description)
  const ticket = mr.ticket === null ? 'aucun' : [mr.ticket, ticketTitle, jiraUrl].filter(Boolean).join(' — ')
  return [
    `### MR !${mr.iid} : ${mr.title}`,
    `Branche : ${mr.sourceBranch}`,
    `Ticket : ${ticket}`,
    `MR : ${mr.webUrl}`,
    `Commandes à jouer :\n${commands === '' ? 'aucune' : commands}`,
  ].join('\n')
}

// The format asked for when the repository has no MR template.
const DEFAULT_TEMPLATE = '- 🐛[#TICKET](lien Jira) - [MR #N](lien de la MR) - Titre\n\n## Commandes à jouer :\n- commande'

export function technicalPrompt(input: ChangelogInput): string {
  const rules = `Rédige la description de la merge request de la version ${input.tag} en reproduisant exactement le format du modèle ci-dessous, sans rien y ajouter. Une ligne par MR embarquée, dans l'ordre : l'emoji du modèle qui lui convient (correction ou évolution, d'après son titre et sa branche), le lien de son ticket Jira s'il y en a un, le lien de la MR, puis son titre. Ni description, ni paragraphe, ni section en plus. Puis la section « Commandes à jouer » du modèle avec toutes les commandes des MR, dans l'ordre des MR, sans doublon ; omets-la s'il n'y en a aucune. Réponds par le Markdown seul.`
  const template = input.template.trim() === '' ? DEFAULT_TEMPLATE : input.template.trim()
  const entries = [`Version : ${input.tag} (${input.kind})`, ...input.mrs.map(technicalEntry)]
  return `${rules}\n\nModèle :\n${template}\n\n${dataBlock(entries)}`
}

// Markdown links reduced to their text, bare addresses left out.
const withoutLinks = (value: string): string =>
  value
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<?https?:\/\/[^\s>)]+>?/g, '')

function businessEntry(entry: ChangelogInput['mrs'][number]): string {
  const { mr, ticketTitle } = entry
  const ticket = mr.ticket === null ? 'aucun' : [mr.ticket, ticketTitle].filter(Boolean).join(' — ')
  return [`### ${withoutLinks(mr.title)}`, `Ticket : ${ticket}`, `Description :\n${withoutLinks(splitCommands(mr.description).body)}`].join('\n')
}

export function businessPrompt(input: ChangelogInput): string {
  const rules = `Rédige les notes de version ${input.tag}, très courtes, en deux sections : « Évolutions et corrections fonctionnelles » (ce qui change pour les utilisateurs de l'application) et « Corrections et mises à jour techniques » (dépendances, CI, outillage, correctifs sans effet visible pour eux). Une ligne par ticket ou par MR sans ticket : sa clé s'il y en a une, puis une phrase courte en langage simple. Omets une section vide. Ni lien, ni nom de branche, ni commande, ni détail d'implémentation. Réponds par le Markdown seul.`
  const entries = [`Version : ${input.tag} (${input.kind})`, ...input.mrs.map(businessEntry)]
  return `${rules}\n\n${dataBlock(entries)}`
}

// Without a fence wrapping the whole reply, nor edge spaces.
export function cleanReply(text: string): string {
  const trimmed = text.trim()
  const lines = trimmed.split('\n')
  const language = /^```([\w-]*)\s*$/.exec(lines[0] ?? '')?.[1]?.toLowerCase()
  const closed = lines.length > 1 && /^```\s*$/.test(lines.at(-1) ?? '')
  const inner = lines.slice(1, -1)
  const markdown = language === 'markdown' || language === 'md'
  const bare = language === '' && !inner.some(line => /^\s*```/.test(line))
  return closed && (markdown || bare) ? inner.join('\n').trim() : trimmed
}
