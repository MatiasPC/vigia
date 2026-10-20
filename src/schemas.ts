import { z } from "zod";
import {
  MAX_COMPONENTS_PER_UPSERT,
  MAX_COMPONENT_DESCRIPTION,
  MAX_COMPONENT_PATHS,
  MAX_TOKEN_LABEL,
} from "./config";

const NAME_RE = /^[a-z0-9][a-z0-9._:/-]*$/;

function nameSchema(what: string) {
  return z
    .string()
    .trim()
    .toLowerCase()
    .min(1, `${what} is required, e.g. 'web', 'api', 'bot', 'edge', 'cron'`)
    .max(80, `${what} must be at most 80 characters`)
    .regex(
      NAME_RE,
      `${what} must be lowercase letters, digits and . _ : / - (starting with a letter or digit), e.g. 'web', 'api', 'bot', 'edge', 'cron'`,
    );
}

export const serviceName = nameSchema("service");
export const componentName = nameSchema("component");

function httpUrl(what: string) {
  const message = `${what} must be an http(s) URL, e.g. 'https://adp-crm.vercel.app'`;
  return z.url({ error: message }).refine((u) => /^https?:\/\//i.test(u), { error: message });
}
const projectUrl = httpUrl("url");
const repoUrl = httpUrl("repo_url");

export const ProjectCreate = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "slug must be lowercase letters, digits and dashes, e.g. 'adp' or 'turnos-medicos'"),
  name: z.string().trim().min(1, "name is required, e.g. 'ADP CRM'").max(100),
  description: z.string().max(500).optional(),
  url: projectUrl.optional(),
  repo_url: repoUrl.optional(),
});

export const ProjectPatch = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(500).nullable().optional(),
  url: projectUrl.nullable().optional(),
  repo_url: repoUrl.nullable().optional(),
});

export const TokenCreate = z.object({
  label: z.string().trim().min(1).max(MAX_TOKEN_LABEL, `label must be at most ${MAX_TOKEN_LABEL} characters`).default("default"),
});

export const ComponentInput = z.object({
  service: serviceName,
  component: componentName,
  description: z
    .string()
    .min(1, "description is required: say in one line what this component does")
    .max(MAX_COMPONENT_DESCRIPTION, `description must be at most ${MAX_COMPONENT_DESCRIPTION} characters`),
  paths: z.array(z.string().min(1).max(300)).max(MAX_COMPONENT_PATHS).optional(),
});

export const ComponentsUpsert = z.object({
  components: z.array(ComponentInput).min(1, "send at least one component").max(MAX_COMPONENTS_PER_UPSERT),
});

const KEY_REQUIRED = "service and component query params are required, e.g. ?service=web&component=home";
export const ComponentKey = z.object({
  service: z.string({ error: KEY_REQUIRED }).pipe(serviceName),
  component: z.string({ error: KEY_REQUIRED }).pipe(componentName),
});

export const EventIn = z.object({
  project: z.string().optional(),
  service: serviceName,
  component: componentName,
  type: z.enum(["error", "log"], {
    error: (iss) =>
      iss.input === "heartbeat" ? "heartbeats are not events; see /integrate.md" : "type must be 'error' or 'log'",
  }),
  severity: z.enum(["info", "warning", "error", "critical"], { error: "severity must be one of info, warning, error, critical" }).optional(),
  message: z.string({ error: "message is required: say what went wrong in one line" }).min(1, "message is required: say what went wrong in one line"),
  stack: z.string().optional(),
  ref: z.string().max(64).optional(),
  environment: z.string().max(32).optional(),
  release: z.string().max(64).optional(),
  occurred_at: z.iso
    .datetime({ offset: true, error: "occurred_at must be an ISO-8601 timestamp, e.g. '2026-10-20T16:09:42Z'" })
    .optional(),
  metadata: z.record(z.string(), z.unknown(), { error: "metadata must be a flat object, e.g. {\"path\":\"/api/x\"}" }).optional(),
});
export type EventInput = z.infer<typeof EventIn>;
