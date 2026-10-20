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

const optionalUrl = z.url({ error: "must be a full URL, e.g. 'https://example.com'" });

export const ProjectCreate = z.object({
  slug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "slug must be lowercase letters, digits and dashes, e.g. 'adp' or 'turnos-medicos'"),
  name: z.string().trim().min(1, "name is required, e.g. 'ADP CRM'").max(100),
  description: z.string().max(500).optional(),
  url: optionalUrl.optional(),
  repo_url: optionalUrl.optional(),
});

export const ProjectPatch = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().max(500).nullable().optional(),
  url: optionalUrl.nullable().optional(),
  repo_url: optionalUrl.nullable().optional(),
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

export const ComponentKey = z.object({ service: serviceName, component: componentName });
