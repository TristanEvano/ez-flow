import { expect, mock, test } from 'claude-code/testing'
import type { Engine, Plugin } from 'claude-code/testing'
import type { CommandRunInput, ModelCompleteResult, On, ProcessRunResult, ToolInfo } from 'claude-code'

import { cleanReply } from '../hooks/changelog'
import { readConfig } from '../hooks/config'
import type { Mr } from '../hooks/mrs'
import type { Run } from '../hooks/steps'
import { planRun, setStep, storeKey } from '../hooks/steps'

const ROOT = '/work/app'
const PREPRODS = { preprods: 'feature/deploy-preprod=In testing - Preprod 1' }
const BUSINESS = 'La connexion fonctionne de nouveau.'

const PANE = {
  plugin: 'ez-flow',
  component: 'Pane',
  requestId: 'ez-flow',
  props: {
    title: 'ez-flow',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 60 },
    view: {},
  },
} as const

const MR12: Mr = {
  iid: 12,
  title: 'Connexion',
  description: 'Corrige la connexion',
  sourceBranch: 'feature/PROJ-12-login',
  targetBranch: 'main',
  webUrl: 'https://gitlab.example.com/group/app/-/merge_requests/12',
  author: 'alice',
  ticket: 'PROJ-12',
}

const rawMr = (iid: number, source: string, target: string, title: string, author: string) => ({
  iid,
  title,
  description: '',
  source_branch: source,
  target_branch: target,
  web_url: `https://gitlab.example.com/group/app/-/merge_requests/${iid}`,
  author: { username: author },
  state: 'opened',
  draft: false,
  detailed_merge_status: 'mergeable',
  source_project_id: 42,
})

const GITLAB: Record<string, unknown> = {
  'repo view -F json': { id: 42 },
  'api projects/42/merge_requests?state=opened&target_branch=main&per_page=100&page=1': [{ iid: 12, draft: false }],
  'api projects/42/merge_requests?state=opened&target_branch=develop&per_page=100&page=1': [{ iid: 13, draft: false }],
  'api projects/42/merge_requests/12': rawMr(12, 'feature/PROJ-12-login', 'main', 'Connexion', 'alice'),
  'api projects/42/merge_requests/13': rawMr(13, 'feature/PROJ-13-export', 'develop', 'Export', 'bob'),
  'api projects/42/merge_requests/12/approvals': { approved: true },
  'api projects/42/merge_requests/13/approvals': { approved: true },
  'api projects/42': { id: 42, permissions: { project_access: { access_level: 40 } } },
  'api projects/42/protected_branches/main': { push_access_levels: [{ access_level: 40 }] },
  'api projects/42/protected_branches/develop': { push_access_levels: [{ access_level: 30 }] },
}

const ran = (stdout: string, exitCode = 0, stderr = ''): { value: ProcessRunResult } => ({
  value: { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false },
})

// The repository and GitLab the commands meet; `lines` records every command run.
type World = { lines: string[]; copied: string[]; hasGlab: boolean; fetchFails: number; store: Map<string, unknown>; tools: ToolInfo[]; isModelDown: boolean; opened: string[] }

function gitAnswer(w: World, args: string): { value: ProcessRunResult } {
  if (args === 'rev-parse --show-toplevel') return ran(`${ROOT}\n`)
  if (args.startsWith('fetch')) return w.fetchFails-- > 0 ? ran('', 128, 'fatal: unable to access origin') : ran('')
  if (args === 'tag --list --merged origin/main') return ran('3.12.0\n')
  if (args === 'tag --list') return ran('3.12.0\n4.0.0-rc6\n4.0.10-rc6\n')
  return ran('')
}

function glabAnswer(w: World, args: string): { value: ProcessRunResult } {
  if (!w.hasGlab) return ran('', 127, 'exec: "glab": executable file not found in $PATH')
  const body = GITLAB[args]
  return body === undefined ? ran('', 1, 'HTTP 404') : ran(JSON.stringify(body))
}

function world(on: On, stored: Record<string, unknown> = {}, w: Partial<World> = {}): World {
  const state: World = { lines: [], copied: [], hasGlab: true, fetchFails: 0, store: new Map(Object.entries(stored)), tools: [], isModelDown: false, opened: [], ...w }
  mock.clock(on, { now: Date.parse('2026-12-09T10:00:00Z') })
  on('store.get', (_, e) => ({ value: state.store.get(e.key) }))
  on('store.set', (_, e) => {
    state.store.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    state.store.delete(e.key)
    return { value: undefined }
  })
  on('command.register', () => ({ value: { command: 'ez-flow' } }))
  on('ui.open', (_, e) => {
    state.opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.list', () => ({ value: state.tools }))
  on('ui.copy', (_, e) => {
    state.copied.push(e.text)
    return { value: { isCopied: true } }
  })
  on('model.complete', () => ({
    value: (state.isModelDown
      ? { isAnswered: false, reason: 'api-error', status: 500, error: 'server_error' }
      : { isAnswered: true, text: BUSINESS, usage: { input_tokens: 1, output_tokens: 1 } }) as ModelCompleteResult,
  }))
  on('process.run', (_, e) => {
    const [tool, ...rest] = e.argv
    const args = rest.join(' ')
    state.lines.push(e.argv.join(' '))
    return tool === 'glab' ? glabAnswer(state, args) : gitAnswer(state, args)
  })
  return state
}

async function open($: Engine) {
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  await $.command.run({ command: 'ez-flow', args: '' } as CommandRunInput)
  return $.ui.mount({ ...PANE, surface: 'desktop' })
}

test('Hotfix → production proposes the next tag, an existing tag greys Suivant', async ($, on) => {
  world(on)
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  await $.command.run({ command: 'ez-flow', args: '' } as CommandRunInput)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'hotfix' })
    expect((await ui.find({ type: 'Input', key: 'tag' }))?.props.value).toBe('3.12.1')
    expect((await ui.find({ type: 'Button', key: 'next' }))?.props.dimColor).toBe(false)
    await ui.input({ key: 'tag', text: '3.12.0', kind: 'change' })
    expect((await ui.find({ type: 'Text', text: /Ce tag existe déjà/ }))?.text).toBe('Ce tag existe déjà')
    expect((await ui.find({ type: 'Button', key: 'next' }))?.props.dimColor).toBe(true)
    await ui.press({ key: 'next' })
    expect(await ui.find({ type: 'Input', key: 'filter' })).toBeUndefined()
    await ui.press({ key: 'back' })
    await ui.unmount()
  }
})

test('in preprod, a plain X.Y.Z becomes its next release candidate', { options: PREPRODS }, async ($, on) => {
  world(on)
  const ui = await open($)
  await ui.press({ key: 'preprod' })
  expect((await ui.find({ type: 'Input', key: 'tag' }))?.props.value).toBe('3.13.0-rc0')
  await ui.input({ key: 'tag', text: '4.0.0', kind: 'change' })
  expect((await ui.find({ type: 'Input', key: 'tag' }))?.props.value).toBe('4.0.0')
  expect(await ui.find({ type: 'Text', text: /Tag invalide/ })).toBeUndefined()
  await ui.press({ key: 'next' })
  await ui.press({ key: 'back' })
  expect((await ui.find({ type: 'Input', key: 'tag' }))?.props.value).toBe('4.0.0-rc7')
  await ui.unmount()
})

test('in preprod, the rc is added at Suivant, not at each keystroke', { options: PREPRODS }, async ($, on) => {
  world(on)
  const ui = await open($)
  await ui.press({ key: 'preprod' })
  for (const text of ['4', '4.', '4.0', '4.0.', '4.0.1', '4.0.10']) {
    await ui.input({ key: 'tag', text, kind: 'change' })
  }
  expect((await ui.find({ type: 'Input', key: 'tag' }))?.props.value).toBe('4.0.10')
  expect((await ui.find({ type: 'Button', key: 'next' }))?.props.dimColor).toBe(false)
  await ui.press({ key: 'next' })
  await ui.press({ key: 'back' })
  expect((await ui.find({ type: 'Input', key: 'tag' }))?.props.value).toBe('4.0.10-rc7')
  await ui.unmount()
})

test('without the preprods option, Release → preprod is greyed with its hint', async ($, on) => {
  const w = world(on)
  const ui = await open($)
  expect((await ui.find({ type: 'Button', key: 'preprod' }))?.props.dimColor).toBe(true)
  expect((await ui.find({ type: 'Text', text: /Réglez/ }))?.text).toBe(
    'Réglez les branches de preprod (/plugin configure ez-flow@claude-mods)',
  )
  await ui.press({ key: 'preprod' })
  expect(await ui.find({ type: 'Input', key: 'tag' })).toBeUndefined()
  expect(w.lines.some(line => line.startsWith('git fetch'))).toBe(false)
  await ui.unmount()
})

test('the MR list filters on a ticket, Lancer then Exécuter passes check to ✓', async ($, on) => {
  const w = world(on)
  const ui = await open($)
  await ui.press({ key: 'hotfix' })
  await ui.press({ key: 'next' })
  expect((await ui.find({ type: 'Button', key: 'mr-12' }))?.props.label).toBe('☐ !12 Connexion · alice · PROJ-12')
  expect((await ui.find({ type: 'Button', key: 'mr-13' }))?.props.label).toBe('☐ !13 Export · bob · PROJ-13')
  await ui.input({ key: 'filter', text: 'PROJ-12', kind: 'change' })
  expect(await ui.find({ type: 'Button', key: 'mr-12' })).toBeDefined()
  expect(await ui.find({ type: 'Button', key: 'mr-13' })).toBeUndefined()
  await ui.press({ key: 'mr-12' })
  expect((await ui.find({ type: 'Button', key: 'mr-12' }))?.props.label).toBe('☑ !12 Connexion · alice · PROJ-12')
  await ui.press({ key: 'next' })
  expect((await ui.find({ type: 'Text', text: 'Récapitulatif' }))?.text).toBe('Récapitulatif')
  expect((await ui.find({ type: 'Text', text: /^Branche/ }))?.text).toBe('Branche : hotfix/3.12.1')
  expect((await ui.find({ type: 'Text', text: /^MR/ }))?.text).toBe('MR : !12 Connexion')
  expect(await ui.find({ type: 'Text', text: /^Jira/ })).toBeUndefined()
  await ui.press({ key: 'launch' })
  expect((await ui.find({ type: 'Text', text: /^Vérifier/ }))?.text).toBe('Vérifier main, develop, le tag et les droits · à faire')
  await ui.press({ key: 'execute' })
  expect((await ui.find({ type: 'Text', text: /^Vérifier/ }))?.text).toBe('Vérifier main, develop, le tag et les droits · ✓')
  expect((await ui.find({ type: 'Text', text: /^Créer hotfix/ }))?.text).toBe('Créer hotfix/3.12.1 depuis main · à faire')
  expect(w.lines).toContain('git fetch --prune --tags origin')
  const saved = w.store.get(storeKey(ROOT)) as Run
  expect(saved.steps[0]?.state).toBe('done')
  expect(saved.startedAt).toBe(Date.parse('2026-12-09T10:00:00Z'))
  expect((await ui.find({ type: 'Button', key: 'execute' }))?.props.dimColor).toBe(false)
  await ui.unmount()
})

const cfg = readConfig({})
const planned = planRun('hotfix', '3.12.1', [MR12], cfg, null, 1)

test('a saved run reopens on its failed step with Reprendre', async ($, on) => {
  const failed = setStep(setStep(planned, 'check', 'done'), 'branch', 'failed', 'push refusé')
  world(on, { [storeKey(ROOT)]: failed })
  const ui = await open($)
  expect((await ui.find({ type: 'Text', text: /^Créer hotfix/ }))?.text).toBe('Créer hotfix/3.12.1 depuis main · en échec')
  expect((await ui.find({ type: 'Text', text: 'push refusé' }))?.text).toBe('push refusé')
  expect((await ui.find({ type: 'Button', key: 'execute' }))?.props.label).toBe('Reprendre')
  await ui.unmount()
})

test('a step left running by a dead session offers Reprendre', async ($, on) => {
  world(on, { [storeKey(ROOT)]: setStep(planned, 'check', 'running') })
  const ui = await open($)
  expect((await ui.find({ type: 'Button', key: 'execute' }))?.props.label).toBe('Reprendre')
  await ui.unmount()
})

test('Abandonner asks a second press, then forgets the saved run', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: planned })
  const ui = await open($)
  await ui.press({ key: 'abandon' })
  expect((await ui.find({ type: 'Button', key: 'abandon' }))?.props.label).toBe('Abandonner ?')
  expect(w.store.get(storeKey(ROOT))).toBeDefined()
  await ui.press({ key: 'abandon' })
  expect(w.store.get(storeKey(ROOT))).toBeUndefined()
  expect(w.lines).toContain(`git worktree remove --force ${ROOT}/.git/ez-flow/3.12.1`)
  expect((await ui.find({ type: 'Button', key: 'hotfix' }))?.props.label).toBe('Hotfix → production')
  await ui.unmount()
})

test('glab missing: the install message and no active path', async ($, on) => {
  const w = world(on, {}, { hasGlab: false })
  const ui = await open($)
  expect((await ui.find({ type: 'Text', text: /glab introuvable/ }))?.text).toBe(
    'glab introuvable : installez-le (https://gitlab.com/gitlab-org/cli), puis glab auth login',
  )
  expect(await ui.find({ type: 'Text', text: /Réglez/ })).toBeUndefined()
  for (const key of ['hotfix', 'release', 'preprod']) {
    expect((await ui.find({ type: 'Button', key }))?.props.dimColor).toBe(true)
  }
  await ui.press({ key: 'hotfix' })
  expect(w.lines.some(line => line.startsWith('git fetch'))).toBe(false)
  await ui.unmount()
})

test('a failed fetch is shown, a new press on the path tries again', async ($, on) => {
  world(on, {}, { fetchFails: 1 })
  const ui = await open($)
  await ui.press({ key: 'hotfix' })
  expect((await ui.find({ type: 'Text', text: /unable to access/ }))?.text).toBe('fatal: unable to access origin')
  expect((await ui.find({ type: 'Button', key: 'hotfix' }))?.props.dimColor).toBe(false)
  await ui.press({ key: 'hotfix' })
  expect((await ui.find({ type: 'Input', key: 'tag' }))?.props.value).toBe('3.12.1')
  await ui.unmount()
})

test('the end screen drafts the business changelog, Copier copies it', async ($, on) => {
  const finished = {
    ...planned,
    steps: planned.steps.map(step => ({ ...step, state: 'done' as const })),
    mrUrl: 'https://gitlab.example.com/group/app/-/merge_requests/14',
    moved: [
      { key: 'PROJ-12', from: 'En cours', to: 'Terminé' },
      { key: 'PROJ-13', from: 'Terminé', to: null },
    ],
  }
  const w = world(on, { [storeKey(ROOT)]: finished })
  const ui = await open($)
  expect((await ui.find({ type: 'Text', text: 'Terminé' }))?.text).toBe('Terminé')
  expect((await ui.find({ type: 'Text', text: /^PROJ-12/ }))?.text).toBe('PROJ-12 : En cours → Terminé')
  expect((await ui.find({ type: 'Text', text: /^PROJ-13/ }))?.text).toBe('PROJ-13 : Terminé (inchangé)')
  await ui.press({ key: 'write-business' })
  expect((await ui.find({ type: 'Text', text: BUSINESS }))?.text).toBe(cleanReply(BUSINESS))
  await ui.press({ key: 'copy-business' })
  expect(w.copied).toEqual([cleanReply(BUSINESS)])
  await ui.press({ key: 'new-release' })
  expect(w.store.get(storeKey(ROOT))).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'hotfix' }))?.props.dimColor).toBe(false)
  await ui.unmount()
})

test('the end screen shows why the business changelog was not written', async ($, on) => {
  const finished = { ...planned, steps: planned.steps.map(step => ({ ...step, state: 'done' as const })) }
  world(on, { [storeKey(ROOT)]: finished }, { isModelDown: true })
  const ui = await open($)
  await ui.press({ key: 'write-business' })
  expect((await ui.find({ type: 'Text', text: /^Claude n'a pas/ }))?.text).toBe("Claude n'a pas rédigé le changelog (api-error)")
  expect((await ui.find({ type: 'Button', key: 'write-business' }))?.props.label).toBe('Rédiger avec Claude')
  await ui.unmount()
})

test('two quick presses on Exécuter run the step once', async ($, on) => {
  const w = world(on, { [storeKey(ROOT)]: planned })
  const ui = await open($)
  await Promise.all([ui.press({ key: 'execute' }), ui.press({ key: 'execute' })])
  expect(w.lines.filter(line => line.startsWith('git fetch'))).toHaveLength(1)
  expect((await ui.find({ type: 'Text', text: /^Vérifier/ }))?.text).toBe('Vérifier main, develop, le tag et les droits · ✓')
  await ui.unmount()
})

test('the jira step tries the detection again: a connector connected since moves the ticket', async ($, on) => {
  const withJira = readConfig({ atlassianServer: 'atlassian-example', jiraSite: 'example.atlassian.net' })
  const jiraRun = planRun('hotfix', '3.12.1', [MR12], withJira, null, 1)
  const left = { ...jiraRun, steps: jiraRun.steps.map(step => ({ ...step, state: step.id === 'jira' ? ('todo' as const) : ('done' as const) })) }
  const w = world(on, { [storeKey(ROOT)]: left })
  let status = 'En cours'
  on('mcp.call', (_, e) => {
    const body = (value: unknown) => ({ value: { content: [{ type: 'text' as const, text: JSON.stringify(value) }], isError: false } })
    if (e.tool === 'getAccessibleAtlassianResources') return body([{ url: 'https://example.atlassian.net' }])
    if (e.tool === 'getJiraIssue') return body({ fields: { status: { name: status, statusCategory: { key: status === 'Terminé' ? 'done' : 'indeterminate' } } } })
    if (e.tool === 'executeRead') return body({ data: { transitions: [{ id: '31', name: 'Terminé', to: { name: 'Terminé', statusCategory: { key: 'done' } } }] } })
    status = 'Terminé'
    return body({ success: true })
  })
  const ui = await open($)
  await ui.press({ key: 'execute' })
  expect((await ui.find({ type: 'Text', text: /^Passer les tickets/ }))?.text).toBe('Passer les tickets à Terminé · en échec')
  w.tools = [{ name: 'mcp__atlassian-example__getJiraIssue' } as ToolInfo]
  await ui.press({ key: 'execute' })
  expect((await ui.find({ type: 'Text', text: 'Terminé' }))?.text).toBe('Terminé')
  expect((await ui.find({ type: 'Text', text: /^PROJ-12/ }))?.text).toBe('PROJ-12 : En cours → Terminé')
  expect((w.store.get(storeKey(ROOT)) as Run).moved).toEqual([{ key: 'PROJ-12', from: 'En cours', to: 'Terminé' }])
  await ui.unmount()
})

// Another mod, as session-manager's button does: /ez-flow opens the pane, $.ezflow closes it once shown.
const CALLER: Plugin = {
  name: 'caller',
  register: on => {
    on('ui.render', { component: 'Pane', requestId: 'caller' }, async ($, e) => {
      const { Button, Text } = $.ui.resolve(e)
      return (
      <Button
        key="toggle"
        label="ez-flow"
        onPress={async () => {
          if (await $.ezflow.isPaneShown()) await $.ezflow.closePane()
          else await $.command.run({ command: 'ez-flow' })
        }}
      >
        <Text>ez-flow</Text>
      </Button>
      )
    })
  },
}

test('another mod opens the pane through /ez-flow with the saved run, then closes it with $.ezflow', { plugins: [CALLER] }, async ($, on) => {
  const failed = setStep(setStep(planned, 'check', 'done'), 'branch', 'failed', 'push refusé')
  const w = world(on, { [storeKey(ROOT)]: failed })
  const calls: string[] = []
  const shown = () => w.opened.length > calls.length
  on('ui.close', (_, e) => {
    calls.push(`close ${e.id}`)
    return { value: undefined }
  })
  on('ui.panes', () => ({ value: shown() ? [{ id: 'ez-flow', title: 'ez-flow', isShown: true, isFocused: false, isPlaced: true }] : [] }))
  await $.session.start({ cwd: ROOT, surface: null, isInteractive: true })
  const caller = await $.ui.mount({ ...PANE, plugin: 'caller', requestId: 'caller', surface: 'desktop' })
  await caller.press({ key: 'toggle' })
  expect(w.opened).toEqual(['ez-flow'])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await ui.find({ type: 'Button', key: 'execute' }))?.props.label).toBe('Reprendre')
  await ui.unmount()
  await caller.press({ key: 'toggle' })
  expect(calls).toEqual(['close ez-flow'])
  await caller.unmount()
})
