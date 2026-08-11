import { sha256 } from "../canonical";

/**
 * AC-10G-4 keeps notification pagination off the generic aggregate JSON scan.
 * Separate partial indexes preserve an efficient order for every supported
 * project/state filter combination without indexing unrelated aggregates.
 */
export const ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_SQL = `
CREATE INDEX aggregate_states_assistant_notification_created_v11
ON aggregate_states(
  json_extract(payload_json, '$.createdAt') DESC,
  aggregate_id DESC
)
WHERE aggregate_type = 'assistant-notification';

CREATE INDEX aggregate_states_assistant_notification_state_v11
ON aggregate_states(
  state,
  json_extract(payload_json, '$.createdAt') DESC,
  aggregate_id DESC
)
WHERE aggregate_type = 'assistant-notification';

CREATE INDEX aggregate_states_assistant_notification_project_v11
ON aggregate_states(
  json_extract(payload_json, '$.source.projectId'),
  json_extract(payload_json, '$.createdAt') DESC,
  aggregate_id DESC
)
WHERE aggregate_type = 'assistant-notification';

CREATE INDEX aggregate_states_assistant_notification_project_state_v11
ON aggregate_states(
  json_extract(payload_json, '$.source.projectId'),
  state,
  json_extract(payload_json, '$.createdAt') DESC,
  aggregate_id DESC
)
WHERE aggregate_type = 'assistant-notification';
`;

export const ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_CHECKSUM = sha256(
  ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_SQL,
);

export const ASSISTANT_NOTIFICATION_INDEX_SCHEMA_V11_REQUIRED_OBJECTS =
  Object.freeze([
    "aggregate_states_assistant_notification_created_v11",
    "aggregate_states_assistant_notification_state_v11",
    "aggregate_states_assistant_notification_project_v11",
    "aggregate_states_assistant_notification_project_state_v11",
  ] as const);
