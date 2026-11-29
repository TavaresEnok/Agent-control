-- Verification round (src/verification-round.ts): the project's manager runs the ten verification modules in ordered phases,
-- hands the findings to the normal plan flow and re-checks only what the corrections touched. One open round per project.
-- Each step is one module (or one correction batch) of one phase; the primary key makes a step unique per round, so a
-- restart never schedules the same module twice for the same phase. A round that ends with a module never examined is
-- 'incomplete', never 'done'. Additive: no existing table changes.
CREATE TABLE ac_verification_rounds (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES ac_projects,
  principal_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'paused', 'done', 'incomplete', 'stopped')),
  phase text NOT NULL CHECK (phase IN ('modulos', 'correcoes', 'reverificacao', 'design', 'correcoes-design', 'reverificacao-final', 'fim')),
  pause_reason text CHECK (pause_reason IS NULL OR pause_reason ~ '^[A-Z][A-Z0-9_]{0,79}$'),
  resume_after timestamptz,
  force_design boolean NOT NULL DEFAULT false,
  skip_design boolean NOT NULL DEFAULT false,
  design_url text CHECK (design_url IS NULL OR length(design_url) <= 2048),
  base_commit text CHECK (base_commit IS NULL OR base_commit ~ '^[a-f0-9]{40}$'),
  correction_base_commit text CHECK (correction_base_commit IS NULL OR correction_base_commit ~ '^[a-f0-9]{40}$'),
  design_base_commit text CHECK (design_base_commit IS NULL OR design_base_commit ~ '^[a-f0-9]{40}$'),
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  CHECK ((status IN ('done', 'incomplete', 'stopped')) = (finished_at IS NOT NULL))
);
CREATE UNIQUE INDEX ac_verification_rounds_open ON ac_verification_rounds(project_id) WHERE status IN ('active', 'paused');

CREATE TABLE ac_verification_round_steps (
  round_id uuid NOT NULL REFERENCES ac_verification_rounds ON DELETE CASCADE,
  phase text NOT NULL CHECK (phase IN ('modulos', 'correcoes', 'reverificacao', 'design', 'correcoes-design', 'reverificacao-final')),
  module text NOT NULL CHECK (module IN ('seguranca', 'qa', 'arquitetura', 'dependencias', 'banco', 'prontidao', 'desempenho',
    'documentacao', 'conformidade', 'design')),
  kind text NOT NULL CHECK (kind IN ('exame', 'reverificacao', 'correcao')),
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  status text NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed', 'skipped', 'unavailable')),
  seat_account text CHECK (seat_account IS NULL OR length(seat_account) <= 200),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- The child runs in its own transient user unit (it survives a gateway restart); pid is the fallback without systemd.
  unit text CHECK (unit IS NULL OR unit ~ '^ac-rodada-[a-z0-9-]{1,120}$'),
  pid integer CHECK (pid IS NULL OR pid > 0),
  run_id uuid,
  outcome text CHECK (outcome IS NULL OR outcome ~ '^[A-Z][A-Z0-9_]{0,79}$'),
  not_before timestamptz,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  launched_at timestamptz,
  finished_at timestamptz,
  PRIMARY KEY (round_id, phase, module)
);
CREATE INDEX ac_verification_round_steps_running ON ac_verification_round_steps(status) WHERE status = 'running';
