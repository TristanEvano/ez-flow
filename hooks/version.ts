export type Version = { major: number; minor: number; patch: number; rc: number | null }

export type Kind = 'hotfix' | 'release' | 'preprod'

const TAG = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc(0|[1-9]\d*))?$/

export function parseTag(tag: string): Version | null {
  const match = TAG.exec(tag)
  if (!match) return null
  const rc = match[4] === undefined ? null : Number(match[4])
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), rc }
}

export function formatTag(version: Version): string {
  const base = `${version.major}.${version.minor}.${version.patch}`
  return version.rc === null ? base : `${base}-rc${version.rc}`
}

function compare(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch
}

// Highest X.Y.Z (rc excluded) among the tags, 0.0.0 when there is none.
function productionBase(mainTags: string[]): Version {
  return mainTags
    .map(parseTag)
    .filter((version): version is Version => version !== null && version.rc === null)
    .reduce((max, version) => (compare(version, max) > 0 ? version : max), { major: 0, minor: 0, patch: 0, rc: null })
}

export function rcFor(version: string, allTags: string[]): string {
  const target = parseTag(version)
  if (!target) return version
  const rcs = allTags
    .map(parseTag)
    .filter((tag): tag is Version => tag !== null && tag.rc !== null && compare(tag, target) === 0)
    .map((tag) => tag.rc as number)
  const next = rcs.length === 0 ? 0 : Math.max(...rcs) + 1
  return formatTag({ ...target, rc: next })
}

export function proposeTag(kind: Kind, mainTags: string[], allTags: string[]): string {
  const base = productionBase(mainTags)
  if (kind === 'hotfix') return formatTag({ ...base, patch: base.patch + 1 })
  const release = formatTag({ major: base.major, minor: base.minor + 1, patch: 0, rc: null })
  return kind === 'release' ? release : rcFor(release, allTags)
}

export function checkTag(kind: Kind, tag: string, allTags: string[]): string | null {
  const version = parseTag(tag)
  const wantsRc = kind === 'preprod'
  if (!version || (version.rc !== null) !== wantsRc) {
    return wantsRc ? 'Tag invalide : X.Y.Z-rcN attendu' : 'Tag invalide : X.Y.Z attendu'
  }
  return allTags.includes(tag) ? 'Ce tag existe déjà' : null
}
