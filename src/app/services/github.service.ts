import { Injectable, computed, signal } from '@angular/core';
import {
  PrLabel,
  PrMergeState,
  PullRequestItem,
  RateLimitBucket,
  RateLimitInfo,
  RepoItem,
  StackEntrySpec,
} from '../models/github.models';
import {
  CheckRun,
  CheckSuite,
  CiResult,
  NO_CI,
  StatusContext,
  rollUpCi,
  suitesNeedingJobs,
} from './ci';

const BOT_LOGINS = new Set(['weblate', 'restyled-commits', 'toktok-releaser']);

const GITMODULES_URL = 'https://raw.githubusercontent.com/TokTok/toktok-stack/master/.gitmodules';
const ORG_REPOS_URL =
  'https://api.github.com/orgs/TokTok/repos?per_page=100&sort=pushed&direction=desc&page=1';
const OPEN_PRS_URL = `https://api.github.com/search/issues?q=${encodeURIComponent(
  'org:TokTok is:pr is:open',
)}&sort=updated&order=desc&per_page=100&page=1`;
const GRAPHQL_URL = 'https://api.github.com/graphql';

const TOKEN_KEY = 'toktok_gh_token';
const CACHE_PREFIX = 'toktok_stack_cache_v11:';
/** The last merge states and CI, shown until new ones arrive. */
const DETAILS_KEY = 'toktok_details_v1';
const ENRICH_CONCURRENCY = 8;
/** GitHub is slow to work out merge states, and a query for fewer PRs takes less time. */
const PR_BATCH = 5;
const REPO_BATCH = 10;
const FLUSH_INTERVAL_MS = 180;

/** The commit fields for working out CI. */
const COMMIT_FRAGMENT = `
fragment Ci on Commit {
  committedDate
  checkSuites(last: 50) {
    nodes {
      id
      app { slug }
      status
      conclusion
      checkRuns(first: 1) { totalCount }
      workflowRun { event createdAt workflow { databaseId } }
    }
  }
  status { contexts { context state targetUrl } }
}`;

const PRS_QUERY = `
query ($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequest {
      id
      mergeStateStatus
      isDraft
      commits(last: 1) { nodes { commit { ...Ci } } }
    }
  }
}
${COMMIT_FRAGMENT}`;

const REPOS_QUERY = `
query ($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Repository {
      id
      defaultBranchRef { target { ...Ci } }
    }
  }
}
${COMMIT_FRAGMENT}`;

const JOBS_QUERY = `
query ($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on CheckSuite {
      id
      checkRuns(first: 100, filterBy: { checkType: LATEST }) {
        nodes { status conclusion detailsUrl completedAt steps(first: 1) { totalCount } }
      }
    }
  }
}`;

interface FetchMetric {
  label: string;
  durationMs: number;
  source: '200' | '304' | 'cache';
}

interface CachedEntry<T> {
  etag: string | null;
  savedAt: number;
  payload: T;
}

interface RawGitHubRepo {
  node_id: string;
  name: string;
  full_name: string;
  html_url: string;
  description: string | null;
  language: string | null;
  default_branch: string;
  pushed_at: string;
  open_issues_count: number;
}

interface RawSearchIssueItem {
  id: number;
  node_id: string;
  number: number;
  title: string;
  html_url: string;
  repository_url: string;
  draft?: boolean;
  updated_at: string;
  user: { login: string; avatar_url?: string; type?: string } | null;
  labels?: Array<{ name?: string; color?: string }>;
}

interface RawSearchResponse {
  items: RawSearchIssueItem[];
}

interface GqlCommit {
  committedDate?: string;
  checkSuites?: {
    nodes?: Array<{
      id: string;
      app?: { slug?: string } | null;
      status?: string;
      conclusion?: string | null;
      checkRuns?: { totalCount?: number };
      workflowRun?: {
        event?: string;
        createdAt?: string;
        workflow?: { databaseId?: number };
      } | null;
    } | null>;
  };
  status?: {
    contexts?: Array<{ context: string; state: string; targetUrl?: string | null }>;
  } | null;
}

interface GqlPullRequest {
  id: string;
  mergeStateStatus?: string;
  isDraft?: boolean;
  commits?: { nodes?: Array<{ commit?: GqlCommit } | null> };
}

interface GqlRepository {
  id: string;
  defaultBranchRef?: { target?: GqlCommit | null } | null;
}

interface GqlCheckSuiteJobs {
  id: string;
  checkRuns?: {
    nodes?: Array<{
      status?: string;
      conclusion?: string | null;
      detailsUrl?: string | null;
      completedAt?: string | null;
      steps?: { totalCount?: number };
    } | null>;
  };
}

/** The suites and statuses of a commit, before the jobs of failing suites are known. */
interface CommitCi {
  suites: CheckSuite[];
  contexts: StatusContext[];
}

interface PrDetails {
  mergeState: PrMergeState;
  pushedAt: string;
  ci: CiResult;
}

interface StoredDetails {
  repos: Record<string, CiResult>;
  prs: Record<string, PrDetails>;
}

/** The error of a failed request. Its message names the thing that failed to load. */
export class RequestError extends Error {
  constructor(
    what: string,
    readonly status: number | null,
    detail: string,
  ) {
    super(`Couldn't load ${what}: ${detail}.`);
  }
}

/** The message shown above the list, and whether setting a token would help. */
export interface PageError {
  message: string;
  needsToken: boolean;
}

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const settle = <T>(p: Promise<T>) =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (err: unknown) => ({
      ok: false as const,
      err,
    }),
  );

const chunks = <T>(items: T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );

const lower = (s: string | null | undefined): string | null => (s ? s.toLowerCase() : null);

/** Read the CI of a commit from GraphQL. */
export function commitCi(commit: GqlCommit | null | undefined): CommitCi {
  return {
    suites: (commit?.checkSuites?.nodes ?? []).flatMap((s) =>
      s
        ? [
            {
              id: s.id,
              app: s.app?.slug ?? '',
              status: lower(s.status) ?? '',
              conclusion: lower(s.conclusion),
              runCount: s.checkRuns?.totalCount ?? 0,
              run:
                s.workflowRun?.event && s.workflowRun.workflow?.databaseId
                  ? {
                      workflowId: s.workflowRun.workflow.databaseId,
                      event: s.workflowRun.event.toLowerCase(),
                      createdAt: s.workflowRun.createdAt ?? '',
                    }
                  : null,
            },
          ]
        : [],
    ),
    contexts: (commit?.status?.contexts ?? []).map((c) => ({
      context: c.context,
      state: c.state.toLowerCase(),
      targetUrl: c.targetUrl ?? null,
    })),
  };
}

/** Read GraphQL's jobs of a check suite. */
export function suiteJobs(suite: GqlCheckSuiteJobs): CheckRun[] {
  return (suite.checkRuns?.nodes ?? []).flatMap((r) =>
    r
      ? [
          {
            status: lower(r.status) ?? '',
            conclusion: lower(r.conclusion),
            detailsUrl: r.detailsUrl ?? null,
            completedAt: r.completedAt ?? null,
            ranSteps: (r.steps?.totalCount ?? 0) > 0,
          },
        ]
      : [],
  );
}

export function parseGitmodulesSpecs(
  gitmodulesText: string,
  rootOwner = 'TokTok',
  rootRepo = 'toktok-stack',
): StackEntrySpec[] {
  const specs: StackEntrySpec[] = [
    { path: rootRepo, owner: rootOwner, repo: rootRepo, isWiki: false },
  ];

  let currentPath: string | null = null;
  for (const rawLine of gitmodulesText.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('[submodule ')) {
      currentPath = null;
    } else if (line.startsWith('path =')) {
      currentPath = line.slice('path ='.length).trim();
    } else if (line.startsWith('url =') && currentPath) {
      const rawUrl = line
        .slice('url ='.length)
        .trim()
        .replace(/\.git$/, '');
      const match = rawUrl.match(/github\.com[:/]([^/]+)\/([^/]+)$/);
      if (match) {
        const [, owner, rawRepo] = match;
        const isWiki = rawRepo.toLowerCase().endsWith('.wiki');
        const repo = isWiki ? rawRepo.slice(0, -'.wiki'.length) : rawRepo;
        specs.push({ path: currentPath, owner, repo, isWiki });
      }
      currentPath = null;
    }
  }
  return specs.sort((a, b) => a.path.localeCompare(b.path));
}

@Injectable({ providedIn: 'root' })
export class GithubService {
  readonly loading = signal(false);
  readonly initialized = signal(false);
  readonly error = signal<PageError | null>(null);
  readonly lastSyncedAt = signal<Date | null>(null);

  readonly repos = signal<RepoItem[]>([]);
  readonly pullRequests = signal<PullRequestItem[]>([]);
  readonly rateLimits = signal<Partial<Record<RateLimitBucket, RateLimitInfo>> | null>(null);
  readonly token = signal(this.readStorage(TOKEN_KEY) ?? '');
  readonly hasToken = computed(() => this.token().trim().length > 0);

  private refreshSeq = 0;
  /** The wait before the first retry of a failed request. Later retries wait longer. */
  private retryDelayMs = 1000;
  private details: StoredDetails = this.loadDetails();

  constructor() {
    this.dropOldCaches();
    this.hydrateFromCache();
  }

  setToken(nextToken: string): void {
    const cleaned = nextToken.trim();
    this.token.set(cleaned);
    if (cleaned) {
      this.writeStorage(TOKEN_KEY, cleaned);
    } else {
      this.removeStorage(TOKEN_KEY);
    }
    void this.refresh(true);
  }

  async refresh(forceRefresh = false): Promise<void> {
    const seq = ++this.refreshSeq;
    const tStart = nowMs();
    this.loading.set(true);
    this.error.set(null);

    try {
      const gmPromise = settle(this.fetchGitmodules());
      const orgPromise = settle(this.fetchOrgRepos());
      const prsPromise = settle(this.fetchOpenPullRequests(forceRefresh));

      const [gmRes, orgRes] = await Promise.all([gmPromise, orgPromise]);
      if (seq !== this.refreshSeq) return;

      if (!gmRes.ok) {
        this.error.set(this.pageError(gmRes.err));
        return;
      }

      const specs = parseGitmodulesSpecs(gmRes.value.data);
      const allowedSlugs = this.allowedSlugs(specs);
      const baseRepos = this.buildRepos(specs, orgRes.ok ? orgRes.value.data : [], allowedSlugs);
      const currentRepos = this.hasToken() ? this.withStoredRepoDetails(baseRepos) : baseRepos;

      this.repos.set(currentRepos);
      this.initialized.set(true);
      this.log(
        `repos ready in ${Math.round(nowMs() - tStart)}ms (.gitmodules ${this.fmtMetric(
          gmRes.value.metric,
        )}, org-repos ${orgRes.ok ? this.fmtMetric(orgRes.value.metric) : 'err'})`,
      );

      const prsRes = await prsPromise;
      if (seq !== this.refreshSeq) return;

      let currentPrs = this.pullRequests();
      if (prsRes.ok) {
        const mapped = this.mapAllowedPrs(prsRes.value.data, allowedSlugs);
        currentPrs = this.hasToken() ? this.withStoredPrDetails(mapped) : mapped;
        this.log(
          `open PRs ready in ${Math.round(nowMs() - tStart)}ms (search-prs ${this.fmtMetric(
            prsRes.value.metric,
          )}, ${currentPrs.length} PRs)`,
        );
      } else if (!this.hasToken()) {
        currentPrs = currentPrs.map((pr) => ({
          ...pr,
          pushedAt: '',
          mergeState: pr.draft ? 'DRAFT' : 'UNKNOWN',
          ciState: 'UNKNOWN',
          ciUrl: '',
        }));
      }

      const failed = !orgRes.ok ? orgRes.err : !prsRes.ok ? prsRes.err : null;
      if (failed && !this.error()) this.error.set(this.pageError(failed));

      this.pullRequests.set(currentPrs);
      this.lastSyncedAt.set(new Date());

      if (this.hasToken()) {
        await this.fetchDetails(currentRepos, currentPrs, seq);
      }
      if (seq === this.refreshSeq) {
        this.log(`refresh #${seq} finished in ${Math.round(nowMs() - tStart)}ms`);
      }
    } catch (err) {
      if (seq === this.refreshSeq) {
        this.error.set(this.pageError(err));
      }
    } finally {
      if (seq === this.refreshSeq) {
        this.initialized.set(true);
        this.loading.set(false);
      }
    }
  }

  updateRateLimit(bucket: RateLimitBucket, info: RateLimitInfo): void {
    const prev = this.rateLimits() ?? {};
    const cur = prev[bucket];
    if (cur && cur.limit === info.limit) {
      const resetDiff = info.resetEpochSec - cur.resetEpochSec;
      // Ignore an older window, or a late response in this window, which shows more
      // requests remaining.
      if (resetDiff <= -30 || (resetDiff < 30 && info.remaining >= cur.remaining)) {
        return;
      }
    }
    this.rateLimits.set({ ...prev, [bucket]: info });
  }

  private hydrateFromCache(): void {
    const t0 = nowMs();
    const cachedGm = this.readCache<string>(GITMODULES_URL);
    if (!cachedGm?.payload) return;

    const cachedOrg = this.readCache<RawGitHubRepo[]>(ORG_REPOS_URL);
    const cachedPrs = this.readCache<RawSearchResponse>(OPEN_PRS_URL);
    if (!cachedOrg && !cachedPrs) return;

    const specs = parseGitmodulesSpecs(cachedGm.payload);
    const allowed = this.allowedSlugs(specs);
    const baseRepos = this.buildRepos(specs, cachedOrg?.payload ?? [], allowed);
    const basePrs = this.mapAllowedPrs(cachedPrs?.payload?.items ?? [], allowed);

    const nextRepos = this.hasToken() ? this.withStoredRepoDetails(baseRepos) : baseRepos;
    const nextPrs = this.hasToken() ? this.withStoredPrDetails(basePrs) : basePrs;

    this.repos.set(nextRepos);
    if (cachedPrs?.payload?.items) {
      this.pullRequests.set(nextPrs);
      this.initialized.set(true);
      this.lastSyncedAt.set(new Date(cachedPrs.savedAt));
    }
    this.log(
      `cache hydrated in ${(nowMs() - t0).toFixed(1)}ms (${nextRepos.length} repos, ${nextPrs.length} PRs)`,
    );
  }

  private withStoredRepoDetails(repos: RepoItem[]): RepoItem[] {
    return repos.map((r) => {
      const ci = this.details.repos[r.fullName];
      return ci ? { ...r, ciState: ci.state, ciUrl: ci.url } : r;
    });
  }

  private withStoredPrDetails(prs: PullRequestItem[]): PullRequestItem[] {
    return prs.map((pr) => {
      const d = this.details.prs[pr.id];
      return d ? this.withPrDetails(pr, d) : pr;
    });
  }

  private withPrDetails(pr: PullRequestItem, d: PrDetails): PullRequestItem {
    return {
      ...pr,
      mergeState: d.mergeState,
      pushedAt: d.pushedAt || pr.pushedAt,
      ciState: d.ci.state,
      ciUrl: d.ci.url,
    };
  }

  /**
   * Fetch the merge states and CI of the PRs and the CI of the repos with
   * GraphQL, which only works with a token.
   */
  private async fetchDetails(
    repos: RepoItem[],
    prs: PullRequestItem[],
    seq: number,
  ): Promise<void> {
    const t0 = nowMs();
    const repoCi = new Map<string, CiResult>();
    const prDetails = new Map<number, PrDetails>();
    let queries = 0;
    let dirty = false;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const failures: string[] = [];
    let authFailed = false;
    const slowest = { ms: 0, ids: 0 };

    const flush = (): void => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (seq !== this.refreshSeq || !dirty) return;
      dirty = false;
      this.repos.set(
        repos.map((r) => {
          const ci = repoCi.get(r.fullName);
          return ci ? { ...r, ciState: ci.state, ciUrl: ci.url } : r;
        }),
      );
      this.pullRequests.set(
        prs.map((pr) => {
          const d = prDetails.get(pr.id);
          return d ? this.withPrDetails(pr, d) : pr;
        }),
      );
    };

    // Names of the PRs and repos, for saying which ones failed to load.
    const names = new Map<string, string>([
      ...prs.map((pr): [string, string] => [pr.nodeId, `${pr.repoFullName}#${pr.number}`]),
      ...repos.map((r): [string, string] => [r.nodeId, r.fullName]),
    ]);
    const detailsOf = (ids: string[]) => `details of ${ids.map((id) => names.get(id)).join(', ')}`;

    const isAuthFailure = (err: unknown) => err instanceof RequestError && err.status === 401;

    // GitHub sometimes runs out of time on a query, and then the browser only
    // sees a failed fetch. Smaller queries take less time, so a failed one is
    // asked again in halves, and a single node a few times.
    const query = async <T>(
      q: string,
      ids: string[],
      what: (ids: string[]) => string,
    ): Promise<T[]> => {
      queries++;
      const t = nowMs();
      try {
        const data = await this.graphql<{ nodes: Array<T | null> }>(
          what(ids),
          q,
          { ids },
          ids.length === 1 ? 3 : 1,
        );
        if (nowMs() - t > slowest.ms) Object.assign(slowest, { ms: nowMs() - t, ids: ids.length });
        return data.nodes.flatMap((n) => (n ? [n] : []));
      } catch (err) {
        if (isAuthFailure(err) || ids.length === 1) throw err;
        const half = Math.ceil(ids.length / 2);
        const [a, b] = await Promise.all([
          query<T>(q, ids.slice(0, half), what),
          query<T>(q, ids.slice(half), what),
        ]);
        return [...a, ...b];
      }
    };

    /**
     * Roll up the CI of the commits, with a second query for the jobs of
     * failing suites. Without the jobs, a failure has no link.
     */
    const rollUp = async (commits: CommitCi[], of: string): Promise<CiResult[]> => {
      const needed = commits.flatMap((c) => suitesNeedingJobs(c.suites, c.contexts));
      const jobs = new Map<string, CheckRun[]>();
      if (needed.length > 0) {
        try {
          for (const s of await query<GqlCheckSuiteJobs>(
            JOBS_QUERY,
            needed,
            () => `the failed CI jobs of ${of}`,
          )) {
            jobs.set(s.id, suiteJobs(s));
          }
        } catch (err) {
          if (isAuthFailure(err)) throw err;
          failures.push(this.pageError(err).message);
        }
      }
      return commits.map((c) => rollUpCi(c.suites, c.contexts, jobs));
    };

    const tasks: Array<() => Promise<void>> = [];

    const prsById = new Map(prs.map((pr) => [pr.nodeId, pr]));
    const prOrder = prs.filter((pr) => pr.nodeId).sort((a, b) => Number(a.isBot) - Number(b.isBot));
    for (const batch of chunks(prOrder, PR_BATCH)) {
      tasks.push(async () => {
        const ids = batch.map((pr) => pr.nodeId);
        const nodes = await query<GqlPullRequest>(PRS_QUERY, ids, detailsOf);
        const commits = nodes.map((n) => n.commits?.nodes?.[0]?.commit);
        const cis = await rollUp(
          commits.map(commitCi),
          nodes.map((n) => names.get(n.id)).join(', '),
        );
        nodes.forEach((n, i) => {
          const pr = prsById.get(n.id);
          if (!pr) return;
          prDetails.set(pr.id, {
            mergeState: n.isDraft ? 'DRAFT' : this.normalizeMergeState(n.mergeStateStatus),
            pushedAt: commits[i]?.committedDate ?? '',
            ci: cis[i],
          });
        });
      });
    }

    const reposById = new Map(repos.map((r) => [r.nodeId, r]));
    for (const batch of chunks(
      repos.filter((r) => !r.isWiki && r.nodeId),
      REPO_BATCH,
    )) {
      tasks.push(async () => {
        const ids = batch.map((r) => r.nodeId);
        const nodes = await query<GqlRepository>(REPOS_QUERY, ids, detailsOf);
        const cis = await rollUp(
          nodes.map((n) => commitCi(n.defaultBranchRef?.target)),
          nodes.map((n) => names.get(n.id)).join(', '),
        );
        nodes.forEach((n, i) => {
          const repo = reposById.get(n.id);
          if (repo) repoCi.set(repo.fullName, cis[i]);
        });
      });
    }

    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(ENRICH_CONCURRENCY, tasks.length) }, async () => {
        while (cursor < tasks.length && seq === this.refreshSeq && !authFailed) {
          try {
            await tasks[cursor++]();
            dirty = true;
            if (flushTimer === null) flushTimer = setTimeout(flush, FLUSH_INTERVAL_MS);
          } catch (err) {
            // Without a good token, nothing else would work either.
            authFailed = isAuthFailure(err);
            failures.push(this.pageError(err).message);
          }
        }
      }),
    );
    flush();

    if (seq !== this.refreshSeq) return;
    this.saveDetails(repoCi, prDetails);
    if (failures.length > 0 && !this.error()) {
      this.error.set({
        message:
          failures.length === 1
            ? failures[0]
            : `${failures[0]} And ${failures.length - 1} more failed to load.`,
        needsToken: authFailed,
      });
    }
    this.log(
      `details in ${Math.round(nowMs() - t0)}ms (${queries} GraphQL queries: ${
        repoCi.size
      } repos, ${prDetails.size} PRs; slowest ${Math.round(slowest.ms)}ms for ${slowest.ids})`,
    );
  }

  private async graphql<T>(
    what: string,
    query: string,
    variables: Record<string, unknown>,
    tries: number,
  ): Promise<T> {
    const resp = await this.request(
      what,
      GRAPHQL_URL,
      {
        method: 'POST',
        cache: 'no-store',
        headers: { ...this.authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      },
      tries,
    );
    this.captureRateLimit(resp.headers, 'graphql');
    const body = (await resp.json().catch(() => ({}))) as {
      data?: T;
      errors?: Array<{ message?: string }>;
      message?: string;
    };
    if (!resp.ok || !body.data) {
      const detail = body.errors?.[0]?.message ?? body.message ?? resp.statusText;
      throw new RequestError(what, resp.status, `GitHub answered ${resp.status}: ${detail}`);
    }
    return body.data;
  }

  /**
   * Fetch from GitHub, trying again a little later if no answer comes or
   * GitHub says it's busy or took too long.
   */
  private async request(
    what: string,
    url: string,
    init: RequestInit,
    tries = 3,
  ): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      const resp = await fetch(url, init).catch(() => null);
      const again = !resp || resp.status === 502 || resp.status === 503 || resp.status === 504;
      if (!again || attempt >= tries) {
        if (resp) return resp;
        throw new RequestError(
          what,
          null,
          `no answer from GitHub after ${tries} ${tries === 1 ? 'try' : 'tries'}`,
        );
      }
      await new Promise((r) => setTimeout(r, this.retryDelayMs * attempt));
    }
  }

  private pageError(err: unknown): PageError {
    if (!(err instanceof RequestError)) {
      return { message: err instanceof Error ? err.message : String(err), needsToken: false };
    }
    const rateLimited = err.status === 403 || err.status === 429;
    return {
      message: err.message,
      needsToken: err.status === 401 || (rateLimited && !this.hasToken()),
    };
  }

  private loadDetails(): StoredDetails {
    try {
      const raw = this.readStorage(DETAILS_KEY);
      const parsed = raw ? (JSON.parse(raw) as Partial<StoredDetails>) : {};
      return { repos: parsed.repos ?? {}, prs: parsed.prs ?? {} };
    } catch {
      return { repos: {}, prs: {} };
    }
  }

  /** Keep the details of what this refresh got, for the next page load. */
  private saveDetails(repoCi: Map<string, CiResult>, prDetails: Map<number, PrDetails>): void {
    this.details = {
      repos: Object.fromEntries(repoCi),
      prs: Object.fromEntries(prDetails),
    };
    this.writeStorage(DETAILS_KEY, JSON.stringify(this.details));
  }

  /** Remove the caches of older versions of this page, which no longer get read. */
  private dropOldCaches(): void {
    try {
      for (let i = localStorage.length - 1; i >= 0; i--) {
        const k = localStorage.key(i);
        if (
          k === 'toktok_commit_dates_v1' ||
          (k?.startsWith('toktok_stack_cache_') && !k.startsWith(CACHE_PREFIX))
        ) {
          localStorage.removeItem(k);
        }
      }
    } catch {}
  }

  private mapAllowedPrs(rawItems: RawSearchIssueItem[], allowed: Set<string>): PullRequestItem[] {
    return rawItems
      .map((pr) => this.mapPullRequest(pr))
      .filter((pr) => allowed.has(pr.repoFullName.toLowerCase()));
  }

  private authHeaders(etag?: string | null): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/vnd.github+json' };
    const activeToken = this.token().trim();
    if (activeToken) headers['Authorization'] = `Bearer ${activeToken}`;
    if (etag) headers['If-None-Match'] = etag;
    return headers;
  }

  private allowedSlugs(specs: StackEntrySpec[]): Set<string> {
    return new Set(specs.filter((s) => !s.isWiki).map((s) => `${s.owner}/${s.repo}`.toLowerCase()));
  }

  private buildRepos(
    specs: StackEntrySpec[],
    rawRepos: RawGitHubRepo[],
    allowedSlugs: Set<string>,
  ): RepoItem[] {
    const metaBySlug = new Map<string, RawGitHubRepo>();
    for (const r of rawRepos) {
      const slug = r.full_name.toLowerCase();
      if (allowedSlugs.has(slug)) metaBySlug.set(slug, r);
    }

    return specs.map((spec) => {
      const fullName = `${spec.owner}/${spec.repo}`;
      const meta = spec.isWiki ? undefined : metaBySlug.get(fullName.toLowerCase());
      return {
        path: spec.path,
        isWiki: spec.isWiki,
        nodeId: meta?.node_id ?? '',
        name: spec.isWiki ? `${spec.repo}.wiki` : (meta?.name ?? spec.repo),
        fullName: meta?.full_name ?? fullName,
        owner: spec.owner,
        htmlUrl: spec.isWiki
          ? `https://github.com/${spec.owner}/${spec.repo}/wiki`
          : (meta?.html_url ?? `https://github.com/${fullName}`),
        description: meta?.description ?? '',
        language: meta?.language ?? null,
        defaultBranch: meta?.default_branch ?? 'master',
        pushedAt: meta?.pushed_at ?? '',
        rawOpenIssuesCount: meta?.open_issues_count ?? 0,
        ciState: NO_CI.state,
        ciUrl: NO_CI.url,
      };
    });
  }

  private async fetchGitmodules(): Promise<{ data: string; metric: FetchMetric }> {
    const t0 = nowMs();
    const cached = this.readCache<string>(GITMODULES_URL);
    try {
      const resp = await this.request('the submodule list', GITMODULES_URL, {});
      if (resp.ok) {
        const text = await resp.text();
        if (text.includes('[submodule')) {
          this.writeCache(GITMODULES_URL, null, text);
          return {
            data: text,
            metric: { label: '.gitmodules', durationMs: nowMs() - t0, source: '200' },
          };
        }
      }
    } catch (err) {
      if (!cached?.payload) throw err;
    }
    if (cached?.payload) {
      return {
        data: cached.payload,
        metric: { label: '.gitmodules', durationMs: nowMs() - t0, source: 'cache' },
      };
    }
    throw new RequestError(
      'the submodule list',
      null,
      'GitHub had no .gitmodules for toktok-stack',
    );
  }

  private fetchOrgRepos(): Promise<{ data: RawGitHubRepo[]; metric: FetchMetric }> {
    return this.cachedGet<RawGitHubRepo[]>(
      ORG_REPOS_URL,
      'the repo list',
      'org-repos',
      'core',
      (raw) =>
        raw.map((r) => ({
          node_id: r.node_id,
          name: r.name,
          full_name: r.full_name,
          html_url: r.html_url,
          description: r.description,
          language: r.language,
          default_branch: r.default_branch,
          pushed_at: r.pushed_at,
          open_issues_count: r.open_issues_count,
        })),
    );
  }

  private async fetchOpenPullRequests(
    skipTtl: boolean,
  ): Promise<{ data: RawSearchIssueItem[]; metric: FetchMetric }> {
    const t0 = nowMs();
    // /search/issues never returns an ETag header and allows only 10 unauthenticated req/min.
    if (!skipTtl) {
      const cached = this.readCache<RawSearchResponse>(OPEN_PRS_URL);
      if (cached && Date.now() - cached.savedAt < 30_000) {
        return {
          data: cached.payload.items ?? [],
          metric: { label: 'search-prs', durationMs: nowMs() - t0, source: 'cache' },
        };
      }
    }
    const res = await this.cachedGet<RawSearchResponse>(
      OPEN_PRS_URL,
      'the open PRs',
      'search-prs',
      'search',
      (raw) => ({
        items: (raw.items ?? []).map((it) => ({
          id: it.id,
          node_id: it.node_id,
          number: it.number,
          title: it.title,
          html_url: it.html_url,
          repository_url: it.repository_url,
          draft: it.draft,
          updated_at: it.updated_at,
          user: it.user
            ? {
                login: it.user.login,
                avatar_url: it.user.avatar_url,
                type: it.user.type,
              }
            : null,
          labels: (it.labels ?? []).map((l) => ({ name: l.name, color: l.color })),
        })),
      }),
    );
    return { data: res.data.items ?? [], metric: res.metric };
  }

  private normalizeMergeState(raw?: string | null): PrMergeState {
    switch (raw?.toUpperCase()) {
      case 'CLEAN':
      case 'HAS_HOOKS':
        return 'CLEAN';
      case 'BLOCKED':
        return 'BLOCKED';
      case 'BEHIND':
        return 'BEHIND';
      case 'DIRTY':
        return 'DIRTY';
      case 'UNSTABLE':
        return 'UNSTABLE';
      case 'DRAFT':
        return 'DRAFT';
      default:
        return 'UNKNOWN';
    }
  }

  private mapPullRequest(item: RawSearchIssueItem): PullRequestItem {
    const parts = item.repository_url.split('/');
    const repoName = parts.pop() ?? '';
    const owner = parts.pop() ?? 'TokTok';
    const author = item.user?.login ?? 'ghost';
    const lower = author.toLowerCase();
    const isBot = item.user?.type === 'Bot' || lower.endsWith('[bot]') || BOT_LOGINS.has(lower);
    const labels: PrLabel[] = (item.labels ?? [])
      .filter((l): l is { name: string; color?: string } => Boolean(l.name))
      .map((l) => ({ name: l.name, color: l.color ?? '64748b' }));
    const rawAvatar = item.user?.avatar_url ?? '';
    const authorAvatarUrl = rawAvatar
      ? `${rawAvatar}${rawAvatar.includes('?') ? '&' : '?'}s=40`
      : '';

    return {
      id: item.id,
      nodeId: item.node_id,
      number: item.number,
      title: item.title,
      htmlUrl: item.html_url,
      repoFullName: `${owner}/${repoName}`,
      author,
      authorAvatarUrl,
      isBot,
      draft: Boolean(item.draft),
      pushedAt: '',
      updatedAt: item.updated_at,
      labels,
      mergeState: item.draft ? 'DRAFT' : 'UNKNOWN',
      ciState: NO_CI.state,
      ciUrl: NO_CI.url,
    };
  }

  private async cachedGet<T>(
    url: string,
    what: string,
    label: string,
    bucket: RateLimitBucket,
    slim?: (data: T) => T,
  ): Promise<{ data: T; metric: FetchMetric }> {
    const t0 = nowMs();
    const cached = this.readCache<T>(url);
    const resp = await this.request(what, url, {
      method: 'GET',
      cache: 'no-store',
      headers: this.authHeaders(cached?.etag),
    });
    this.captureRateLimit(resp.headers, bucket);

    if (resp.status === 304 && cached) {
      return {
        data: cached.payload,
        metric: { label, durationMs: nowMs() - t0, source: '304' },
      };
    }

    if (!resp.ok) {
      if ((resp.status === 403 || resp.status === 429) && cached) {
        this.error.set({
          message: `GitHub's ${bucket} rate limit is used up, so this shows ${what} from before.`,
          needsToken: !this.hasToken(),
        });
        return {
          data: cached.payload,
          metric: { label, durationMs: nowMs() - t0, source: 'cache' },
        };
      }
      let detail = resp.statusText;
      try {
        const body = (await resp.json()) as { message?: string };
        if (body.message) detail = body.message;
      } catch {}
      throw new RequestError(what, resp.status, `GitHub answered ${resp.status}: ${detail}`);
    }

    const raw = (await resp.json()) as T;
    const data = slim ? slim(raw) : raw;
    this.writeCache(url, resp.headers.get('ETag'), data);
    return {
      data,
      metric: { label, durationMs: nowMs() - t0, source: '200' },
    };
  }

  private captureRateLimit(headers: Headers, bucket: RateLimitBucket): void {
    const remaining = headers.get('X-RateLimit-Remaining');
    const limit = headers.get('X-RateLimit-Limit');
    const reset = headers.get('X-RateLimit-Reset');
    if (remaining !== null && limit !== null) {
      this.updateRateLimit(bucket, {
        remaining: Number(remaining),
        limit: Number(limit),
        resetEpochSec: reset ? Number(reset) : 0,
      });
    }
  }

  private fmtMetric(m: FetchMetric): string {
    return `${Math.round(m.durationMs)}ms [${m.source}]`;
  }

  private log(message: string): void {
    if (typeof console !== 'undefined') {
      console.info(`[toktok-status] ${message}`);
    }
  }

  private readCache<T>(url: string): CachedEntry<T> | null {
    const raw = this.readStorage(CACHE_PREFIX + url);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as CachedEntry<T>;
    } catch {
      return null;
    }
  }

  private writeCache<T>(url: string, etag: string | null, payload: T): void {
    const serialized = JSON.stringify({
      etag,
      savedAt: Date.now(),
      payload,
    } satisfies CachedEntry<T>);

    if (!this.writeStorage(CACHE_PREFIX + url, serialized)) {
      try {
        for (let i = localStorage.length - 1; i >= 0; i--) {
          const k = localStorage.key(i);
          if (k?.includes('_cache_')) localStorage.removeItem(k);
        }
      } catch {}
      this.writeStorage(CACHE_PREFIX + url, serialized);
    }
  }

  private readStorage(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  private writeStorage(key: string, value: string): boolean {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch {
      return false;
    }
  }

  private removeStorage(key: string): void {
    try {
      localStorage.removeItem(key);
    } catch {}
  }
}
