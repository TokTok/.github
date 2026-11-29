import { TestBed } from '@angular/core/testing';
import { App } from './app';
import { PullRequestItem, RepoItem } from './models/github.models';
import {
  CheckRun,
  CheckSuite,
  StatusContext,
  computeCiState,
  failingRunUrl,
  failingStatusUrl,
  neverGotRunners,
  rollUpCi,
  suitesNeedingJobs,
  workflowRunUrl,
} from './services/ci';
import { GithubService, parseGitmodulesSpecs } from './services/github.service';

const NOW = new Date().toISOString();

function makeRepo(overrides: Partial<RepoItem> & { path: string }): RepoItem {
  const name = overrides.name ?? overrides.path;
  return {
    isWiki: false,
    nodeId: `R_${name}`,
    name,
    fullName: `TokTok/${name}`,
    owner: 'TokTok',
    htmlUrl: `https://github.com/TokTok/${name}`,
    description: '',
    language: 'C',
    defaultBranch: 'master',
    pushedAt: NOW,
    rawOpenIssuesCount: 0,
    ciState: 'SUCCESS',
    ciUrl: '',
    ...overrides,
  };
}

function makePr(
  overrides: Partial<PullRequestItem> & { id: number; number: number; title: string; repo: string },
): PullRequestItem {
  const { repo, ...rest } = overrides;
  return {
    nodeId: `PR_${overrides.id}`,
    htmlUrl: `https://github.com/TokTok/${repo}/pull/${overrides.number}`,
    repoFullName: `TokTok/${repo}`,
    author: 'iphydf',
    authorAvatarUrl: 'https://avatars.githubusercontent.com/u/10647936?s=40',
    isBot: false,
    draft: false,
    pushedAt: NOW,
    updatedAt: NOW,
    labels: [],
    mergeState: 'CLEAN',
    ciState: 'SUCCESS',
    ciUrl: '',
    ...rest,
  };
}

function suite(overrides: Partial<CheckSuite>): CheckSuite {
  return {
    id: 'CS',
    app: 'github-actions',
    status: 'completed',
    conclusion: 'success',
    runCount: 3,
    run: null,
    ...overrides,
  };
}

function status(context: string, state: string, targetUrl: string | null = null): StatusContext {
  return { context, state, targetUrl };
}

function job(conclusion: string, detailsUrl: string): CheckRun {
  return { status: 'completed', conclusion, detailsUrl, completedAt: null, ranSteps: true };
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
}

describe('App', () => {
  beforeEach(async () => {
    window.history.replaceState(null, '', '/');
    await TestBed.configureTestingModule({
      imports: [App],
    }).compileComponents();
  });

  it('parses .gitmodules entries sorted alphabetically with toktok-stack', () => {
    const specs = parseGitmodulesSpecs(`
[submodule "ci-tools"]
\tpath = ci_tools
\turl = https://github.com/TokTok/ci-tools
[submodule "website"]
\tpath = website
\turl = https://github.com/TokTok/toktok.github.io
[submodule "wiki/qtox.wiki"]
\tpath = wiki/qtox.wiki
\turl = https://github.com/TokTok/qtox.wiki
`);
    expect(specs.map((s) => s.path)).toEqual([
      'ci_tools',
      'toktok-stack',
      'website',
      'wiki/qtox.wiki',
    ]);
    expect(specs[2].repo).toBe('toktok.github.io');
    expect(specs[3].isWiki).toBe(true);
  });

  it('rolls up CI like GitHub does', () => {
    expect(computeCiState([suite({ status: 'queued', conclusion: null, runCount: 0 })], [])).toBe(
      'UNKNOWN',
    );
    expect(
      computeCiState(
        [suite({ id: 'a' }), suite({ id: 'b', conclusion: 'skipped' })],
        [status('ci/circleci: cimple', 'success')],
      ),
    ).toBe('SUCCESS');
    expect(computeCiState([suite({ status: 'in_progress', conclusion: null })], [])).toBe(
      'PENDING',
    );
    expect(
      computeCiState(
        [
          suite({ id: 'a', status: 'in_progress', conclusion: null }),
          suite({ id: 'b', conclusion: 'failure' }),
        ],
        [],
      ),
    ).toBe('FAILURE');

    // Scheduled runs and older runs of the same workflow and event don't count.
    const run = (workflowId: number, event: string, createdAt: string) => ({
      workflowId,
      event,
      createdAt,
    });
    expect(
      computeCiState(
        [
          suite({ id: 'old', conclusion: 'failure', run: run(80, 'push', '2026-12-01T00:00:00Z') }),
          suite({ id: 'new', run: run(80, 'push', '2026-12-02T00:00:00Z') }),
          suite({
            id: 'cron',
            conclusion: 'failure',
            run: run(99, 'schedule', '2026-12-03T00:00Z'),
          }),
        ],
        [],
      ),
    ).toBe('SUCCESS');
  });

  it('leaves the review status out of CI', () => {
    const review = status('code-review/reviewable', 'pending');
    expect(computeCiState([suite({})], [review, status('ci/circleci: cimple', 'success')])).toBe(
      'SUCCESS',
    );
    expect(computeCiState([], [review])).toBe('UNKNOWN');
    expect(computeCiState([suite({})], [review, status('ci/circleci: cimple', 'error')])).toBe(
      'FAILURE',
    );
  });

  it('finds what failed for a link to it', () => {
    expect(
      failingStatusUrl([
        status('code-review/reviewable', 'error', 'r'),
        status('ci/circleci: cimple', 'success', 'ok'),
        status('ci/circleci: asan', 'failure', 'circleci'),
      ]),
    ).toBe('circleci');

    // The Android job failed first and cancelled the others.
    expect(
      failingRunUrl([
        job('success', 'a'),
        job('cancelled', 'b'),
        { ...job('failure', 'macos'), completedAt: '2026-12-01T22:24:32Z' },
        { ...job('failure', 'android'), completedAt: '2026-12-01T22:04:35Z' },
      ]),
    ).toBe('android');
    expect(failingRunUrl([job('success', 'a'), job('cancelled', 'b')])).toBe('b');
  });

  it('tells jobs that never got a runner from failures', () => {
    const starved = { ...job('cancelled', 'x/actions/runs/7/job/1'), ranSteps: false };
    expect(neverGotRunners([job('success', 'a'), starved])).toBe(true);
    expect(neverGotRunners([starved, job('cancelled', 'b')])).toBe(false);
    expect(neverGotRunners([starved, job('failure', 'c')])).toBe(false);
    expect(neverGotRunners([job('success', 'a')])).toBe(false);
    expect(workflowRunUrl([job('success', 'a'), starved])).toBe('x/actions/runs/7');

    const failing = suite({ id: 's', conclusion: 'failure' });
    const running = suite({ id: 'r', status: 'in_progress', conclusion: null });
    expect(computeCiState([failing], [], new Set(['s']))).toBe('STARVED');
    expect(computeCiState([failing, running], [], new Set(['s']))).toBe('PENDING');
  });

  it('shows CI as starved only when every failing suite never got runners', () => {
    const failing = [
      suite({ id: 's1', app: 'github-actions', conclusion: 'failure' }),
      suite({ id: 's2', app: 'github-actions', conclusion: 'failure' }),
    ];
    const jobsOf = (run: number, ranSteps: boolean): CheckRun[] => [
      job('success', `x/actions/runs/${run}/job/1`),
      { ...job('cancelled', `x/actions/runs/${run}/job/2`), ranSteps },
    ];
    const rollUp = (secondRanSteps: boolean) =>
      rollUpCi(
        failing,
        [],
        new Map([
          ['s1', jobsOf(100, false)],
          ['s2', jobsOf(101, secondRanSteps)],
        ]),
      );

    expect(suitesNeedingJobs(failing, [])).toEqual(['s1', 's2']);
    expect(rollUp(false)).toEqual({ state: 'STARVED', url: 'x/actions/runs/100' });
    expect(rollUp(true)).toEqual({ state: 'FAILURE', url: 'x/actions/runs/101/job/2' });
    // Without the jobs, the failure stays.
    expect(rollUpCi(failing, [], new Map())).toEqual({ state: 'FAILURE', url: '' });
  });

  it('fetches PR details and CI with GraphQL', async () => {
    const gh = TestBed.inject(GithubService);
    gh.token.set('ghp_test_token');
    const queries: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body)) as {
        query: string;
        variables: { ids: string[] };
      };
      queries.push(variables.ids.join(','));
      const nodes = query.includes('... on PullRequest')
        ? [
            {
              id: 'PR_1',
              mergeStateStatus: 'BLOCKED',
              isDraft: false,
              commits: {
                nodes: [
                  {
                    commit: {
                      committedDate: '2026-12-07T10:00:00Z',
                      checkSuites: {
                        nodes: [
                          {
                            id: 'CS_1',
                            app: { slug: 'github-actions' },
                            status: 'COMPLETED',
                            conclusion: 'FAILURE',
                            checkRuns: { totalCount: 2 },
                            workflowRun: {
                              event: 'pull_request',
                              createdAt: '2026-12-07T10:01:00Z',
                              workflow: { databaseId: 5 },
                            },
                          },
                        ],
                      },
                      status: {
                        contexts: [{ context: 'code-review/reviewable', state: 'PENDING' }],
                      },
                    },
                  },
                ],
              },
            },
          ]
        : [
            {
              id: 'CS_1',
              checkRuns: {
                nodes: [
                  {
                    status: 'COMPLETED',
                    conclusion: 'CANCELLED',
                    detailsUrl: 'https://github.com/TokTok/c-toxcore/actions/runs/9/job/3',
                    completedAt: '2026-12-07T10:30:00Z',
                    steps: { totalCount: 0 },
                  },
                ],
              },
            },
          ];
      return new Response(JSON.stringify({ data: { nodes } }), { status: 200 });
    });

    const pr = makePr({ id: 1, number: 3028, repo: 'c-toxcore', title: 'a', nodeId: 'PR_1' });
    await gh['fetchDetails']([], [pr], gh['refreshSeq']);

    expect(queries).toEqual(['PR_1', 'CS_1']);
    expect(gh.pullRequests()[0]).toEqual({
      ...pr,
      mergeState: 'BLOCKED',
      pushedAt: '2026-12-07T10:00:00Z',
      ciState: 'STARVED',
      ciUrl: 'https://github.com/TokTok/c-toxcore/actions/runs/9',
    });
  });

  it('tries again when GitHub gives no answer, and says what failed', async () => {
    const gh = TestBed.inject(GithubService);
    gh.token.set('ghp_test_token');
    gh['retryDelayMs'] = 0;
    const pr = makePr({ id: 1, number: 3028, repo: 'c-toxcore', title: 'a', nodeId: 'PR_1' });
    const answer = new Response(
      JSON.stringify({
        data: { nodes: [{ id: 'PR_1', mergeStateStatus: 'CLEAN', isDraft: false }] },
      }),
    );

    // Two failed fetches, then an answer.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(answer);
    await gh['fetchDetails']([], [pr], gh['refreshSeq']);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(gh.error()).toBeNull();
    expect(gh.pullRequests()[0].mergeState).toBe('CLEAN');

    // No answer at all: the message names the PR, and a token wouldn't help.
    fetchSpy.mockReset().mockRejectedValue(new TypeError('Failed to fetch'));
    await gh['fetchDetails']([], [pr], gh['refreshSeq']);
    expect(gh.error()).toEqual({
      message:
        "Couldn't load details of TokTok/c-toxcore#3028: no answer from GitHub after 3 tries.",
      needsToken: false,
    });

    // A rejected token needs a new one.
    gh.error.set(null);
    fetchSpy
      .mockReset()
      .mockResolvedValue(
        new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 }),
      );
    await gh['fetchDetails']([], [pr], gh['refreshSeq']);
    expect(gh.error()).toEqual({
      message:
        "Couldn't load details of TokTok/c-toxcore#3028: GitHub answered 401: Bad credentials.",
      needsToken: true,
    });
  });

  it('keeps everything open in the URL until a repo is closed', async () => {
    const gh = TestBed.inject(GithubService);
    vi.spyOn(gh, 'refresh').mockResolvedValue();
    gh.repos.set([makeRepo({ path: 'c-toxcore' }), makeRepo({ path: 'qtox' })]);
    gh.pullRequests.set([makePr({ id: 1, number: 1, repo: 'c-toxcore', title: 'a' })]);

    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance;
    const open = () => app.visibleRepos().map((r) => `${r.path}:${app.isExpanded(r)}`);

    app.toggleExpandAll();
    expect(window.location.search).toBe('?expand=all');
    expect(app.allExpanded()).toBe(true);

    // A repo that gets PRs later opens too.
    gh.pullRequests.update((prs) => [
      ...prs,
      makePr({ id: 2, number: 2, repo: 'qtox', title: 'b' }),
    ]);
    expect(open()).toEqual(['c-toxcore:true', 'qtox:true']);

    // Closing one leaves the mode, and the other stays open.
    app.toggleRepoExpanded(app.visibleRepos()[0]);
    expect(open()).toEqual(['c-toxcore:false', 'qtox:true']);
    expect(window.location.search).toBe('');

    app.toggleExpandAll();
    expect(window.location.search).toBe('?expand=all');
    app.toggleExpandAll();
    expect(open()).toEqual(['c-toxcore:false', 'qtox:false']);
    expect(window.location.search).toBe('');

    // A copied link opens everything.
    window.history.replaceState(null, '', '/?expand=all');
    const copy = TestBed.createComponent(App).componentInstance;
    copy.ngOnInit();
    expect(copy.visibleRepos().every((r) => copy.isExpanded(r))).toBe(true);
  });

  it('keeps rate-limit remaining monotonic across out-of-order concurrent responses', () => {
    const gh = TestBed.inject(GithubService);
    gh.updateRateLimit('core', { remaining: 4920, limit: 5000, resetEpochSec: 1700003600 });
    gh.updateRateLimit('core', { remaining: 4926, limit: 5000, resetEpochSec: 1700003601 });
    expect(gh.rateLimits()?.core?.remaining).toBe(4920);

    gh.updateRateLimit('core', { remaining: 4915, limit: 5000, resetEpochSec: 1700003600 });
    expect(gh.rateLimits()?.core?.remaining).toBe(4915);

    gh.updateRateLimit('core', { remaining: 4999, limit: 5000, resetEpochSec: 1700007200 });
    expect(gh.rateLimits()?.core?.remaining).toBe(4999);
  });

  it('filters repositories and pull requests monotonically', async () => {
    const gh = TestBed.inject(GithubService);
    vi.spyOn(gh, 'refresh').mockResolvedValue();

    gh.repos.set([
      makeRepo({ path: 'toktok-stack', language: 'Starlark', rawOpenIssuesCount: 4 }),
      makeRepo({ path: 'c-toxcore', rawOpenIssuesCount: 12 }),
      makeRepo({ path: 'nix-cache', language: 'Nix', ciState: 'FAILURE' }),
      makeRepo({ path: 'hs-toxcore', language: 'Haskell', rawOpenIssuesCount: 2 }),
    ]);

    gh.pullRequests.set([
      makePr({
        id: 201,
        number: 2850,
        repo: 'c-toxcore',
        title: 'feat: Implement Noise_IK handshake',
        draft: true,
        pushedAt: '2025-02-16T19:22:21Z',
        mergeState: 'DRAFT',
      }),
      makePr({
        id: 202,
        number: 2852,
        repo: 'c-toxcore',
        title: 'fix: CMake build on Windows',
      }),
      makePr({
        id: 203,
        number: 310,
        repo: 'hs-toxcore',
        title: 'feat: Add Noise protocol framing',
      }),
    ]);

    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance;
    expect(app.scopeCounts().all).toBe(4);
    expect(app.scopeCounts().prs).toBe(2);

    app.setScope('prs');
    expect(app.visibleRepos().length).toBe(2);
    expect(app.visibleRepos()[0].path).toBe('c-toxcore');

    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('tr.repo-row.expandable') as HTMLElement;
    expect(row).toBeTruthy();
    const pathLink = row.querySelector('a.path-link') as HTMLAnchorElement;
    expect(pathLink.textContent).toBe('c-toxcore');
    row.click();
    expect(app.isExpanded(app.visibleRepos()[0])).toBe(true);
    fixture.detectChanges();
    const pushedCell = fixture.nativeElement.querySelector('.pr-pushed-col') as HTMLElement;
    expect(pushedCell.textContent?.trim()).toBe('2025-02-16');

    const prLink = row.querySelector('a[href$="/pulls"]') as HTMLAnchorElement;
    expect(prLink.textContent?.trim()).toBe('2');
    prLink.addEventListener('click', (e) => e.preventDefault());
    prLink.click();
    expect(app.isExpanded(app.visibleRepos()[0])).toBe(true);

    app.setScope('all');
    app.expandedRepos.set(new Set());
    const fullQuery = 'noise hs';
    let prevRepoPaths = new Set(app.visibleRepos().map((r) => r.path));
    let prevPrsByRepo = new Map(
      app.visibleRepos().map((r) => [r.path, new Set(r.matchingPrs.map((p) => p.number))]),
    );

    for (let len = 1; len <= fullQuery.length; len++) {
      app.setSearch(fullQuery.slice(0, len));
      const curRepos = app.visibleRepos();
      expect(curRepos.length).toBeGreaterThan(0);

      for (const r of curRepos) {
        expect(prevRepoPaths.has(r.path)).toBe(true);
        const prevPrs = prevPrsByRepo.get(r.path)!;
        for (const pr of r.matchingPrs) {
          expect(prevPrs.has(pr.number)).toBe(true);
        }
      }

      prevRepoPaths = new Set(curRepos.map((r) => r.path));
      prevPrsByRepo = new Map(
        curRepos.map((r) => [r.path, new Set(r.matchingPrs.map((p) => p.number))]),
      );
    }

    expect(app.visibleRepos().map((r) => r.path)).toEqual(['hs-toxcore']);
    expect(app.visibleRepos()[0].matchingPrs.map((p) => p.number)).toEqual([310]);
    expect(app.isExpanded(app.visibleRepos()[0])).toBe(true);

    app.setScope('prs');
    app.setSearch('no');
    expect(app.visibleRepos().map((r) => r.path)).toEqual(['c-toxcore', 'hs-toxcore']);
    expect(app.totalVisiblePrs()).toBe(2);

    app.setSearch('draft');
    expect(app.visibleRepos().map((r) => r.path)).toEqual(['c-toxcore']);
    expect(app.visibleRepos()[0].matchingPrs.map((p) => p.number)).toEqual([2850]);

    app.theme.set('light');
    expect(app.labelStyle('fef2c0')['color']).toBe('#1f2328');
    expect(app.labelStyle('000000')['color']).toBe('#ffffff');
    app.theme.set('dark');
    expect(app.labelStyle('000000')['color']).toBe('#d0d7de');

    app.setScope('all');
    app.setSearch('');
    gh.token.set('');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.ci-icon').length).toBe(0);

    gh.token.set('ghp_test_token');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.ci-icon.status-ok').length).toBe(3);
    expect(fixture.nativeElement.querySelectorAll('.ci-icon.status-err').length).toBe(1);
  });

  it('filters by recent changes and drafts, and keeps both in the URL', async () => {
    const gh = TestBed.inject(GithubService);
    vi.spyOn(gh, 'refresh').mockResolvedValue();

    gh.repos.set([
      makeRepo({ path: 'c-toxcore', pushedAt: daysAgo(60) }),
      makeRepo({ path: 'hs-toxcore', pushedAt: daysAgo(0) }),
      makeRepo({ path: 'toxic', pushedAt: daysAgo(40) }),
    ]);
    gh.pullRequests.set([
      makePr({
        id: 301,
        number: 1,
        repo: 'c-toxcore',
        title: 'feat: Draft work',
        draft: true,
        mergeState: 'DRAFT',
        updatedAt: daysAgo(0),
      }),
      makePr({
        id: 302,
        number: 2,
        repo: 'c-toxcore',
        title: 'fix: Old fix',
        updatedAt: daysAgo(10),
      }),
    ]);

    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance;

    // Everything by default.
    const counts = (): string => {
      fixture.detectChanges();
      return (fixture.nativeElement.querySelector('.counts') as HTMLElement)
        .textContent!.replace(/\s+/g, ' ')
        .trim();
    };
    expect(counts()).toBe('3 repos, 2 PRs, 0 issues');
    expect(app.visibleRepos().map((r) => r.path)).toEqual(['c-toxcore', 'hs-toxcore', 'toxic']);
    expect(app.totalVisiblePrs()).toBe(2);
    expect(app.isExpanded(app.visibleRepos()[0])).toBe(false);
    expect(window.location.search).toBe('');

    // Hiding drafts leaves one PR, so c-toxcore opens.
    app.setHideDrafts(true);
    expect(app.visibleRepos()[0].matchingPrs.map((p) => p.number)).toEqual([2]);
    expect(app.isExpanded(app.visibleRepos()[0])).toBe(true);
    expect(window.location.search).toBe('?drafts=hide');

    // Closed by hand, it stays closed until a filter changes.
    app.toggleRepoExpanded(app.visibleRepos()[0]);
    expect(app.isExpanded(app.visibleRepos()[0])).toBe(false);
    app.setChangedWithin('month');
    expect(app.isExpanded(app.visibleRepos()[0])).toBe(true);
    app.setChangedWithin('any');

    // The draft is the only recent change in c-toxcore.
    app.setChangedWithin('week');
    expect(app.visibleRepos().map((r) => r.path)).toEqual(['hs-toxcore']);
    expect(app.scopeCounts().all).toBe(1);
    expect(counts()).toBe('1/3 repos, 0/2 PRs, 0 issues');
    expect(window.location.search).toBe('?changed=week&drafts=hide');

    app.setHideDrafts(false);
    expect(app.visibleRepos().map((r) => r.path)).toEqual(['c-toxcore', 'hs-toxcore']);
    expect(app.visibleRepos()[0].matchingPrs.map((p) => p.number)).toEqual([1]);

    // Check that a link with the parameters gives the same filters.
    window.history.replaceState(null, '', '/?changed=month&drafts=hide');
    const copy = TestBed.createComponent(App).componentInstance;
    copy.ngOnInit();
    expect(copy.changedWithin()).toBe('month');
    expect(copy.hideDrafts()).toBe(true);
    expect(copy.visibleRepos().map((r) => r.path)).toEqual(['c-toxcore', 'hs-toxcore']);
    expect(copy.visibleRepos()[0].matchingPrs.map((p) => p.number)).toEqual([2]);

    window.history.replaceState(null, '', '/?changed=toString');
    const bad = TestBed.createComponent(App).componentInstance;
    bad.ngOnInit();
    expect(bad.changedWithin()).toBe('any');

    copy.resetFilters();
    expect(copy.changedWithin()).toBe('any');
    expect(copy.hideDrafts()).toBe(false);
    expect(window.location.search).toBe('');
  });

  it('opens repos for the filters only when they choose a few PRs', async () => {
    const gh = TestBed.inject(GithubService);
    vi.spyOn(gh, 'refresh').mockResolvedValue();

    gh.repos.set([makeRepo({ path: 'c-toxcore' }), makeRepo({ path: 'qtox' })]);
    gh.pullRequests.set(
      Array.from({ length: 13 }, (_, i) =>
        makePr({ id: 400 + i, number: i + 1, repo: i < 12 ? 'c-toxcore' : 'qtox', title: 'fix' }),
      ),
    );

    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance;

    app.setHideDrafts(true);
    expect(app.totalVisiblePrs()).toBe(13);
    expect(app.visibleRepos().some((r) => app.isExpanded(r))).toBe(false);

    gh.pullRequests.update((prs) => prs.slice(1));
    expect(app.visibleRepos().every((r) => app.isExpanded(r))).toBe(true);
  });

  it('shows the CI state of each PR when there is a token', async () => {
    const gh = TestBed.inject(GithubService);
    vi.spyOn(gh, 'refresh').mockResolvedValue();

    gh.repos.set([makeRepo({ path: 'c-toxcore' })]);
    gh.pullRequests.set([
      makePr({
        id: 501,
        number: 1,
        repo: 'c-toxcore',
        title: 'a',
        ciState: 'FAILURE',
        ciUrl: 'https://github.com/TokTok/c-toxcore/actions/runs/1/job/2',
      }),
      makePr({ id: 502, number: 2, repo: 'c-toxcore', title: 'b', ciState: 'PENDING' }),
      makePr({ id: 503, number: 3, repo: 'c-toxcore', title: 'c', ciState: 'UNKNOWN' }),
    ]);

    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance;
    app.toggleExpandAll();

    const prCi = (): HTMLAnchorElement[] => [
      ...fixture.nativeElement.querySelectorAll('.pr-ci-col .ci-icon'),
    ];

    gh.token.set('');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.pr-ci-col').length).toBe(0);

    gh.token.set('ghp_test_token');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.pr-ci-col').length).toBe(3);
    expect(prCi().map((a) => a.classList.contains('status-err'))).toEqual([true, false]);
    expect(prCi().map((a) => a.getAttribute('href'))).toEqual([
      'https://github.com/TokTok/c-toxcore/actions/runs/1/job/2',
      'https://github.com/TokTok/c-toxcore/pull/2/checks',
    ]);
  });
});
