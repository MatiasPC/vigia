// Tunable limits live here, one constant each. Populated by later tasks.
export const MAX_COMPONENTS_PER_UPSERT = 100;
export const MAX_COMPONENT_PATHS = 20;
export const MAX_COMPONENT_DESCRIPTION = 300;
export const MAX_TOKEN_LABEL = 40;

// Event ingestion limits.
export const MAX_BATCH_EVENTS = 50;
export const MAX_BODY_BYTES = 262144;
export const MAX_MESSAGE_CHARS = 1024;
export const MAX_STACK_CHARS = 16384;
export const MAX_METADATA_BYTES = 4096;
export const MAX_STORED_PER_FINGERPRINT_HOUR = 20;
export const MAX_ENVIRONMENT_CHARS = 32;
export const MAX_RELEASE_CHARS = 64;
export const MAX_REF_CHARS = 64;

// Storm protection, sized to the D1 / Workers free quotas (about 100k rows written and 100k requests a day).
export const RATE_LIMIT_PER_MINUTE = 60; // accepted events per minute per project
export const DAILY_EVENT_BUDGET = 2000; // accepted events per project per UTC day
export const CLOCK_FUTURE_TOLERANCE_MS = 5 * 60_000;
export const CLOCK_PAST_WINDOW_MS = 7 * 86_400_000;
