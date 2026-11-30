# Módulos de verificação

Criado em 16/11/2026. Um módulo examina um sistema inteiro, que pode estar em criação ou já em produção, e grava um relatório detalhado. Cada achado do relatório vira tarefa para o fluxo normal (gerente, programador, QA e revisor) corrigir.

A pesquisa de ferramentas foi feita em 16/11/2026 em páginas e repositórios do GitHub. Licenças e números de estrelas mudam com o tempo e devem ser conferidos de novo quando cada ferramenta for instalada.

## O limite, dito com clareza

Nenhum conjunto de ferramentas garante que um sistema não tem falha nem erro. Os testes provam apenas que o sistema não falhou nos casos tentados. Requisitos errados ou esquecidos passam por todos eles. O que os módulos garantem é outra coisa, e é verificável:

- cada arquivo e cada rota foram examinados, e há uma tabela de cobertura que mostra quem examinou o quê;
- cada achado tem prova (arquivo, linha, cenário e, quando possível, um teste que falha);
- cada correção só fecha com um teste que falhava antes e passa depois, mais uma nova verificação do mesmo ponto;
- a mesma verificação roda de novo depois (periodicamente e a cada mudança grande), para pegar o que voltou.

Isso reduz muito o risco. Não o zera. Produção real continua exigindo a revisão externa de `docs/REVISAO-SEGURANCA-EXTERNA.md`.

## Quem examina e quem confirma

A equipe de exame fica em `examTeam` no `installation.json` (`src/exam-team.ts`). Sem a chave, vale a equipe embutida abaixo, desde que `accountRoles` mapeie `@claude` (ajust), `@codex` e `@reserva` (Max). Sem esses três papéis, cada módulo segue os examinadores Claude fixos de antes.

| Módulo | Examinador | Reservas do examinador | Confirmador (segunda opinião) | Reservas do confirmador |
|---|---|---|---|---|
| 1 segurança | Sonnet 5.5 `medium` no ajust | Gemini, Sonnet 5.5 `medium` na Max | Codex `gpt-6.2-sol` `medium` | Gemini, Opus 5.5 `medium` na Max |
| 5 banco, 9 LGPD e licenças | Sonnet 5.5 `medium` no ajust | Gemini, Sonnet 5.5 `medium` na Max | Codex `gpt-6.2-sol` `medium` | Gemini, Opus 5.5 `medium` na Max |
| 2, 3, 4, 6, 7, 8 | Codex `gpt-6.2-sol` `medium` | Gemini, Sonnet 5.5 `medium` na Max | Sonnet 5.5 `medium` no ajust | Gemini, Opus 5.5 `medium` na Max |
| 10 design | Opus 5.5 `medium` na Max (cria, examina e faz a crítica visual) | nenhuma | Opus 5.5 `medium` na Max | nenhuma |

Regras:

- O confirmador titular é de outra conta e de outra família de modelo. Uma reserva pode ser da mesma família (o Opus da Max confirma o Sonnet do ajust), noutra conta e sempre em sessão nova: sem sessão, transcrição ou memória compartilhada. Quando nenhuma vaga de outra conta consegue reserva (todas sem cota, sem perfil ou fora), a confirmação usa a conta que examinou, em sessão nova e com outro perfil que o do examinador, em vez de esperar a cota; a segunda opinião do achado alto não muda.
- Um trabalhador por módulo: exame e confirmação de um módulo rodam um de cada vez. Só `concurrency` explícito na entrada do módulo muda isso.
- As reservas andam na ordem quando a conta titular esgotou a cota, está sem perfil, sem runtime ou com login vencido ou recusado. A vaga ocupada espera na fila, como antes. A vaga tirada por `PROVIDER_USAGE_LIMIT` no meio do exame volta a ser tentada, primeiro na ordem, no horário de liberação gravado da conta (`exhausted_until`, que a Capacity também respeita) ou, sem horário gravado, depois de 15 minutos; se der limite de novo, sai por mais um intervalo e a reserva segue com o mesmo arquivo. Login vencido ou recusado fica fora até o fim do exame. Vale para examinador e confirmador, também no módulo 1. Cada vaga pulada aparece em `skippedSeats` no andamento do exame e nas notas do relatório.
- Retomada: cada arquivo julgado entra no diário assim que a resposta é aceita (`verificacoes/<projeto>/diario/seguranca-<commit>.jsonl` no módulo 1 e `<módulo>-<commit>.jsonl` nos módulos 2 a 9), e a tentativa seguinte no mesmo commit reaproveita o arquivo com o mesmo sha256 e o mesmo checklist sem pagar o modelo de novo (achado alto passa de novo por sessão viva); quando todas as vagas da equipe ficam sem cota, o exame espera a primeira que volta, no máximo 15 minutos por vez e dentro do prazo, e continua; uma entrada que o diário recusa vira nota no andamento.
- No confirmador, uma falha do provedor, um tempo esgotado ou um Codex sem runtime também tiram a vaga e passam o achado à reserva seguinte. Sem confirmador sobrando, o achado fica `provável`, com o código, o exame segue e o relatório sai parcial (`EXAM_TEAM_CONFIRMER_UNAVAILABLE`), dizendo quantos achados ficaram sem revisão independente. Tempo esgotado ou falha do provedor só tiram a vaga quando o supervisor prova que o trabalho terminou; senão o exame para.
- O Gemini fica fora dos exames dos módulos 1 a 9: suas vagas são puladas e relatadas (`EXAM_TEAM_GEMINI_UNSUPPORTED`), mesmo com `@gemini` mapeado. O `agy` 1.5.19 não tem modo sem ferramentas, começa em modo automático no `--print`, precisa gravar estado e renovar o token na `HOME` e não lê o login de uma montagem só leitura sem copiá-lo; não dá para garantir o isolamento do caminho passivo do Codex (só leitura, sem escrita, efêmero, login nunca copiado). A reserva seguinte (a Max) assume.
- O achado alto do examinador continua com a segunda opinião extra do Opus 5.5 `medium`, em sessão própria comprovada pelo diário; com equipe, ele roda na vaga Opus da equipe (a Max), não na primeira conta Claude da política.
- O Codex examina e confirma pelo caminho passivo dos módulos: o pedido inteiro vai na chamada, sem ferramentas, sem checkout, sem configuração do projeto nem do usuário, com saída de rede só para o provedor e `store: false`. O `auth.json` entra montado só leitura, nunca copiado nem renovado. Um token que não dura o exame falha antes da chamada com `EXAM_LOGIN_STALE`, e a reserva seguinte assume. A resposta passa pelo mesmo leitor estrito do Claude.
- O módulo 1 só aceita Claude como examinador, porque o examinador lê o artefato com ferramentas de leitura. O design só aceita Opus 5.5.
- Aplicar o combo (`personal:combo … apply`) cria os perfis `specialist` que faltam para a equipe, no fim da cadeia de emergência, marcados em `teamOnlyProfiles`: só a equipe os reserva, pelo perfil exato (inclusive a segunda opinião do Opus em achado alto e o revisor escolhido pelo projeto); os caminhos sem equipe (`personal:verify --url`) nunca os escolhem.
- Com equipe, o revisor escolhido pelo projeto (`economy.securityReviewer`) nunca confirma na conta do examinador, e o módulo 1 confirma com a concorrência da equipe (padrão 1), não com `economy.securityConfirmations`.
- O `personal:status` e o vigia avisam quando o token de acesso do Codex vence em menos de 24 h (só o campo `exp` é lido): os exames não renovam o login.

## Rodada de verificação

A rodada é comandada pelo gerente do produto (`npm run personal:rodada`, ou "verificar o projeto" na conversa; `src/verification-round.ts`). Ela guarda as fases em `ac_verification_rounds` e as etapas em `ac_verification_round_steps` (migração 126), e o gateway a conduz:

| Fase | O que roda |
|---|---|
| a. Módulos 1 a 9 | No máximo dois ao mesmo tempo, cada um numa conta titular diferente (módulo 1 primeiro, junto com um do Codex; depois 5 e 9 se alternam com 2, 3, 4, 6, 7 e 8). Reserva que assumiu (Gemini, Max) continua: a regra é conferida na partida, pela conta titular. |
| b. Correções | Achados confirmados, reabertos e prováveis viram pedidos normais ao gerente (plano, aprovação, programadores, QA, revisor). A rodada espera. |
| c. Reverificação | Só os módulos tocados: os achados corrigidos (`--reverificar`), o QA quando algo mudou e o módulo 1 quando mudou caminho sensível (autenticação, login, formulários, rotas). |
| d. Design | Por último, só sem correção pendente (ou com `--forcar-design`), com a URL de homologação. |
| e. Correções de design | Front-end no programador delicado (Opus). |
| f. Reverificação final | QA sempre; módulo 1 só com caminho sensível alterado. |

Cada etapa é única por rodada e fase e roda numa unidade transitória do usuário, fora do gateway: um reinício não mata o exame nem gasta tentativa, e o resultado vem do arquivo da etapa (ou do `ac_verify_runs`). Os desfechos são classificados pelo código (`AC_EXAM_CODE`): cota esgotada segura só a conta titular sem cota (nova tentativa em 15 minutos); espaço e migração pendente pausam com nova tentativa; vaga ocupada e unidade perdida voltam à fila; relatório parcial vale como exame e vai às correções; o disjuntor pausa para o dono. Os achados enviados respeitam o teto `economy.roundCorrectionLimit` (confirmados primeiro). A rodada só termina `concluída` com todo módulo examinado; senão fica `incompleta`, com a lista. Os CLIs avulsos recusam o módulo enquanto a etapa dele está aberta (`VERIFY_ROUND_OWNS_MODULE`). Detalhes de uso em [USO-PESSOAL.md](USO-PESSOAL.md#rodada-de-verificação).

## Como todo módulo funciona

O esqueleto é o mesmo em todos os módulos. Ele é construído uma vez, junto com o módulo 1, e os outros módulos reaproveitam esse esqueleto com ferramentas e listas de verificação próprias.

```
pedido ──► 1 coleta ──► 2 mapa ──► 3 exame ponto a ponto ──► 4 confirmação ──► 5 relatório ──► 6 correção ──► 7 nova verificação
          (ferramentas)  (o que existe) (agentes por fatia)    (outro provedor)   (pasta .md)    (fluxo normal)   (fecha o achado)
```

1. **Coleta.** Ferramentas de linha de comando rodam num contêiner próprio, a "imagem de verificação". Elas não usam IA.
   - Cada ferramenta tem versão fixa e digest conferido. Em março de 2026, versões do Trivy e da action do KICS foram adulteradas; ferramenta de segurança também pode ser ataque.
   - O código fica montado só para leitura. O contêiner não tem login de conta de IA, não tem socket do Docker e roda sem rede.
   - As bases de vulnerabilidade são baixadas antes, num passo separado.
   - A saída é SARIF ou JSON. Tudo é normalizado num único `achados-brutos.json`.
2. **Mapa.** Um agente monta o mapa do sistema e grava em `mapa.md`. Por exemplo: rotas, telas, entradas externas, banco, filas, segredos, dependências e onde roda. Esse mapa também divide o sistema em fatias de tamanho que um agente consiga ler inteiro.
3. **Exame ponto a ponto.** Cada fatia vai para um agente examinador, com:
   - a lista de verificação do módulo;
   - o mapa;
   - os achados das ferramentas que caem naquela fatia.

   O examinador precisa marcar cada arquivo da fatia como lido. É isso que alimenta a tabela de cobertura: nenhum arquivo fica sem dono. Ele usa o papel `specialist`, que já existe no runtime e na capacidade, e não escreve no repositório.
4. **Confirmação.** Cada achado vai para um verificador de outro provedor. O verificador recebe o código e o achado, nunca a conclusão do examinador, e tenta derrubar o achado. Resultado: `confirmado`, `provável` ou `descartado`, com o motivo. Quando dá, ele também escreve um teste ou uma prova que mostra a falha. Assim o ruído das ferramentas não chega ao relatório.
5. **Relatório.** Fica em `<dataDirectory>/verificacoes/<projectId>/<data>-<módulo>/`, com permissão 0700. Não fica no repositório: um relatório de segurança é um mapa para quem ataca e não pode ir para o remoto por engano.

   | Arquivo | O que tem |
   |---|---|
   | `README.md` | resumo, nota geral, contagem por gravidade, o que não foi possível verificar |
   | `mapa.md` | o mapa do sistema |
   | `cobertura.md` | cada arquivo e rota, quem examinou, quais itens da lista foram aplicados |
   | `achados/ACH-001.md` … | um arquivo por achado, no formato abaixo |
   | `achados.json` | os mesmos achados para máquina (é o que vira tarefa) |
   | `bruto/` | saídas SARIF e JSON originais das ferramentas |

6. **Correção.** No painel, o botão "Corrigir" transforma os achados escolhidos em pedidos normais. Cada achado (ou grupo de achados no mesmo arquivo) vira um pedido com:
   - os caminhos de escrita;
   - o teste de regressão exigido;
   - o critério de aceite.

   O gerente planeja, o programador corrige e escreve o teste, o QA roda e o revisor confere, como já acontece hoje.
7. **Nova verificação.** Depois da integração, o módulo roda de novo só para os pontos corrigidos. O achado fecha com prova (`fechado`) ou volta (`reaberto`).

Formato de um achado:

```markdown
# ACH-007: (exemplo) rota de pedidos aceita projeto de outro dono
- Gravidade: alta | média | baixa | informativa
- Situação: confirmado (verificador: <modelo, provedor>)
- Referência: OWASP ASVS 5.0 V8 (autorização), CWE-862
- Onde: src/rotas/pedidos.ts:120
- Cenário: quem tem sessão no projeto A envia POST /pedidos com o id do projeto B e cria um pedido em B
- Prova: teste tests/seguranca/ach-007.test.ts (falha hoje) ou passos em homologação
- Correção sugerida: ...
- Critério de aceite: o teste passa; a nova verificação não reabre
- Fontes: regra opengrep X, examinador da fatia 3
```

**Regras que valem para todos os módulos:**

- **Produção nunca recebe ataque nem carga.** Os testes ativos, como varredura dinâmica, agente de intrusão, fuzz de API, carga e caos, rodam só contra uma URL de homologação declarada no pedido. A rede fica limitada a essa URL. Contra produção, só o que é passivo.
- **O código examinado não é confiável.** Ele pode trazer texto que tenta manipular o agente (injeção de prompt). Por isso:
  - a confirmação por outro provedor é obrigatória;
  - nada do relatório é executado sem passar pelo fluxo normal.
- O módulo pode rodar por pedido, por timer periódico ou depois de cada integração grande, só nos arquivos mudados.

## Os módulos, em ordem

| # | Módulo | Valor | Por quê nesta ordem |
|---|---|---|---|
| 1 | Validador de segurança | alto | é o que mais custa errar; constrói o esqueleto comum |
| 2 | QA pesado | alto | prova o funcionamento e mede se os testes valem algo |
| 3 | Arquitetura e dívida técnica | alto, barato | ferramentas leves, achados viram tarefas claras |
| 4 | Dependências e atualizações | alto | mantém tudo atual; correções mecânicas, boas para agentes |
| 5 | Banco de dados | alto se usa Postgres | evita queda por migração e lentidão por índice faltando |
| 6 | Prontidão para produção | médio-alto | confere TLS, cabeçalhos, backup, restauração, alertas e logs do sistema publicado |
| 7 | Desempenho | médio | onde é lento e se piorou |
| 8 | Documentação viva | médio | mantém o contexto dos agentes certo, o que reduz erro deles |
| 9 | Conformidade (LGPD e licenças) | médio | importa se há dados de clientes ou se o software é vendido |
| 10 | Design e experiência de uso | alto para sistemas com telas | pedido do titular em 17/11/2026; construído em paralelo ao módulo 1 |

Acessibilidade básica (axe-core) roda no QA pesado; a avaliação completa de acessibilidade e design fica no módulo 10. Custo de nuvem fica de fora: os sistemas rodam em servidor próprio.

### 1. Validador de segurança

Entrega um relatório com todas as falhas encontradas, cada uma confirmada e com prova, mais a cobertura que mostra que nada ficou sem exame.

| Fase | Ferramentas (código aberto) | Observação |
|---|---|---|
| Segredos, inclusive no histórico do git | gitleaks (MIT); TruffleHog `--only-verified` (AGPL-3.0) | TruffleHog verifica a credencial chamando o provedor; ligar só com autorização |
| Dependências e SBOM | OSV-Scanner (Apache-2.0); Syft e Grype (Apache-2.0); `npm audit`, `pip-audit` | SBOM CycloneDX guardado no relatório |
| Código (SAST) | Opengrep (LGPL-2.1, regras comunitárias); CodeQL se o repositório for público ou houver licença | Semgrep CE só com regras próprias: as regras oficiais têm licença restritiva desde 12/2024 |
| Dockerfile, IaC e imagens | Hadolint (GPL-3.0); Trivy config e Checkov (Apache-2.0) | Trivy por digest conferido, por causa do ataque de 03/2026 |
| Dinâmico, só em homologação | OWASP ZAP (baseline passivo; ativo só em homologação); Nuclei com tags escolhidas; Schemathesis | ffuf e sqlmap só sob pedido explícito |
| Agentes de intrusão, só em homologação | Shannon (AGPL-3.0, caixa branca, SARIF, aceita Claude e Grok); Strix (Apache-2.0, modo sem tela) | Estrelas aproximadas: Shannon 52 mil, Strix 76 mil (a conferir) |
| Exame ponto a ponto por IA | Lista própria baseada em OWASP ASVS 5.0, OWASP Top 10:2025, CWE Top 25 2025 e OWASP LLM Top 10 (sistemas com IA) | Inspirado nas skills da Trail of Bits (análise de variantes, verificação de correção) |

Ficam de fora: CAI (arquivado em 08/2026), HexStrike AI (servidor sem autenticação), PentestGPT (feito para uso humano), PentAGI (pesado; talvez depois) e DefectDojo (um JSON normalizado basta por enquanto). O `/security-review` e a action `claude-code-security-review` olham só o diff. Servem para a nova verificação depois da correção, não para o exame inteiro.

Primeiro alvo: o próprio Agent Control. O resultado serve de pré-revisão para a revisão externa.

### 2. QA pesado

[Prova do módulo 2 em homologação](#prova-do-módulo-2)

Entrega uma matriz que liga cada requisito e cada funcionalidade aos testes que a provam. Mostra também o que não tem teste e quão fortes são os testes que existem. Os testes novos entram como tarefas no fluxo normal, para passar por revisão.

| Fase | Ferramentas | O que prova |
|---|---|---|
| Testes existentes, rodados 3 vezes | runner do projeto, com cobertura de ramos (V8/istanbul, coverage.py, `go test -cover`) | o que passa, o que falha e o que oscila |
| Força dos testes | StrykerJS (Apache-2.0); mutmut (BSD-3-Clause) para Python; avito-tech/go-mutesting (MIT) para Go | mutante que sobrevive aponta teste fraco |
| Propriedades | fast-check (MIT); Hypothesis | regras valem para milhares de entradas geradas |
| Fuzz de entradas externas | Jazzer.js (Apache-2.0); fuzz nativo do Go; Atheris | parser e validador não quebram com lixo |
| Ponta a ponta e telas | Playwright (Apache-2.0), com os agentes planner/generator/healer e o Playwright MCP; `toHaveScreenshot`; axe-core | o sistema inteiro funciona pelo navegador, sem regressão visual e com acessibilidade básica |
| Contrato de API | Schemathesis (MIT); Pact (MIT) se houver dois serviços | a API cumpre o próprio OpenAPI e não dá erro 500 |
| Banco e migrações | Testcontainers; pgTAP; migração do zero e a partir de um dump antigo | o esquema e as consultas funcionam num banco real |
| Carga e falhas, só em homologação | k6 (AGPL-3.0); Toxiproxy (MIT) | aguenta a carga esperada e se recupera de rede ruim |

Cuidado: o healer do Playwright pode marcar como pulado um teste que achou um defeito real. Cada teste pulado vira achado.

Ficam de fora: Dredd (arquivado), Qodo Cover (sem manutenção), Chaos Mesh (exige Kubernetes) e OSS-Fuzz (serviço para projeto público).

### 3. Arquitetura e dívida técnica

[Prova do módulo 3 em homologação](#prova-do-módulo-3)

Entrega:

- código morto;
- duplicação;
- ciclos;
- violações de camada;
- arquivos complexos demais.

Ferramentas:

- knip (ISC);
- jscpd (MIT), que tem uma saída própria para IA;
- dependency-cruiser (MIT).

SonarQube fica de fora: é pesado demais para poucos sistemas.

### 4. Dependências e atualizações

[Prova do módulo 4 em homologação](#prova-do-módulo-4)

Entrega o que está velho, o risco de cada atualização e as mudanças de código prontas. Ferramentas:

- npm-check-updates (Apache-2.0);
- ast-grep (MIT) e jscodeshift (MIT) para reescrever código;
- OpenRewrite (Apache-2.0) para Java;
- Renovate (AGPL-3.0) em modo local, opcional.

O SBOM do módulo 1 é reaproveitado. Cada atualização vira um pedido separado, com o QA do projeto como prova.

### 5. Banco de dados

[Prova do módulo 5 em homologação](#prova-do-módulo-5)

Entrega:

- migrações perigosas;
- índices que faltam;
- consultas lentas;
- prova de que a migração roda do zero e sobre dados antigos.

Ferramentas:

- Squawk (Apache-2.0/MIT);
- Dexter (MIT, precisa de HypoPG);
- `pg_stat_statements` e `EXPLAIN`;
- a prova de restauração já existente.

### 6. Prontidão para produção

[Prova do módulo 6 em homologação](#prova-do-módulo-6)

Entrega uma lista de verificação do sistema publicado:

- TLS e cabeçalhos de segurança;
- backup e prova de restauração;
- alertas e rotação de logs;
- reinício automático;
- uso de disco e memória;
- segredos fora do código.

Tudo é passivo, então pode rodar contra produção. Reaproveita o vigia e o backup do modo pessoal como modelo. Ferramenta candidata: testssl.sh, que ainda não foi conferido nesta pesquisa.

### 7. Desempenho

[Prova do módulo 7 em homologação](#prova-do-módulo-7)

Entrega as telas, rotas e consultas lentas e se pioraram desde a última vez. Ferramentas:

- Lighthouse CI (Apache-2.0);
- k6 com limites;
- `node --cpu-prof`;
- `pg_stat_statements`.

clinic.js e 0x ficam de fora: estão parados.

### 8. Documentação viva

[Prova do módulo 8 em homologação](#prova-do-módulo-8)

Entrega a documentação e os diagramas gerados do código, mais a lista do que está desatualizado. Ferramentas: TypeDoc (Apache-2.0), dependency-cruiser e Mermaid. O revisor confere cada afirmação contra o código, porque texto escrito por IA pode inventar detalhes.

### 9. Conformidade (LGPD e licenças)

[Prova do módulo 9 em homologação](#prova-do-módulo-9)

Entrega:

- as licenças das dependências e os conflitos entre elas;
- onde há dados pessoais e como saem do sistema.

Ferramentas:

- ScanCode Toolkit (Apache-2.0);
- ORT (Apache-2.0; pesado, precisa de cerca de 8 GB);
- Presidio (MIT), com regras próprias para CPF.

A homologação deve conferir o reconhecedor de CPF com dados artificiais e validação dos dígitos.

### 10. Design e experiência de uso

Sem equipe de exame, o examinador, as duas sessões da crítica visual e o modo `criar` usam Claude Opus 5.5 com esforço `high`. Com a equipe (veja "Quem examina e quem confirma"), todos usam Opus 5.5 `medium` na Max. A confirmação de um achado alto usa Opus 5.5 com esforço `medium` em outra sessão, inclusive quando existe uma medida de ferramenta.

Na instalação do titular, a conta prioritária é Enok Max. Para conferir a cadeia antes de publicá-la, rode `npm run personal:design -- preparar <instalação.json> <projeto> --conta-prioritaria <UUID-da-conta-Max>`. A prévia identifica conta, modelo e esforço. A opção `--aplicar` publica a revisão da política. O supervisor confere o perfil e a finalidade da reserva antes de abrir a sessão.

Mede cada rota descoberta no código em 375, 768 e 1440 px, nos temas claro e escuro quando o projeto declara `prefers-color-scheme`, `data-theme` ou `color-scheme`. A imagem `ac-design` roda na rede `design-homologation`, com usuário 65532, raiz só de leitura e o digest gravado em `deploy/design-image-digest.txt`. O script da imagem é `deploy/design-tools/run-exam.mjs`. Ele não executa código do repositório. A tabela de cobertura lista ferramenta, versão, o que rodou, achados e falha. Ferramenta que quebra permanece na tabela com o código da falha.

Estados além do padrão vêm de `design.config.json` na raiz do repositório: vazio, carregando, erro e logado. Sem declaração, o relatório diz "não capturado". Rota com `:param` só abre com o exemplo concreto desse arquivo.

| Fase | Ferramentas | O que prova |
|---|---|---|
| Acessibilidade | axe-core 4.14.1 via `@axe-core/playwright` 4.14.0, tags wcag2a, wcag2aa, wcag21aa, wcag22aa e best-practice; pa11y 10.0.0 com runners axe e htmlcs | contraste, nome e alternativa das imagens, WCAG 2.2 AA |
| Qualidade percebida | Lighthouse 13.6.0, programático, mobile e desktop, categorias acessibilidade, boas práticas, desempenho e SEO | CLS acima de 0,25, LCP acima de 4 s e desempenho abaixo de 0,5 |
| CSS | Stylelint 18.0.0 com a config de `src/design-stylelint.ts`; `@projectwallace/css-analyzer` 9.9.9 no CSS do repositório e no CSS computado | regra proibida e o inventário de cores, tipos e sombras |
| Tokens | estilos computados viram `tokens.json` no formato W3C DTCG; comparação numérica com Material Design 3, IBM Carbon, Shopify Polaris, Apple HIG, GOV.UK e Radix Colors em `deploy/design-references/` | escala de tipo, cinzas com ΔE2000 abaixo de 3, contraste WCAG e APCA, alvo de toque |
| Crítica visual | nove eixos em português no próprio módulo: hierarquia, tipografia, cor, ritmo, grade, densidade, componentes, marca e polimento. O examinador nota de 0 a 10. Eixo abaixo de 7 vira achado. Um segundo Claude vê a captura e o código, sem as notas do primeiro. Divergência acima de 2 pontos fica "julgamento incerto" | tela genérica (gradiente roxo, cartões iguais) contra uma tela comum |
| Referência do titular | `--referencia` no exame e na criação, até 10 PNG ou JPG, copiados para o diretório privado do run em 0600 | o examinador vê a referência e a captura lado a lado |
| Regressão | pixelmatch 5.3.0, limiar padrão 0,1, só depois de `--aprovar-baseline` | telas mudadas, porcentagem de pixels e a imagem de diferença |
| Criação | `npm run personal:design -- criar`, usa `claude-opus-5-5` com esforço `high` na conta prioritária. As telas geradas passam pelo exame. Achado alto ou eixo visual abaixo de 8 volta ao modelo, até o número de rodadas | `tokens.json` e HTML/CSS em `<dataDirectory>/design-criacoes/<runId>/`, fora do repositório, mais a vitrine `index.html` |

Limite conhecido do login: uma rota declarada pública conta como "pediu login" só quando a página troca de origin ou cai na rota do login. Uma SPA que mostra o formulário de login no lugar, na mesma URL, é julgada como disponível.

O exame de leitura continua só com Claude. Achado `alta` sem medida estruturada desce para `media`, exceto inventário e teclado, que ficam informativos. O verificador confirma o achado cuja regra cabe na tela examinada. A senha de login não entra no relatório.

O relatório separa a prova em três blocos. **Auditoria técnica** traz o que a ferramenta mediu. **Crítica de design** traz o que o modelo julgou e o revisor conferiu. **Preferências** traz gosto, que não entra na nota. Cada achado diz a base numa linha (`Base: Medido`, `Julgado e revisado`, `Julgado com medida` ou `Preferência`). Os achados vêm numerados por prioridade: gravidade, depois situação. A seção "O que não foi possível verificar" lista as rotas, estados, larguras, ferramentas, arquivos e telas do exame e da crítica visual que ficaram de fora, mais os limites de toda rodada. A lista de itens do exame cobre também estado na URL, envio de formulário, propósito do campo, tema dos tokens, formato de texto, teclado e espaço da imagem. A régua no navegador mede rolagem horizontal, texto cortado, imagem quebrada, texto de modelo que sobrou, gráfico sem alternativa, contraste no hover e no foco, movimento reduzido e o caminho real do Tab. A seção "Desde o último relatório" compara com a rodada anterior só pelas ferramentas que medem: novos, mantidos e os que não apareceram, que não contam como fechados. Achado repetido em 3 ou mais arquivos aparece em "Padrões repetidos", para corrigir no componente comum.

Com a chave `tokens` em `design.config.json` (arquivo `.json` DTCG ou `.css`, relativo à raiz, sem symlink, até 256 KB), a seção "Tokens do projeto" lista por rota a cor, o tamanho, o raio, o espaço e a família medidos que fogem do que o arquivo declara. Arquivo ausente ou ilegível vira nota, sem achado. No modo `criar`, a fonte é o `tokens.json` gerado na rodada. "Consistência entre telas" aponta o valor que só uma rota usa e o título fora de escala (h2 maior que h1). "Sinais de modelo genérico" (gradiente roxo, texto em gradiente, vidro e emoji como ícone) é dica, não achado, e a chave `sinaisGenericos: false` desliga. O alvo de 44 px é `baixa` no exame e `alta` só no laço do modo `criar`.

## Skills e catálogos conferidos

- `anthropics/skills`: `webapp-testing`, que traz o padrão Playwright e o `with_server.py`, e `skill-creator`, para empacotar cada módulo como skill. Não há skill de auditoria pronta.
- `anthropics/claude-plugins-official`: os nomes `security-guidance`, `code-review`, `pr-review-toolkit` e `code-modernization` são relevantes. O conteúdo de cada plugin ainda não foi lido e precisa ser revisado antes de entrar num contêiner.
- `trailofbits/skills`: análise estática, análise de variantes e verificação de correção. É a melhor fonte de método para o exame do módulo 1. A licença ainda não foi confirmada.
- Catálogos `awesome-claude-skills` (ComposioHQ e travisvn) e `awesome-claude-code`: pouca coisa útil para estes módulos. A conclusão é montar cada módulo sobre ferramentas de linha de comando e deixar o agente interpretar o resultado.

## Plano do módulo 1

| Passo | Entrega | Prova |
|---|---|---|
| 1.1 | Imagem de verificação com gitleaks, OSV-Scanner, Syft, Grype, Opengrep, Hadolint, Trivy e Checkov, por digest; bases baixadas num passo separado | a imagem roda sem rede contra um repositório de exemplo com falhas plantadas |
| 1.2 | Normalizador SARIF/JSON para `achados-brutos.json` (ferramenta, regra, CWE, arquivo, linha, gravidade) | teste com as saídas reais das ferramentas |
| 1.3 | Pedido de verificação no runtime: tipo de intenção somente leitura, papel `specialist` para mapa e exame, `reviewer` de outro provedor para confirmação, sem escrita no repositório | teste do fluxo completo com executor de bancada |
| 1.4 | Lista de verificação ASVS 5.0 adaptada, fatiamento e tabela de cobertura | nenhum arquivo do repositório de exemplo sem dono |
| 1.5 | Relatório em `<dataDirectory>/verificacoes/`, no formato acima, e tela no painel | as falhas plantadas aparecem confirmadas; os falsos positivos plantados aparecem descartados |
| 1.6 | Botão "Corrigir" (achado vira pedido) e nova verificação que fecha ou reabre | correção de uma falha plantada fecha o achado com teste |
| 1.7 | Homologação: ZAP baseline, Schemathesis, Nuclei e Shannon/Strix, limitados à URL declarada | rede do contêiner não alcança outro host |
| 1.8 | Rodar no próprio Agent Control e entregar o relatório | relatório real, achados altos corrigidos pelo fluxo normal |

O repositório de exemplo com falhas plantadas, como injeção, segredo no histórico, rota sem autorização e dependência vulnerável, é a régua do módulo. A taxa de acerto do validador é medida nele antes de usá-lo em sistema real.

## Entrega dos módulos 2 a 9 na instalação IspAgent

A versão aplicada em `735ec92a` passou pelo aceite do candidato `18a36cbc`. As oito execuções usaram a instalação viva após o backup, a aplicação das imagens e o reinício do gateway.

| Módulo | Merge inicial | Correção com digest | Execução viva | Saída |
| --- | --- | --- | --- | ---: |
| 2. `personal:qa` | `7902cc97` | — | `1fa596e8-79ea-469f-979d-1cf02291b30e` | 0 |
| 3. `personal:arquitetura` | `cd878d0d` | `615c1f9f` | `45ab8dad-87e1-4448-b8cd-0579589f9c02` | 0 |
| 4. `personal:dependencias` | `ce591992` | — | `338fe06f-d5ed-4406-8a06-ade6f9468f7b` | 0 |
| 5. `personal:banco` | `d7f7a189` | — | `3451d2a4-85c9-424d-a92b-bdde74377f5e` | 0 |
| 6. `personal:prontidao` | `ff7e75b0` | `bf7a1e81` | `7bc68163-6a10-491b-a231-66ac9d4b6fce` | 1 |
| 7. `personal:desempenho` | `35417201` | — | `11f34043-bf45-4ec9-b130-b7d612916f5b` | 0 |
| 8. `personal:documentacao` | `cfb05729` | `a9e3aa63` | `e93e82d5-34d0-4a8f-b5f7-89793a19b20f` | 0 |
| 9. `personal:conformidade` | `cf3f5010` | `b4e285f7` | `ecd10e28-effe-40f4-a86d-838ee6a51364` | 1 |

O aceite incluiu revisão independente por modelo distinto (GPT-6.2 Sol high, somente leitura) e conferência das CLIs pelo gerente. O relatório registra os números de cobertura e as limitações do exame de cada módulo. Relatório final (arquivo histórico)

## Provas da parte C em homologação

Na homologação conjunta em `525f929e`, as oito CLIs passaram nos seis testes com Git, PostgreSQL e imagens reais fixadas por digest. Na prova do exame em `1fd88007`, cada módulo persistiu um achado confirmado com dois perfis sintéticos distintos e criou o pedido de correção correspondente. A suíte oficial dessa revisão do QA passou em 256 arquivos, 52 testes complementares e no laboratório. Naquela revisão, a promoção ao gateway ainda estava pendente. A seção de entrega acima registra a aplicação concluída.

### Prova do módulo 2

Na instalação viva, QA publicou 123 medições e 20 itens pulados. O laboratório de QA cobriu testes locais e mutação. Fuzz permaneceu registrado como pulado.

O ramo do produto recebeu `53012d07` pelo merge `7902cc97`. TypeScript, 266 arquivos da suíte oficial, 52 testes complementares e 136 testes do laboratório passaram. O laboratório exerceu os binários fixados neste host amd64.

A revisão independente por Sol 6.2 high confirmou no código a gramática de uma mensagem literal em `f3158451`. Se duas mensagens deixam ambígua uma referência textual, a matriz registra cobertura limitada. O candidato de aplicação com esse contrato e os controles reais de Go e PostgreSQL é `53012d07`.

Em `0d8198b6`, passaram a suíte oficial (266 arquivos), os 52 testes complementares e os 130 testes do laboratório. O laboratório da imagem construída de `8642613d` passou em 132/132 no host amd64, incluindo o controle real de versão incompatível de Go. A revisão da matriz e de herança de tabelas PostgreSQL motivou outra rodada antes da aplicação.

O candidato `0d8198b6` contém o PostgreSQL 16.15 e o empacotamento de carga para amd64 e arm64. Os checksums das duas distribuições foram conferidos. O laboratório físico deste host exerce amd64. O candidato de revisão `8642613d` inclui o teste de privilégios efetivos, a classificação do Go e a gramática documentada da matriz.

Na retomada de 19/11, a carga em `166659e9` passou em 11/11 com os binários fixados. Duas rotas sintéticas passaram de cerca de 252 ms com atraso para menos de 4 ms na recuperação. O banco em `786e6f0e` passou em 9/9 com pgTAP, dump e restauração. A revisão Sol 6.2 high identificou a versão vulnerável de PostgreSQL e uma limitação de arquitetura no empacotamento da carga. A promoção depende da correção e de novo laboratório conjunto.

**QA pesado.** Em homologação, a CLI `personal:qa` executou os testes Node três vezes, registrou os mutantes medidos pelo Stryker e analisou acessibilidade de HTML estático com axe. A imagem de `b1b254f3` passou no laboratório. A revisão de `211dc9aa` encontrou casos de asserção inalcançável e função impura contados como prova. Na rodada C2-R6, a imagem fixada em `b688989e` passou em 33 testes e um caso opcional ficou sem execução. Em `91a6c71a`, a CLI encontrou o defeito plantado e recusou a correção sem confirmação. A prova de idempotência usou uma medição sintética identificada no mesmo banco de teste. A rodada C2-R7, fixada em `6c4023fd`, passou em 35 testes, incluindo a prova de asserção e função no processo real. Na rodada C2-R8, a imagem de `b24d0335` passou em 35 testes, incluindo função não chamada em teste com o ID correto, função aguardada e declaração opcional de teste pulado. Na imagem `01038120`, os 35 testes de QA passaram com funções importadas por namespace, identificadores com cifrão e caminhos com codificação percentual. Na imagem poliglota de QA, três execuções detectaram o defeito aritmético em Python e Go; as mesmas quatro asserções passaram nas três execuções após corrigir apenas o código. A imagem de R10 fixada em `da2157cc` passou nos 43 testes do coletor e laboratório e repetiu a prova poliglota. A prova da CLI dessa revisão está em diagnóstico. Contraste visual e varreduras de entradas externas ficaram fora dessa execução.

Em `fcbffe1e`, os 69 testes de QA passaram sem saltos. A imagem mediu contraste e pixels com Chromium, três passadas de Python e Go, mutantes mortos e sobreviventes com mutmut e go-mutesting e uma propriedade falsificada com Hypothesis. A prova de entradas nominais de contrato e as propriedades JavaScript por fast-check estão em desenvolvimento.

No laboratório integrado de QA, 82 de 82 testes passaram com todos os adaptadores habilitados. Em `1d357911`, a imagem de QA executou fast-check 4.10.3 em um projeto sintético, mediu 32 chamadas no controle e reproduziu a propriedade falsificada. A prova distingue regras de catálogo e texto sensível.

Na versão `e245fca3`, passaram os 94 testes de QA com os adaptadores habilitados. A imagem também executou exemplos OpenAPI e interações Pact nominais sobre um socket local, além das provas de renderização e das propriedades Python e JavaScript.

### Prova do módulo 3

Na instalação viva, arquitetura publicou 508 medições e um item pulado. A proteção de caminhos também oculta parâmetros de rota descritivos que atingem o limiar de redação.

A arquitetura entrou no ramo do produto pelo merge `cd878d0d`. A CLI foi exercida com o digest final de QA e o coletor de arquitetura em uma instalação de bancada.

A suíte oficial de `38e9984c` aprovou 267 arquivos, além dos 52 testes complementares e do laboratório da CLI. Os controles de descritores de `57888e81` passaram em revisão estática independente por Sol 6.2 high.

Em `57888e81`, o teste passou com descritores distintos para as duas raízes e confirmou cada abertura de filho. O revisor Sol high verificou essa discriminação no diff. O gerente executou TypeScript e os 20 testes do coletor.

A imagem da fonte `56177e90` passou nos 21 testes dirigidos, incluindo Hadolint. Em `86894260` o teste da travessia verifica cada raiz aberta. O aceite conjunto com QA continua em homologação.

**Arquitetura e dívida técnica.** Em homologação, a CLI `personal:arquitetura` mediu código JavaScript e TypeScript com Knip, complexidade no AST, duplicação com jscpd e dependências com dependency-cruiser. O laboratório da imagem fixada em `303b1b36` passou após conferir a contagem por arquivo com caminhos equivalentes e o controle limpo. A imagem de C3-R7 em `88229a82` passou nas 18 provas habilitadas e na CLI com a conferência de travessia de diretório. A revisão de `7fb2f861` apontou omissões no destino e na interpretação de componentes. Em C3-R8, a imagem `43b3ef40` passou nas 18 provas habilitadas e nas seis da CLI. Um teste opcional do laboratório foi pulado. Em R9, `70a8c7cc` passou nas 19 provas habilitadas e a CLI no ramo incremental passou em seis testes. A imagem conserva a origem de caminhos relativos e identifica entradas sem cobertura mesmo quando chega ao limite de arquivos.

A prova da arquitetura passou nos 20 testes, com Hadolint e as dependências locais fixadas, e nos seis testes da CLI. A revisão independente por modelo distinto de `70a8c7cc` registrou duas observações baixas. Ao atingir o limite do inventário, a cobertura informa o primeiro caminho interrompido e que as entradas posteriores ficaram fora da medição. O teste de caminho relativo também aceita a âncora anterior.

### Prova do módulo 4

Na instalação viva, dependências publicou 432 medições e 29 itens pulados.

O módulo entrou no ramo do produto em `ce591992`. As CLIs de QA, arquitetura e dependências passaram juntas nos seis controles em `da2c8bc4`.

Em `05776a76`, passaram a suíte oficial (269 arquivos), os 52 testes complementares e os 42 testes de ferramentas e CLI.

O laboratório de `910c59cb` passou em 42/42, incluindo a CLI e o OpenRewrite. A revisão independente por Sol 6.2 high examinou o tratamento de metadados inválidos e indisponibilidade em `985c96b0`.

Na integração `910c59cb`, 42/42 passaram sem pulos, incluindo os laboratórios, o runtime OpenRewrite e a CLI. A revisão Sol high de `985c96b0` encerrou sem achado no diff de registro npm.

A imagem fixada em `985c96b0` passou nos 36 testes dirigidos, com o runtime OpenRewrite da imagem. A rodada valida o nome lido no registro e o fechamento das respostas em 404 e 503.

**Dependências e atualizações.** Em homologação, `personal:dependencias` comparou versões com o registro de teste offline, identificou chamadas a migrar, exercitou o codemod em uma cópia e comparou inventários de dependências. Os 20 testes dirigidos, incluindo o laboratório da imagem fixada em `ec1122ff`, passaram. A rodada C4-R5, fixada em `ea172fa4`, passou nas 26 provas dirigidas e nas seis da CLI. O parecer de `8669f900` abriu C4-R6 para impedir propostas de downgrade e reforçar a validação de saídas de ferramentas. Na imagem `8da07644`, passaram os 28 testes de dependências e laboratório. A prova incluiu codemods, direção de versões e validação de documentos pelo esquema da versão CycloneDX declarada. Atualizações disponíveis dependem da data do inventário fornecido.

A revisão independente por modelo distinto de `db55280f` identificou três casos de comprovação de versão. Na imagem da revisão `547fa8c9`, o módulo passou nos 30 testes com controles de lock, catálogo e propostas. A proveniência dos dez arquivos CycloneDX foi aferida pelos bytes da revisão original. A medição OpenRewrite para Java está em desenvolvimento.

Em `3e0bd99f`, 36 testes passaram com OpenRewrite offline e sua imagem fixada. A receita local de Java 17 identifica o uso de Charset.forName para UTF-8, localiza a mudança e compara o controle corrigido.

### Prova do módulo 5

Na instalação viva, os seis itens de banco foram pulados porque o snapshot não continha migrações no diretório examinado. A execução de migração e restauração foi verificada em PostgreSQL de laboratório.

O módulo de banco entrou em `d7f7a189`. Em `35db707f`, passaram TypeScript, 270 arquivos da suíte oficial, 52 testes complementares e 21 testes do laboratório. Em `97938e35`, a confirmação de SIGKILL recebeu três controles adicionais de prazo e passou nos nove pontos de interrupção, com revisão independente.

A imagem fixada em `2b2a0a5e` passou em 21/21 com a CLI, banco de teste e exames sobre SQL original e substituído. A revisão de `77d9a1d4` aceitou a distinção entre uma linha demonstrada e a posição parcial de um bloco SQL.

A CLI e as ferramentas passaram na integração de diagnóstico. No aceite acumulado, a prova de `pg_stat_statements` voltou a confirmar o SQL original e a deixar provável o SQL substituído depois que a fixture do examinador devolveu o vínculo de leitura em `994e6ba8`. A revisão do posicionamento em blocos continua em homologação.

Na retomada, a imagem da fonte `840a02a6` passou nos 20 testes dirigidos. O controle SQL em `99817b08` verificou a identidade da consulta medida e três amostras de execução. A atribuição de diagnósticos às linhas de origem está em revisão.

**Banco de dados.** Em homologação, `personal:banco` usou PostgreSQL descartável para aplicar migrações, restaurar dados de teste e analisar consultas. A prova da imagem em `fbd1ed3f` teve nove testes aprovados. Um laboratório adicional excedeu o prazo de uma migração válida e verificou o SQLSTATE 57014 na cobertura. A imagem de C5-R4, fixada em `a3d02361`, passou nos dez testes de banco, incluindo falha no commit do lote, migração e restauração. A revisão independente de `5d494800` abriu C5-R5 para atribuição de falhas de transação e identificação de rejeições SQL. A imagem `e6b76eb4` passou nos onze testes de banco e pela CLI em `8bf6ed47`.

Na amostra sintética de `a382ae45`, os 13 testes de banco passaram com PostgreSQL, Dexter e Squawk. O laboratório distingue erro do próprio comando SET CONSTRAINTS e rejeição do lote, incluindo resolução de esquema, e exige prova para atribuir a falha a uma migração.

Em `a22546c0`, o laboratório mediu uma consulta com PostgreSQL real e vinculou o resultado aos bytes da fonte pelo SHA-256. O achado confirmado ficou persistido. A troca da consulta no Git com reapresentação da mesma medição produziu um achado provável. Os revisores deste ensaio são sintéticos.

### Prova do módulo 6

Na instalação viva, prontidão publicou 183 medições e sete itens pulados. Três linhas registraram a mesma limitação de alertas no arquivo, no requisito e no resumo. A análise estática não determinou o destino montado em tempo de execução.

Prontidão entrou em `ff7e75b0`. Em `0976b46a`, passaram a suíte oficial em 273 arquivos, os 52 testes complementares e o laboratório com a CLI em 43/43. A análise de configuração e a coleta de evidências de prontidão são passivas.

A imagem fixada em `85f4c410` passou em 43/43 com CLI. A revisão independente de `3b9e0115` examinou a leitura de tags e literais YAML no Compose.

O candidato `b2e62e6b`, fixado em `85f4c410`, passou em 43/43, incluindo imagem e CLI. A revisão de `3b9e0115` confirmou que uma tag YAML vazia impede conclusão sobre reinício e que o mesmo texto em uma string preserva o controle válido.

A imagem da fonte `060b8269` passou em 36 testes. A rodada de `f485490c` trata alvos Nginx variáveis, expansão em heredoc e extensões Compose inválidas. Aguarda o aceite físico dessa versão.

**Prontidão para produção.** Em homologação, `personal:prontidao` registrou evidências locais de configuração, Gitleaks, Hadolint e Trivy em execução offline. O laboratório exerceu também a conversão de um achado em tarefa. A imagem fixada em `a2c2a68f` passou em 19 testes de prontidão e sondagem local. A revisão de `757eced2` identificou omissões na análise de Compose, dotenv e configuração por site, além de valores de cabeçalho que precisam ser removidos da evidência. O commit `01101716` guarda apenas as classes de proteção dos cabeçalhos e passou em 18 testes locais. A imagem `74133e4d` passou nas 29 provas dirigidas de prontidão e na CLI com HTTPS local. A confirmação independente é necessária antes de transformar um achado provável em tarefa.

O coletor passivo de `2cafe62b` passou nos 32 testes de homologação. A imagem reconstruída ficou em `256589e2`. Sem revisão independente, uma observação TLS permanece provável e a CLI recusa convertê-la em tarefa.

Em `049b33c9`, os 34 testes passaram com a imagem de prontidão e as regras atualizadas de análise estática de Compose e de scripts de backup.

### Prova do módulo 7

Na instalação viva, desempenho publicou uma medição e cinco itens pulados.

Desempenho entrou no produto em `35417201`. No candidato `dab29e0d`, passaram 275 arquivos da suíte oficial, 52 testes complementares e 70 testes do laboratório, incluindo a CLI e o histórico das medições.

A imagem fixada em `51d9a17b` passou em 68/68, incluindo o perfil de CPU e a CLI. Os controles de PNG e HTTP 404 em `ac495948` passaram na revisão estática por Sol 6.2 high.

A imagem da fonte `b5efe37c` passou em 68/68 na repetição completa e foi fixada em `51d9a17b`. A primeira passagem perdeu duas medições de CPU e ficou registrada. As 12 provas do coletor com o PNG corrigido em `ac495948` também passaram.

A integração `26aa6baf` passou em 67/67, inclusive o laboratório e a CLI do histórico de medições com PostgreSQL. Os dispositivos sob teste são locais. A mudança posterior de recursos estáticos em `00bc71dd` segue em homologação.

**Desempenho.** Em homologação, a CLI pessoal mediu Lighthouse, k6, CPU e PostgreSQL no mesmo snapshot. A imagem de `f5f9a9ec` passou nos três laboratórios com defeito e controle, backend indisponível e projeto vazio. A imagem R5, fixada em `d7299a8f`, passou nos três laboratórios e em duas medições reais consecutivas pela CLI. A segunda medição em `1156ed12` apontou a primeira em armazenamento privado e no relatório. A prova de `db875596` conferiu a associação de amostras do V8 à função, ao arquivo e à linha. O PostgreSQL de teste registrou as contagens antes e depois do workload. O caso HTTP usou somente tráfego local entre contêineres isolados. A revisão independente de `9a7018c4` abriu C7-R5 para recuperação de recursos Docker, precedência das rotas, origem do baseline e continuidade da medição estática.

Na integração `e4680e65`, passaram os três laboratórios físicos de desempenho e 30 testes dirigidos do coletor e orquestrador. A CLI executou duas medições independentes e localizou a referência anterior, com seis testes aprovados. A rodada corrigiu a seleção quando há medições incomparáveis entre dois exames.

Após a revisão independente por modelo distinto de `e3527238`, a integração `4e90e9c5` passou nos 62 testes com ferramentas físicas, na comparação entre execuções da CLI e na interrupção de conexão PostgreSQL bloqueada.

### Prova do módulo 8

Na instalação viva, documentação publicou 333 medições e 62 itens pulados. A prova dedicada conferiu os artefatos do TypeDoc e do grafo Mermaid.

Documentação entrou em `cfb05729`. O candidato `160dba62` passou nos 275 arquivos da suíte, nos 52 testes complementares e em 46 testes de ferramentas, integridade de artefatos e CLI.

Em `ba10a9b4`, o laboratório e a CLI passaram em 42/42. O parecer sobre `44ed392a` conferiu a proveniência da reflexão de módulo ambiente e o controle de posição independente.

Em `e02a6f2d`, a CLI e o laboratório passaram em 37/37. O ensaio verifica o símbolo, caminho e linha no relatório. A origem lexical em comentários está sob revisão no candidato seguinte.

Na integração `2c21f573`, os 37 testes aprovaram imagem, ferramentas reais e CLI. O relatório reconheceu a função `src/billing.undocumentedCharge` no arquivo e na linha da fixture. O controle rejeitou o nome de outro módulo e a linha divergente.

A fonte `782385cd` passou no laboratório da imagem. Em `7355c13c`, a atribuição de avisos documentais passou a distinguir caminhos ambíguos. Essa versão está em revisão independente por Sol 6.2 high.

**Documentação viva.** Em homologação, `personal:documentacao` produziu `api.json` e `dependencias.mmd`, com verificação de conteúdo antes da publicação no relatório privado. Os 18 testes da imagem fixada em `da58dca6` passaram. A revisão de `9c2782fd` identificou problemas de atribuição de arestas, precedência de configuração TypeScript e leitura de JSDoc. A imagem de C8-R5 em `5c92b552` passou nos 20 testes dirigidos e nas seis provas da CLI de homologação. A revisão independente por modelo distinto, Sol 6.2 high sobre `fafc14d3`, encontrou duas atribuições que podiam produzir falsos positivos de dependência. A ordem C8-R6 cobre atribuições de ambiente, subgrafos e localização de provas.

A imagem de documentação fixada em `7e27197e` passou nos 21 testes com as ferramentas locais e nos seis testes da CLI na integração individual.

A rodada fixada em `bd0211ec` passou nos 25 testes de documentação, incluindo o tratamento de diretórios de comandos e a origem de arestas de Mermaid com frontmatter. As CLIs de documentação e conformidade passaram nos seis testes após essa integração.

### Prova do módulo 9

Conformidade entrou no ramo do produto em `cf3f5010`. A correção da recusa de contrato permitiu publicar 480 medições e 999 achados na instalação viva. Houve 49 itens pulados e 171 linhas de cobertura em falha. Destas, 169 correspondem a arquivos com análise estática parcial, uma resume esse limite e uma registra o teto que deixou 3.528 achados de fora.

A imagem fixada em `72fc96fd` passou em 41/41, incluindo a CLI. Em `696d81a9`, o revisor aceitou as provas da negação composta e do motivo exato da cobertura npm. Na fixture de atribuição, ScanCode e Presidio são aplicáveis. ORT e a política npm registram ausência de manifesto aplicável. O analisador local identifica as chamadas de origem indeterminada como cobertura parcial.

O laboratório e a CLI da integração `30cab4eb` passaram em 36/36 com dados artificiais. A revisão de `52b078d2` identificou casos de perda de origem por efeito de chamada. Uma rodada adicional cobre esses casos.

A integração `30cab4eb` contém a revisão de efeitos locais `52b078d2`. O rastreamento continua limitado à origem estática demonstrável; a homologação física da integração está em andamento.

A imagem da fonte `ee77a916`, fixada em `5e9bdd29`, passou em 27/27 com dados sintéticos. A revisão independente por Sol 6.2 high encontrou casos ambíguos na ordem de avaliação. A correção está em homologação.

**Conformidade (LGPD e licenças).** Em homologação, `personal:conformidade` analisou licenças e dados pessoais com ScanCode, ORT e Presidio em um projeto sintético. A imagem fixada em `6c3cddbf` passou nos nove testes, inclusive o laboratório que exige detectar o CPF artificial e a licença plantada e aprovar um controle limpo. Na rodada C9-R3 a imagem fixada em `381f577b` passou nos 16 testes e nas seis provas da CLI em `ffe86c74`. A revisão independente de `b433235e` apontou falhas de rastreamento de campos e de triagem entre licenças. Em `c0bb5637` a triagem manteve os pares nas seis permutações de classes e registrou o total omitido no limite. A imagem de C9-R4 fixada em `cb1c48ec` passou nos 20 testes e no laboratório com ScanCode, ORT e Presidio. A CLI passou nas seis provas na integração `3ede9a43`. A revisão desta versão está pendente.

A imagem fixada em `e1798884` passou nos 22 testes, incluindo licença e identificador pessoal artificiais. O parecer independente por modelo distinto de `86ec5e87` identificou falsos positivos e omissões na associação entre uma propriedade lida e uma operação de armazenamento ou registro. Os casos estão em C9-R6.

Na rodada de conformidade `362efd58`, 25 testes passaram sem saltos. O laboratório da imagem avaliou a atribuição por AST em dados artificiais, além de licença e identificação pessoal. A revisão da rodada está na fila.

### Opções de economia por projeto

No arquivo de instalação, cada entrada de `project` ou `projects` pode incluir
`"economy": {"map": false, "measurement": false}`. Ambas as opções são
independentes e ligadas por padrão quando omitidas. `map` controla o mapa
compacto enviado ao examinador dos módulos 1 a 10. `measurement` controla o
registro de observações de tokens de jobs nativos desse projeto; os recibos
físicos permanecem preservados. A mudança exige reiniciar o runtime para ser
aplicada aos supervisores. 

Exame em lotes (módulos 2 a 9): `"economy": {"batch": false}` desliga; `batchTokens`
(padrão 40000) e `batchFiles` (padrão 8) ajustam o lote. Um lote é uma só chamada
com a lista de checagem uma vez; a resposta, o recibo de leitura (`requestId`,
`promptDigest`, `binding`) e a cobertura continuam por arquivo. Um arquivo
inválido ou com achado alto repete sozinho, com a sessão nativa ligada ao arquivo;
um arquivo maior que o orçamento vai sozinho.

Exame em lotes nos módulos 1 e 10 (mesma opção `economy.batch`):

- **Módulo 1 (segurança).** O exame já era por fatias de até 15 arquivos. Com a
  opção ligada, a fatia fecha também pelo tamanho estimado de leitura
  (`batchTokens` x 4, pois o examinador abre os arquivos com as próprias
  ferramentas) e um arquivo maior que isso vai sozinho; `batchFiles` não se
  aplica, o teto continua 15. Com `"batch": false` cada arquivo é uma chamada.
  Cada chamada gera um recibo (SHA-256 do registro: chamada, sessão nativa,
  perfil, arquivos, hash do conteúdo e se o arquivo foi julgado). Os recibos vão
  em `cobertura.md` ("Recibos das chamadas") e em `bruto/achados-brutos.json`.
  Arquivo que a resposta não marcou como lido é pedido sozinho; se continuar sem
  julgamento fica `pendente` (sem linha de cobertura, sem cobertura pelo mapa) e
  entra na nota do relatório. Resposta inválida do lote repete todos os arquivos
  sozinhos.
- **Módulo 10 (design).** Só o exame de código das telas sem captura PNG e sem
  referência visual entra no lote (resposta `{"kind":"exame-lote"}` com um item
  por tela). Tela com captura continua com chamada própria, porque o examinador
  precisa abrir a imagem. A crítica visual (examinador e revisor, Opus alto, uma
  tela por vez) e toda confirmação de achado nunca entram em lote. O recibo do
  lote lista cada tela com o hash do código e se foi julgada; tela omitida ou
  inválida é examinada sozinha e ganha o próprio recibo. Envelope errado: todas
  as telas caem para chamadas individuais.
