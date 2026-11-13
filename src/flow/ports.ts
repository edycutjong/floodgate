/**
 * What the core flow needs from Jira/JSM. `src/jira/port.ts` implements it over the REST client; tests use
 * `test/support/fake-jira.ts`, which can inject 429s, 5xx, lost responses and late commits. Every method throws
 * `JiraError` (outcome OK | RETRY | UNKNOWN | FATAL) on failure.
 */
import type { StatusCategory } from '../core/types';

export interface IssueLinkInfo {
  typeName: string;
  otherKey: string;
  /** 'inward' = this issue is on the inward side ("is caused by" otherKey). */
  direction: 'inward' | 'outward';
}

export interface IssueSnapshot {
  key: string;
  /** Stable issue id (keys change when an issue moves projects). Absent in some fakes: callers fall back to the key. */
  id?: string;
  projectId: string;
  summary: string;
  description: string;
  statusId: string;
  statusCategory: StatusCategory;
  /** Request type id (σ); null when the issue is not a portal request (the internal parent). */
  serviceKey: string | null;
  labels: string[];
  links: IssueLinkInfo[];
  updatedMs: number;
  createdMs: number;
  orgs: { id: string; name: string }[];
  reporter: { accountId: string; displayName: string; accountType: 'atlassian' | 'customer' | 'app' | 'unknown' };
}

export interface CommentInfo {
  id: string;
  text: string;
  createdMs: number;
  authorId: string;
  /** 'atlassian' = a licensed user (an agent); 'customer' = portal customer; 'app' = an app (Floodgate itself). */
  authorType: 'atlassian' | 'customer' | 'app' | 'unknown';
  public: boolean;
}

export interface StatusChange {
  atMs: number;
  authorType: 'atlassian' | 'customer' | 'app' | 'unknown';
  fromId: string;
  toId: string;
}

export interface TransitionInfo {
  id: string;
  name: string;
  toStatusId: string;
  toStatusCategory: StatusCategory;
  /** Screen fields the transition needs (only a required Resolution is ever filled), passed back to transition(). */
  fields?: Record<string, unknown>;
}

export interface JiraPort {
  getIssue(key: string): Promise<IssueSnapshot>;
  /** Batch read by key (JQL `key in (…)`, chunked); missing keys are simply absent. */
  getIssues(keys: readonly string[]): Promise<IssueSnapshot[]>;
  /** The preview universe: the project's issues created at or after `sinceMs`, paged until exhausted. */
  searchIssues(projectId: string, sinceMs: number): Promise<IssueSnapshot[]>;
  /** Issues in the project carrying `label` (JQL), oldest first. */
  findByLabel(projectId: string, label: string): Promise<string[]>;
  createIssue(input: { projectId: string; issueTypeId: string; summary: string; description: string; labels: string[] }): Promise<string>;
  /** Parent is the outward side ("causes"), the request the inward side ("is caused by"). */
  createLink(typeName: string, parentKey: string, childKey: string): Promise<void>;
  listComments(key: string): Promise<CommentInfo[]>;
  /** Public reply on the customer's own request (visible on the portal). Returns the comment id. */
  postPublicComment(key: string, text: string): Promise<string>;
  /** Internal note (agents only). */
  postInternalComment(key: string, text: string): Promise<string>;
  getTransitions(key: string): Promise<TransitionInfo[]>;
  transition(key: string, transitionId: string, fields?: Record<string, unknown>): Promise<void>;
  setProperty(key: string, name: string, value: unknown): Promise<void>;
  statusChanges(key: string): Promise<StatusChange[]>;
}
