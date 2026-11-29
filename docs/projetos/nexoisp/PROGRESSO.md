# NexoISP — progresso

Projeto reaberto no AC em 29/11/2026, a partir do ramo `teste/ondas-1-4` (commit `5ff9a0a`), com a equipe `equilibrado`.

## Rodadas de verificação

- `0a246818` (29/11, 11:10 UTC): parada. Três erros do próprio AC apareceram nela e foram corrigidos e promovidos em `adb67707`:
  - falso alarme de segredo no relatório (`VERIFY_SECRET_IN_REPORT`);
  - listas vindas como texto JSON (`MODULE_EXAM_RESPONSE_INVALID`);
  - exame morto contando como em andamento (`VERIFY_ALREADY_RUNNING`).
- `6fbf7b37` (29/11, 14:44 UTC): em andamento.

## Cota

- COTA 29/11 14:43 UTC: a conta Codex (`4edff80b`) chegou ao limite de uso durante o módulo 2. Boa parte da cota tinha ido nas respostas recusadas da rodada anterior. Pela fila de reservas, o exame passou para a Max.
