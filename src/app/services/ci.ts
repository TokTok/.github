import { CiState } from '../models/github.models';

/** A check suite of a commit, with GraphQL's enum values in lower case. */
export interface CheckSuite {
  id: string;
  app: string;
  status: string;
  conclusion: string | null;
  runCount: number;
  /** The workflow run, for a GitHub Actions suite. */
  run: { workflowId: number; event: string; createdAt: string } | null;
}

/** A commit status, with its state in lower case. */
export interface StatusContext {
  context: string;
  state: string;
  targetUrl: string | null;
}

/** A job of a check suite, and whether it ran any step, which it can't without a runner. */
export interface CheckRun {
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
  completedAt: string | null;
  ranSteps: boolean;
}

/** The CI state of a commit, and a link to the failure, or '' if nothing failed. */
export interface CiResult {
  state: CiState;
  url: string;
}

export const NO_CI: CiResult = { state: 'UNKNOWN', url: '' };

/** Commit statuses that report a review, not CI. Reviewable's stays pending until a review. */
const REVIEW_STATUS_CONTEXTS = new Set(['code-review/reviewable']);

const isPassingConclusion = (c: string | null): boolean =>
  c === 'success' || c === 'neutral' || c === 'skipped';

const isPassingSuite = (s: CheckSuite): boolean =>
  s.status === 'completed' && isPassingConclusion(s.conclusion);

const isFailedRun = (r: CheckRun): boolean =>
  r.conclusion === 'failure' || r.conclusion === 'timed_out' || r.conclusion === 'startup_failure';

/** The combined state of the commit's CI statuses, or null if it has none. */
function statusesState(contexts: StatusContext[]): 'failure' | 'pending' | 'success' | null {
  const states = contexts.filter((c) => !REVIEW_STATUS_CONTEXTS.has(c.context)).map((c) => c.state);
  if (states.length === 0) return null;
  if (states.some((s) => s === 'failure' || s === 'error')) return 'failure';
  if (states.some((s) => s === 'pending' || s === 'expected')) return 'pending';
  return 'success';
}

/**
 * The suites that count, as in GitHub's own rollup: ones with jobs, and of
 * workflow runs only the newest of each workflow and event, without scheduled
 * runs.
 */
export function countedSuites(suites: CheckSuite[]): CheckSuite[] {
  // Org-wide GitHub Apps create queued suites without jobs on repos that don't use them.
  const withJobs = suites.filter((s) => s.runCount > 0);
  const newestFirst = [...withJobs].sort((a, b) =>
    (b.run?.createdAt ?? '').localeCompare(a.run?.createdAt ?? ''),
  );
  const seen = new Set<string>();
  const counted = new Set<string>();
  for (const s of newestFirst) {
    if (s.run) {
      const key = `${s.run.workflowId}:${s.run.event}`;
      if (s.run.event === 'schedule' || seen.has(key)) continue;
      seen.add(key);
    }
    counted.add(s.id);
  }
  return withJobs.filter((s) => counted.has(s.id));
}

/** The counted suites that finished without passing. */
export function failingSuites(suites: CheckSuite[]): CheckSuite[] {
  return countedSuites(suites).filter((s) => s.status === 'completed' && !isPassingSuite(s));
}

export function computeCiState(
  suites: CheckSuite[],
  contexts: StatusContext[],
  starved: ReadonlySet<string> = new Set(),
): CiState {
  const counted = countedSuites(suites);
  const statuses = statusesState(contexts);
  if (counted.length === 0 && statuses === null) return 'UNKNOWN';
  if (statuses === 'failure') return 'FAILURE';

  let pending = statuses === 'pending';
  let sawStarved = false;
  for (const s of counted) {
    if (s.status !== 'completed') {
      pending = true;
    } else if (starved.has(s.id)) {
      sawStarved = true;
    } else if (!isPassingSuite(s)) {
      return 'FAILURE';
    }
  }
  return pending ? 'PENDING' : sawStarved ? 'STARVED' : 'SUCCESS';
}

/** The link of the first failing CI status, or '' if no status with a link fails. */
export function failingStatusUrl(contexts: StatusContext[]): string {
  const failing = contexts.find(
    (c) =>
      !REVIEW_STATUS_CONTEXTS.has(c.context) &&
      (c.state === 'failure' || c.state === 'error') &&
      c.targetUrl,
  );
  return failing?.targetUrl ?? '';
}

/**
 * The link of the job that failed first, which often cancelled the others, or
 * of a job that didn't pass if none failed.
 */
export function failingRunUrl(runs: CheckRun[]): string {
  const completedAt = (r: CheckRun): number => Date.parse(r.completedAt ?? '') || Infinity;
  const failing =
    runs.filter(isFailedRun).sort((a, b) => completedAt(a) - completedAt(b))[0] ??
    runs.find((r) => r.status === 'completed' && !isPassingConclusion(r.conclusion));
  return failing?.detailsUrl ?? '';
}

/** Whether the jobs that didn't pass were all cancelled before they got a runner. */
export function neverGotRunners(runs: CheckRun[]): boolean {
  const notPassing = runs.filter((r) => !isPassingConclusion(r.conclusion));
  return (
    notPassing.length > 0 && notPassing.every((r) => r.conclusion === 'cancelled' && !r.ranSteps)
  );
}

/** Get the workflow run of cancelled jobs from a job's link, or '' if there is none. */
export function workflowRunUrl(runs: CheckRun[]): string {
  const cancelled = runs.find((r) => r.conclusion === 'cancelled');
  return cancelled?.detailsUrl?.match(/^(.*\/actions\/runs\/\d+)\/job\/\d+$/)?.[1] ?? '';
}

/**
 * Roll up the CI of a commit. `jobs` maps failing suites to their jobs. A
 * failing suite without jobs there stays a failure with no link.
 */
export function rollUpCi(
  suites: CheckSuite[],
  contexts: StatusContext[],
  jobs: ReadonlyMap<string, CheckRun[]>,
): CiResult {
  if (statusesState(contexts) === 'failure') {
    return { state: 'FAILURE', url: failingStatusUrl(contexts) };
  }
  const failing = failingSuites(suites);
  const starved = new Set(
    failing
      .filter((s) => s.app === 'github-actions' && neverGotRunners(jobs.get(s.id) ?? []))
      .map((s) => s.id),
  );
  const state = computeCiState(suites, contexts, starved);
  const shown =
    state === 'FAILURE'
      ? failing.find((s) => !starved.has(s.id))
      : state === 'STARVED'
        ? failing.find((s) => starved.has(s.id))
        : undefined;
  const shownJobs = shown ? (jobs.get(shown.id) ?? []) : [];
  return {
    state,
    url: state === 'FAILURE' ? failingRunUrl(shownJobs) : workflowRunUrl(shownJobs),
  };
}

/** Get the suites that rollUpCi needs jobs for. A failed status makes them unnecessary. */
export function suitesNeedingJobs(suites: CheckSuite[], contexts: StatusContext[]): string[] {
  return statusesState(contexts) === 'failure' ? [] : failingSuites(suites).map((s) => s.id);
}
