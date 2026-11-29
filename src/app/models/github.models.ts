export type ScopeFilter = 'all' | 'prs';
export type ChangedWithin = 'any' | 'day' | 'week' | 'month';
export type SortField = 'path' | 'pushed' | 'updated' | 'prs' | 'issues' | 'language';
/** STARVED: CI didn't fail, but some jobs were cancelled before they got a runner. */
export type CiState = 'SUCCESS' | 'FAILURE' | 'PENDING' | 'STARVED' | 'UNKNOWN';
export type RateLimitBucket = 'core' | 'search' | 'graphql';

export type PrMergeState =
  'CLEAN' | 'BLOCKED' | 'BEHIND' | 'DIRTY' | 'UNSTABLE' | 'DRAFT' | 'UNKNOWN';

export interface PrLabel {
  name: string;
  color: string;
}

export interface PullRequestItem {
  id: number;
  /** The ID for GraphQL. */
  nodeId: string;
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
  ciState: CiState;
  /** The failed CI job, or '' if none failed or it isn't known. */
  ciUrl: string;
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
  /** The ID for GraphQL, or '' if the org's repo list didn't have the repo. */
  nodeId: string;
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
  /** The failed CI job, or '' if none failed or it isn't known. */
  ciUrl: string;
}

export interface EnrichedRepo extends RepoItem {
  matchingPrs: PullRequestItem[];
  openIssues: number;
  activityAt: string;
  autoOpened?: boolean;
}

export interface RateLimitInfo {
  remaining: number;
  limit: number;
  resetEpochSec: number;
}
