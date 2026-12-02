# NexoISP — progresso

Projeto reaberto no AC em 29/11/2026, a partir do ramo `teste/ondas-1-4` (commit `5ff9a0a`), com a equipe `equilibrado`.

## Rodadas de verificação

- `0a246818` (29/11, 11:10 UTC): parada. Três erros do próprio AC apareceram nela e foram corrigidos e promovidos em `adb67707`:
  - falso alarme de segredo no relatório (`VERIFY_SECRET_IN_REPORT`);
  - listas vindas como texto JSON (`MODULE_EXAM_RESPONSE_INVALID`);
  - exame morto contando como em andamento (`VERIFY_ALREADY_RUNNING`).
- `6fbf7b37` (29/11, 14:44 UTC): pausada às 18:37 pelo disjuntor. Motivos:
  - o módulo 1 falhou duas vezes com `VERIFY_SECRET_IN_REPORT`, porque os relatórios em markdown recusavam em vez de mascarar (correção em andamento);
  - o QA parou por limite de cota do Codex ou do ajust;
  - o banco parou depois de 3 falhas nativas seguidas na Max, sem relação com cota.

## Cota

- COTA 29/11 14:43 UTC: a conta Codex (`4edff80b`) chegou ao limite de uso durante o módulo 2. Boa parte da cota tinha ido nas respostas recusadas da rodada anterior. Pela fila de reservas, o exame passou para a Max.
- COTA 29/11 18:22 UTC: o QA parou com `PROVIDER_USAGE_LIMIT` na conta do Codex ou na do ajust (confirmador). Segundo o titular, só essas duas esgotaram hoje; a Max não esgotou nenhuma vez.
- 29/11 18:37 UTC: o banco parou depois de 3 `EXECUTION_NATIVE_FAILED` seguidas na Max (`85790410`), que era a reserva do ajust esgotado. A causa não é cota, e o worker não registrou detalhes.
- COTA 30/11 ~16:56 UTC: o ajust (`de7d4c47`) chegou ao limite durante o módulo 1. O exame seguiu na Max (`85790410`) e continuou do diário. O ajust é tentado de novo a cada 15 minutos.
- COTA 01/12 ~15:13 UTC: o Codex (`4edff80b`) esgotou durante as correções da rodada `6fbf7b37`. Os programadores passam para a reserva do combo (ajust, Gemini e por último a Max).
- COTA 01/12 ~15:22 UTC: Max e ajust chegaram ao limite nas correções e voltaram às 17:10 UTC. O Codex só volta em 06/12 às 04:05 UTC; a marca de esgotada dele foi estendida até essa hora. O Gemini pede login de novo (`auth_required`).
- 01/12 15:31–17:26 UTC: as correções pararam. Os pedidos ficaram na fila de capacidade e a fila não foi acordada quando a cota voltou. O gateway foi reiniciado às 17:26 e o trabalho voltou. 27 correções falharam por cota em vez de esperar.
- 02/12 10:22 UTC: NexoISP despausado e rodada `6fbf7b37` retomada (fase de correções). 36 planos aprovados com duas tarefas no mesmo arquivo (`NATIVE_PLAN_SCOPE_OVERLAP`) travavam o gerente: fechados como `proposal.refused`, sem execução perdida; podem ser replanejados.
- 02/12 11:37 UTC: promovido `7d3ac9d9` (retomada dos 142 planos estacionados que nunca começaram, sem fila travada). 11:38 o ajust voltou a programar. Codex fora até 06/12 04:05 UTC; Gemini pede login (`auth_required`).
- 02/12 16:33 UTC: titular informou a volta do Codex e do ajust; marcas de cota liberadas (`releasePersonalAccount`) e NexoISP despausado. 16:36 o Codex programa (gpt-6.2-sol) e 16:38 o ajust também (Sonnet 5.5); o job do ajust que esperava a cota retomou e terminou.
- 02/12 17:01 UTC: o Codex programador falhava sempre (`NATIVE_FINALIZER_SCOPE_MISMATCH`, nenhum arquivo gravado) porque o AppArmor do host bloqueava o sandbox `bwrap` (`kernel.apparmor_restrict_unprivileged_userns=1`). O titular instalou /etc/apparmor.d/bwrap; às 17:02 o primeiro job do Codex programador concluiu. Codex de volta aos programadores do combo equilibrado.
- 02/12 20:29–21:14 UTC (Parte 1 — ordem do titular):
  - Promovido `0ae4621f` (sobre `761716b5`, modelo Gemini por conta com `@geminiplus` / `gemini-4-hydrogen` e ressalvas de documentação fechadas; suíte completa 412/412, 2.470 testes).
  - Contas vivas atualizadas: Gemini Plus (`72242467`, Hydrogen) e Gemini Neon (`5ea26b79`, Neon) compartilhadas com `NexoISP`; `@gemini` apontado para Gemini Neon; Gemini antiga (`30962cc3`) desabilitada via `account-remove --sim`; combo `equilibrado` aplicado em `NexoISP` e `ispagent` (7 programadores por contexto, Max `@reserva` fora de revisor/QA/programadores/exames).
  - Promovido `e8eb6881` (`22ed6cc9` + `e8eb6881`: reserva do gerente `claude-opus-5-5 medium` no `@claude`, regras da Max atualizadas em `AGENTS.md` e `docs/USO-PESSOAL.md`, e limpeza segura de `trustedWorkspaces` da pasta de login do `agy` sem deixar conta/home órfã em `src/account-add.ts`; suíte completa 412/412, 2.471 testes). Reserva Opus `@claude` aplicada ao gerente no combo `equilibrado`.
- 02/12 (Parte 2 — economia de cota, QA por modelo mantido ativo):
  - `230f9cc6`: rebase serializado antes do primeiro QA e da primeira revisão quando a base já andou.
  - `7d2274a0`: correção incremental no mesmo ramo após recusa do revisor, com teto (`1..2`), estacionamento e aviso ao titular.
  - `b5724772`: agrupamento de achados do mesmo arquivo em lotes de até 5 por plano de correção (separando `dependencias`).
  - `f8c504db`: revisor por regra fixa de risco (`src/review-risk.ts`), com família/conta distinta do autor no comum e fallback Opus no `@claude` para alto risco (sem usar Max `@reserva`).
  - `0473f553`: desduplicação de avisos `intent.held` por `(context_id, intentId, code)` entre reinícios.
  - NexoISP (`71a979e7`, rodada `6fbf7b37`) mantido **pausado** aguardando liberação do titular.
