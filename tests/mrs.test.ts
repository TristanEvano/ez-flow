import { expect, test } from 'claude-code/testing'

import { readConfig } from '../hooks/config'
import { canPush, isCandidate, matchesFilter, ticketOf, toMr } from '../hooks/mrs'

test('ticket found in branch, title, [#KEY], description', () => {
  expect(ticketOf({ sourceBranch: 'feature/PROJ-12-login', title: 'x', description: '' })).toBe('PROJ-12')
  expect(ticketOf({ sourceBranch: 'fix', title: 'PROJ-7 : fix', description: '' })).toBe('PROJ-7')
  expect(ticketOf({ sourceBranch: 'fix', title: 'fix', description: 'voir UTF-8 [#PROJ-3] et PROJ-4' })).toBe('PROJ-3')
  expect(ticketOf({ sourceBranch: 'fix', title: 'fix', description: 'voir PROJ-4' })).toBe('PROJ-4')
  expect(ticketOf({ sourceBranch: 'fix', title: 'fix', description: 'rien' })).toBeNull()
})

test('MR read from the GitLab API', () => {
  const raw = {
    iid: 12,
    title: 'Connexion',
    description: null,
    source_branch: 'feature/PROJ-12-login',
    target_branch: 'develop',
    web_url: 'https://gitlab.example.com/group/app/-/merge_requests/12',
    author: { username: 'alice' },
  }
  expect(toMr(raw)).toEqual({
    iid: 12,
    title: 'Connexion',
    description: '',
    sourceBranch: 'feature/PROJ-12-login',
    targetBranch: 'develop',
    webUrl: 'https://gitlab.example.com/group/app/-/merge_requests/12',
    author: 'alice',
    ticket: 'PROJ-12',
  })
  expect(toMr({ ...raw, description: 'a\r\nb\rc' })?.description).toBe('a\nb\nc')
  expect(toMr({ ...raw, sha: '0123abcd' })?.sha).toBe('0123abcd')
  expect(toMr({ ...raw, sha: '--exec=x' })).not.toHaveProperty('sha')
  expect(toMr(null)).toBeNull()
  expect(toMr({ ...raw, iid: '12' })).toBeNull()
  expect(toMr({ ...raw, source_branch: undefined })).toBeNull()
})

test('candidates', () => {
  const ok = { state: 'opened', draft: false, detailed_merge_status: 'mergeable', target_branch: 'develop', source_branch: 'feature/x' }
  expect(isCandidate(ok, true, readConfig({}), 'release')).toBe(true)
  expect(isCandidate({ ...ok, target_branch: 'main' }, true, readConfig({}), 'release')).toBe(true)
  expect(isCandidate(ok, false, readConfig({}), 'release')).toBe(false)
  expect(isCandidate({ ...ok, state: 'merged' }, true, readConfig({}), 'release')).toBe(false)
  expect(isCandidate({ ...ok, detailed_merge_status: 'conflict' }, true, readConfig({}), 'release')).toBe(false)
  expect(isCandidate({ ...ok, draft: true }, true, readConfig({}), 'release')).toBe(false)
  expect(isCandidate({ ...ok, draft: true }, true, readConfig({}), 'preprod')).toBe(true)
  // A preprod asks nothing of an open MR: neither approval nor merge status.
  expect(isCandidate({ ...ok, draft: true, detailed_merge_status: 'draft_status' }, false, readConfig({}), 'preprod')).toBe(true)
  expect(isCandidate({ ...ok, detailed_merge_status: 'conflict' }, false, readConfig({}), 'preprod')).toBe(true)
  expect(isCandidate({ ...ok, state: 'closed' }, true, readConfig({}), 'preprod')).toBe(false)
  expect(isCandidate({ ...ok, target_branch: 'feature/x' }, true, readConfig({}), 'release')).toBe(false)
})

test('a hotfix carries only MRs towards main, a release those towards main or develop', () => {
  const ok = { state: 'opened', draft: false, detailed_merge_status: 'mergeable', target_branch: 'main', source_branch: 'feature/x' }
  const config = readConfig({})
  expect(isCandidate(ok, true, config, 'hotfix')).toBe(true)
  expect(isCandidate({ ...ok, target_branch: 'develop' }, true, config, 'hotfix')).toBe(false)
  expect(isCandidate({ ...ok, target_branch: 'develop' }, true, config, 'release')).toBe(true)
  expect(isCandidate({ ...ok, target_branch: 'develop' }, true, config, 'preprod')).toBe(true)
  // A preprod carries work still under way, whatever its target.
  expect(isCandidate({ ...ok, target_branch: 'feature/refonte' }, true, config, 'preprod')).toBe(true)
  expect(isCandidate({ ...ok, target_branch: 'feature/refonte' }, true, config, 'release')).toBe(false)
})

test('an MR whose source is a gitflow branch is never a candidate', () => {
  const ok = { state: 'opened', draft: false, detailed_merge_status: 'mergeable', target_branch: 'main', source_branch: 'feature/x' }
  const config = readConfig({ preprods: 'feature/deploy-preprod=Preprod 1', hotfixPrefix: 'hf-', releasePrefix: 'rel/' })
  for (const source of ['develop', 'main', 'feature/deploy-preprod', 'hf-3.12.1', 'rel/3.13.0']) {
    expect(isCandidate({ ...ok, source_branch: source }, true, config, 'release')).toBe(false)
  }
  expect(isCandidate({ ...ok, source_branch: 'feature/deploy-preprod-2' }, true, config, 'release')).toBe(true)
  expect(isCandidate({ ...ok, source_branch: 'hotfix/3.12.1' }, true, config, 'release')).toBe(true)
})

test('a preprod leaves out only main, develop and the preprod branches as sources', () => {
  const ok = { state: 'opened', draft: false, detailed_merge_status: 'mergeable', target_branch: 'develop', source_branch: 'feature/x' }
  const config = readConfig({ preprods: 'feature/deploy-preprod=Preprod 1', hotfixPrefix: 'hf-', releasePrefix: 'rel/' })
  for (const source of ['develop', 'main', 'feature/deploy-preprod']) {
    expect(isCandidate({ ...ok, source_branch: source }, true, config, 'preprod')).toBe(false)
  }
  for (const source of ['hf-3.12.1', 'rel/3.13.0', 'feature/refonte']) {
    expect(isCandidate({ ...ok, source_branch: source }, true, config, 'preprod')).toBe(true)
  }
})

test('filter', () => {
  const mr = {
    iid: 12,
    title: 'Connexion par lien magique',
    description: '',
    sourceBranch: 'feature/PROJ-12-login',
    targetBranch: 'develop',
    webUrl: '',
    author: 'Hélène',
    ticket: 'PROJ-12',
  }
  expect(matchesFilter(mr, '')).toBe(true)
  expect(matchesFilter(mr, '!12')).toBe(true)
  expect(matchesFilter(mr, 'MAGIQUE')).toBe(true)
  expect(matchesFilter(mr, 'login')).toBe(true)
  expect(matchesFilter(mr, 'helene')).toBe(true)
  expect(matchesFilter(mr, 'proj-12')).toBe(true)
  expect(matchesFilter(mr, 'paiement')).toBe(false)
})

test('push rights', () => {
  expect(canPush(30, null)).toBe(true)
  expect(canPush(20, null)).toBe(false)
  expect(canPush(30, [40])).toBe(false)
  expect(canPush(40, [40])).toBe(true)
  expect(canPush(40, [0])).toBe(false)
  expect(canPush(30, [0, 30])).toBe(true)
})
