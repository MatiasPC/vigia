import type { Severity } from "../lib/severity";

export interface IssueTouch {
  issueId: string;
  projectId: string;
  isNew: boolean;
  /** This batch reopened a resolved issue. */
  isRegressed: boolean;
  isEscalated: boolean;
  fingerprint: string;
  environment: string | null;
  service: string;
  component: string;
  severity: Severity;
  source: "server" | "browser";
  title: string;
  eventCount: number;
  firstSeen: string;
  lastSeen: string;
  release: string | null;
}
export interface MonitorChange {
  monitorId: string;
  projectId: string;
  name: string;
  url: string;
  state: "down" | "up";
  reason: string | null;
  issueId: string | null;
  at: string;
}
export type PendingAlert =
  | { kind: "issue"; touch: IssueTouch }
  | { kind: "monitor"; change: MonitorChange }
  | { kind: "hub_budget"; day: string; budget: number };
