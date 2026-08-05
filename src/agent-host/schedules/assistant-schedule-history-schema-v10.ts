import { sha256 } from "../canonical";

/**
 * AC-10G-3 schema v10 adds one immutable, non-covering partial index for the
 * Schedule history page and cumulative provenance reads. The predicate keeps
 * unrelated outbox traffic out of the index while sequence provides a stable
 * tie-breaker for integrity inspection.
 */
export const ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL = `
CREATE INDEX outbox_events_assistant_schedule_history_v10
ON outbox_events(aggregate_id, aggregate_version, sequence)
WHERE aggregate_type = 'assistant-schedule';
`;

export const ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_CHECKSUM = sha256(
  ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_SQL,
);

/**
 * Fingerprint of the exact cumulative schema-v9 image after applying the v10
 * SQL above. This is intentionally pinned independently from the migration
 * manifest so the offline upgrader can verify its target before a schema-v10
 * Host is ever started.
 */
export const ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_FINGERPRINT =
  "b17a42925fd64eaed15903f070816ef6743316e3f473cde2a8c2bf537725a65c";

export const ASSISTANT_SCHEDULE_HISTORY_SCHEMA_V10_REQUIRED_OBJECTS =
  Object.freeze([
    "outbox_events_assistant_schedule_history_v10",
  ] as const);
