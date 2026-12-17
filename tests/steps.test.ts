import { expect, test } from 'claude-code/testing'

import { readConfig } from '../hooks/config'
import type { Mr } from '../hooks/mrs'
import { isAwaitingPipeline, isFinished, isRun, nextStep, planRun, setStep, storeKey } from '../hooks/steps'

const mr = (iid: number, ticket: string | null): Mr => ({
  iid,
  title: `MR ${iid}`,
  description: '',
  sourceBranch: `feature/${iid}`,
  targetBranch: 'develop',
  webUrl: `https://gitlab.example.com/group/app/-/merge_requests/${iid}`,
  author: 'alice',
  ticket,
})

const mr12 = mr(12, 'PROJ-12')
const mr13 = mr(13, null)
const cfg = readConfig({ atlassianServer: 'atlassian-example', jiraSite: 'example.atlassian.net' })
const preprod = { branch: 'feature/deploy-preprod', label: 'In testing - Preprod 1' }

test('hotfix path', () => {
  const run = planRun('hotfix', '3.12.1', [mr12, mr13], cfg, null, 1000)
  expect(run.steps.map(one => one.id)).toEqual([
    'check',
    'branch',
    'mr:12',
    'mr:13',
    'changelog',
    'branch-mr',
    'pipeline',
    'merge-main',
    'tag',
    'merge-develop',
    'delete-branch',
    'jira',
  ])
  expect(run.branch).toBe('hotfix/3.12.1')
  expect(run.steps[1]?.label).toBe('Créer hotfix/3.12.1 depuis main')
  expect(run.steps[0]?.label).toBe('Vérifier main, develop, le tag et les droits')
  expect(run.steps[2]?.label).toBe('Merger !12 dans hotfix/3.12.1 et supprimer sa branche')
  expect(run.steps[4]?.label).toBe('Rédiger les changelogs technique et métier')
  expect(run.steps[5]?.label).toBe('Créer la MR hotfix/3.12.1 → main')
  expect(run.steps[6]?.label).toBe('Attendre le pipeline de la MR hotfix/3.12.1 → main')
  expect(run.steps[11]?.label).toBe('Passer les tickets à Terminé')
  expect(run.steps.every(one => one.state === 'todo' && one.detail === null)).toBe(true)
})

test('release to production starts from develop', () => {
  const run = planRun('release', '3.13.0', [mr12], cfg, null, 1000)
  expect(run.branch).toBe('release/3.13.0')
  expect(run.steps[1]?.label).toBe('Créer release/3.13.0 depuis develop')
})

test('release to preprod path', () => {
  const run = planRun('preprod', '3.13.0-rc0', [mr12], cfg, preprod, 1000)
  const ids = run.steps.map(one => one.id)
  expect(ids).toEqual(['check', 'preprod-branch', 'mr:12', 'changelog', 'preprod-mr', 'tag', 'jira'])
  expect(ids.includes('merge-main') || ids.includes('merge-develop') || ids.includes('delete-branch')).toBe(false)
  expect(run.branch).toBe('feature/deploy-preprod')
  expect(run.steps[0]?.label).toBe('Vérifier develop et le tag')
  expect(run.steps[2]?.label).toBe('Merger la branche de !12 dans feature/deploy-preprod (label In testing - Preprod 1)')
  expect(run.steps[6]?.label).toBe('Passer les tickets à A recetter')
})

test('no jira step without Jira set up', () => {
  const run = planRun('hotfix', '3.12.1', [mr12], readConfig({ atlassianServer: 'atlassian-example' }), null, 1000)
  expect(run.steps.some(one => one.id === 'jira')).toBe(false)
})

test('no jira step without a ticket', () => {
  const run = planRun('hotfix', '3.12.1', [mr13], cfg, null, 1000)
  expect(run.steps.some(one => one.id === 'jira')).toBe(false)
})

test('nextStep skips done steps and returns a failed one', () => {
  let run = planRun('hotfix', '3.12.1', [mr12], cfg, null, 1000)
  run = setStep(run, 'check', 'done')
  run = setStep(run, 'branch', 'failed', 'boom')
  expect(nextStep(run)?.id).toBe('branch')
  expect(nextStep(run)?.detail).toBe('boom')
})

test('setStep is pure, keeps or clears the detail', () => {
  const run = planRun('hotfix', '3.12.1', [mr12], cfg, null, 1000)
  const failed = setStep(run, 'check', 'failed', 'boom')
  expect(run.steps[0]?.state).toBe('todo')
  expect(setStep(failed, 'check', 'running').steps[0]?.detail).toBe('boom')
  expect(setStep(failed, 'check', 'running', null).steps[0]?.detail).toBeNull()
})

test('isAwaitingPipeline: the pipeline step left running only', () => {
  const run = planRun('hotfix', '3.12.1', [mr12], cfg, null, 1000)
  const at = run.steps.findIndex(one => one.id === 'pipeline')
  const before = { ...run, steps: run.steps.map((one, index) => (index < at ? { ...one, state: 'done' as const } : one)) }
  expect(isAwaitingPipeline(before)).toBe(false)
  expect(isAwaitingPipeline(setStep(before, 'pipeline', 'running'))).toBe(true)
  expect(isAwaitingPipeline(setStep(before, 'pipeline', 'failed'))).toBe(false)
  expect(isAwaitingPipeline(setStep(run, 'check', 'running'))).toBe(false)
})

test('isFinished once every step is done', () => {
  let run = planRun('hotfix', '3.12.1', [mr13], cfg, null, 1000)
  expect(isFinished(run)).toBe(false)
  for (const one of run.steps) run = setStep(run, one.id, 'done')
  expect(isFinished(run)).toBe(true)
  expect(nextStep(run)).toBeNull()
})

test('storeKey', () => {
  expect(storeKey('/repo')).toBe('run:/repo')
})

test('isRun', () => {
  expect(isRun({})).toBe(false)
  expect(isRun(null)).toBe(false)
  const run = planRun('preprod', '3.13.0-rc0', [mr12], cfg, preprod, 1000)
  expect(isRun(JSON.parse(JSON.stringify(run)))).toBe(true)
  expect(isRun({ ...run, kind: 'other' })).toBe(false)
  expect(isRun({ ...run, steps: [{ id: 'x', label: 'y', state: 'todo' }] })).toBe(false)
})

test('a preprod run needs its preprod', () => {
  expect(() => planRun('preprod', '3.13.0-rc0', [mr12], cfg, null, 1000)).toThrow()
  const run = planRun('preprod', '3.13.0-rc0', [mr12], cfg, preprod, 1000)
  expect(isRun({ ...run, preprod: null })).toBe(false)
  expect(isRun({ ...run, branch: '' })).toBe(false)
})

test('isRun needs moved and startedAt', () => {
  const run = planRun('hotfix', '3.12.1', [mr12], cfg, null, 1000)
  expect(isRun({ ...run, moved: null })).toBe(false)
  expect(isRun({ ...run, startedAt: '1000' })).toBe(false)
})

test('each MR once, the first kept', () => {
  const twin = { ...mr(12, null), title: 'again' }
  const run = planRun('hotfix', '3.12.1', [mr12, mr13, twin], cfg, null, 1000)
  expect(run.mrs.map(one => one.iid)).toEqual([12, 13])
  expect(run.mrs[0]?.title).toBe('MR 12')
  expect(run.steps.filter(one => one.id === 'mr:12').length).toBe(1)
})

test('no label part without a preprod label', () => {
  const run = planRun('preprod', '3.13.0-rc0', [mr12], cfg, { branch: 'feature/deploy-preprod', label: '' }, 1000)
  expect(run.steps[2]?.label).toBe('Merger la branche de !12 dans feature/deploy-preprod')
})

test('startedAt given by the caller', () => {
  expect(planRun('hotfix', '3.12.1', [mr12], cfg, null, 1234).startedAt).toBe(1234)
})
