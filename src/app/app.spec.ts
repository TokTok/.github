import { TestBed } from '@angular/core/testing';
import { App } from './app';
import { PullRequestItem, RepoItem } from './models/github.models';
import {
  GithubService,
  computeRepoCiState,
  needsWorkflowRuns,
  parseGitmodulesSpecs,
} from './services/github.service';

const NOW = new Date().toISOString();

function makeRepo(overrides: Partial<RepoItem> & { path: string }): RepoItem {
  const name = overrides.name ?? overrides.path;
  return {
    isWiki: false,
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
    ...overrides,
  };
}

function makePr(
  overrides: Partial<PullRequestItem> & { id: number; number: number; title: string; repo: string },
): PullRequestItem {
  const { repo, ...rest } = overrides;
  return {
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
    ...rest,
  };
}

describe('App', () => {
  beforeEach(async () => {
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

  it('computes combined CI rollup from REST check-suites and commit statuses', () => {
    expect(
      computeRepoCiState([{ status: 'queued', conclusion: null, latest_check_runs_count: 0 }], {
        total_count: 0,
        state: 'pending',
      }),
    ).toBe('UNKNOWN');

    expect(
      computeRepoCiState(
        [
          { status: 'completed', conclusion: 'success', latest_check_runs_count: 4 },
          { status: 'completed', conclusion: 'skipped', latest_check_runs_count: 1 },
        ],
        { total_count: 2, state: 'success' },
      ),
    ).toBe('SUCCESS');

    expect(
      computeRepoCiState(
        [{ status: 'in_progress', conclusion: null, latest_check_runs_count: 2 }],
        { total_count: 0, state: 'pending' },
      ),
    ).toBe('PENDING');

    expect(
      computeRepoCiState(
        [
          { status: 'in_progress', conclusion: null, latest_check_runs_count: 2 },
          { status: 'completed', conclusion: 'failure', latest_check_runs_count: 3 },
        ],
        { total_count: 1, state: 'success' },
      ),
    ).toBe('FAILURE');

    // Excludes scheduled cron runs (e.g. ClusterFuzzLite) and superseded runs of the same workflow/event.
    const suites = [
      {
        id: 10,
        app: { slug: 'github-actions' },
        status: 'completed',
        conclusion: 'success',
        latest_check_runs_count: 6,
      },
      {
        id: 11,
        app: { slug: 'github-actions' },
        status: 'completed',
        conclusion: 'failure',
        latest_check_runs_count: 2,
      },
      {
        id: 12,
        app: { slug: 'github-actions' },
        status: 'completed',
        conclusion: 'failure',
        latest_check_runs_count: 3,
      },
      {
        id: 13,
        app: { slug: 'github-actions' },
        status: 'completed',
        conclusion: 'success',
        latest_check_runs_count: 3,
      },
    ];
    const legacyOk = { total_count: 2, state: 'success' };
    expect(needsWorkflowRuns(suites, legacyOk)).toBe(true);
    expect(
      needsWorkflowRuns(
        [
          {
            id: 10,
            app: { slug: 'github-actions' },
            status: 'completed',
            conclusion: 'success',
            latest_check_runs_count: 6,
          },
        ],
        legacyOk,
      ),
    ).toBe(false);

    expect(
      computeRepoCiState(suites, legacyOk, [
        { check_suite_id: 13, workflow_id: 80, event: 'dynamic' },
        { check_suite_id: 11, workflow_id: 99, event: 'schedule' },
        { check_suite_id: 12, workflow_id: 80, event: 'dynamic' },
        { check_suite_id: 10, workflow_id: 50, event: 'push' },
      ]),
    ).toBe('SUCCESS');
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
});
