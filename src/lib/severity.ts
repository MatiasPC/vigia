export const SEVERITIES = ["info", "warning", "error", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

const RANK: Record<Severity, number> = { info: 1, warning: 2, error: 3, critical: 4 };

export function severityRank(s: Severity): number {
  return RANK[s];
}

export function severityFromRank(rank: number): Severity {
  return SEVERITIES[Math.min(Math.max(rank, 1), 4) - 1]!;
}
