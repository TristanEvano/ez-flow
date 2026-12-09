import { expect, test } from 'claude-code/testing'

import { checkTag, formatTag, parseTag, proposeTag, rcFor } from '../hooks/version'

const MAIN = ['3.12.0', '3.11.4', 'v9.9.9', 'deploy-1', '4.0.0-rc6']
const ALL = [...MAIN, '3.13.0-rc0', '3.13.0-rc1', '4.0.0-rc5']

test('parse and format', () => {
  expect(parseTag('3.12.0')).toEqual({ major: 3, minor: 12, patch: 0, rc: null })
  expect(parseTag('4.0.0-rc6')).toEqual({ major: 4, minor: 0, patch: 0, rc: 6 })
  expect(parseTag('v9.9.9')).toBeNull()
  expect(parseTag('deploy-1')).toBeNull()
  expect(parseTag('3.12')).toBeNull()
  expect(formatTag({ major: 4, minor: 0, patch: 0, rc: 6 })).toBe('4.0.0-rc6')
  expect(formatTag({ major: 3, minor: 12, patch: 1, rc: null })).toBe('3.12.1')
})

test('proposals', () => {
  expect(proposeTag('hotfix', MAIN, ALL)).toBe('3.12.1')
  expect(proposeTag('release', MAIN, ALL)).toBe('3.13.0')
  expect(proposeTag('preprod', MAIN, ALL)).toBe('3.13.0-rc2')
  expect(proposeTag('preprod', MAIN, ['3.12.0'])).toBe('3.13.0-rc0')
})

test('empty repository', () => {
  expect(proposeTag('hotfix', [], [])).toBe('0.0.1')
  expect(proposeTag('release', [], [])).toBe('0.1.0')
  expect(proposeTag('preprod', [], [])).toBe('0.1.0-rc0')
})

test('rc recalculated for a typed version', () => {
  expect(rcFor('4.0.0', ALL)).toBe('4.0.0-rc7')
  expect(rcFor('5.0.0', ALL)).toBe('5.0.0-rc0')
})

test('checks', () => {
  expect(checkTag('hotfix', '3.12.0', ALL)).toBe('Ce tag existe déjà')
  expect(checkTag('hotfix', '3.12', ALL)).toBe('Tag invalide : X.Y.Z attendu')
  expect(checkTag('release', '3.13.0-rc1', ALL)).toBe('Tag invalide : X.Y.Z attendu')
  expect(checkTag('preprod', '3.13.0', ALL)).toBe('Tag invalide : X.Y.Z-rcN attendu')
  expect(checkTag('preprod', '3.13.0-rc2', ALL)).toBeNull()
})
