export function eventFor(scenario: "failure" | "critical" | "noise"): {
  environment: "production";
  service: "api";
  component: "checkout" | "preview";
  type: "error";
  severity: "error" | "critical";
  message: string;
  release: string;
  stack?: string;
};
