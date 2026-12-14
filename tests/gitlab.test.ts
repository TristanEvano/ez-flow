import { expect, test } from 'claude-code/testing'
import type { EngineInterface, ProcessRunInit, ProcessRunResult } from 'claude-code'

import { readConfig } from '../hooks/config'
import { addLabel, candidates, createMr, deleteBranch, findMr, glabSetup, projectId, pushRights, retarget } from '../hooks/gitlab'

const ROOT = '/work/app'
const cfg = readConfig({})

function ran(stdout: string, exitCode = 0, stderr = ''): ProcessRunResult {
  return { exitCode, stdout, stderr, isStdoutTruncated: false, isStderrTruncated: false }
}

type Call = { argv: readonly string[]; line: string; stdin: string | undefined }

// A stand-in engine: the test's own hooks cannot reach $.process.run, so the adapters get this one.
// It records every command and answers from the table (first line ending with the key), exit 0 with nothing otherwise.
function world(answers: [string, ProcessRunResult][]): { engine: EngineInterface; calls: Call[] } {
  const calls: Call[] = []
  const run = async (argv: readonly string[], init?: ProcessRunInit) => {
    const line = argv.join(' ')
    calls.push({ argv, line, stdin: init?.stdin })
    return answers.find(([key]) => line.endsWith(key))?.[1] ?? ran('')
  }
  return { engine: { process: { run } } as unknown as EngineInterface, calls }
}

const raw = (iid: number, status: string) => ({
  iid,
  title: `MR ${iid}`,
  description: '',
  state: 'opened',
  draft: false,
  detailed_merge_status: status,
  source_branch: `feature/PROJ-${iid}`,
  target_branch: 'main',
  web_url: `https://gitlab.example.com/group/app/-/merge_requests/${iid}`,
  author: { username: 'alice' },
  source_project_id: 7,
})

const json = (value: unknown) => ran(JSON.stringify(value))

test('candidates keeps only the approved, mergeable MR, each read alone', async () => {
  const { engine, calls } = world([
    ['merge_requests?state=opened&target_branch=main&per_page=100&page=1', json([raw(1, 'checking'), raw(2, 'mergeable'), raw(3, 'unchecked')])],
    ['merge_requests?state=opened&target_branch=develop&per_page=100&page=1', json([])],
    ['merge_requests/1', json(raw(1, 'mergeable'))],
    ['merge_requests/2', json(raw(2, 'mergeable'))],
    ['merge_requests/3', json(raw(3, 'conflict'))],
    ['merge_requests/1/approvals', json({ approved: true })],
    ['merge_requests/2/approvals', json({ approved: false })],
    ['merge_requests/3/approvals', json({ approved: true })],
  ])
  const found = await candidates(engine, ROOT, 7, cfg, 'release')
  expect(found.error).toBeNull()
  expect(found.mrs.map(mr => mr.iid)).toEqual([1])
  expect(found.mrs[0]?.ticket).toBe('PROJ-1')
  expect(calls.some(call => call.line === 'glab api projects/7/merge_requests/1')).toBe(true)
})

test('candidates of a hotfix lists only the MRs towards main', async () => {
  const { engine, calls } = world([
    ['target_branch=main&per_page=100&page=1', json([raw(1, 'mergeable')])],
    ['merge_requests/1', json({ ...raw(1, 'mergeable'), sha: 'abc1234' })],
    ['merge_requests/1/approvals', json({ approved: true })],
  ])
  const found = await candidates(engine, ROOT, 7, cfg, 'hotfix')
  expect(found.mrs.map(mr => [mr.iid, mr.sha])).toEqual([[1, 'abc1234']])
  expect(calls.some(call => call.line.includes('target_branch=develop'))).toBe(false)
})

test('candidates of a preprod lists the open MRs whatever their target', async () => {
  const { engine, calls } = world([
    ['merge_requests?state=opened&per_page=100&page=1', json([{ ...raw(1, 'mergeable'), target_branch: 'feature/refonte' }])],
    ['merge_requests/1', json({ ...raw(1, 'mergeable'), target_branch: 'feature/refonte', sha: 'abc1234' })],
    ['merge_requests/1/approvals', json({ approved: true })],
  ])
  const found = await candidates(engine, ROOT, 7, cfg, 'preprod')
  expect(found.mrs.map(mr => [mr.iid, mr.targetBranch])).toEqual([[1, 'feature/refonte']])
  expect(calls.some(call => call.line.includes('target_branch='))).toBe(false)
})

test('candidates leaves out an MR from a gitflow branch', async () => {
  const { engine } = world([
    ['target_branch=main&per_page=100&page=1', json([raw(1, 'mergeable'), raw(2, 'mergeable')])],
    ['target_branch=develop&per_page=100&page=1', json([])],
    ['merge_requests/1', json(raw(1, 'mergeable'))],
    ['merge_requests/2', json({ ...raw(2, 'mergeable'), source_branch: 'develop' })],
    ['merge_requests/1/approvals', json({ approved: true })],
    ['merge_requests/2/approvals', json({ approved: true })],
  ])
  expect((await candidates(engine, ROOT, 7, cfg, 'release')).mrs.map(mr => mr.iid)).toEqual([1])
})

test('candidates leaves out an MR from a fork', async () => {
  const { engine } = world([
    ['target_branch=main&per_page=100&page=1', json([raw(1, 'mergeable'), raw(2, 'mergeable')])],
    ['target_branch=develop&per_page=100&page=1', json([])],
    ['merge_requests/1', json(raw(1, 'mergeable'))],
    ['merge_requests/2', json({ ...raw(2, 'mergeable'), source_project_id: 99 })],
    ['merge_requests/1/approvals', json({ approved: true })],
    ['merge_requests/2/approvals', json({ approved: true })],
  ])
  const found = await candidates(engine, ROOT, 7, cfg, 'release')
  expect(found).toMatchObject({ error: null })
  expect(found.mrs.map(mr => mr.iid)).toEqual([1])
})

test('candidates: a failed list gives the error, no MR', async () => {
  const { engine } = world([['target_branch=main&per_page=100&page=1', ran('', 1, 'HTTP 502 Bad Gateway')]])
  expect(await candidates(engine, ROOT, 7, cfg, 'release')).toEqual({ mrs: [], error: 'GitLab : HTTP 502 Bad Gateway' })
  const expired = world([['target_branch=main&per_page=100&page=1', ran('', 1, 'HTTP 401 Unauthorized')]])
  const host = readConfig({ gitlabHost: 'gitlab.example.com' })
  expect((await candidates(expired.engine, ROOT, 7, host, 'release')).error).toBe(
    "glab n'est pas connecté à gitlab.example.com : glab auth login --hostname gitlab.example.com",
  )
})

test('candidates: an MR that cannot be read again is counted, the others kept', async () => {
  const { engine } = world([
    ['target_branch=main&per_page=100&page=1', json([raw(1, 'checking'), raw(2, 'checking')])],
    ['target_branch=develop&per_page=100&page=1', json([])],
    ['merge_requests/1', json(raw(1, 'mergeable'))],
    ['merge_requests/2', ran('', 1, 'HTTP 500 Internal Server Error')],
    ['merge_requests/1/approvals', json({ approved: true })],
    ['merge_requests/2/approvals', json({ approved: true })],
  ])
  const found = await candidates(engine, ROOT, 7, cfg, 'release')
  expect(found.mrs.map(mr => mr.iid)).toEqual([1])
  expect(found.error).toBe('1 MR non relue : HTTP 500 Internal Server Error')
})

test('candidates reads 6 MRs at a time at most', async () => {
  const many = Array.from({ length: 20 }, (_, at) => raw(at + 1, 'checking'))
  let running = 0
  let most = 0
  const run = async (argv: readonly string[]) => {
    running += 1
    most = Math.max(most, running)
    await Promise.resolve()
    await Promise.resolve()
    running -= 1
    const line = argv.join(' ')
    if (line.includes('target_branch=main')) return json(many)
    if (line.includes('target_branch=develop')) return json([])
    return line.endsWith('/approvals') ? json({ approved: true }) : json(raw(Number(line.split('/').pop()), 'mergeable'))
  }
  const engine = { process: { run } } as unknown as EngineInterface
  const found = await candidates(engine, ROOT, 7, cfg, 'release')
  expect(found.mrs.length).toBe(20)
  expect(most).toBeGreaterThan(1)
  expect(most <= 12).toBe(true)
})

test('createMr passes the description on stdin, never in argv', async () => {
  const { engine, calls } = world([
    ['api user', json({ id: 5 })],
    ['application/json', json({ iid: 42, web_url: 'https://gitlab.example.com/m/42' })],
  ])
  const description = '## Changelog\n- [#PROJ-1] Connexion'
  const mr = { source: 'hotfix/3.12.1', target: 'main', title: 'Hotfix 3.12.1', description, draft: true }
  expect(await createMr(engine, ROOT, 7, mr)).toEqual({ iid: 42, webUrl: 'https://gitlab.example.com/m/42' })
  const call = calls.find(one => one.line.includes('-X POST'))
  expect(call?.argv.some(arg => arg.includes('Changelog'))).toBe(false)
  expect(call?.argv.slice(0, 5)).toEqual(['glab', 'api', '-X', 'POST', 'projects/7/merge_requests'])
  expect(call?.argv.slice(5, 7)).toEqual(['--input', '-'])
  expect(JSON.parse(call?.stdin ?? '{}')).toEqual({
    source_branch: 'hotfix/3.12.1',
    target_branch: 'main',
    title: 'Draft: Hotfix 3.12.1',
    description,
    assignee_ids: [5],
  })
})

test('createMr without a readable user creates the MR unassigned', async () => {
  const { engine, calls } = world([
    ['api user', ran('', 1, 'HTTP 401')],
    ['application/json', json({ iid: 42, web_url: 'https://gitlab.example.com/m/42' })],
  ])
  const mr = { source: 'hotfix/3.12.1', target: 'main', title: 't', description: '', draft: false }
  expect(await createMr(engine, ROOT, 7, mr)).toEqual({ iid: 42, webUrl: 'https://gitlab.example.com/m/42' })
  expect(JSON.parse(calls.find(one => one.line.includes('-X POST'))?.stdin ?? '{}')).toEqual({ source_branch: 'hotfix/3.12.1', target_branch: 'main', title: 't', description: '' })
})

test('createMr refused gives the error', async () => {
  const { engine } = world([['application/json', ran('', 1, 'HTTP 409: Another open merge request already exists')]])
  const mr = { source: 'a', target: 'main', title: 't', description: '', draft: false }
  expect(await createMr(engine, ROOT, 7, mr)).toEqual({ error: 'HTTP 409: Another open merge request already exists' })
})

test('findMr reads the open MR between two branches', async () => {
  const { engine, calls } = world([
    ['target_branch=main', json([{ iid: 5, web_url: 'https://gitlab.example.com/m/5', description: 'texte' }])],
  ])
  expect(await findMr(engine, ROOT, 7, 'hotfix/3.12.1', 'main')).toEqual({ iid: 5, webUrl: 'https://gitlab.example.com/m/5', description: 'texte' })
  expect(calls[0]?.line).toBe('glab api projects/7/merge_requests?state=opened&source_branch=hotfix%2F3.12.1&target_branch=main')
  expect(await findMr(world([]).engine, ROOT, 7, 'a', 'main')).toBeNull()
})

test('deleteBranch: a 404 means already deleted', async () => {
  const { engine, calls } = world([['branches/feature%2FPROJ-1', ran('', 1, 'glab: 404 Branch Not Found (HTTP 404)')]])
  expect(await deleteBranch(engine, ROOT, 7, 'feature/PROJ-1')).toEqual({ ok: true })
  expect(calls[0]?.line).toBe('glab api -X DELETE projects/7/repository/branches/feature%2FPROJ-1')
})

test('deleteBranch: another failure is an error', async () => {
  const { engine } = world([['branches/x', ran('', 1, 'HTTP 403 Forbidden')]])
  expect(await deleteBranch(engine, ROOT, 7, 'x')).toEqual({ ok: false, error: 'HTTP 403 Forbidden' })
})

test('retarget sends the target on stdin; an empty label calls nothing', async () => {
  const { engine, calls } = world([])
  expect(await retarget(engine, ROOT, 7, 12, 'hotfix/3.12.1')).toEqual({ ok: true })
  expect(calls[0]?.argv.slice(0, 5)).toEqual(['glab', 'api', '-X', 'PUT', 'projects/7/merge_requests/12'])
  expect(JSON.parse(calls[0]?.stdin ?? '{}')).toEqual({ target_branch: 'hotfix/3.12.1' })
  expect(await addLabel(engine, ROOT, 7, 12, '')).toEqual({ ok: true })
  expect(calls.length).toBe(1)
  expect(await addLabel(engine, ROOT, 7, 12, 'preprod')).toEqual({ ok: true })
  expect(JSON.parse(calls[1]?.stdin ?? '{}')).toEqual({ add_labels: 'preprod' })
})

test('projectId reads the id of glab repo view', async () => {
  const { engine } = world([['repo view -F json', json({ id: 7, path_with_namespace: 'group/app' })]])
  expect(await projectId(engine, ROOT)).toBe(7)
  expect(await projectId(world([['repo view -F json', ran('', 1, 'not a git repository')]]).engine, ROOT)).toBeNull()
})

test('pushRights compares the access level to the protected branch', async () => {
  const { engine } = world([
    ['projects/7', json({ permissions: { project_access: { access_level: 30 }, group_access: null } })],
    ['protected_branches/main', json({ push_access_levels: [{ access_level: 40 }] })],
    ['protected_branches/develop', ran('', 1, '404 Not Found')],
    ['protected_branches?per_page=100&page=1', json([{ name: 'main', push_access_levels: [{ access_level: 40 }] }])],
  ])
  expect(await pushRights(engine, ROOT, 7, 'main')).toBe(false)
  expect(await pushRights(engine, ROOT, 7, 'develop')).toBe(true)
})

test('pushRights reads a wildcard protection', async () => {
  const { engine, calls } = world([
    ['projects/7', json({ permissions: { project_access: { access_level: 30 } } })],
    ['protected_branches/preprod-2', ran('', 1, 'glab: 404 Not Found (HTTP 404)')],
    ['protected_branches?per_page=100&page=1', json([{ name: 'main', push_access_levels: [{ access_level: 30 }] }, { name: 'preprod-*', push_access_levels: [{ access_level: 40 }] }])],
    ['protected_branches/feature%2Fx', ran('', 1, 'HTTP 404')],
  ])
  expect(await pushRights(engine, ROOT, 7, 'preprod-2')).toBe(false)
  expect(calls.some(call => call.line === 'glab api projects/7/protected_branches?per_page=100&page=1')).toBe(true)
  expect(await pushRights(engine, ROOT, 7, 'feature/x')).toBe(true)
})

test('glabSetup', () => {
  expect(glabSetup('executable file not found', 'gitlab.example.com')).toBe(
    'glab introuvable : installez-le (https://gitlab.com/gitlab-org/cli), puis glab auth login --hostname gitlab.example.com',
  )
  expect(glabSetup('HTTP 401 Unauthorized', 'gitlab.example.com')).toBe(
    "glab n'est pas connecté à gitlab.example.com : glab auth login --hostname gitlab.example.com",
  )
  expect(glabSetup('HTTP 500', '')).toBeNull()
})
