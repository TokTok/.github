import {
  Component,
  ElementRef,
  HostListener,
  OnInit,
  ViewChild,
  WritableSignal,
  computed,
  inject,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ChangedWithin,
  CiState,
  EnrichedRepo,
  PullRequestItem,
  RateLimitInfo,
  ScopeFilter,
  SortField,
} from './models/github.models';
import { GithubService } from './services/github.service';

/** The most PRs that may open by themselves. */
const AUTO_OPEN_MAX_PRS = 12;

const CHANGED_WITHIN_MS: Record<Exclude<ChangedWithin, 'any'>, number> = {
  day: 24 * 60 * 60_000,
  week: 7 * 24 * 60 * 60_000,
  month: 30 * 24 * 60 * 60_000,
};

function isChangedWithin(value: string | null): value is ChangedWithin {
  return value === 'any' || value === 'day' || value === 'week' || value === 'month';
}

const CI_META: Partial<Record<CiState, { label: string; cls: string; iconPath: string }>> = {
  SUCCESS: {
    label: 'Checks passing',
    cls: 'status-ok',
    iconPath:
      'M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z',
  },
  FAILURE: {
    label: 'Checks failing',
    cls: 'status-err',
    iconPath:
      'M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z',
  },
  PENDING: {
    label: 'Checks running',
    cls: 'status-warn',
    iconPath: 'M8 4a4 4 0 1 1 0 8 4 4 0 0 1 0-8Z',
  },
  // These jobs were cancelled, so this is GitHub's icon for a cancelled job.
  STARVED: {
    label: 'Jobs never got a runner: re-run them',
    cls: 'status-muted',
    iconPath:
      'M4.47.22A.749.749 0 0 1 5 0h6c.199 0 .389.079.53.22l4.25 4.25c.141.14.22.331.22.53v6a.749.749 0 0 1-.22.53l-4.25 4.25A.749.749 0 0 1 11 16H5a.749.749 0 0 1-.53-.22L.22 11.53A.749.749 0 0 1 0 11V5c0-.199.079-.389.22-.53Zm.84 1.28L1.5 5.31v5.38l3.81 3.81h5.38l3.81-3.81V5.31L10.69 1.5ZM8 4a.75.75 0 0 1 .75.75v3.5a.75.75 0 0 1-1.5 0v-3.5A.75.75 0 0 1 8 4Zm0 8a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z',
  },
};

@Component({
  selector: 'app-root',
  imports: [FormsModule],
  templateUrl: './app.html',
})
export class App implements OnInit {
  readonly gh = inject(GithubService);

  @ViewChild('searchInput') searchInputRef?: ElementRef<HTMLInputElement>;

  readonly scope = signal<ScopeFilter>('all');
  readonly searchQuery = signal('');
  readonly authorFilter = signal('');
  readonly hideBots = signal(true);
  readonly changedWithin = signal<ChangedWithin>('any');
  readonly hideDrafts = signal(false);

  readonly sortField = signal<SortField>('path');
  readonly sortDesc = signal(false);

  readonly expandedRepos = signal<Set<string>>(new Set());
  readonly collapsedAutoOpened = signal<Set<string>>(new Set());
  /** Every repo with PRs is open, also ones that show up later. It is `expand=all` in the URL. */
  readonly expandAll = signal(false);
  readonly brokenAvatars = signal<Set<number>>(new Set());

  readonly tokenModalOpen = signal(false);
  readonly tokenDraft = signal('');
  readonly theme = signal<'light' | 'dark'>(this.detectInitialTheme());

  /** The earliest change time shown, or 0 for any time. */
  readonly changedSince = computed(() => {
    const within = this.changedWithin();
    return within === 'any' ? 0 : Date.now() - CHANGED_WITHIN_MS[within];
  });

  /** PRs with the bot, draft and time filters applied, but not the author filter. */
  readonly shownPrs = computed(() => {
    const hideBots = this.hideBots();
    const hideDrafts = this.hideDrafts();
    const since = this.changedSince();
    return this.gh
      .pullRequests()
      .filter(
        (pr) =>
          !(hideBots && pr.isBot) &&
          !(hideDrafts && (pr.draft || pr.mergeState === 'DRAFT')) &&
          (Date.parse(pr.updatedAt) || 0) >= since,
      );
  });

  readonly filteredPrs = computed(() => {
    const author = this.authorFilter().toLowerCase();
    return this.shownPrs().filter((pr) => !author || pr.author.toLowerCase() === author);
  });

  readonly authorOptions = computed(() => {
    const counts = new Map<string, number>();
    for (const pr of this.shownPrs()) {
      counts.set(pr.author, (counts.get(pr.author) ?? 0) + 1);
    }
    return [...counts.entries()]
      .map(([login, count]) => ({ login, count }))
      .sort((a, b) => b.count - a.count || a.login.localeCompare(b.login));
  });

  readonly enrichedRepos = computed<EnrichedRepo[]>(() => {
    const allPrsBySlug = new Map<string, number>();
    for (const pr of this.gh.pullRequests()) {
      const k = pr.repoFullName.toLowerCase();
      allPrsBySlug.set(k, (allPrsBySlug.get(k) ?? 0) + 1);
    }

    const matchingBySlug = new Map<string, PullRequestItem[]>();
    for (const pr of this.filteredPrs()) {
      const k = pr.repoFullName.toLowerCase();
      const list = matchingBySlug.get(k) ?? [];
      list.push(pr);
      matchingBySlug.set(k, list);
    }

    return this.gh.repos().map((r) => {
      const slug = r.fullName.toLowerCase();
      const totalPrs = r.isWiki ? 0 : (allPrsBySlug.get(slug) ?? 0);
      const matchingPrs = r.isWiki ? [] : (matchingBySlug.get(slug) ?? []);
      let activityAt = r.pushedAt;
      let bestMs = Date.parse(activityAt) || 0;
      for (const pr of matchingPrs) {
        const ms = Date.parse(pr.updatedAt) || 0;
        if (ms > bestMs) {
          bestMs = ms;
          activityAt = pr.updatedAt;
        }
      }
      return {
        ...r,
        matchingPrs,
        openIssues: r.isWiki ? 0 : Math.max(0, r.rawOpenIssuesCount - totalPrs),
        activityAt,
      };
    });
  });

  /** Whether the author, draft or time filter chooses which PRs are shown. */
  readonly prFiltered = computed(
    () => this.authorFilter() !== '' || this.hideDrafts() || this.changedWithin() !== 'any',
  );

  /** Repos with a push or a shown PR in the chosen time. */
  readonly recentRepos = computed<EnrichedRepo[]>(() => {
    const since = this.changedSince();
    return this.enrichedRepos().filter((r) => (Date.parse(r.activityAt) || 0) >= since);
  });

  readonly scopeCounts = computed(() => {
    const list = this.recentRepos();
    return {
      all: list.length,
      prs: list.filter((r) => r.matchingPrs.length > 0).length,
    };
  });

  readonly scopeTabs = computed<Array<{ id: ScopeFilter; label: string; count: string }>>(() => {
    const pending = !this.gh.initialized() && this.gh.loading();
    const counts = this.scopeCounts();
    return [
      { id: 'all', label: 'All', count: pending ? '...' : String(counts.all) },
      { id: 'prs', label: 'Open PRs', count: pending ? '...' : String(counts.prs) },
    ];
  });

  readonly headerColumns = computed<Array<{ label: string; thClass: string; sort?: SortField }>>(
    () => [
      { label: 'Path', thClass: '', sort: 'path' },
      { label: 'Language', thClass: 'col-fit hide-md', sort: 'language' },
      ...(this.gh.hasToken() ? [{ label: 'CI', thClass: 'col-fit center' }] : []),
      { label: 'PRs', thClass: 'num col-fit', sort: 'prs' },
      { label: 'Issues', thClass: 'num col-fit hide-md', sort: 'issues' },
      { label: 'Pushed', thClass: 'num date-col hide-xs', sort: 'pushed' },
      { label: 'Updated', thClass: 'num date-col', sort: 'updated' },
    ],
  );

  readonly visibleRepos = computed<EnrichedRepo[]>(() => {
    const scope = this.scope();
    const tokens = this.searchQuery().trim().toLowerCase().split(/\s+/).filter(Boolean);

    const prFiltered = this.prFiltered();

    // Repos come up for PRs when the search matches only PRs, or when the
    // author, draft or time filter picks PRs without a search.
    const candidates: Array<{ repo: EnrichedRepo; forPrs: boolean }> = [];

    for (const r of this.recentRepos()) {
      if (scope === 'prs' && r.matchingPrs.length === 0) continue;

      if (tokens.length === 0) {
        candidates.push({ repo: r, forPrs: prFiltered && r.matchingPrs.length > 0 });
        continue;
      }

      const repoTokenHits = tokens.map((t) => this.repoMatchesToken(r, t));
      if (repoTokenHits.every(Boolean)) {
        candidates.push({ repo: r, forPrs: false });
        continue;
      }

      const prHits = r.matchingPrs.filter((pr) =>
        tokens.every((t, i) => repoTokenHits[i] || this.prMatchesToken(pr, t)),
      );
      if (prHits.length === 0) continue;

      candidates.push({ repo: { ...r, matchingPrs: prHits }, forPrs: true });
    }

    const forPrsTotal = candidates
      .filter((c) => c.forPrs)
      .reduce((sum, c) => sum + c.repo.matchingPrs.length, 0);
    const autoOpen = forPrsTotal > 0 && forPrsTotal <= AUTO_OPEN_MAX_PRS;
    const filtered = candidates.map(({ repo, forPrs }) =>
      forPrs && autoOpen ? { ...repo, autoOpened: true } : repo,
    );

    const field = this.sortField();
    const dir = this.sortDesc() ? -1 : 1;

    return filtered.sort((a, b) => {
      const primary =
        field === 'prs'
          ? a.matchingPrs.length - b.matchingPrs.length
          : field === 'issues'
            ? a.openIssues - b.openIssues
            : field === 'language'
              ? (a.language ?? 'zzz').localeCompare(b.language ?? 'zzz')
              : field === 'pushed'
                ? (Date.parse(a.pushedAt) || 0) - (Date.parse(b.pushedAt) || 0)
                : field === 'updated'
                  ? (Date.parse(a.activityAt) || 0) - (Date.parse(b.activityAt) || 0)
                  : 0;
      return primary * dir || a.path.localeCompare(b.path) * (field === 'path' ? dir : 1);
    });
  });

  readonly totalVisiblePrs = computed(() =>
    this.visibleRepos().reduce((sum, r) => sum + r.matchingPrs.length, 0),
  );

  readonly totalVisibleIssues = computed(() =>
    this.visibleRepos().reduce((sum, r) => sum + r.openIssues, 0),
  );

  readonly totalIssues = computed(() =>
    this.enrichedRepos().reduce((sum, r) => sum + r.openIssues, 0),
  );

  readonly allExpanded = computed(() => {
    const withPrs = this.visibleRepos().filter((r) => r.matchingPrs.length > 0);
    return this.expandAll() || (withPrs.length > 0 && withPrs.every((r) => this.isExpanded(r)));
  });

  readonly rateLimitSummary = computed(() => {
    const rls = this.gh.rateLimits();
    if (!rls) return '';
    const entries: Array<[string, RateLimitInfo | undefined]> = [
      ['REST', rls.core],
      ['Search', rls.search],
      ['GraphQL', rls.graphql],
    ];
    return entries
      .filter((entry): entry is [string, RateLimitInfo] => Boolean(entry[1]))
      .map(([name, rl]) => {
        const mins = Math.max(0, Math.ceil((rl.resetEpochSec * 1000 - Date.now()) / 60000));
        return `${name} ${rl.remaining}/${rl.limit} (resets in ${mins}m)`;
      })
      .join(' / ');
  });

  ngOnInit(): void {
    this.restoreStateFromUrl();
    void this.gh.refresh();
  }

  @HostListener('window:keydown', ['$event'])
  onGlobalKeydown(ev: KeyboardEvent): void {
    const tag = (ev.target as HTMLElement | null)?.tagName;
    const inField = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

    if (ev.key === 'Escape') {
      if (this.tokenModalOpen()) {
        this.tokenModalOpen.set(false);
      } else if (this.searchQuery()) {
        this.setSearch('');
      }
      return;
    }

    if (inField || ev.metaKey || ev.ctrlKey || ev.altKey) return;

    if (ev.key === '/') {
      ev.preventDefault();
      this.searchInputRef?.nativeElement.focus();
    } else if (ev.key === 'r') {
      ev.preventDefault();
      void this.gh.refresh(true);
    } else if (ev.key === 'e') {
      ev.preventDefault();
      this.toggleExpandAll();
    }
  }

  setScope(next: ScopeFilter): void {
    this.scope.set(next);
    this.filtersChanged();
  }

  setSearch(q: string): void {
    this.searchQuery.set(q);
    this.filtersChanged();
  }

  setAuthor(author: string): void {
    this.authorFilter.set(author);
    if (author && this.scope() !== 'prs') this.scope.set('prs');
    this.filtersChanged();
  }

  setChangedWithin(within: ChangedWithin): void {
    this.changedWithin.set(within);
    this.filtersChanged();
  }

  setHideDrafts(hide: boolean): void {
    this.hideDrafts.set(hide);
    this.filtersChanged();
  }

  setHideBots(hide: boolean): void {
    this.hideBots.set(hide);
    this.filtersChanged();
  }

  /** Whether any filter that the Reset button clears is set. */
  hasFilters(): boolean {
    return (
      this.searchQuery() !== '' ||
      this.authorFilter() !== '' ||
      this.scope() !== 'all' ||
      this.changedWithin() !== 'any' ||
      this.hideDrafts()
    );
  }

  resetFilters(): void {
    this.searchQuery.set('');
    this.authorFilter.set('');
    this.scope.set('all');
    this.changedWithin.set('any');
    this.hideDrafts.set(false);
    this.filtersChanged();
  }

  toggleSort(field: SortField): void {
    if (this.sortField() === field) {
      this.sortDesc.set(!this.sortDesc());
    } else {
      this.sortField.set(field);
      this.sortDesc.set(
        field === 'prs' || field === 'issues' || field === 'pushed' || field === 'updated',
      );
    }
  }

  sortIndicator(field: SortField): string {
    return this.sortField() === field ? (this.sortDesc() ? '↓' : '↑') : '';
  }

  toggleRepoExpanded(repo: EnrichedRepo): void {
    if (this.expandAll()) {
      // Leave the mode, but keep the other repos open.
      this.expandAll.set(false);
      this.expandedRepos.set(
        new Set(
          this.visibleRepos()
            .filter((r) => r.matchingPrs.length > 0 && r.path !== repo.path)
            .map((r) => r.path),
        ),
      );
      this.collapsedAutoOpened.set(new Set([repo.path]));
      this.syncUrlParams();
      return;
    }
    this.toggleSetItem(repo.autoOpened ? this.collapsedAutoOpened : this.expandedRepos, repo.path);
  }

  onRowClick(ev: MouseEvent, repo: EnrichedRepo): void {
    if (repo.matchingPrs.length === 0) return;
    if ((ev.target as HTMLElement | null)?.closest('a, button, input, select')) return;
    if (typeof window !== 'undefined' && window.getSelection()?.toString()) return;
    this.toggleRepoExpanded(repo);
  }

  isExpanded(repo: EnrichedRepo): boolean {
    if (this.expandAll()) return true;
    return repo.autoOpened
      ? !this.collapsedAutoOpened().has(repo.path)
      : this.expandedRepos().has(repo.path);
  }

  toggleExpandAll(): void {
    if (this.allExpanded()) {
      this.expandAll.set(false);
      this.expandedRepos.set(new Set());
      this.collapsedAutoOpened.set(
        new Set(
          this.visibleRepos()
            .filter((r) => r.autoOpened)
            .map((r) => r.path),
        ),
      );
    } else {
      this.expandAll.set(true);
      this.expandedRepos.set(new Set());
      this.collapsedAutoOpened.set(new Set());
    }
    this.syncUrlParams();
  }

  markAvatarBroken(prId: number): void {
    if (this.brokenAvatars().has(prId)) return;
    const next = new Set(this.brokenAvatars());
    next.add(prId);
    this.brokenAvatars.set(next);
  }

  hasAvatar(prId: number): boolean {
    return !this.brokenAvatars().has(prId);
  }

  showRepoAlias(repo: EnrichedRepo): boolean {
    return repo.name.toLowerCase() !== repo.path.toLowerCase();
  }

  openTokenModal(): void {
    this.tokenDraft.set(this.gh.token());
    this.tokenModalOpen.set(true);
  }

  saveToken(): void {
    this.gh.setToken(this.tokenDraft());
    this.tokenModalOpen.set(false);
  }

  clearToken(): void {
    this.tokenDraft.set('');
    this.gh.setToken('');
    this.tokenModalOpen.set(false);
  }

  toggleTheme(): void {
    const next = this.theme() === 'dark' ? 'light' : 'dark';
    this.theme.set(next);
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem('toktok_theme', next);
    } catch {}
  }

  ciMeta(state: CiState): { label: string; cls: string; iconPath: string } | null {
    return CI_META[state] ?? null;
  }

  prTags(
    pr: PullRequestItem,
  ): Array<{ text: string; cls: string; style: Record<string, string> | null }> {
    const tags: Array<{
      text: string;
      cls: string;
      style: Record<string, string> | null;
    }> = [];
    const st = this.mergeStateLabel(pr);
    if (st) {
      tags.push({
        text: st.text,
        cls: st.color ? '' : st.cls,
        style: st.color ? this.labelStyle(st.color) : null,
      });
    }
    for (const lbl of pr.labels) {
      tags.push({ text: lbl.name, cls: '', style: this.labelStyle(lbl.color) });
    }
    return tags;
  }

  labelStyle(rawHex: string): Record<string, string> {
    const clean = /^[0-9a-fA-F]{6}$/.test(rawHex) ? rawHex : '6e7781';
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);

    if (this.theme() === 'light') {
      const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
      return {
        'background-color': `#${clean}`,
        color: lum > 0.6 ? '#1f2328' : '#ffffff',
        'border-color': lum > 0.8 ? 'rgba(31, 35, 40, 0.24)' : 'rgba(31, 35, 40, 0.08)',
      };
    }

    const rn = r / 255;
    const gn = g / 255;
    const bn = b / 255;
    const max = Math.max(rn, gn, bn);
    const min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    if (l < 0.18) {
      return {
        'background-color': 'rgba(175, 184, 193, 0.15)',
        color: '#d0d7de',
        'border-color': 'rgba(208, 215, 222, 0.35)',
      };
    }

    let h = 0;
    let s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      h =
        max === rn
          ? ((gn - bn) / d + (gn < bn ? 6 : 0)) * 60
          : max === gn
            ? ((bn - rn) / d + 2) * 60
            : ((rn - gn) / d + 4) * 60;
    }

    return {
      'background-color': `rgba(${r}, ${g}, ${b}, 0.18)`,
      color: `hsl(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(Math.max(l * 100, 70))}%)`,
      'border-color': `rgba(${r}, ${g}, ${b}, 0.42)`,
    };
  }

  /** "shown/total", or just the total if the filters hide nothing. */
  ofTotal(shown: number, total: number): string {
    return shown === total ? `${total}` : `${shown}/${total}`;
  }

  relativeTime(iso: string): string {
    if (!iso) return '';
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) return '';
    const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (sec < 60) return '<1m';
    const mins = Math.floor(sec / 60);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    return days < 30 ? `${days}d` : iso.slice(0, 10);
  }

  private mergeStateLabel(
    pr: PullRequestItem,
  ): { text: string; cls: string; color?: string } | null {
    const hasDraftLabel = pr.labels.some((l) => l.name.toLowerCase() === 'draft');
    switch (pr.mergeState) {
      case 'CLEAN':
        return { text: 'clean', cls: 'status-ok' };
      case 'BLOCKED':
        return { text: 'blocked', cls: 'status-warn' };
      case 'BEHIND':
        return { text: 'behind', cls: 'status-warn' };
      case 'DIRTY':
        return { text: 'conflict', cls: 'status-err' };
      case 'UNSTABLE':
        return { text: 'failing', cls: 'status-err' };
      case 'DRAFT':
        return hasDraftLabel ? null : { text: 'draft', cls: '', color: '6e7781' };
      default:
        return pr.draft && !hasDraftLabel ? { text: 'draft', cls: '', color: '6e7781' } : null;
    }
  }

  private toggleSetItem<T>(sig: WritableSignal<Set<T>>, value: T): void {
    const next = new Set(sig());
    if (next.has(value)) next.delete(value);
    else next.add(value);
    sig.set(next);
  }

  private repoMatchesToken(r: EnrichedRepo, token: string): boolean {
    return (
      r.path.toLowerCase().includes(token) ||
      r.name.toLowerCase().includes(token) ||
      (r.language?.toLowerCase().includes(token) ?? false)
    );
  }

  private prMatchesToken(pr: PullRequestItem, token: string): boolean {
    const mergeLabel = this.mergeStateLabel(pr)?.text.toLowerCase() ?? '';
    return (
      pr.title.toLowerCase().includes(token) ||
      `#${pr.number}`.includes(token) ||
      pr.author.toLowerCase().includes(token) ||
      (mergeLabel !== '' && mergeLabel.includes(token)) ||
      pr.labels.some((lbl) => lbl.name.toLowerCase().includes(token))
    );
  }

  private detectInitialTheme(): 'light' | 'dark' {
    if (typeof document !== 'undefined') {
      const attr = document.documentElement.getAttribute('data-theme');
      if (attr === 'dark' || attr === 'light') return attr;
    }
    return 'light';
  }

  private restoreStateFromUrl(): void {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const scope = params.get('scope');
    if (scope === 'all' || scope === 'prs') this.scope.set(scope);
    const author = params.get('author');
    if (author) this.authorFilter.set(author);
    const q = params.get('q');
    if (q) this.searchQuery.set(q);
    const changed = params.get('changed');
    if (isChangedWithin(changed)) this.changedWithin.set(changed);
    if (params.get('drafts') === 'hide') this.hideDrafts.set(true);
    if (params.get('expand') === 'all') this.expandAll.set(true);
  }

  /** Reopen repos that came up for PRs, and update the URL. */
  private filtersChanged(): void {
    this.collapsedAutoOpened.set(new Set());
    this.syncUrlParams();
  }

  private syncUrlParams(): void {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams();
    if (this.scope() !== 'all') params.set('scope', this.scope());
    if (this.authorFilter()) params.set('author', this.authorFilter());
    if (this.searchQuery().trim()) params.set('q', this.searchQuery().trim());
    if (this.changedWithin() !== 'any') params.set('changed', this.changedWithin());
    if (this.hideDrafts()) params.set('drafts', 'hide');
    if (this.expandAll()) params.set('expand', 'all');
    const qs = params.toString();
    window.history.replaceState(
      null,
      '',
      window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash,
    );
  }
}
