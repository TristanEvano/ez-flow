// The mod's state types: the panel's atoms. Self-contained (the loader refuses imports here): Kind, Preprod, Mr and Run
// repeat hooks/version.ts, config.ts, mrs.ts and steps.ts, which tsc holds to these shapes where register.tsx passes them on.

export type Kind = 'hotfix' | 'release' | 'preprod'

export type Preprod = { branch: string; label: string }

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

// Commits of `from` missing from `base` that an MR brings along; count null when they could not be counted.
export type Brought = { iid: number; from: string; base: string; count: number | null }

export type StepState = 'todo' | 'running' | 'done' | 'failed' | 'conflict'

export type StepId =
  | 'check'
  | 'branch'
  | 'preprod-branch'
  | `mr:${number}`
  | 'changelog'
  | 'branch-mr'
  | 'pipeline'
  | 'preprod-mr'
  | 'merge-main'
  | 'tag'
  | 'merge-develop'
  | 'delete-branch'
  | 'jira'

export type Step = { id: StepId; label: string; state: StepState; detail: string | null }

export type Run = {
  kind: Kind
  tag: string
  branch: string
  preprod: Preprod | null
  mrs: Mr[]
  steps: Step[]
  technical: string | null
  business: string | null
  // Why Claude did not write the business changelog (end screen); absent from runs saved before it.
  businessError?: string | null
  mrUrl: string | null
  // When the run's MR was created or found (prod), for the pipeline step's wait; absent from runs saved before it.
  mrAt?: number
  // The MR's last pipeline as last read (pipeline step); absent from runs saved before it.
  pipeline?: { status: string; webUrl: string } | null
  // The MR's head commit the pipeline passed on: merge-main stops if the branch moved since; absent from runs saved before it.
  pipelineSha?: string
  // Commit the tag goes on: the merge pushed to main, or the preprod branch's last push; absent from runs saved before it.
  tagAt?: string
  worktree: string | null
  moved: Array<{ key: string; from: string; to: string | null; error?: string }>
  startedAt: number
}

// The form before Lancer: each field recomputed from the ones above it.
export type Draft = {
  kind: Kind
  preprod: Preprod | null
  tag: string
  tagError: string | null
  candidates: Mr[]
  brought: Brought[]
  chosen: number[]
  filter: string
  // The fetch of the branches and tags, made when the pane opens.
  isFetching: boolean
  fetchError: string | null
  isLoadingMrs: boolean
  mrError: string | null
  // No repository, or glab missing or signed out: nothing can be chosen.
  setup: string | null
}

declare module 'claude-code' {
  interface PluginState {
    'ez-flow': {
      draft: Draft
      current: Run | null
      busy: boolean
      // Abandonner pressed once: the second press confirms.
      isAbandoning: boolean
    }
  }
}

// What ez-flow lends other mods on $ (session-manager's button).
// To open the pane, run /ez-flow: $.command.run({ command: 'ez-flow' }).
export type EzFlow = {
  isPaneShown: () => Promise<boolean>
  closePane: () => Promise<void>
}

declare module 'claude-code' {
  interface EngineInterface {
    ezflow: EzFlow
  }
}
