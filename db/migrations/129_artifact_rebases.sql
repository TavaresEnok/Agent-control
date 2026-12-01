CREATE TABLE IF NOT EXISTS ac_artifact_rebases(
  artifact_id uuid PRIMARY KEY REFERENCES ac_artifacts(id),
  source_artifact_id uuid NOT NULL REFERENCES ac_artifacts(id),
  context_id uuid NOT NULL REFERENCES ac_contexts(id),
  intent_id uuid NOT NULL REFERENCES ac_intents(id),
  target_ref text NOT NULL,
  attempt integer NOT NULL CHECK(attempt >= 1 AND attempt <= 10),
  source_base_id text NOT NULL,
  new_base_id text NOT NULL,
  manager_epoch bigint NOT NULL,
  rebase_digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(source_artifact_id, attempt)
);

CREATE INDEX IF NOT EXISTS ac_artifact_rebases_intent_id_idx
  ON ac_artifact_rebases (intent_id);

DROP TRIGGER IF EXISTS ac_artifact_rebase_immutable ON ac_artifact_rebases;
CREATE TRIGGER ac_artifact_rebase_immutable BEFORE UPDATE OR DELETE ON ac_artifact_rebases
FOR EACH ROW EXECUTE FUNCTION ac_reject_policy_mutation();
