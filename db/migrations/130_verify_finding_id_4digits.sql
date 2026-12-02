-- Allow 4-digit finding identifiers (ACH-001..ACH-9999) so combined collector + examiner reports above 999 findings persist cleanly.
ALTER TABLE ac_verify_findings
  DROP CONSTRAINT IF EXISTS ac_verify_findings_achado_id_check;

ALTER TABLE ac_verify_findings
  ADD CONSTRAINT ac_verify_findings_achado_id_check
  CHECK (achado_id ~ '^ACH-[0-9]{3,4}$');
