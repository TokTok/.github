import { Injectable, computed, signal } from '@angular/core';
import {
  CiState,
  PrLabel,
  PrMergeState,
  PullRequestItem,
  RateLimitBucket,
  RateLimitInfo,
  RepoItem,
  StackEntrySpec,
} from '../models/github.models';

const BOT_LOGINS = new Set(['weblate', 'restyled-commits', 'toktok-releaser']);

const GITMODULES_URL = 'https://raw.githubusercontent.com/TokTok/toktok-stack/master/.gitmodules';
const ORG_REPOS_URL =
  'https://api.github.com/orgs/TokTok/repos?per_page=100&sort=pushed&direction=desc&page=1';
const OPEN_PRS_URL = `https://api.github.com/search/issues?q=${encodeURIComponent(
  'org:TokTok is:pr is:open',
)}&sort=updated&order=desc&per_page=100&page=1`;

const TOKEN_KEY = 'toktok_gh_token';
const COMMIT_DATES_KEY = 'toktok_commit_dates_v1';
const CACHE_PREFIX = 'toktok_stack_cache_v6:';
const ENRICH_CONCURRENCY = 16;
const ENRICH_TTL_MS = 5 * 60_000;
const FLUSH_INTERVAL_MS = 180;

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

export interface RawCheckSuite {
  id?: number;
  head_sha?: string;
  app?: { slug?: string | null } | null;
  status?: string | null;
  conclusion?: string | null;
  latest_check_runs_count?: number;
}

export interface RawWorkflowRun {
  check_suite_id?: number;
  workflow_id?: number;
  event?: string;
}

export interface RawCombinedStatus {
  state?: string | null;
  total_count?: number;
}

interface RawCheckSuitesResponse {
  check_suites?: RawCheckSuite[];
}

interface RawWorkflowRunsResponse {
  workflow_runs?: RawWorkflowRun[];
}

interface RawPullDetail {
  draft?: boolean;
  mergeable_state?: string | null;
  head?: { sha?: string };
  head_sha?: string | null;
}

interface RawCommitResponse {
  commit?: {
    committer?: { date?: string };
    author?: { date?: string };
  };
}

const nowMs = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

const settle = <T>(p: Promise<T>) =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (err: unknown) => ({
      ok: false as const,
      msg: err instanceof Error ? err.message : String(err),
    }),
  );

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

const isPassingSuite = (s: RawCheckSuite): boolean =>
  s.status === 'completed' &&
  (s.conclusion === 'success' || s.conclusion === 'neutral' || s.conclusion === 'skipped');

function excludedSuiteIds(runs: RawWorkflowRun[]): Set<number> {
  const excluded = new Set<number>();
  const seenWorkflowEvents = new Set<string>();
  for (const r of runs) {
    if (!r.check_suite_id) continue;
    // GitHub's commit status rollup excludes scheduled cron runs and superseded runs of the same workflow/event.
    if (r.event === 'schedule') {
      excluded.add(r.check_suite_id);
    } else if (r.workflow_id && r.event) {
      const key = `${r.workflow_id}:${r.event}`;
      if (seenWorkflowEvents.has(key)) excluded.add(r.check_suite_id);
      else seenWorkflowEvents.add(key);
    }
  }
  return excluded;
}

export function needsWorkflowRuns(
  suites: RawCheckSuite[],
  combinedStatus: RawCombinedStatus | null,
): boolean {
  const legacy = (combinedStatus?.total_count ?? 0) > 0 ? combinedStatus?.state : null;
  if (legacy === 'failure' || legacy === 'error') return false;

  const active = suites.filter((s) => (s.latest_check_runs_count ?? 0) > 0);
  const actions = active.filter((s) => s.app?.slug === 'github-actions');
  if (actions.length === 0) return false;

  const others = active.filter((s) => s.app?.slug !== 'github-actions');
  if (others.some((s) => s.status === 'completed' && !isPassingSuite(s))) return false;

  return actions.some((s) => !isPassingSuite(s)) || (others.length === 0 && !legacy);
}

export function computeRepoCiState(
  suites: RawCheckSuite[],
  combinedStatus: RawCombinedStatus | null,
  runs: RawWorkflowRun[] = [],
): CiState {
  const excluded = excludedSuiteIds(runs);
  // Org-wide GitHub Apps create queued check_suites with 0 check_runs on repos that do not use them.
  const active = suites.filter(
    (s) => (s.latest_check_runs_count ?? 0) > 0 && !(s.id && excluded.has(s.id)),
  );
  const hasLegacy = (combinedStatus?.total_count ?? 0) > 0;
  if (active.length === 0 && !hasLegacy) return 'UNKNOWN';

  const legacy = hasLegacy ? combinedStatus?.state : null;
  if (legacy === 'failure' || legacy === 'error') return 'FAILURE';

  let pending = legacy === 'pending';
  for (const s of active) {
    if (s.status !== 'completed') {
      pending = true;
    } else if (!isPassingSuite(s)) {
      return 'FAILURE';
    }
  }
  return pending ? 'PENDING' : 'SUCCESS';
}

@Injectable({ providedIn: 'root' })
export class GithubService {
  readonly loading = signal(false);
  readonly initialized = signal(false);
  readonly error = signal<string | null>(null);
  readonly lastSyncedAt = signal<Date | null>(null);

  readonly repos = signal<RepoItem[]>([]);
  readonly pullRequests = signal<PullRequestItem[]>([]);
  readonly rateLimits = signal<Partial<Record<RateLimitBucket, RateLimitInfo>> | null>(null);
  readonly token = signal(this.readStorage(TOKEN_KEY) ?? '');
  readonly hasToken = computed(() => this.token().trim().length > 0);

  private refreshSeq = 0;
  private commitDates: Record<string, string> = this.loadCommitDates();

  constructor() {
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
        this.error.set(gmRes.msg);
        return;
      }

      const specs = parseGitmodulesSpecs(gmRes.value.data);
      const allowedSlugs = this.allowedSlugs(specs);
      const baseRepos = this.buildRepos(specs, orgRes.ok ? orgRes.value.data : [], allowedSlugs);
      const currentRepos = this.hasToken() ? this.applyCachedRepoRollups(baseRepos) : baseRepos;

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
        currentPrs = this.hasToken() ? this.applyCachedPrRollups(mapped) : mapped;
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
        }));
      }

      const errMsg = !orgRes.ok ? orgRes.msg : !prsRes.ok ? prsRes.msg : null;
      if (errMsg && !this.error()) this.error.set(errMsg);

      this.pullRequests.set(currentPrs);
      this.lastSyncedAt.set(new Date());

      if (this.hasToken()) {
        await this.enrichViaRest(currentRepos, currentPrs, seq, forceRefresh);
      }
      if (seq === this.refreshSeq) {
        this.log(`refresh #${seq} finished in ${Math.round(nowMs() - tStart)}ms`);
      }
    } catch (err) {
      if (seq === this.refreshSeq) {
        this.error.set(err instanceof Error ? err.message : String(err));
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

    const nextRepos = this.hasToken() ? this.applyCachedRepoRollups(baseRepos) : baseRepos;
    const nextPrs = this.hasToken() ? this.applyCachedPrRollups(basePrs) : basePrs;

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

  private runsUrlIfNeeded(
    r: RepoItem,
    suites: RawCheckSuite[],
    status: RawCombinedStatus | null,
  ): string | null {
    const headSha = suites[0]?.head_sha;
    return headSha && needsWorkflowRuns(suites, status) ? this.runsUrl(r, headSha) : null;
  }

  private applyCachedRepoRollups(repos: RepoItem[]): RepoItem[] {
    return repos.map((r) => {
      if (r.isWiki) return r;
      const suites = this.readCache<RawCheckSuitesResponse>(this.suitesUrl(r))?.payload
        .check_suites;
      const status = this.readCache<RawCombinedStatus>(this.statusUrl(r))?.payload ?? null;
      if (!suites && !status) return r;
      const runsUrl = suites ? this.runsUrlIfNeeded(r, suites, status) : null;
      const runs = runsUrl
        ? this.readCache<RawWorkflowRunsResponse>(runsUrl)?.payload.workflow_runs
        : undefined;
      return { ...r, ciState: computeRepoCiState(suites ?? [], status, runs) };
    });
  }

  private applyCachedPrRollups(prs: PullRequestItem[]): PullRequestItem[] {
    return prs.map((pr) => {
      const detail = this.readCache<RawPullDetail>(this.pullUrl(pr))?.payload;
      if (!detail) return pr;
      const sha = detail.head_sha ?? detail.head?.sha ?? '';
      return {
        ...pr,
        pushedAt: (sha && this.commitDates[sha]) || pr.pushedAt,
        mergeState: detail.draft ? 'DRAFT' : this.normalizeMergeState(detail.mergeable_state),
      };
    });
  }

  private isFresh(url: string, sinceIso: string, now: number): boolean {
    const entry = this.readCache<unknown>(url);
    return Boolean(
      entry && entry.savedAt >= (Date.parse(sinceIso) || 0) && now - entry.savedAt < ENRICH_TTL_MS,
    );
  }

  private isRepoRollupFresh(r: RepoItem, now: number): boolean {
    if (
      !this.isFresh(this.suitesUrl(r), r.pushedAt, now) ||
      !this.isFresh(this.statusUrl(r), r.pushedAt, now)
    ) {
      return false;
    }
    const suites =
      this.readCache<RawCheckSuitesResponse>(this.suitesUrl(r))?.payload.check_suites ?? [];
    const status = this.readCache<RawCombinedStatus>(this.statusUrl(r))?.payload ?? null;
    const runsUrl = this.runsUrlIfNeeded(r, suites, status);
    return !runsUrl || this.isFresh(runsUrl, r.pushedAt, now);
  }

  private async enrichViaRest(
    repos: RepoItem[],
    prs: PullRequestItem[],
    seq: number,
    forceRefresh: boolean,
  ): Promise<void> {
    const t0 = nowMs();
    const now = Date.now();
    const ciByPath = new Map<string, CiState>();
    const prUpdates = new Map<number, { mergeState: PrMergeState; pushedAt: string }>();
    const metrics: FetchMetric[] = [];
    let dirtyRepos = false;
    let dirtyPrs = false;
    let dirtyCommitDates = false;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let authError: string | null = null;
    let cachedRepos = 0;
    let cachedPrs = 0;

    const flush = (): void => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (seq !== this.refreshSeq) return;
      if (dirtyRepos) {
        dirtyRepos = false;
        this.repos.set(
          repos.map((r) => {
            const ciState = ciByPath.get(r.path);
            return ciState !== undefined ? { ...r, ciState } : r;
          }),
        );
      }
      if (dirtyPrs) {
        dirtyPrs = false;
        this.pullRequests.set(
          prs.map((pr) => {
            const upd = prUpdates.get(pr.id);
            return upd
              ? {
                  ...pr,
                  mergeState: upd.mergeState,
                  pushedAt: upd.pushedAt || pr.pushedAt,
                }
              : pr;
          }),
        );
      }
    };

    const scheduleFlush = (): void => {
      if (flushTimer === null && seq === this.refreshSeq) {
        flushTimer = setTimeout(flush, FLUSH_INTERVAL_MS);
      }
    };

    const tasks: Array<() => Promise<void>> = [];
    const enqueue = (work: () => Promise<void>): void => {
      tasks.push(async () => {
        if (seq !== this.refreshSeq || authError) return;
        try {
          await work();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes('401')) authError = msg;
        }
      });
    };

    for (const repo of repos) {
      if (repo.isWiki) continue;
      if (!forceRefresh && repo.ciState !== 'PENDING' && this.isRepoRollupFresh(repo, now)) {
        cachedRepos++;
        continue;
      }
      enqueue(async () => {
        const [suitesRes, statusRes] = await Promise.all([
          this.cachedGet<RawCheckSuitesResponse>(
            this.suitesUrl(repo),
            `${repo.fullName}/check-suites`,
            'core',
            (raw) => ({
              check_suites: (raw.check_suites ?? [])
                .filter((s) => (s.latest_check_runs_count ?? 0) > 0)
                .map((s) => ({
                  id: s.id,
                  head_sha: s.head_sha,
                  app: s.app?.slug ? { slug: s.app.slug } : null,
                  status: s.status,
                  conclusion: s.conclusion,
                  latest_check_runs_count: s.latest_check_runs_count,
                })),
            }),
          ),
          this.cachedGet<RawCombinedStatus>(
            this.statusUrl(repo),
            `${repo.fullName}/status`,
            'core',
            (raw) => ({ state: raw.state, total_count: raw.total_count }),
          ),
        ]);
        metrics.push(suitesRes.metric, statusRes.metric);

        const suites = suitesRes.data.check_suites ?? [];
        const runsUrl = this.runsUrlIfNeeded(repo, suites, statusRes.data);
        let runs: RawWorkflowRun[] | undefined;
        if (runsUrl) {
          const runsRes = await this.cachedGet<RawWorkflowRunsResponse>(
            runsUrl,
            `${repo.fullName}/runs`,
            'core',
            (raw) => ({
              workflow_runs: (raw.workflow_runs ?? []).map((r) => ({
                check_suite_id: r.check_suite_id,
                workflow_id: r.workflow_id,
                event: r.event,
              })),
            }),
          );
          metrics.push(runsRes.metric);
          runs = runsRes.data.workflow_runs;
        }

        ciByPath.set(repo.path, computeRepoCiState(suites, statusRes.data, runs));
        dirtyRepos = true;
        scheduleFlush();
      });
    }

    for (const pr of [...prs].sort((a, b) => Number(a.isBot) - Number(b.isBot))) {
      if (
        !forceRefresh &&
        pr.pushedAt &&
        pr.mergeState !== 'UNKNOWN' &&
        this.isFresh(this.pullUrl(pr), pr.updatedAt, now)
      ) {
        cachedPrs++;
        continue;
      }
      enqueue(async () => {
        const detail = await this.cachedGet<RawPullDetail>(
          this.pullUrl(pr),
          `${pr.repoFullName}#${pr.number}`,
          'core',
          (raw) => ({
            draft: raw.draft,
            mergeable_state: raw.mergeable_state,
            head_sha: raw.head?.sha ?? raw.head_sha ?? null,
          }),
        );
        metrics.push(detail.metric);

        const sha = detail.data.head?.sha ?? detail.data.head_sha ?? '';
        let pushedAt = sha ? (this.commitDates[sha] ?? '') : '';
        // Commit timestamps are immutable per SHA, so each unique head SHA is fetched only once.
        if (sha && !pushedAt) {
          const commitRes = await this.fetchCommitDate(pr.repoFullName, sha);
          metrics.push(commitRes.metric);
          if (commitRes.date) {
            pushedAt = commitRes.date;
            this.commitDates[sha] = pushedAt;
            dirtyCommitDates = true;
          }
        }

        prUpdates.set(pr.id, {
          mergeState: detail.data.draft
            ? 'DRAFT'
            : this.normalizeMergeState(detail.data.mergeable_state),
          pushedAt,
        });
        dirtyPrs = true;
        scheduleFlush();
      });
    }

    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(ENRICH_CONCURRENCY, tasks.length) }, async () => {
        while (cursor < tasks.length) await tasks[cursor++]();
      }),
    );
    flush();
    if (dirtyCommitDates) this.saveCommitDates();

    if (seq !== this.refreshSeq) return;
    if (authError && !this.error()) {
      this.error.set(authError);
      return;
    }

    const n200 = metrics.filter((m) => m.source === '200').length;
    const n304 = metrics.filter((m) => m.source === '304').length;
    const slowest = [...metrics]
      .sort((a, b) => b.durationMs - a.durationMs)
      .slice(0, 3)
      .map((m) => `${m.label} ${this.fmtMetric(m)}`)
      .join(', ');
    this.log(
      `enrichment in ${Math.round(nowMs() - t0)}ms (repos: ${
        ciByPath.size
      } fetched / ${cachedRepos} cached, PRs: ${
        prUpdates.size
      } fetched / ${cachedPrs} cached; 200x${n200} 304x${n304}${
        slowest ? `; slowest: ${slowest}` : ''
      })`,
    );
  }

  private async fetchCommitDate(
    repoFullName: string,
    sha: string,
  ): Promise<{ date: string; metric: FetchMetric }> {
    const t0 = nowMs();
    const resp = await fetch(`https://api.github.com/repos/${repoFullName}/commits/${sha}`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    this.captureRateLimit(resp.headers, 'core');
    const body = resp.ok ? ((await resp.json()) as RawCommitResponse) : null;
    return {
      date: body?.commit?.committer?.date ?? body?.commit?.author?.date ?? '',
      metric: {
        label: `${repoFullName}@${sha.slice(0, 7)}`,
        durationMs: nowMs() - t0,
        source: '200',
      },
    };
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

  private suitesUrl(r: RepoItem): string {
    return `https://api.github.com/repos/${r.fullName}/commits/${encodeURIComponent(
      r.defaultBranch,
    )}/check-suites?per_page=100`;
  }

  private statusUrl(r: RepoItem): string {
    return `https://api.github.com/repos/${r.fullName}/commits/${encodeURIComponent(
      r.defaultBranch,
    )}/status`;
  }

  private runsUrl(r: RepoItem, headSha: string): string {
    return `https://api.github.com/repos/${r.fullName}/actions/runs?head_sha=${encodeURIComponent(
      headSha,
    )}&per_page=100`;
  }

  private pullUrl(pr: PullRequestItem): string {
    return `https://api.github.com/repos/${pr.repoFullName}/pulls/${pr.number}`;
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
        ciState: 'UNKNOWN',
      };
    });
  }

  private async fetchGitmodules(): Promise<{ data: string; metric: FetchMetric }> {
    const t0 = nowMs();
    const cached = this.readCache<string>(GITMODULES_URL);
    try {
      const resp = await fetch(GITMODULES_URL);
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
    throw new Error('Failed to load TokTok/toktok-stack .gitmodules');
  }

  private fetchOrgRepos(): Promise<{ data: RawGitHubRepo[]; metric: FetchMetric }> {
    return this.cachedGet<RawGitHubRepo[]>(ORG_REPOS_URL, 'org-repos', 'core', (raw) =>
      raw.map((r) => ({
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
      'search-prs',
      'search',
      (raw) => ({
        items: (raw.items ?? []).map((it) => ({
          id: it.id,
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
    };
  }

  private async cachedGet<T>(
    url: string,
    label: string,
    bucket: RateLimitBucket,
    slim?: (data: T) => T,
  ): Promise<{ data: T; metric: FetchMetric }> {
    const t0 = nowMs();
    const cached = this.readCache<T>(url);
    const resp = await fetch(url, {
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
        this.error.set(
          `GitHub ${bucket} API rate limit reached; showing cached data. Set a token or wait a minute.`,
        );
        return {
          data: cached.payload,
          metric: { label, durationMs: nowMs() - t0, source: 'cache' },
        };
      }
      let detail = `${resp.status} ${resp.statusText}`;
      try {
        const body = (await resp.json()) as { message?: string };
        if (body.message) detail = `${resp.status}: ${body.message}`;
      } catch {}
      throw new Error(`GitHub ${bucket} API (${detail})`);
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

  private loadCommitDates(): Record<string, string> {
    const raw = this.readStorage(COMMIT_DATES_KEY);
    if (!raw) return {};
    try {
      return JSON.parse(raw) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private saveCommitDates(): void {
    const entries = Object.entries(this.commitDates);
    const trimmed =
      entries.length > 400 ? Object.fromEntries(entries.slice(-400)) : this.commitDates;
    this.commitDates = trimmed;
    this.writeStorage(COMMIT_DATES_KEY, JSON.stringify(trimmed));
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
