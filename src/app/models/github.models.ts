export type ScopeFilter = 'all' | 'prs';
export type SortField = 'path' | 'pushed' | 'updated' | 'prs' | 'issues' | 'language';
export type CiState = 'SUCCESS' | 'FAILURE' | 'PENDING' | 'UNKNOWN';
export type RateLimitBucket = 'core' | 'search';

export type PrMergeState =
  'CLEAN' | 'BLOCKED' | 'BEHIND' | 'DIRTY' | 'UNSTABLE' | 'DRAFT' | 'UNKNOWN';

export interface PrLabel {
  name: string;
  color: string;
}

export interface PullRequestItem {
  id: number;
  number: number;
  title: string;
  htmlUrl: string;
  repoFullName: string;
  author: string;
  authorAvatarUrl: string;
  isBot: boolean;
  draft: boolean;
  pushedAt: string;
  updatedAt: string;
  labels: PrLabel[];
  mergeState: PrMergeState;
}

export interface StackEntrySpec {
  path: string;
  owner: string;
  repo: string;
  isWiki: boolean;
}

export interface RepoItem {
  path: string;
  isWiki: boolean;
  name: string;
  fullName: string;
  owner: string;
  htmlUrl: string;
  description: string;
  language: string | null;
  defaultBranch: string;
  pushedAt: string;
  rawOpenIssuesCount: number;
  ciState: CiState;
}

export interface EnrichedRepo extends RepoItem {
  matchingPrs: PullRequestItem[];
  openIssues: number;
  activityAt: string;
  matchedByPr?: boolean;
}

export interface RateLimitInfo {
  remaining: number;
  limit: number;
  resetEpochSec: number;
}
