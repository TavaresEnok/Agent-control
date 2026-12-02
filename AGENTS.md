# Regras do Agent Control

Só regras vigentes. Regra nova do titular substitui a antiga no mesmo lugar, sem empilhar seção nem histórico. Ordens, relatórios e progresso de rodadas encerradas ficam fora do repositório, em `/home/app/arquivo-agent-control/`, e no histórico do git. O teste `tests/agents-rules.test.ts` confere este arquivo.

## Papéis (valem para qualquer projeto)

- **Gerente:** uma sessão só. Escreve as ordens, distribui o trabalho e junta os ramos num worktree de integração (`git worktree add` + `git worktree lock`), nunca no checkout vivo. Roda a suíte completa (`node scripts/test-ci.mjs`) e as provas Docker localmente, promove para a instalação viva e mantém o progresso do projeto. Não cria outros gerentes.
- **Trabalhadores:** escrevem código, cada um no seu worktree, com itens que não tocam os mesmos arquivos. Por padrão, um trabalhador por vez, com esforço `medium`. Mais trabalhadores ou esforço `high` só a pedido do titular.
- **Revisor:** só leitura, em sessão nova, qualquer provedor. Recebe a ordem e o diff, nunca a conclusão do autor, e roda só os testes do diff. No máximo 2 rodadas de revisão por item. Depois disso, o gerente julga e registra o que sobrar como ressalva.
- **Examinador dos módulos:** sempre pelo caminho do produto; a rodada é comandada pelo gerente do produto (`personal:rodada`), com a equipe de `examTeam` (`src/exam-team.ts`).
  - Módulos 1 (segurança), 5 (banco) e 9 (LGPD e licenças): Sonnet 5.5 `medium` no ajust (`@claude`).
  - Módulos 2, 3, 4, 6, 7 e 8: Codex Sol 6.2 (`gpt-6.2-sol`) `medium`.
  - Confirmação pela outra conta, em sessão nova: Codex onde o ajust examina, Sonnet 5.5 `medium` no ajust onde o Codex examina. Achado alto ainda ganha a segunda opinião do Opus 5.5 `medium`, em outra sessão. Sem cota em nenhuma outra conta, a conta que examinou confirma em sessão nova, com outro perfil, em vez de esperar.
  - Design (módulo 10): Opus 5.5 `medium` na Max (`@reserva`), para criar, examinar e revisar.
  - Um trabalhador por módulo. Reserva na ordem: a própria conta; nos módulos do Codex, depois o ajust (`@claude`, Sonnet 5.5 `medium`). O Gemini fica fora dos exames. O ajust não fica parado com cota sobrando.

## Modelos

- Use só modelos com cota, do mais barato ao mais caro. Erro de cota (429, limite de uso, 402) passa para o próximo da fila.
- A fila padrão é Claude Code no login dedicado da conta Max (`CLAUDE_CONFIG_DIR=/home/app/.claude-trabalhadores/enok`):
  - correções comuns: Sonnet 5.5 `medium`;
  - correções graves (segurança, banco, arquitetura): Opus 5.5 `medium`.
- Os modelos do Antigravity (`agy`) entram antes do Claude quando a conta tiver cota. Nos combos `complexo`, `intermediário` e `economia` o Codex aparece só como reserva do revisor; fora deles fica desligado até o titular reativar. O Grok foi retirado e não volta para a fila.
- As equipes dos projetos usam o combo `equilibrado`: a Max (`@reserva`) entra só como gerente (com reserva Opus 5.5 `medium` no ajust, `@claude`) e design, nunca como reserva de outro papel. Nos demais papéis, a reserva segue a própria conta e depois o Gemini (Gemini 4 Neon `high` em `@gemini` e Gemini 4 Hydrogen `high` em `@geminiplus`, pelo `agy`).
- **Front-end:** qualquer `web/`, `upstream/cezar/packages/web` e telas são escritos só por Claude Opus 5.5 ou Fable 5.2.
  - Antes de integrar um ramo, confira `git diff --name-only` nessas pastas.
  - Front-end escrito por outro modelo é desfeito e refeito.
- Não troque de modelo em silêncio.
- Os logins dos trabalhadores ficam só em `/home/app/.claude-trabalhadores/<conta>` e em `HOME=/home/app/.agy-<conta>`. Nunca use as contas da instalação viva.
- O trailer do commit segue o modelo que escreveu, por exemplo `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Execução sem loops nem esperas cegas

- **Espera:** use `npm run personal:status -- <instalação> <exame> --esperar`, ou espere pelo PID gravado no andamento do exame. Nunca use laços com `pgrep -f`, que casam com o próprio laço.
- **Logs:** leia só o fim (`tail -n 40`).
- **Progresso real:** confira os jobs longos pelos códigos de falha. Sem progresso em 30 minutos, pare e investigue. O disjuntor do produto para o exame depois de 3 falhas iguais de infraestrutura.
- **Queda do Docker:** depois dela, confira `ac-provider-egress`, `ac-personal-pg` e `ac-design-registry`. Todos têm `restart unless-stopped`.
- **Mudança mínima:** reaproveite o que o projeto e a biblioteca padrão já oferecem. Não acrescente dependência nem abstração que a tarefa não peça, e não retire validação, segurança nem teste.
- **Projeto encerrado não é reaberto.** Se uma aprovação for ambígua sobre o projeto, pergunte ou aplique ao projeto atual.

## Cota

- Registre o erro de cota na hora, no progresso do projeto, com a palavra `COTA`.
- Nunca compre créditos. Se todos os modelos estiverem sem cota, aguarde até a janela de liberação conhecida (`exhausted_until`) — ou tente de novo a cada 15 minutos quando não houver horário conhecido — adiantando o que não depende disso.
- Prioridade da conta Max: só gerente e design (nunca reserva de outro papel); sem cota na Max, o gerente passa para a reserva Opus 5.5 `medium` no ajust (`@claude`).

## Disco

- **Meta:** o Agent Control sem projetos tem a meta `storage.budgetGB` (20 GB). Isso inclui:
  - repositório e worktrees;
  - dados da instalação e temporários;
  - backups;
  - imagens e volumes Docker do AC;
  - logins dos trabalhadores.
- **Medição:** `npm run personal:espaco -- <instalação>`. A meta não avisa nem bloqueia: só a medição informa.
- **Disco inteiro:** alerta a partir de 90% e bloqueio a partir de 95%.
- **Retenção:** é automática (`retention.automatic`), por timer próprio, e remove:
  - pastas de job terminadas;
  - worktrees integrados, parados e não travados (o ramo fica);
  - temporários `/tmp/ac-*` antigos;
  - imagens sem pin nem uso;
  - contêineres e volumes rotulados do AC;
  - versões antigas das bases de vulnerabilidade;
  - backups além dos 3 mais recentes e 7 cópias diárias no destino padrão (preservando o primeiro backup do dia).
- **Imagens:** só saem por ID, depois de conferir os pins (`deploy/modules/*/digest.txt`, `deploy/design-image-digest.txt` e `nativeBootstrap`). Volume sem rótulo do AC nunca é removido.
- **Imagem candidata:** registre logo depois do build, com `personal:maintenance -- <instalação> --registrar-imagem --projeto <id> --modulo <módulo> --imagem <sha256:id>`.
- **Projeto encerrado:** retire com `npm run personal:project -- --remover <instalação> <id> --apagar-dados --sim`. O repositório do projeto nunca é apagado.

## Instalação viva

- Faça backup antes de qualquer mudança (`personal:backup`, que já roda o restore-check).
- **Atualização:** `npm run personal:update -- <instalação> --para <commit>`, rodado no checkout vivo, depois da revisão e da suíte completa. Só avança por fast-forward do commit promovido com o checkout limpo, faz o backup, para os timers durante a troca, aplica as migrações (`initialize`), reinicia o gateway e grava o commit promovido; o vigia avisa quando o checkout vivo difere dele. Com migração pendente, o gateway sai com o código 78 e não reinicia em ciclo.
- **Código não promovido:** nunca rode `initialize` nem outro comando sobre os dados vivos a partir de um worktree ou checkout que não seja o promovido.
- **Painel:** construa só com `npm run personal:painel`. Faça primeiro numa pasta temporária, confira as páginas e guarde a cópia do `dist` anterior fora do repositório.

## Git

- Nada de push sem o sim do titular. Servidores de origem e instalações publicadas de projetos externos não são alterados.
- Commits locais usam a identidade local configurada pelo titular (e-mail `migration@localhost`).
- Testes não escrevem em arquivos versionados. A guarda de `scripts/test-ci.mjs` falha se a suíte sujar o repositório ou deixar temporários.

## Autonomia

- Decida as dúvidas com um padrão razoável e informe o que decidiu.
- Um plano aprovado vai até a aplicação na instalação viva, na mesma execução.
- Pare só para o que exige o titular: sudo, créditos ou credencial real.

## Documentação viva

- Raiz e `docs/`: `README.md`, `docs/USO-PESSOAL.md`, `docs/MODULOS-DE-VERIFICACAO.md`, `docs/RETENCAO-ARTEFATOS.md`, `docs/REVISAO-SEGURANCA-EXTERNA.md` e `docs/ESTADO.md`.
- Subpastas de `docs/`: `normative/`, `operations/`, `architecture/`, `contracts/`, `economia/` e `validation/`.
- **Projeto em andamento:** o progresso fica em `docs/projetos/<projeto>/PROGRESSO.md`. Ao encerrar o projeto, ele vai para o arquivo histórico.
