CREATE INDEX IF NOT EXISTS ac_audit_context_kind_id_idx
  ON ac_audit (context_id, kind, id);

CREATE INDEX IF NOT EXISTS ac_audit_kind_id_idx
  ON ac_audit (kind, id);

CREATE INDEX IF NOT EXISTS ac_intents_context_parent_created_idx
  ON ac_intents (context_id, parent_intent_id, created_at);

CREATE INDEX IF NOT EXISTS ac_intents_context_state_idx
  ON ac_intents (context_id, state);

CREATE INDEX IF NOT EXISTS ac_artifacts_intent_id_idx
  ON ac_artifacts (intent_id);
