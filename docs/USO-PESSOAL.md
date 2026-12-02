# Uso pessoal

Um titular, no servidor. A conversa fica no banco da instalação e aparece na tela Conversa do painel. O Happier foi retirado: não há transporte Happier, serviço Happier nem rota pública do Happier. Sem este opt-in o sistema continua bloqueado.

## Isolamento da instalação pessoal

A opção `isolation` fica no primeiro nível de `installation.json`. Em instalações pessoais, inclusive nas existentes, a ausência desse campo seleciona `"simple"` depois da atualização. Para voltar ao isolamento anterior, configure `"isolation": "strict"` e recarregue a configuração pelo procedimento de atualização da instalação.

No modo simples, o programador executa no host, em um worktree Git destacado. O commit candidato é guardado no repositório do projeto antes da retirada do worktree. Revisores e exames simultâneos compartilham um checkout por repositório e commit até a saída do último leitor. O exame de segurança usa uma visão separada quando precisa retirar supressões de scanner versionadas. Os coletores recebem uma montagem de leitura. A conta de cada CLI tem seu próprio `HOME` em `accounts/<id>`. O host precisa do Git, de Python 3, de Landlock ABI 3 ou posterior e dos CLIs dos provedores utilizados. O supervisor usa uma unidade do systemd do usuário quando disponível. No Compose, pode lançar o trabalhador como processo filho. O processo de revisão pode escrever no diretório da própria conta e no temporário do job. O kernel impede que ele altere o checkout compartilhado.

Um worktree compartilha objetos e histórico. Seus arquivos versionados descompactados ainda ocupam espaço. Para um projeto com 5 GB de arquivos versionados, reserve aproximadamente outros 5 GB por programador simultâneo e por checkout de leitura distinto. O espaço volta ao encerrar o job ou liberar o último leitor. Logs, resultados, relatórios, banco, backups e ferramentas têm custo próprio.

**Limite de confiança.** Programas que rodem com o usuário do serviço podem alcançar os arquivos, a rede e os logins aos quais esse usuário tem acesso. Diretórios de conta selecionam as credenciais de cada execução. A separação de credenciais entre processos no mesmo usuário depende das permissões do host. Use o modo estrito quando precisar de isolamento por contêiner, inventário de montagem e evidência de execução do runtime estrito.

**Ferramentas dos módulos 2 a 9.** No modo simples, cada exame usa primeiro a imagem comum fixada em `<dataDirectory>/simple-tools-image.json`, depois a imagem fixada do módulo em `deploy/modules/<módulo>/digest.txt` e por último o coletor instalado no host. A etiqueta local `agent-control-exam-tools:simple` sozinha não é usada: sem o arquivo fixado, cada módulo volta para a própria imagem. O coletor do host precisa do ponto de entrada, do manifesto das ferramentas e de uma montagem de leitura com Bubblewrap e rede isolada. Desempenho exige contêineres para medir os serviços.

Prepare a imagem comum com `npm run personal:tools-image -- <instalação.json> [--manter-cache]`. O build roda no builder dedicado `agent-control-<instalação>` (criado se faltar, nunca o padrão do Docker), que é parado no fim; sem `--manter-cache`, só o cache desse builder é limpo. A imagem nova passa pela prova de cada coletor (`ac-collect <coletor> --check`, sem rede e sem privilégio) e só então o ID é gravado em `<dataDirectory>/simple-tools-image.json`, com modo `0600`, e a etiqueta `agent-control-exam-tools:simple` passa a apontar para ele. Prova que falha não fixa nada e a imagem anterior continua. Depois de fixar, as imagens antigas dos módulos 2 a 9 e a comum anterior são registradas como candidatas da retenção, que só as remove quando não estiverem mais fixadas nem em uso. O contêiner e o volume do builder dedicado (`buildx_buildkit_agent-control-<instalação>0` e `..._state`) não aceitam rótulos e são reconhecidos pelo nome reservado; os demais contêineres, redes e builds do AC levam `com.agent-control.installation`, `com.agent-control.project` (quando há projeto) e `com.agent-control.kind`.

O exame de segurança procura primeiro o coletor do host e depois a imagem comum fixada. Sem o arquivo fixado e sem o coletor do host, ele usa a imagem de `verify-image.json` e o snapshot anterior. A renovação das bases também usa essa imagem até a comum ser fixada. A verificação de design segue o fluxo próprio do módulo 10.

**Manutenção.** Use `npm run personal:maintenance -- <instalação.json> --limpeza-simples` para listar cópias terminais e recursos Docker elegíveis. Acrescente `--aplicar` para efetivar a limpeza. A retenção automática também examina os temporários antigos e os worktrees de trabalhadores registrados, limpos e já integrados. A cópia de um programador que concluiu com sucesso fica protegida até o registro do candidato importado. Jobs terminais sem commit podem liberar a cópia imediatamente. A limpeza do cache de build é compartilhada pelo daemon Docker.

## Ligar um repositório em um comando

Com as imagens dos workers já construídas (seção "Imagens dos workers") e um banco PostgreSQL vazio só para este projeto:

```bash
npm run personal:project -- /caminho/do/repositorio --db postgresql://usuario:senha@127.0.0.1:5432/banco --label meuprojeto
```

O comando cria `~/.agent-control/<label>/installation.json` (fora do repositório, modo `0600`), inicializa o ledger, ativa o runtime nativo e cria a conversa. Sem conta registrada, ele para com código de saída 1 e mostra o comando `account-add` do login da conta; rode-o num terminal, conclua o login e rode o mesmo comando de novo. Ele não copia login nenhum do seu usuário: uma cópia divide o refresh token com o original e a primeira renovação derruba um dos dois. Pode ser repetido sem duplicar nada.

Depois, deixe os serviços permanentes (systemd do usuário; voltam depois de um reboot se `loginctl enable-linger $USER` estiver ativo):

```bash
npm run personal:services -- ~/.agent-control/meuprojeto/installation.json meuprojeto
```

Para remover: o mesmo comando com `--remove`. Os passos abaixo são o caminho manual, peça por peça.

### Mais um projeto no mesmo painel

Para o outro repositório aparecer como mais um projeto no painel que você já usa (mesmo banco, mesmos logins e a mesma máquina):

```bash
npm run personal:project -- --add ~/.agent-control/ispagent/installation.json /caminho/do/outro --label outro
```

O comando acrescenta o projeto em `projects[]` com um id novo e o caminho absoluto do repositório, registra o projeto, o dono e o repositório no banco que já existe, dá acesso às contas desse dono e publica a primeira política de capacidade e a de qualidade. Em seguida abre a conversa do projeto. O nome do projeto no painel é o passado em `--label`.

Antes de reescrever `installation.json`, o comando confere se `nativeBootstrap` aceita o repositório em `projects[]`. O arquivo anterior fica ao lado, em `installation.json.before-add-<label>`. Rodar de novo não duplica.

O comando recusa um caminho que não é Git ou não tem branch, um repositório que já está nesta instalação, um caminho dentro do diretório de dados e um repositório que pertence a outra instalação. Antes de qualquer gravação, também confere as permissões com `projectRepositoryIdentity` e recusa com `PROJECT_REPOSITORY_PERMISSIONS` se o repositório ou o `.git` tiver escrita para grupo ou outros ou não pertencer ao usuário do serviço (`chmod go-w <repo> <repo>/.git`).

No fim ele pede o reinício do gateway que já está no ar. Depois do reinício, o gerente de cada projeto com conversa sobe junto com o gateway (até o limite de quatro projetos abertos), sem esperar alguém abrir o projeto no painel, e consome os pedidos de correção que as rodadas deixam na conversa. O nome do serviço é o diretório da instalação (o `basename` de `dataDirectory`), o mesmo critério de `personal:services`:

```bash
systemctl --user restart agent-control-gateway-<nome>
```

### Restringir as contas de um projeto

Por padrão, cada projeto pode usar todas as contas ativas da instalação (`allowedAccountIds` ausente em `project` ou `projects[]` no `installation.json`). Para restringir um projeto (pelo UUID ou pelo rótulo) a uma ou mais contas ativas (`ac_accounts.enabled`) nos exames, revisões e etapas de design:

```bash
npm run personal:project -- --contas ~/.agent-control/ispagent/installation.json outro <uuid>[,<uuid>...]
```

Para remover a restrição e voltar a permitir todas as contas ativas:

```bash
npm run personal:project -- --contas ~/.agent-control/ispagent/installation.json outro --todas
```

Antes de atualizar o `installation.json`, o comando grava uma cópia em `installation.json.before-contas-<AAAAMMDD-HHMMSS>` e recusa qualquer UUID inválido ou que não seja uma conta ativa da instalação. Com a restrição ativa, o examinador e o revisor dos módulos 1 a 10 (incluindo `personal:verify`, a espera de cota `--esperar-cota` e o design em `preparar`, exame, crítica visual, confirmação e `criar`) usam apenas a interseção entre as contas do runtime e `allowedAccountIds`. Se a conta permitida estiver ocupada ou sem cota, a execução espera ou recusa sem cair para outra conta; se a interseção ficar vazia para o papel pedido, recusa com `PROJECT_ACCOUNTS_UNAVAILABLE`. Com uma só conta permitida, a segunda opinião dos achados altos vem de outra sessão da mesma conta (Opus 5.5 `medium`), o que basta para fechar um achado alto. A cópia de segurança ganha um sufixo `-2`, `-3`… quando há duas gravações no mesmo segundo. A conta precisa ter acesso ao projeto; uma conta ativa sem acesso é gravada, mas o exame recusa com `PROJECT_ACCOUNTS_UNAVAILABLE`.

### Remover um projeto

Para tirar da instalação um projeto que não é o principal (pelo UUID ou pelo rótulo):

```bash
npm run personal:project -- --remover ~/.agent-control/ispagent/installation.json outro [--apagar-dados] [--sim]
```

Sem `--sim` o comando só mostra a prévia, com tamanhos, e não muda nada. Com `--sim` ele recusa enquanto o projeto tiver job nativo ativo, vaga ou reserva não liberada, ou exame em andamento. Atividade parada não segura a remoção: um job `uncertain` ou `running` criado há mais de 24 h, sem gerente com licença válida no contexto, sem contêiner próprio em execução e sem processo dentro da pasta do job é encerrado como `failed` na mesma transação do arquivamento (vaga liberada com recibo `project-removal-stale`, intenção fechada se nada mais a usa, linha `project.remove.stale_job_closed` na auditoria); e o marcador `verificacoes/<id>/andamento/.running` cujo exame não está em andamento pela mesma regra do `personal:status` sai depois do commit. A prévia lista o que seria encerrado; o que não dá para provar parado continua recusando, com o motivo. Depois ele grava `installation.json.before-remove-<AAAAMMDD-HHMMSS>`, tira o projeto de `projects[]` (e de `managerTransport.contexts` e `remoteDevelopment.projects`; o bloco `remoteDevelopment` sai se ficar sem projeto) só depois que o banco confirmou, marca o projeto como arquivado no banco (`ac_projects.archived_at`, migração 124), arquiva os contextos e revoga os acessos de conta. Recibos e histórico ficam. Com `--apagar-dados` remove também as pastas de job nativo do projeto, `qa-cache/<id>`, `verificacoes/<id>`, os worktrees, imagens, temporários e rodadas do registro de artefatos, os worktrees compartilhados e os contêineres, volumes e imagens com o rótulo `com.agent-control.project=<id>`; o que não der para provar livre fica e aparece no relatório, que termina com o comando exato para repetir, pelo UUID (o rótulo de um projeto arquivado não o encontra mais). O repositório do projeto nunca é apagado. Um projeto que já saiu do `installation.json` mas ainda está no banco é removido pelo UUID. O relatório fica em `project-removals/` na pasta de dados. Depois, reinicie o gateway.

### Pastas que o painel pode abrir

O painel só lista pastas dentro das raízes gravadas em `projectRoots`. Nada fora delas aparece.

```bash
npm run personal:roots -- ~/.agent-control/ispagent/installation.json list
npm run personal:roots -- ~/.agent-control/ispagent/installation.json add /caminho/da/pasta --label projetos
npm run personal:roots -- ~/.agent-control/ispagent/installation.json remove projetos
```

`add` grava o caminho real e absoluto. Recusa `/`, a home inteira, o diretório de dados e um caminho com link simbólico no meio. O arquivo anterior fica em `installation.json.before-roots`. No fim, reinicie o gateway com o comando que ele imprimir.

### Projeto em outro servidor

No painel, em "Novo projeto", escolha "Outro servidor (SSH)". Copie a chave pública para o `~/.ssh/authorized_keys` do usuário nesse servidor. Informe host, porta e usuário, confira o fingerprint e confirme. Navegue até a pasta e crie. A cópia fica neste servidor. O resultado volta no branch `agent-control/…` do outro servidor. O branch principal de lá não muda.

## Instalar

1. PostgreSQL e Docker no servidor.
2. Crie um arquivo de instalação fora do repositório, modo `0600`, com `activation` igual a `personal`, `accountHomesDirectory` dentro de `dataDirectory`, e o `databaseUrl`.
3. `npm run personal:setup -- /caminho/instalacao.json`

O comando inicializa o ledger, o operador, o cofre se estiver no arquivo, e o `native-setup`. Se as imagens nativas ainda não existirem, rode `npm run personal:images -- /caminho/instalacao.json` (seção abaixo) e reinicie o gateway com o comando que ele imprimir.

### Imagens dos workers

O `claude` do host é um ELF dinâmico com glibc. A imagem Node Alpine não o executa (`no such file or directory` no interpretador). As imagens de planejamento e de execução usam Node Debian slim. O `grok` é estático e o Codex usado na imagem é o ELF musl do pacote npm, não o `codex.js`.

```bash
npm run personal:images -- <instalação.json>
```

O comando faz a sequência que antes era manual: acha o ELF do Codex em `$(npm root -g)/@openai` (o `codex` do PATH é um script e é recusado), usa `AC_NATIVE_CLAUDE_BIN` e `AC_NATIVE_GROK_BIN` se já estiverem exportados, roda `prepare-native-planning-image.mjs`, `prepare-native-execution-image.mjs` e `prepare-native-tools-image.mjs`, constrói as tags `ac-native-planning:personal`, `ac-native-execution:personal` e `ac-native-tools:personal`, exporta os três ids e roda `personal:setup`. No fim ele imprime o reinício do gateway. O nome do serviço é o diretório da instalação, ou o segundo argumento, o mesmo de `personal:services`:

```bash
systemctl --user restart agent-control-gateway-<nome>
```

Confira com `docker run --rm --entrypoint /usr/local/bin/claude ac-native-planning:personal --version`.

Para deixar no ar: `docker compose -f deploy/compose.personal.yml up -d`. O `restart: unless-stopped` sobe de novo depois de um reboot. O socket do Docker entra só no broker.

Um projeto sem arquivo de QA continua com o comando de hoje: roda na imagem de tools, sem rede, sobre uma cópia somente leitura do commit. Confere três coisas que não dependem de instalar nada: não há marcador de conflito de merge, todo `.json` é válido e todo `.js`, `.mjs` e `.cjs` passa em `node --check`.

Para rodar o preparo e os testes de um projeto, grave listas de argumentos. O primeiro item de cada lista é um destes nomes, resolvido no `PATH` da imagem: `npm`, `npx`, `pnpm`, `corepack`, `yarn`, `node`, `make` ou `sh`. Não é texto de shell. O preparo é opcional. Ele roda com a rede padrão do Docker, sem credencial e sem a conta de IA, numa cópia gravável do commit. O cache de dependências fica em `<dataDirectory>/qa-cache/<id>` e entra no contêiner em `/cache`. O teste roda em seguida, sem rede, na mesma cópia. O tempo fica entre 30 e 1800 segundos. Se o preparo falha, o QA falha com `QA_PREPARE_FAILED`. As últimas 40 linhas da saída aparecem na conversa.

`<projeto>` é o label ou o id. `set` grava o arquivo com modo 600. No fim, reinicie o gateway.

```bash
npm run personal:qa -- <instalação.json> <projeto> show
npm run personal:qa -- <instalação.json> IspAgent set --prepare '["corepack","pnpm","install","--frozen-lockfile"]' --test '["corepack","pnpm","--filter","@ispagent/shared","test"]' --timeout 600
npm run personal:qa -- <instalação.json> <projeto> clear
```

Para um teste que precisa de PostgreSQL, `set` aceita `--services` com um objeto JSON, não texto de shell. A imagem é `postgres:15-alpine`, `postgres:16-alpine` ou `postgres:17-alpine`.

```bash
npm run personal:qa -- <instalação.json> IspAgent set --prepare '["corepack","pnpm","install","--frozen-lockfile"]' --test '["corepack","pnpm","test"]' --services '{"postgres":{"image":"postgres:16-alpine","database":"qa_test"}}'
```

O preparo continua na rede padrão do Docker, sem banco. O teste entra só numa rede interna, sem porta publicada, com um Postgres efêmero. O nome do banco é o do JSON. O usuário e a senha nascem em cada execução, e a senha não entra no contrato nem no digest. O digest guarda a imagem e o nome do banco. O teste lê `QA_DATABASE_URL`. No fim, o contêiner do banco e a rede são removidos. Sem `--services`, o teste segue sem rede e o digest do contrato não muda.

No painel, Configurações → QA do projeto mostra e grava o mesmo arquivo, para o projeto selecionado, só para o dono da instalação. Os campos são preparo, teste, tempo e banco de teste. Não há campo de shell: cada argumento vai em uma linha. Depois de gravar, a configuração vale no próximo início do gateway. "Reiniciar agora" reinicia o serviço quando o gateway está sob systemd, do mesmo jeito que a criação de projeto.

`AC_PERSONAL_QA_ARGV` ainda substitui o comando dos projetos que não têm arquivo. O arquivo do projeto prevalece. Se o QA falhar, a tarefa é corrigida uma vez e, se falhar de novo, o gerente propõe um plano novo, uma única vez.

Sempre que reconstruir uma imagem ou mudar o QA, rode `npm run personal:images -- <instalação.json>` de novo e reinicie o gateway com o comando impresso. O setup atualiza os IDs das imagens, a política de qualidade e os modelos de plano das conversas.

#### Referências na matriz de QA

Escreva um requisito `REQ-<número>` por linha em `requisitos.md` ou `requirements.md`. Use crases simples para o nome exportado e o caminho do arquivo. O caminho é relativo à raiz do snapshot, com `./` opcional. Tanto `de` quanto `from` qualificam o nome que os precede.

- **Lista declarada no começo da linha.** Em `` REQ-01: `somar` de `src/preco.mjs` e `validar` de `src/pedido.mjs`; regras do pedido ``, a matriz exige as duas operações e exibe a descrição como contexto. A lista aceita vírgula e as conjunções `e`, `and`, `além de`, `bem como` e `as well as`. Um nome sem caminho nessa lista precisa identificar uma única exportação.
- **Operação explícita.** Use `calcular com` ou `conferir com`, seguidos por uma referência qualificada ou lista de referências qualificadas, com parênteses opcionais. Pode incluir `deve-se` antes do verbo e um objeto introduzido por `o`, `a`, `os` ou `as` antes de `com`. Por exemplo, `` Para obter o resultado esperado, deve-se calcular a saída esperada com (`somar` de `src/preco.mjs`) ``.
- **Formas parentetizadas legadas.** São reconhecidos `calcular` e `conferir` seguidos diretamente da lista entre parênteses, com objeto opcional de artigo e uma palavra. Essa forma admite a indicação final `em duas operações` ou `em <número> operações`. Também são reconhecidos `cálculo` e `operação` antes da lista entre parênteses. O rótulo `operação` admite um modificador de uma palavra, como `operação antiga`. Qualifique com caminho cada referência dessas formas.
- **Sujeito de retorno.** Em `` `somar` de `src/preco.mjs` retorna o texto `OK` ``, a referência antes de `retorna` ou `devolve` identifica a operação. O retorno pode ser descrito em prosa ou terminar com um único literal em crases simples. Uma oração iniciada por `retorna`, `retornar`, `devolve` ou `devolver` também pode usar esse formato de literal como contexto.

Ponto final, interrogação, exclamação e ponto e vírgula separam orações fora de crases, parênteses e colchetes. Vírgula ou conjunção separa quando introduz uma operação ou uma oração de retorno. Em `` O resultado esperado é `OK` de `a.mjs`, e `primeira` de `a.mjs` retorna esse texto ``, a matriz mantém o vínculo com `primeira` e indica cobertura limitada pela menção qualificada a `OK`. Qualificadores junto à referência, como `(resultado esperado)` ou `como resultado esperado`, impedem que a construção inteira seja aceita como operação.

Referências em crases fora dessas formas ficam no contexto da linha e deixam a cobertura limitada. Incluem-se anotações parentetizadas em prosa, como `` A mensagem de sucesso deve ser (`OK` de `a.mjs`) ``. Um caminho explícito que não existe no snapshot fica como referência sem resolução. Requisitos em prosa sem referência, inclusive a forma legada `` retorna `OK` ``, podem ser vinculados pelo código `REQ-<número>` no título do teste. O vínculo estático só vira prova quando a asserção correspondente é observada e o teste passa nas três execuções.

### Combos de equipe

Cada projeto usa um combo. O combo diz, para cada papel, o provedor, o modelo, o esforço, a quantidade, a conta (opcional) e as reservas em ordem. A reserva assume quando o perfil titular está sem cota ou sem login; se a reserva estiver na mesma conta, ela para junto (veja "Limites de uma conta só por provedor" em "Adicionar contas"). Quatro já vêm prontos. Em `complexo`, `intermediário` e `economia`, todos os titulares usam Claude (o Grok foi retirado): trabalho comum em Claude Sonnet 5.5, trabalho grave em Claude Opus 5.5, e a reserva de cada papel é o outro modelo Claude; só a reserva do revisor é Codex. O que torna o revisor (e o juiz) independente é a sessão nova, não o provedor: ele pode ser do mesmo provedor e até da mesma conta do programador, mas sempre começa uma conversa nova, sem a sessão, o id de conversa, o token de retomada, a transcrição nem o worktree de quem escreveu. Antes de lançar, o produto confere isso e recusa com `REVIEW_SESSION_NOT_FRESH` um revisor que reaproveite a sessão, a vaga ou o job do programador ou que cite algum desses ids. Como a conta pode ser a mesma, a memória automática do Claude fica desligada em todos os papéis (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`) e o avaliador nativo só lê abaixo da sua pasta de trabalho (`Read(//work/**)`), nunca a home da conta onde ficam as transcrições do programador. Mesmo assim os combos prontos põem o revisor num modelo diferente dos programadores (Opus contra Sonnet), o que reduz o viés sem custo. Na mesma conta valem os limites de execução e de cota de sempre. Uma reserva cujo provedor não tem conta ativa (ou, no Codex, login) é pulada ao aplicar o combo, sem recusa: um projeto só com Claude usa os combos prontos sem a reserva Codex do revisor. Quando existe conta Codex mas nenhuma tem login, a resposta do combo avisa "Reserva do revisor (Codex) sem login, pulada." O provedor de um titular continua obrigatório.

`complexo`: gerente Claude Opus 5.5 alto, reserva Claude Sonnet 5.5 alto; 3 programadores normais Claude Sonnet 5.5 alto, reserva Claude Opus 5.5 médio; 1 programador básico Claude Sonnet 5.5 médio, reserva Claude Opus 5.5 médio; 1 programador delicado (difícil e front-end) Claude Opus 5.5 médio, opcional, na primeira conta Claude cujo teto aceita Opus (a Max quando há tetos); revisor Claude Opus 5.5 alto, reserva Codex GPT 6.1 Sol alto; QA Claude Sonnet 5.5 alto, reserva Claude Opus 5.5 médio.

`intermediário`: gerente Claude Sonnet 5.5 alto, reserva Claude Opus 5.5 médio; 3 programadores normais Claude Sonnet 5.5 médio, reserva Claude Opus 5.5 médio; 1 programador delicado (difícil e front-end) Claude Opus 5.5 médio, opcional, na primeira conta Claude cujo teto aceita Opus (a Max quando há tetos); revisor Claude Opus 5.5 alto, reserva Codex GPT 6.1 Sol alto; QA Claude Sonnet 5.5 médio, reserva Claude Opus 5.5 médio.

`economia`: gerente Claude Sonnet 5.5 médio, reserva Claude Opus 5.5 médio; 3 programadores normais Claude Sonnet 5.5 médio, reserva Claude Opus 5.5 médio; 1 programador delicado (difícil e front-end) Claude Opus 5.5 médio, opcional, na primeira conta Claude cujo teto aceita Opus (a Max quando há tetos); revisor Claude Opus 5.5 médio, reserva Codex GPT 6.1 Terra alto; QA só pelos testes do projeto, sem modelo.

`equilibrado` distribui a equipe pelas contas da instalação, cada papel na sua conta e com reserva em Gemini (`gemini-4-neon` `high` em `@gemini` e, quando configurada no `combos.json`, `gemini-4-hydrogen` `high` em `@geminiplus`, pelo CLI do Antigravity `agy`). Na instalação pessoal, o titular pode sobrescrever `equilibrado` em `combos.json` para manter a Max (`@reserva`) apenas como gerente (com reserva Claude Opus 5.5 médio em `@claude`, desde que `accountCaps["@claude"].models` inclua `claude-opus-5-5`) e design, sem usá-la como reserva dos outros papéis. No combo embutido: Gerente Claude Opus 5.5 médio em `@reserva` (aceita `reserves`, por exemplo Claude Opus 5.5 médio em `@claude`); Revisor Claude Opus 5.5 médio em `@reserva`, reservas Claude Sonnet 5.5 alto em `@claude` e Gemini Neon alto em `@gemini`; quatro programadores padrão (`@claude`, `@codex`, `@reserva` e Gemini Neon opcional em `@gemini`); programador delicado Claude Opus 5.5 médio em `@reserva`; QA Claude Sonnet 5.5 alto em `@claude`, reservas Gemini e Claude Sonnet 5.5 médio em `@reserva`. Sem `accountRoles.gemini` (ou `geminiplus`), cada entrada Gemini sem conta mapeada é pulada e avisada ("Vaga opcional de programador (Gemini, @gemini) sem conta mapeada, pulada.").

Um projeto novo nasce no `equilibrado` quando o `installation.json` mapeia todos os apelidos dos titulares dele (`accountRoles.reserva`, `claude` e `codex`) e essas contas podem ser usadas (existem, estão ativas, são do provedor certo, têm login e cabem nos tetos). Se a instalação mapeia contas mas alguma falta, ele nasce no `intermediário`, e o log do gateway diz por quê (`PERSONAL_FIRST_COMBO_FALLBACK Projeto novo no combo intermediário, não no equilibrado: COMBO_ACCOUNT_UNAVAILABLE (@codex).`). Sem `accountRoles`, nasce no `intermediário`. Se nem o `intermediário` puder ser aplicado, o projeto não recebe política de capacidade, o log diz `PERSONAL_FIRST_COMBO_UNPUBLISHED` e a conexão recusa com `ACCOUNTS_REQUIRED`.

Um combo precisa de gerente, revisor e pelo menos 1 programador padrão que não seja opcional. Reservas são recomendadas, não obrigatórias. Só vagas de programador podem ser opcionais (`COMBO_SLOT_OPTIONAL_INVALID`). O arquivo fica em `<dataDirectory>/combos.json` com modo 600 e substitui o pronto de mesmo nome. Aplicar cria os perfis que faltam e publica a política de capacidade do projeto. A escolha usa só os ids dessa política. Um perfil só é desativado se nenhuma política vigente de nenhum projeto o usar: a revisão mais recente de cada projeto, ou a revisão atribuída a um contexto que não está arquivado. Se faltar a conta ativa do provedor, nada muda.

#### Contas por vaga, cadeia de reservas e tetos

Cada vaga do combo (titular ou reserva) pode dizer em que conta roda com `account`: o id da conta, o label (`ac_accounts.label`, por exemplo `Enok Max`) ou um apelido `@reserva`, `@claude`, `@codex`, `@gemini` ou `@geminiplus`. Sem `account`, vale a primeira conta ativa do provedor, como antes. `reserves` é a lista de reservas, tentadas em ordem quando a conta da vaga está sem cota ou sem login; o formato antigo com uma só `reserve` continua sendo lido. A esgotada é a conta inteira, e uma vaga ocupada espera em vez de passar para a reserva. Dentro de um papel, a escolha percorre primeiro todos os titulares do nível e só depois as reservas. Os programadores de um combo são espalhados pelas contas: entre os titulares do nível que podem ser usados, ganha a conta com vaga livre (somando todos os papéis); os titulares na conta de `accountRoles.reserva` (a Max) só quando nenhum outro titular do nível tem vaga, para que ela seja a última a acabar; depois, menos programadores em andamento, o programador mais antigo dos últimos 7 dias (ou nenhum) e a ordem do combo. Assim, no `equilibrado`, tarefas seguidas alternam entre `@claude` e `@codex`, e a Max só recebe programador normal quando as duas estão sem vaga. Sem vaga em nenhuma conta, a tarefa espera na menos carregada; as reservas continuam só para quando nenhum titular pode ser usado; uma reserva igual a um titular do mesmo nível (mesma conta, modelo e esforço) não é repetida. `optional: true` numa vaga de programador pula a vaga com aviso quando a conta falta.

Os apelidos e os tetos ficam no `installation.json`:

```json
"accountRoles": {"reserva": "Enok Max", "claude": "Claude", "codex": "codex-titular", "gemini": "Gemini"},
"accountCaps": {
  "@claude": {"models": ["claude-sonnet-5-5"], "maxEffort": "high"},
  "@codex": {"models": ["gpt-6.2-sol"], "maxEffort": "medium"},
  "@reserva": {"models": ["claude-opus-5-5", "claude-sonnet-5-5"], "maxEffort": "medium"},
  "@gemini": {"models": ["gemini-4-neon"], "maxEffort": "high"}
}
```

`accountRoles` aceita só as chaves `reserva`, `claude`, `codex`, `gemini` e `geminiplus` (a segunda conta Gemini, veja "Conta Gemini"), cada uma com o id ou o label de uma conta. `accountCaps` é chaveado por id, label ou apelido; `models` lista os modelos permitidos e `maxEffort` o esforço máximo (`low` < `medium` < `high`; `xhigh` e `max` passam de `high`). Pelo menos um dos dois.

Ao aplicar o combo, um titular cuja conta não existe, está desativada, é de outro provedor, tem o mesmo label de outra conta ou (Codex) está sem login recusa com `COMBO_ACCOUNT_UNAVAILABLE`, e a resposta diz qual conta. Um apelido sem mapeamento recusa com `COMBO_ACCOUNT_ROLE_UNMAPPED` e diz a linha de `accountRoles` que falta. A reserva nessas condições é pulada e avisada ("Reserva do revisor (Gemini, @gemini) sem conta mapeada, pulada."). Uma vaga sem `account` usa a primeira conta ativa do provedor cujo teto aceita o modelo e o esforço (um revisor Opus alto não cai na conta limitada a Sonnet). Um titular acima do teto de toda conta possível recusa o combo com `COMBO_ACCOUNT_CAP_EXCEEDED`, e a resposta diz a conta e o modelo; uma reserva ou vaga opcional acima do teto é pulada e avisada ("Reserva do revisor (Codex) acima do teto da conta, pulada."), de modo que os combos antigos continuam aplicáveis com tetos. Quando o mesmo label está em mais de uma conta, vale a ativa (e, entre ativas, a do provedor da vaga) antes de declarar o nome ambíguo. Os tetos valem só em dois pontos: ao aplicar um combo e no `account-add`, que recusa o mesmo código quando os perfis iniciais da conta nova passariam do teto da chave que a nomeia (o label, o id ou um apelido mapeado para um deles). O perfil criado à mão pela API de controle (`profile.add`) não conhece o `installation.json` e não é conferido.

O `list` e a resposta de `apply` mostram, em cada vaga, a conta (com o label mapeado ao lado do apelido) e a cadeia inteira de reservas, separada por `→`. A tela Equipe do painel ainda não mostra contas nem Gemini: ela lista os combos sem as entradas Gemini, com a primeira reserva de cada vaga; um combo com gerente, revisor ou QA Gemini (ou só programadores Gemini) fica fora da lista e aparece em `unsupported`. Salvar pelo editor do painel grava o combo sem `account`, sem a cadeia e sem o nível delicado, por isso o painel recusa (`COMBO_PANEL_EDIT_UNSUPPORTED`) salvar por cima de um combo de mesmo nome que use contas, cadeia de reservas, vaga opcional, Gemini ou nível delicado (os quatro prontos têm nível delicado: salve com outro nome); edite o `combos.json` para esses campos. A resposta de aplicar pelo painel traz `skippedSlots`, `skippedReserves` e `message` (o resumo em português); numa recusa, traz `error`, a conta (`account`, `detail`) e `message`.

#### Equipe de exame (`examTeam`)

Quem examina e quem confirma cada módulo vem de `examTeam` no `installation.json` (`src/exam-team.ts`). Sem a chave, vale a equipe embutida sempre que `accountRoles` mapeia `claude`, `codex` e `reserva`: Sonnet 5.5 `medium` no ajust examina os módulos 1, 5 e 9, o Codex `gpt-6.2-sol` `medium` examina os módulos 2, 3, 4, 6, 7 e 8, a confirmação é da outra conta e o design é Opus 5.5 `medium` na Max. A tabela completa está em [MODULOS-DE-VERIFICACAO.md](MODULOS-DE-VERIFICACAO.md#quem-examina-e-quem-confirma). Sem esses três papéis, os exames ficam como antes.

Uma entrada por módulo (`seguranca`, `qa`, `arquitetura`, `dependencias`, `banco`, `prontidao`, `desempenho`, `documentacao`, `conformidade`, `design`) troca só aquele módulo:

```json
"examTeam": {
  "banco": {
    "examiner": {"provider": "claude", "model": "claude-sonnet-5-5", "effort": "medium", "account": "@claude"},
    "reserves": [{"provider": "claude", "model": "claude-sonnet-5-5", "effort": "medium", "account": "@reserva"}],
    "confirmer": {"provider": "codex", "model": "gpt-6.2-sol", "effort": "medium", "account": "@codex"},
    "confirmerReserves": [{"provider": "claude", "model": "claude-opus-5-5", "effort": "medium", "account": "@reserva"}],
    "concurrency": 1
  }
}
```

- `account` é o id, o label ou um apelido de `accountRoles`. Cada vaga respeita `accountCaps`: acima do teto ela é pulada e relatada, nunca roda.
- O confirmador titular precisa ser de outra conta e de outro provedor que o examinador (`EXAM_TEAM_CONFIRMER_NOT_DISTINCT`). O módulo 1 aceita só Claude como examinador (`EXAM_TEAM_PROVIDER_UNSUPPORTED`) e o design só Opus 5.5 (`EXAM_TEAM_DESIGN_MODEL_UNSUPPORTED`).
- `concurrency` (1 a 4) é o único jeito de rodar mais de uma chamada do módulo ao mesmo tempo. Sem ele, um trabalhador por módulo.
- Vagas do Gemini ficam inertes até o provedor existir. As vagas puladas saem em `skippedSeats` no andamento (`personal:status`) e nas notas do relatório.
- O `personal:status` e o vigia avisam quando o token de acesso do Codex vence em menos de 24 h; renove o login do Codex antes do exame.
- Os perfis `specialist` da equipe nascem ao aplicar o combo (`personal:combo … apply`), reservados só pela equipe (`teamOnlyProfiles`). Política nova com equipe começa com 1 avaliador por contexto; `personal:combo … avaliadores N` muda.

#### Nível delicado

O gerente marca cada tarefa do plano com `level`: `basic` (documentação, texto, configuração simples, poucas linhas), `standard` (o resto) ou `delicate` (tarefa difícil ou delicada, como segurança, banco, migração, concorrência e arquitetura, e todo front-end). Uma tarefa `delicate` reserva os programadores `delicate` do combo; num combo sem esse nível, uma tarefa delicada que não é de front-end usa os padrão. Front-end é uma pasta `web/` ou `templates/` (sem diferenciar maiúsculas) ou arquivos `.tsx`, `.jsx`, `.vue`, `.svelte`, `.astro`, `.css`, `.scss`, `.sass`, `.less`, `.styl`, `.html`, `.mdx`, `.hbs`, `.ejs`, `.pug`, `.erb`, `.jinja`, `.j2`, `.blade.php` e `.svg`. A política de qualidade do projeto pode declarar `frontEndRoots` e `backendRoots` (pastas do repositório): uma pasta de backend nunca é front-end (por exemplo `internal/web` em Go ou `templates/` de e-mail; uma pasta larga como `src` desliga a regra para os `.tsx` dentro dela), uma pasta de front-end sempre é, e a regra genérica de `web/` e `templates/` só vale quando o projeto não declarou nenhuma das duas. Sem declaração, arquivos em `tests/`, `test/`, `__tests__/`, `fixtures/` e `docs/` não são front-end, mesmo `.html`, `.svg` ou `.mdx`.

Toda tarefa cujos `writePaths` alcançam front-end recebe `delicate` do produto, com qualquer planejador (Claude ou Codex), e a proposta mostrada ao dono diz "Tarefa X no nível delicado por tocar front-end."; um plano publicado direto com essa tarefa em outro nível é recusado com `PLAN_FRONTEND_REQUIRES_DELICATE`. Se o combo aplicado não tem o nível delicado, a proposta é recusada com `PLAN_DELICATE_TIER_REQUIRED` e a conversa pede para aplicar um combo com esse nível (por exemplo `use o combo equilibrado`); uma proposta guardada de antes dessa regra não começa, fica encerrada (não é tentada de novo) e a conversa diz o motivo uma vez; aprovar uma proposta assim grava o descarte. Como `writePaths` é um prefixo (`src` cobre `src/tela.tsx`), o produto confere depois do trabalho os arquivos que o programador mudou: num combo, uma tarefa do plano fora do nível delicado que mudou front-end falha com `FRONTEND_CHANGE_REQUIRES_DELICATE`, o artefato não vai para revisão e o gerente replaneja a tarefa como delicada. A conferência lê o commit onde ele está (no isolamento Docker, o clone do job); se o git falhar, a tarefa falha com `FRONTEND_CHECK_FAILED`, sem prender a vaga. Um programador fora de um plano gerenciado (sem tarefa) não é conferido, e o log registra `FRONTEND_BACKSTOP_SKIPPED`.

`<projeto>` é o label ou o id. O comando age como o dono gravado nesse projeto.

```bash
npm run personal:combo -- <instalação.json> <projeto> list
npm run personal:combo -- <instalação.json> <projeto> apply intermediário
```

Na conversa, `equipe` mostra o combo atual. `use o combo <nome>` aplica e responde com o resumo. No painel gerenciado, a tela Equipe fica no menu depois de Tarefas: a lista, o botão "Usar este" e o editor, só para o dono da instalação.

## Ligar a conversa

A conversa fica no banco da instalação, na tabela `ac_personal_messages`. Não há servidor de conversa para subir. São dois comandos, uma vez só:

```bash
npm run gateway -- personal-connect <instalacao>  # cria a conversa do projeto e o cofre
npm run gateway -- serve <instalacao>             # o gateway; deixe rodando
```

### Conversar pelo terminal

Quando o revisor termina sem um veredito legível (por exemplo, JSON quebrado), a etapa fecha como "veredito inutilizável", sem contar como aprovação, e o revisor é chamado de novo. A primeira nova tentativa usa o mesmo revisor; a segunda evita as contas que já falharam nessa etapa e cai na reserva, se houver. Depois de duas novas tentativas sem veredito, a tarefa falha.

A conversa mostra cada papel pelo nome, com provedor, modelo e esforço: o gerente montando o plano, o programador começando e terminando (com o que ele disse, o commit e os arquivos alterados), o resultado do QA e o veredito do revisor com os apontamentos. O histórico fica na própria conversa, então aparece também no painel.

```bash
npm run gateway -- say <instalacao> "o que este repositório faz?"
npm run gateway -- say <instalacao> "crie docs/guia.md com ..."   # chega a proposta com as tarefas
npm run gateway -- say <instalacao> aprovar                        # ou: descartar, pare
npm run gateway -- say <instalacao> equipe                         # combo atual, papéis e a última atividade de cada um
npm run gateway -- say <instalacao> "use o combo intermediário"    # aplica esse combo e responde com o resumo
npm run gateway -- chat-log <instalacao> 600                       # acompanha a conversa por 600 s
npm run gateway -- chat-log <instalacao>                           # histórico
```

A mensagem entra na conversa do projeto, como se fosse escrita no painel. O gateway avisa cada etapa (programação, review, qa, integrate) e o resultado. Ao integrar no branch que está aberto no repositório, os arquivos no disco avançam junto; se você tiver uma edição local no mesmo arquivo, o disco não é tocado e o `git status` mostra a diferença.

### Painel no celular (Cezar)

O gateway serve a tela do Cezar presa ao projeto: as execuções, o fluxo de cada uma (programar, revisar, QA, integrar), o relato de cada papel e os commits. Os pedidos, `aprovar` e `pare` vão pela tela Conversa do painel ou pelo terminal. A tela Equipe, no menu depois de Tarefas, lista os combos, mostra o atual e deixa o dono aplicar ou editar um combo. Para abrir no celular e instalar como app:

```bash
npm run personal:cockpit -- ~/.agent-control/meuprojeto/installation.json painel.seudominio.com
```

Precisa de um registro DNS A próprio. O script cria o site no Caddy, aponta a instalação para o endereço HTTPS e reinicia o gateway. No celular: abra o endereço e entre com usuário e senha (seção abaixo) ou com um código; no menu do navegador use "Adicionar à tela inicial". Cada projeto tem o próprio painel.

### Entrar com código

No servidor, com o gateway parado ou em outro terminal:

```bash
npm run gateway -- pair <instalação.json>
```

O comando imprime um código de 8 caracteres, válido por 10 minutos e de uso único. No painel, "Entrar com código" abre a sessão do dono. Depois de cinco códigos errados em um minuto, a entrada espera um minuto.

### Entrar com usuário e senha

No servidor, com o gateway parado ou em outro terminal:

```bash
npm run gateway -- password <instalação.json> <usuário>
```

O comando pede a senha duas vezes e não a mostra. Ele grava só o hash em `panel-login.json`, no diretório de dados da instalação, com modo `0600`. O usuário tem de 3 a 40 caracteres (`a-z`, `0-9`, `.`, `_` e `-`) e não diferencia maiúsculas. A senha tem de 12 a 200 caracteres. No painel, o formulário aparece primeiro, com o botão "Entrar". "Entrar com código" fica abaixo. A sessão deste login dura 30 dias. Depois de cinco erros em um minuto, aquele endereço espera um minuto.

Se a variável `AC_PANEL_PASSWORD` já existir, o comando usa esse valor e não pergunta. Para apagar a credencial:

```bash
npm run gateway -- password <instalação.json> --remove
```

### Avisos no celular

Na Conversa, o sino pede permissão e inscreve o aparelho em "Ativar avisos neste aparelho". "Enviar teste" manda "Teste do Agent Control". O aviso abre a conversa do projeto. No iPhone, os avisos só chegam com o painel instalado na tela inicial (iOS 16.4 ou mais novo); fora do app instalado a tela explica isso. O service worker não guarda páginas nem respostas da API.

## Onde fica a conversa

A conversa de cada projeto fica na tabela `ac_personal_messages` do banco da instalação. O banco precisa das migrações `db/migrations/097_personal_messages.sql` e `098_browser_session_local.sql`. O `serve` não as aplica.

No painel, a senha e o código emitem o cookie sem consultar nenhum serviço externo. `GET /api/v1/ac/auth/config` responde `enabled: false`.

O histórico que estava no Happier foi copiado para essa tabela em 13/11/2026, com as datas originais. O Happier foi retirado depois disso. Não há volta ao Happier.

## Adicionar contas

Só contas que você possui.

A equipe de cada projeto é o combo aplicado. No combo `intermediário`, o gerente usa Claude Sonnet 5.5 alto com reserva Claude Opus 5.5 médio, os programadores normais são 3 × Claude Sonnet 5.5 médio com reserva Claude Opus 5.5 médio, o revisor usa Claude Opus 5.5 alto com reserva Codex GPT 6.1 Sol alto, e o QA usa Claude Sonnet 5.5 médio com reserva Claude Opus 5.5 médio. `complexo` e `economia` trocam modelos e esforço; em `economia` o QA fica no script do projeto. Os combos prontos pedem só a conta Claude; a conta Codex, se houver, vira a reserva do revisor. A equipe permanente do `AGENTS.md` não muda.

```bash
npm run gateway -- account-add /caminho/instalacao.json claude "Claude"
npm run gateway -- account-add /caminho/instalacao.json codex "Codex"
```

Limites de uma conta só por provedor:

- A cota esgotada vale para a conta inteira. Quando um job bate no limite do provedor, a conta fica marcada até o reset (`exhausted_until`) e todos os perfis dela param juntos, inclusive a reserva que estiver na mesma conta. Só a leitura de cota de uma conta com escopo por modelo (`quota_scope_mode='model'`) pode pausar um modelo e deixar o outro; o limite batido num job pausa a conta toda mesmo assim. A reserva só assume de fato quando está em outra conta.
- Cada conta é registrada com no máximo 2 execuções ao mesmo tempo. Os 3 programadores de um combo numa conta só rodam 1 ou 2 por vez, e o gerente, o revisor e o QA disputam as mesmas vagas.
- Recomendação: duas contas Claude (duas assinaturas suas, cada uma com o seu login), para que a reserva e o paralelismo funcionem de verdade.

Para o Claude, rode o comando num terminal do servidor (não pelo painel):

1. `npm run gateway -- account-add <instalação.json> claude <nome>`.
2. O comando abre `claude auth login --claudeai` no seu terminal, com a configuração numa pasta privada nova dentro de `accounts/`. Siga o que o CLI mostra: abra a URL, entre com a conta Claude que vai ser usada e, se ele pedir, cole o código de volta no terminal.
3. Quando o CLI termina, o produto confere que `.credentials.json` foi gravado com refresh token. Só então a conta é registrada, o arquivo vai para a home da conta em modo `0600` e a resposta sai com `"state":"active"`.
4. Se o CLI não gravou o login, a resposta é `CLAUDE_LOGIN_NOT_SAVED` e nenhuma conta fica registrada; rode de novo.

Antes do login o comando confere a pasta `accounts/` (dono e modo `0700`) e apaga pastas `.login-*` mais velhas que o tempo de vida do login (10 minutos). Ctrl-C encerra o CLI (SIGTERM e, depois de alguns segundos, SIGKILL) e sai com `ACCOUNT_ADD_CANCELED`, sem conta ativa registrada.

Pelo painel, ou sem terminal, o Claude é recusado com `CLAUDE_LOGIN_TERMINAL_REQUIRED`. Para o Codex, o comando mostra a URL e o código do `codex login --device-auth`; abra a URL, informe o código e conclua o login (também pelo painel). Pelo terminal, o comando espera o login terminar; se ele falhar, vencer ou for cancelado, a conta fica desabilitada e o comando diz como removê-la (`npm run gateway -- account-remove`). Ao aplicar um combo, vale a primeira conta Codex ativa que tenha `.codex/auth.json`; `CODEX_LOGIN_REQUIRED` só aparece quando nenhuma tem.

Na tela Equipe do painel, "Contas" mostra cada conta do projeto: "disponível" ou "sem cota até" a hora em que o provedor libera, e o aviso de login quando houver. Enquanto uma conta está sem cota, assumem as reservas do combo que estão em outra conta; as que estão na mesma conta esperam com ela. "Liberar agora" encerra a pausa na hora; se o provedor ainda estiver sem cota, a pausa volta no próximo job.

Login copiado não é aceito: `account-add --auth-file` é recusado com `AUTH_FILE_COPY_REFUSED`. Duas homes com o mesmo arquivo dividem um refresh token; a primeira renovação troca o token e a outra cópia (talvez o seu próprio CLI) perde o login. Cada conta faz o seu próprio login.

O arquivo do Claude fica em `.credentials.json` da home da conta. Um combo próprio que use Codex precisa de uma conta Codex (`account-add ... codex Codex`), cujo arquivo fica em `.codex/auth.json`. O painel também tem **Adicionar conta**, que executa o CLI no processo do gateway; ele serve para o Codex, não para o Claude. A imagem `deploy/Dockerfile.personal` instala os CLIs; se você subir o gateway no host, o `account-add` acima já basta. Alternar contas quando a cota acaba pode violar os termos do provedor; a decisão é sua.

#### Conta Gemini (Antigravity `agy`)

O Gemini usa a assinatura Gemini do titular pelo CLI `agy` (1.5.19, no `PATH` do gateway, por exemplo `~/.local/bin/agy`). O login fica em `.gemini/antigravity-cli/antigravity-oauth-token` da home da conta e o estado do CLI em `.gemini/` e `.config/antigravity/` da mesma home. Toda execução e o login rodam com `AGY_CLI_DISABLE_AUTO_UPDATE=1` e `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` e sem barramento D-Bus: o token fica no arquivo, nunca num chaveiro, e o CLI não se atualiza sozinho.

**O que está ligado:** programador padrão (Gemini 4 Neon `high`, ou Gemini 4 Hydrogen `high` na conta Gemini Plus) e reserva de revisor e QA no `equilibrado`, só no modo simples (`isolation` ausente ou `simple`), no host. **Desligado:** gerente, juiz, design, exames dos módulos 1 a 10 e todo o modo `strict` (o combo pula a vaga com o motivo "só roda no isolamento simples"; o supervisor recusa com `GEMINI_SIMPLE_ISOLATION_REQUIRED`).

- **Adotar um login já feito:** feche o `agy` que usa a pasta e rode `npm run gateway -- account-add <instalação.json> gemini Gemini --adotar-home <instalação>/accounts/<pasta>`. A pasta precisa estar direto em `accounts/`, não se chamar `.login-*`, ser uma pasta `0700` do usuário do serviço (não link), não ter links dentro de `.gemini/` e `.config/` (só o `cli.log` do próprio agy, que aponta para `log/`), não estar em uso por nenhum processo (como diretório atual, arquivo aberto ou `HOME`) e ter o arquivo do token privado (`0600`, sem link). O produto registra a conta e **move** a pasta (um `rename` no mesmo disco, nunca cópia) para `accounts/<id da conta>`, grava dispositivo e inode em `ac_account_homes` e fixa o agy e a configuração da conta (abaixo). Se qualquer passo depois da mudança falhar (o commit, o token, a fixação), a pasta volta para o nome original e a conta fica desabilitada. Recusas: `ACCOUNT_ADOPT_OUTSIDE_HOMES`, `ACCOUNT_ADOPT_SOURCE_INVALID`, `ACCOUNT_ADOPT_SOURCE_UNSAFE`, `ACCOUNT_ADOPT_SOURCE_MODE`, `ACCOUNT_ADOPT_SOURCE_FOREIGN`, `ACCOUNT_ADOPT_SOURCE_BUSY`, `ACCOUNT_ADOPT_LOGIN_MISSING`, `ACCOUNT_ADOPT_LOGIN_UNSAFE`, `GEMINI_ACCOUNT_CONFIG_PRESENT`.
- **Login novo:** `npm run gateway -- account-add <instalação.json> gemini <nome>`, num terminal do servidor. O comando abre o `agy` com `HOME` numa pasta `.login-*` privada; entre na conta e saia do CLI (`/exit`). O produto confere o arquivo do token, registra a conta, move `.gemini/` e `.config/` para a home dela e fixa o agy. Sem terminal: `GEMINI_LOGIN_TERMINAL_REQUIRED`; sem token gravado: `GEMINI_LOGIN_NOT_SAVED`. O painel não adiciona conta Gemini.
- **Fixação:** na adoção, no login e no `gemini-repin`, o produto copia o `agy` encontrado no `PATH` para `<dataDirectory>/gemini-bin/<sha256>` (pasta `0700`, arquivo `0500`) e grava em `<dataDirectory>/gemini-pins/<conta>.json` o sha256, o tamanho da cópia e uma impressão da configuração da conta. Toda execução roda essa cópia, então uma atualização do `agy` do titular não muda nada até o `gemini-repin`. O hash da cópia é conferido na fixação e na partida do gateway (cópia alterada é apagada e a conta recusa com `GEMINI_CLI_CHANGED`); em cada execução, só o arquivo (regular, `0500`, do usuário, mesmo tamanho). A impressão cobre as árvores inteiras `.gemini/`, `.config/antigravity/` e `.agents/`, com `lstat` em cada pasta, menos o que o próprio agy regrava (o token, `credential-user-scope`, `jetski_state.pbtxt`, `installation_id`, `last_check.timestamp`, `conversation_summaries.db`, `implicit/`, `cache/`, `updater/`, `log/`, `conversations/`, `brain/`, `crashes/`, `.gemini/config/projects/` e o `settings.json` do CLI). O `settings.json` sai do hash mas é lido: regras `allow`, pasta confiável, acesso fora da pasta, sandbox de terminal desligado, MCP, hooks, plugins, `statusLine` ou modelos próprios contam como configuração presente. Qualquer arquivo novo ou alterado fora da lista, qualquer link (fora o `cli.log` do agy) ou configuração de usuário conhecida (`GEMINI.md`, `AGENTS.md`, `hooks.json`, `mcp_config.json` com servidor, pastas de skills, plugins, extensões, regras e agentes não vazias) recusa antes e depois da execução com `GEMINI_ACCOUNT_CONFIG_PRESENT`. Depois de revisar, rode `npm run gateway -- gemini-repin <instalação.json> <id-ou-nome-da-conta>`, que refaz a cópia e a impressão (recusa enquanto houver configuração) e libera a conta. O vigia avisa quando a home tem essa configuração.
- **Modelo e teto por conta:** o produto roda dois modelos Gemini, sempre `high`: Gemini 4 Neon (`gemini-4-neon`, o padrão) e Gemini 4 Hydrogen (`gemini-4-hydrogen`, nomes da lista de modelos do agy). O modelo de cada conta vem do teto dela no `installation.json`: sem teto, Neon; com teto, o primeiro dos dois que o teto permite em `high`. A conta `@gemini` usa `"@gemini": {"models": ["gemini-4-neon"], "maxEffort": "high"}`. A conta Gemini Plus não tem o Neon: mapeie `accountRoles.geminiplus` para ela e dê o teto `"@geminiplus": {"models": ["gemini-4-hydrogen"], "maxEffort": "high"}`. O `account-add` cria o perfil de programador com esse modelo. Uma conta já registrada ganha o perfil do modelo dela quando um combo a usa: no `combos.json`, a vaga ou reserva Gemini dessa conta diz o modelo e a conta (`{"provider": "gemini", "model": "gemini-4-hydrogen", "effort": "high", "account": "@geminiplus"}`), e o `personal:combo -- <instalação.json> <projeto> apply <combo>` cria o perfil e desliga o que sobrou. Uma vaga Neon na conta Gemini Plus é pulada pelo teto. Um teto abaixo de `high`, ou sem nenhum modelo Gemini, recusa o `account-add` (`COMBO_ACCOUNT_CAP_EXCEEDED`) e pula as vagas Gemini do combo. O `equilibrado` embutido continua só com Neon em `@gemini`.
- **Execução:** cada chamada é uma conversa nova (`agy --print … --output-format json`, sem `--continue`, `--conversation`, `--resume` e sem `--dangerously-skip-permissions`). A sessão nega comandos de terminal (`command`, `unsandboxed`), MCP e as ferramentas de rede (`read_url`, `execute_url`, `download_url`), sem acesso fora da pasta de trabalho e sem pasta confiável. O programador roda em `accept-edits`: edita arquivos, mas não tem terminal, então não roda testes (quem roda é o QA). Revisor e QA rodam em `--mode plan`, também sem `write_file`.
- **Landlock (kernel) em todo papel Gemini:** escrita só na home da conta, no temporário do job e, para o programador, no próprio worktree; leitura só nessas pastas, na pasta de trabalho, em `/usr`, `/lib`, `/lib64`, nos arquivos de sistema de rede e TLS (`/etc/ssl`, `/etc/ca-certificates`, `/etc/resolv.conf`, `/etc/hosts`, `/etc/nsswitch.conf`, `/etc/passwd`, `/etc/group`, `/etc/ld.so.cache`, `/etc/localtime`), em `/dev/null`, `/dev/urandom` e no `/proc/<pid>` do próprio processo; execução só da cópia fixada e do carregador ELF, então o agy não inicia shell, `git`, `rg` nem cliente nenhum (Docker, `systemd-run`, `sudo`). **Fica de fora:** conectar a um socket Unix por caminho (o Landlock desta máquina não controla isso; sem execução, nenhum cliente que use o socket pode rodar, mas o próprio agy poderia abrir um) e a rede (o Gemini roda no host, com a rede do host; a lista `egress` dos contêineres não vale para ele).
- **Worktree do programador (todos os provedores):** o Git do finalizador usa a pasta administrativa gravada quando o worktree foi criado (`--git-dir` em `.git/worktrees/<nome>` do repositório, `--work-tree` no worktree), sem configuração global ou do sistema, sem hooks e com `GIT_ATTR_NOSYSTEM`. Se o `.git` do worktree não for mais o mesmo arquivo regular, o finalizador recusa com `SIMPLE_WORKTREE_GIT_TAMPERED`; um filtro ou driver que só o `.gitattributes` do worktree nomeia nunca roda.
- **Independência:** um revisor, QA ou juiz nunca usa um perfil Gemini de uma conta que teve um programador Gemini na mesma árvore de pedidos (o pedido, o pedido pai e os outros filhos dele; filtro obrigatório da capacidade), porque o agy guarda conversas e estado na home da conta. Outro pedido da mesma conversa pode revisar nessa conta. As conversas ficam em `.gemini/antigravity-cli/conversations/` e não são apagadas nem podadas pelo produto: o formato não está documentado. Elas contam em "Dados da instalação" do `personal:espaco`.
- **Cota e login:** `RESOURCE_EXHAUSTED`, `HTTP 429` ou `Too Many Requests` no campo `error` da resposta ou nas linhas de erro do próprio agy viram `PROVIDER_USAGE_LIMIT` (a conta fica marcada como esgotada por uma hora e a cadeia passa adiante); `UNAUTHENTICATED`, `HTTP 401` ou "authentication required/failed" viram `PROVIDER_AUTH_FAILED`. O texto da resposta do modelo nunca classifica. Login recusado, binário trocado ou configuração presente marcam a conta como `auth_required` por 24 horas, e a renovação de cota não desfaz essa marca; só `gemini-repin` libera antes disso. O vigia avisa quando falta o arquivo do token e quando um token com `expiry` vencido há mais de 7 dias não foi regravado.
- **Rede e telemetria:** a lista `egress` dos contêineres não ganha nenhum endereço do Google. O agy não aceita chave de sessão para desligar a telemetria nem a memória (todas as candidatas foram recusadas pelo validador do `--settings`): desligue `Enable Telemetry` no `/config` do agy, na conta. Nenhuma memória entre conversas foi encontrada no binário; `brain/` guarda artefatos por conversa.
- **Primeira execução real (conferir):** o agy sobe sob o Landlock (sem `/proc` de outros processos, sem `/sys`, sem executar o próprio agy por outro caminho); a resposta JSON tem o formato esperado; o programador consegue editar em `accept-edits` sem pedir aprovação; as regras `deny` e o modo `plan` funcionam; `AGY_CLI_DISABLE_AUTO_UPDATE=1` é aceito; depois da execução a impressão da configuração não mudou (se mudou, ver qual arquivo o agy grava e acrescentá-lo à lista volátil); a mensagem real de cota e de login cai nos códigos acima.
- **Exames:** o Gemini não entra nos exames dos módulos (veja `MODULOS-DE-VERIFICACAO.md`).

Para retirar uma conta (por exemplo, a de um provedor que você deixou de assinar), use o comando do produto, nunca apague a home à mão:

```bash
npm run gateway -- account-remove <instalacao> <id-ou-nome-da-conta>         # prévia, nada muda
npm run gateway -- account-remove <instalacao> <id-ou-nome-da-conta> --sim   # aplica
```

A prévia lista o que muda. Com `--sim`, numa transação, o comando recusa se a conta tiver trabalho em curso (vaga de capacidade não liberada, job nativo, de QA ou de planejamento em andamento, reserva ou renovação aberta, coleta de cota), se a política vigente de um projeto ativo ainda nomear perfis dela (reaplique antes o combo nesse projeto com `npm run personal:combo -- <instalacao> <projeto> apply <combo>`), se um contêiner em execução montar a home dela (ou o Docker não responder), se um contexto do gerente usar um perfil dela, ou se ela for a única em `allowedAccountIds` de um projeto ou em `nativeBootstrap.accounts`. Senão, desabilita a conta, revoga o acesso dela aos projetos e grava `account.retired` em `ac_audit`; recibos, perfis e histórico ficam. Depois, com backup `installation.json.before-account-remove-<data>`, tira a conta de `allowedAccountIds`, de `nativeBootstrap.accounts` e de `codexQuota.bindings` (sem binding, `codexQuota` fica desligado); se o arquivo mudou no meio, nada é gravado e o comando pede para repetir. Por fim, esvazia a home `<accountHomesDirectory>/<id>` (credenciais e arquivos saem, sem seguir links) só se for o mesmo diretório que o banco registrou; o diretório vazio fica, porque o registro dele no banco é imutável. Repetir o comando não faz mal. No fim, reinicie o gateway. A partida, a saúde e o aviso de login ignoram conta desabilitada.

## Cadastrar o projeto e o primeiro pedido

O projeto do arquivo de instalação já entra no ledger. Um projeto novo nasce com o combo `intermediário`, que precisa da conta Claude ativa (a Codex é opcional, só reserva do revisor). Sem ela, `personal:project` para com código de saída 1 e `--add` recusa antes de gravar qualquer coisa. Na conversa, publique o fluxo "Gerente planeja a solicitação" e uma política de revisão. Escreva o pedido, por exemplo "crie CONTRIBUTING.md e referencie no README". Antes de planejar, o gerente decide se a mensagem é pergunta (responde na conversa) ou pedido de mudança (devolve a proposta). Se uma tarefa falhar, o gerente recebe o pedido original e propõe um plano corrigido uma vez. Responda `aprovar` ou `descartar`. A aprovação automática, desligada por padrão, é `POST /api/v1/ac/personal/auto-approve` com `{"enabled":true}`.

## Verificar a segurança

A verificação é só leitura: não altera o repositório e não abre caminho de escrita. O Cezar não despacha esse pedido. A conversa não inicia um exame avulso: ela comanda a [rodada de verificação](#rodada-de-verificação), que examina todos os módulos. Um exame avulso é pedido pelo dono da instalação, pelo comando ou pelo botão do painel, e é recusado enquanto uma rodada aberta for dona do módulo.

A CLI usa o proxy de saída quando a instalação tem `egress.mode` em `observe` ou `enforce`, salvo com `AC_PERSONAL_EGRESS=0`.

```bash
npm run personal:verify -- <instalação.json> <projectId>
npm run personal:verify -- <instalação.json> <projectId> --url http://127.0.0.1:8080
```

O comando precisa de ativação pessoal e de um contexto com autoridade de gerente. Sem isso ele para, e nada é examinado. A URL, quando existe, é `http` ou `https` em `127.0.0.1`, `localhost` ou o nome de um rótulo do contêiner-alvo, sem ponto. A imagem das ferramentas não inclui ZAP, Nuclei nem Schemathesis. Se a URL for aceita, o relatório guarda a nota exata: "Homologação declarada e não varrida: a imagem não tem ZAP, Nuclei nem Schemathesis." O código da aplicação é examinado; a URL declarada não é varrida.

Na tela Verificações do painel, o botão "Nova verificação" chama a mesma rota do dono e mostra a fase: ferramentas, mapa, exame, confirmação, relatório, concluída ou falhou. Enquanto uma verificação corre, o botão fica desligado. Ao concluir, a lista recarrega.

O exame faz cinco coisas, nesta ordem:

1. As ferramentas da imagem leem o repositório, com as bases de vulnerabilidade montadas só para leitura.
2. Um especialista desenha o mapa de rotas e superfícies.
3. Um especialista lê os arquivos em fatias e aponta achados.
4. Um revisor de outro provedor tenta derrubar cada achado.
5. O relatório é gravado.

O diretório fica em `<dataDirectory>/verificacoes/<projectId>/<AAAAMMDD-HHMMSS>-<oito hex>-seguranca/`. A pasta é modo `0700` e os arquivos são modo `0600`. Duas verificações no mesmo segundo ficam em pastas diferentes. O nome é reservado antes de qualquer chamada de modelo.

- `README.md` é a nota geral. A nota de falha conta só achado `confirmado` ou `reaberto`.
- `achados/ACH-NNN.md` é um achado. `confirmado` ficou de pé depois do revisor. `descartado` não entra na nota. `provável` é o que o revisor não fechou. `fechado` e `reaberto` aparecem depois de uma correção.
- `cobertura.md` diz qual modelo leu cada arquivo e quais itens da lista foram usados.
- `mapa.md` lista rotas e superfícies.
- `achados.json` e `run.json` repetem os dados para o painel.
- `bruto/` guarda a saída anterior à redação final do relatório. Um valor com cara de credencial aparece só com os quatro primeiros caracteres e o SHA-256.

O botão Corrigir manda achados `confirmado` ou `reaberto` ao gerente, como pedido normal de mudança, com o caminho de escrita e um teste de regressão. A reverificação lê o ponto de novo e marca `fechado` ou `reaberto`.

## Rodada de verificação

A rodada é comandada pelo gerente do produto: ele examina os dez módulos de um projeto em fases, manda as correções pelo fluxo normal e reverifica só o que elas tocaram. Qualidade vem antes de velocidade, para não esgotar as cotas.

```bash
npm run personal:rodada -- <instalação.json> <projeto> iniciar [--url-design <url>] [--forcar-design]
npm run personal:rodada -- <instalação.json> <projeto> status
npm run personal:rodada -- <instalação.json> <projeto> parar
npm run personal:rodada -- <instalação.json> <projeto> retomar [--url-design <url>] [--forcar-design] [--sem-design] [--com-provaveis]
```

Na conversa: "verificar o projeto" (ou "iniciar rodada") abre a rodada; "status da rodada", "parar rodada" e "retomar rodada" fazem o resto, e "retomar rodada com design em <url>", "retomar rodada forçando design", "retomar rodada sem design" e "retomar rodada com prováveis" levam as opções. Pergunta (com "?") nunca abre rodada: vai ao gerente, que responde. O CLI só grava o pedido: quem conduz é o gateway, a cada 30 s (`src/verification-round-driver.ts`).

Cada módulo roda numa unidade transitória do usuário (`ac-rodada-…`, pelo `systemd-run --user`), fora do gateway: um reinício do gateway não mata o exame. A saída e o código de saída ficam em `verificacoes/<projeto>/rodadas/<rodada>/`, e o gateway os lê no tick seguinte, também depois de reiniciar. Parar a rodada para a unidade inteira, inclusive o examinador real do módulo 1.

As fases, nesta ordem:

1. **Módulos 1 a 9.** No máximo dois exames ao mesmo tempo na instalação, e só se a cadeira titular de cada um for de outra conta (`examTeam`/`accountRoles`): o módulo 1 (ajust) começa junto com um módulo do Codex, e depois os módulos do ajust (5 e 9) se alternam com os do Codex (2, 3, 4, 6, 7 e 8). Se um deles caiu para uma reserva (Gemini ou Max), ele continua ao lado do outro: a regra olha a conta titular na partida. Nunca começa um terceiro. Sem equipe de exame, todos os módulos são da mesma conta Claude e rodam um por vez.
2. **Correções.** Os achados confirmados e reabertos vão primeiro ao gerente, como pedidos normais (o mesmo caminho do `--corrigir`); os prováveis vão marcados para confirmar antes de corrigir, só enquanto o total cabe no teto `economy.roundCorrectionLimit` (padrão 20). Um aviso dá o total antes do envio. Com `auto_approve_plans` ligado e o total acima do teto, só os confirmados vão; ao terminarem, a rodada pausa e pergunta ("retomar rodada com prováveis" manda o resto, "retomar rodada" segue sem eles). Cada pedido segue plano, aprovação, programadores, QA e revisor; a rodada espera e avisa quando um plano aguarda aprovação.
3. **Reverificação do que mudou.** Pelos arquivos alterados desde o começo das correções: o módulo cujos achados foram corrigidos reverifica esses achados (`--reverificar`), o QA roda sempre que algo mudou e o módulo 1 roda de novo só quando um caminho sensível mudou (autenticação, login, sessão, formulários, rotas, middleware, API, segredos). Nada mudou, nada roda.
4. **Design (módulo 10).** É o último exame e só começa com as fases anteriores concluídas e nenhuma correção pendente. Sem URL de homologação, a rodada pausa e pede; `--sem-design` termina sem ele. `--forcar-design` deixa o dono pular a espera (as etapas pendentes ficam como `DESIGN_FORCADO`).
5. **Correções de design**, pelo mesmo fluxo; front-end vai para o programador delicado (Opus).
6. **Reverificação final.** QA sempre; o módulo 1 só se as correções de design tocaram caminho sensível.

Os resultados são lidos pelo código de recusa (a linha `AC_EXAM_CODE=` que cada CLI escreve, ou o `lastFailureCode` do andamento), nunca pelo texto:

| Código | O que a rodada faz |
|---|---|
| `PROVIDER_USAGE_LIMIT` | Só os módulos daquela conta titular esperam 15 min (aviso `COTA` uma vez por pausa); a outra conta segue. Não conta tentativa. |
| `PERSONAL_DISK_FULL`, `PERSONAL_DISK_UNAVAILABLE` | Pausa `ESPACO`, nova tentativa em 15 min. Não conta tentativa. |
| `MIGRATIONS_PENDING` | Pausa `MIGRACAO`, nova tentativa em 15 min. Não conta tentativa. |
| `VERIFY_ALREADY_RUNNING`, `DESIGN_BUSY`, `CAPACITY_BUSY`, `CAPACITY_QUEUED`, morte por sinal, unidade perdida | Volta à fila sem gastar tentativa (no máximo 6 vezes). |
| Disjuntor (andamento `stopped`) | Pausa `DISJUNTOR` até o dono retomar. |
| `VERIFY_EXAM_INCOMPLETE`, `MODULE_EXAM_INCOMPLETE`, `VERIFY_TOOLS_FAILED` com relatório | Etapa `PARCIAL`: os achados vão às correções. |
| Outro código | Conta tentativa; na segunda, a etapa falha e a rodada segue. "Retomar rodada" repete, com as tentativas zeradas, os módulos que falharam na fase atual. |

A rodada termina `concluída` só quando todo módulo tem resultado. Um módulo que falhou, foi pulado ou ficou sem design deixa a rodada `incompleta`, e o resumo lista cada um com o motivo. A conversa recebe os avisos: início, cada fase, totais das correções, correção aguardando aprovação, pausas e o resumo final.

Enquanto uma etapa do módulo está na fila ou em andamento, ela é dona dele: `personal:verify`, `personal:<módulo>`, `personal:design` e o botão do painel recusam com `VERIFY_ROUND_OWNS_MODULE`. Módulo já examinado, ou que a rodada ainda não alcançou, fica livre. O filho da rodada só passa da sua própria unidade (ou do PID gravado): copiar `AC_VERIFICATION_ROUND` não basta.

A promoção (`personal:update --para`) pausa as rodadas (`PROMOCAO`) antes do backup, grava o marcador `rodada-promocao.json` (o condutor não lança nada), espera até 15 min o módulo em andamento terminar e retoma as rodadas quando o gateway novo fica estável. Promoção que falha deixa as rodadas pausadas e diz como retomá-las. Remover um projeto é recusado com módulo de rodada em andamento; sem ele, a rodada aberta é encerrada como parada junto com o projeto.

## Backup

O backup leva os logins, a chave SSH, o cofre, o banco e o resto do diretório de dados (sem `native/`, `qa-cache/` nem `remote/`). Ele contém segredos. Guarde-o fora do servidor e fora do repositório.

```bash
npm run personal:backup -- ~/.agent-control/meuprojeto/installation.json /caminho/vazio
npm run personal:restore-check -- /caminho/vazio/agent-control-meuprojeto-AAAAMMDD-HHMM
```

O destino tem que ser uma pasta vazia, fora do diretório de dados e fora dos repositórios dos projetos. O comando cria dentro dela `agent-control-<label>-<AAAAMMDD-HHMM>`. `personal:restore-check` só confere o `MANIFEST.txt` e se o `database.dump` é legível. Não restaura nada.

## Vigia e backup automático

A vigia é uma conferência única, feita para um timer de 2 minutos. O aviso sai direto pela lib `web-push`, com as chaves e as inscrições de `<dataDirectory>/push`. Não passa pelo gateway, então chega mesmo com ele fora do ar.

```bash
npm run personal:watch -- <instalação.json>
```

O comando pede `GET http://127.0.0.1:<porta>/api/v1/ac/health`. Uma falha só fica em `<dataDirectory>/watch-state.json` (modo `0600`). Na segunda falha seguida ele manda "Agent Control fora do ar no servidor.". Quando o gateway volta a responder, manda "Agent Control voltou." uma vez. A saída é uma linha de resumo, sem segredos.

Se a instalação usa Postgres em Docker, declare o nome do contêiner no JSON da instalação. Acrescente à lista outros contêineres persistentes de que ela dependa, usando os nomes no mesmo daemon que o vigia acessa.

```json
{
  "dockerDependencies": {
    "containers": ["ac-personal-pg"],
    "autoStart": true
  }
}
```

O vigia e a manutenção conferem esses contêineres e aplicam `restart: unless-stopped` quando necessário. Com `autoStart: true`, eles também tentam iniciar contêineres parados, inclusive os que foram parados manualmente. O padrão é `false`. Em uma parada planejada, desative o início automático antes de parar um contêiner da lista. O vigia envia aviso quando corrige uma dependência ou quando ela segue indisponível. Sem a lista, a verificação de dependências Docker fica desativada.

Para aplicar e conferir apenas as dependências, rode `npm run personal:maintenance -- <instalação.json> --dependencias-docker`. O comando devolve erro se alguma dependência continuar fora do ar ou não puder ser conferida.

Se alguma imagem atual do `nativeBootstrap` (planejamento, worker, ferramentas ou QA) não existir no Docker, a vigia roda `npm run personal:images -- <instalação.json>`, reinicia `agent-control-gateway-<nome>` e manda "Imagens do Agent Control reconstruídas.". Há no máximo uma reconstrução por hora. O `<nome>` é o diretório da instalação, o mesmo critério de `personal:services`.

O backup automático chama o mesmo backup, numa subpasta datada `AAAAMMDD-HHMMSS`, e em seguida roda o `restore-check` na cópia nova. Só depois que essa conferência passa (e a cópia externa, se houver, deu certo) as mais velhas são apagadas. Se a conferência falha, chega o aviso "A conferência do backup novo falhou. Nada foi apagado." e todas as cópias ficam.

- **Destino padrão** (`/home/app/backups-agent-control/<nome>`, o dos timers): fica com as **3** mais novas. `npm run personal:backup-rotate -- <instalação.json>` (sem pasta) usa esse destino e `npm run personal:backup-rotate -- --destino-padrao <instalação.json>` só mostra o caminho.
- **Destino explícito** (`... <instalação.json> /caminho/dos/backups`): mantém a regra antiga, as **7** mais novas.
- Só são contadas e apagadas as subpastas datadas reconhecidas como backup **desta** instalação (uma pasta `agent-control-*` com `MANIFEST.txt` e um `installation.json` com o mesmo `project.id`). Backups de outra instalação, pastas feitas à mão, atalhos e relatórios não são tocados, mesmo na mesma pasta. O backup recém-feito nunca é apagado.
- Uma pasta condenada é renomeada para `.removendo-<data>` antes de apagar, e restos de uma rodada interrompida são varridos na seguinte. Duas rotações na mesma pasta não rodam juntas (`.rotacao.lock`; a trava de um processo morto é retomada).
- O backup não inclui `verify-db/` nem os caches do Grype e do Trivy (`.cache/grype`, `.cache/trivy`, `cache/grype`, `cache/trivy`); as bases são baixadas de novo pelo comando manual `personal:maintenance <instalação.json>` (o timer semanal não faz isso; veja a seção de manutenção).

```bash
npm run personal:backup-rotate -- <instalação.json> [/caminho/dos/backups]
```

Para copiar o backup novo para outra máquina, grave uma linha `usuario@host:/caminho` em `<dataDirectory>/backup-offsite` (arquivo comum, modo `0600`). A cópia usa `rsync -a` por SSH, com a chave e o `known_hosts` de `<dataDirectory>/ssh`. Se a cópia falha, chega o aviso "Cópia do backup para fora do servidor falhou." e nada é apagado.

Os timers do usuário:

```bash
npm run personal:timers -- <instalação.json>
```

Isso grava e liga:

- `agent-control-watch-<nome>.service` e `.timer`, a cada 2 minutos;
- `agent-control-backup-<nome>.service` e `.timer`, todo dia às 03:30, na pasta `/home/app/backups-agent-control/<nome>`;
- `agent-control-maintenance-<nome>.service` e `.timer`, todo domingo às 04:00 (retenção agendada, conforme `retention.automatic`);
- `agent-control-restore-proof-<nome>.service` e `.timer`, todo dia 1 às 04:30 (`npm run personal:restore-proof -- <instalação.json> <pasta-dos-backups>`).

A cada 2 minutos a vigia também manda um aviso ao celular quando:

- a mesma linha de erro aparece 10 vezes ou mais nos últimos 5 minutos do gateway (repete no máximo de hora em hora);
- o disco passa de 90% (no máximo a cada 6 horas);
- o login de uma conta está para vencer em até 3 dias ou falta no arquivo de login (no máximo uma vez por dia). O aviso já traz o comando `account-add` para entrar de novo.

O timer de manutenção chama `personal:maintenance <instalação.json> --retencao-agendada`. Esse caminho executa só a retenção descrita adiante (jobs nativos, worktrees, imagens candidatas e temporários), conforme `retention.automatic`: `off`, `preview` (padrão, só relata) ou `apply`. **Ele não atualiza as bases de vulnerabilidade nem limpa o cache de build do Docker.** Isso faz o comando manual, sem opção: `npm run personal:maintenance -- <instalação.json>`. O comando atualiza as bases em `<dataDirectory>/verify-db/` (se a busca falha, a base anterior permanece e o aviso diz isso) e apaga o cache de build do Docker com mais de 7 dias. **Imagens aposentadas (`retiredImages` e `retiredImageIds`):** a retenção (em `apply`) tira da `installation.json` cada par ou imagem que nenhum job de execução, chamada de planejamento ou job de planejamento ainda não terminal usa e que não iniciou nada nos últimos 7 dias (o vínculo é o digest do executor gravado no job e na chamada). Nada sai enquanto um gateway desta instalação estiver rodando desde antes da última mudança da `installation.json`: ele ainda pode usar o par antigo como ativo. Um gateway em contêiner é reconhecido pelo arquivo que ele serve; um processo `serve` que não dá para inspecionar conta como gateway, e um `/proc` com `hidepid` deixa tudo preservado. Reinicie o gateway e a próxima retenção decide. A troca é atômica, com cópia `installation.json.before-retired-images-<data>` ao lado; a prévia só relata. Depois disso a imagem é uma imagem do AC sem pin, que a retenção de imagens prova e remove por id, respeitando os pins das outras instalações do daemon; o supervisor inativo dela some no próximo reinício do gateway. O comando manual não mexe nelas. **Bases de vulnerabilidade compactadas:** depois de cada atualização e em cada retenção, os arquivos grandes de cada base (`grype`, `trivy`, arquivos do `osv`, a partir de 8 MiB) ficam compactados com zstd em `<carimbo>/.compactado/`, descritos por `pacote.json`, que é amarrado ao `manifest.json`. Os originais só saem depois que o pacote existe e enquanto nenhum exame segura a base (`verify-db/in-use`). Antes de cada arquivo, a compactação confere o disco: se o arquivo compactado (no máximo do tamanho do original) mais as expansões em andamento levariam o volume a 95%, ela para, apaga o pacote parcial e deixa a base como estava. Um pacote que não confere é refeito a partir dos originais quando eles ainda estão todos no disco; sem eles, a retenção avisa que os exames do módulo 1 com essa base serão recusados até uma base nova (o comando manual baixa outra). Cada exame do módulo 1 expande a base, já dentro do job (o exame aparece em `personal:status` na fase de ferramentas), numa pasta temporária própria (`/tmp/ac-verify-db-*`, registrada na rodada), montada só para leitura, e a apaga junto com a reivindicação da base assim que as ferramentas terminam. Todo arquivo expandido ou copiado é conferido com o digest do manifesto. A expansão reserva o tamanho inteiro antes de conferir o disco, então dois exames ao mesmo tempo contam um ao outro, e a que levaria o disco a 95% falha com `PERSONAL_DISK_FULL`. Com o pacote estragado, o exame usa os originais se todos estiverem no disco e conferirem; senão falha com `VERIFY_DB_CORRUPT`. Agende o comando manual por fora se quiser as bases atualizadas toda semana. Volumes, contêineres e imagens de outros projetos não são tocados. Estado e limitações: [ESTADO.md](ESTADO.md).

### Retirar uma tentativa de design que não iniciou

O dono configurado na instalação pode solicitar a retirada de uma tentativa pessoal de design pelo UUID do job:

```bash
npm run personal:maintenance -- <instalação.json> --abandonar-design <UUID-do-job>
```

A opção é um pedido de retirada, não uma confirmação de que a tentativa era exame ou criação. O comando só conclui quando os registros vinculam o job, a intenção, o grant liberado, a conta e o projeto ao dono e contêm um recibo durável de falha antes do launch. Também exige ausência de outros jobs ou intenções filhas afetados e verifica o repositório, a locação do contexto, os arquivos e a ausência de contêineres e rede. Se houver `request.json`, sua identidade é conferida; a falta desse arquivo não substitui o recibo. Uma tentativa histórica ambígua só é elegível no contexto principal, com o formato e motivo de falha históricos reconhecidos. Não serve para outros módulos nem para jobs de terceiros.

Se o gateway estiver usando o contexto, pare-o temporariamente, execute o comando e volte a iniciá-lo. Uma falha de inspeção deixa a retirada pendente: corrija a disponibilidade do Docker e repita. Quando isso ocorre durante a preparação do exame, o design informa a pendência e o UUID necessário ao comando acima; o aviso não indica esgotamento de quota. O sucesso informa `failed` para job e intenção e `removed` para a retirada, sem iniciar a tentativa. Depois que uma imagem aposentada sair da instalação, a repetição confere os recibos terminais assinados e, se houver `request.json`, seu conteúdo e vínculos com a prova e o job. A ausência do pedido é permitida; arquivo divergente, inválido, inacessível, link simbólico ou diretório inseguro impedem o sucesso. A indisponibilidade da pasta do spool também não equivale à ausência do pedido. A repetição não recria a imagem nem inicia o job.

### Retirar uma tentativa de exame passivo que nunca iniciou

Quando o Docker perde a resposta da criação do primeiro contêiner de ferramentas de um exame passivo dos módulos 2 a 9, a tentativa fica `uncertain`, a reserva fica `uncertain` e o contêiner fica só `Created`. O reconciliador genérico (`recover`) conserva a reserva com `before_terminal_evidence`, de propósito. O dono configurado na instalação pode retirar somente essa tentativa:

```bash
npm run personal:maintenance -- <instalação.json> --recuperar-exame-passivo <UUID-do-job>
```

O comando usa a locação de manutenção do contexto do exame (a mesma de `--abandonar-design`) e o supervisor da instalação com o mesmo digest e a mesma chave do job. Só retira quando todas as provas fecham: intenção e execução do módulo terminadas; as demais tentativas da intenção terminais e sem reserva aberta; job `uncertain`, sem worker, sem launch, sem recibo e sem ID de contêiner de ferramentas registrado (a resposta da criação se perdeu; se o ID foi registrado, a interrupção é outra e a reserva fica); pedido privado `request.json` do exame passivo conferindo com o job, a conta e o modelo; nenhum arquivo de launch, saída ou log; nenhum worker; contêiner de ferramentas com imagem, rótulos, usuário, entrypoint, rede e endurecimento do launch, sem montagens, em estado `created`, PID zero e `StartedAt` e `FinishedAt` exatamente iguais a `0001-01-01T00:00:00Z`; rede privada interna do job, com rótulos conferidos e sem endpoints.

O supervisor remove o contêiner (sem `force`) e, só depois de o Docker confirmar a remoção, grava no diário de retirada o estágio `tools_removed` com o digest da evidência conferida antes da remoção, assinado pela chave do supervisor num domínio próprio (`agent-control:native-module-exam-tools-removed:v1`) sobre todos os campos. Se já havia um diário antigo (v1, gravado antes da remoção) e o contêiner ainda estava lá, esse diário é promovido ao estágio assinado na mesma transação, logo depois da remoção confirmada e antes da remoção da rede. Em seguida remove a rede, grava o recibo assinado do job (`failed`, sem execução), libera a reserva e fecha o diário. Se algo falhar no meio, a reserva continua e repetir o comando conclui. Na repetição, o contêiner ausente só é aceito com esse estágio gravado; o estágio só vale com assinatura válida desta chave sobre o digest e todos os campos (estrutura bem formada com assinatura falsa ou de outra chave não prova nada); sem ele (remoção que falhou, não foi enviada ou não chegou a ser registrada, ou diário antigo cujo contêiner já tinha sumido), a reserva fica. A repetição depois de concluído também confere essa assinatura. Repetir depois de concluído confere o recibo e o diário e não mexe em nada. O comando não cria nem inicia contêiner, não chama modelo, não altera a intenção, as outras tentativas, as permissões nem o launch, e não serve para design, para o módulo 1 (segurança) nem para outros jobs.

Sem prova suficiente, o comando sai com erro, diz o motivo (por exemplo, "o contêiner de ferramentas já foi iniciado ou terminou") e mantém a reserva. Se o gateway estiver usando o contexto, pare-o temporariamente e repita, como na retirada de design.

### Liberar o disco das cópias `work/` de exames passivos terminados

O comando de manutenção recupera espaço nas cópias de trabalho dos exames passivos concluídos. Escolha o projeto ou forneça até 200 UUIDs de jobs. A prévia informa o tamanho lógico dos arquivos elegíveis.

```bash
npm run personal:maintenance -- <instalação.json> --liberar-work-exames --projeto <UUID> --limite 25
npm run personal:maintenance -- <instalação.json> --liberar-work-exames --job <UUID> --aplicar
```

Cada página consulta até 200 candidatos. Quando houver uma continuação, repita o comando do projeto com o valor de `--apos` exibido. O proprietário pode aplicar uma página com `--aplicar`.

Para liberar `work/`, o supervisor confere a autorização do proprietário, a reserva liberada, o recibo de conclusão, o resultado em disco e a prova assinada da retirada dos contêineres e da rede. Nos jobs de design, as finalidades aceitas são exame, crítica e confirmação. A preparação da retirada é registrada antes da exclusão. Uma repetição pode concluir o registro de auditoria se o banco falhar depois da remoção. O supervisor percorre a cópia por descritores de diretório. Nos exames passivos, inclusive os de design, também é retirado `review-artifact/` logo após `work/`. Essa é a cópia somente leitura que o modelo lê durante o job. Os relatórios e os arquivos de entrada e saída continuam disponíveis.

### Retenção automática das cópias `work/` de jobs terminados

```bash
npm run personal:maintenance -- <instalação.json> --retencao-automatica            # prévia
npm run personal:maintenance -- <instalação.json> --retencao-automatica --aplicar
```

Não exige janela exclusiva nem gateway parado. O comando não pega a locação do contexto (por isso não muda a época nem disputa com o gateway). Ele usa o fato de a linha do job terminado ser imutável, a reserva estar liberada e o recibo e a prova de retirada serem assinados. Dois processos não agem sobre o mesmo job: há um bloqueio consultivo por execução e outro por job. O bloqueio por job é compartilhado com `--liberar-work-exames` e com o registro do artefato (`registerArtifact`), que espera por ele. Um único sinal de cancelamento acompanha a sessão que segura o bloqueio desde antes de pedi-lo. Antes de cada fase e durante a remoção, a sessão é sondada. Se ela cair ou perder o bloqueio, o auxiliar é morto e nada mais é apagado (`session_lost`). A rodada seguinte retoma pelo plano registrado.

O inventário é uma leitura do diretório de jobs e um `lstat` por job. Um cursor em `<dataDirectory>/job-work-retention.cursor` faz as rodadas seguintes continuarem de onde a anterior parou. O limite por rodada (100) só conta jobs apagados, elegíveis ou com falha. Recusas e jobs já sem `work` não gastam o limite e não seguram os jobs que vêm depois. Repetir é seguro: um job só gera uma auditoria de retirada.

A classificação é explícita (`terminalWorkClass`). Somente leitura: `qa`, `reviewer` e `judge` dos fluxos de engenharia (`baseline-synthetic-v1`, `engineering-synthetic-v1`, `engineering-native-v1`, `managed-synthetic-v1`), e `specialist` e `reviewer` dos exames `design-readonly-v1` e `security-verify-readonly-v1`. Programador: o `programmer` desses mesmos fluxos de engenharia. Qualquer outra combinação fica (`unclassified`), por exemplo um especialista que aconselha uma execução de engenharia.

Todas as categorias exigem personal, recibo assinado por este executor, grant liberado e o resultado em `output/` conferindo com o recibo. Exigem também a **prova de modo**: o `request.json` com o digest gravado no job e no recibo, o mesmo papel, a mesma base e nenhum caminho de escrita (para quem não é programador), além de `launch_digest`, contêineres registrados e um lançamento que só acontece depois de a inspeção física recusar `/work` gravável para quem não é programador. Um job que nunca iniciou não tem checkout provado e fica.

- **Exame passivo** (`security-verify-readonly-v1` e design examiner/reviewer/visual), concluído ou falho, com a retirada de contêineres e rede provada.
- **Avaliador somente leitura**, só se a retirada estiver provada e o commit base ainda existir no repositório do projeto. A cópia é só um retrato desse commit.
- **Programador**, só com prova física de terminalidade: a retirada assinada, ou, no filho gerenciado, a revogação assinada do escritor com a linha do escritor neutralizada. Concluído: o artefato registrado em `ac_artifacts` fica preso pela ref privada `refs/agent-control/retained/<job>`. Ela é criada uma vez por CAS no registro (ou na retirada, para registros antigos) e nunca é movida. A aplicação no ramo de destino não a toca, e ela sobrevive ao `git gc`. Falho: só sem artefato e com o checkout igual à base.
- Em todo programador, o checkout precisa provar que não guarda nada que o repositório não tenha. A árvore de trabalho deve ser igual à árvore do artefato (ou da base), sem arquivo alterado, apagado ou não rastreado, nem mesmo ignorado. E todo objeto do `.git` da cópia (commits locais, stash, reflog, arquivos preparados) precisa existir no repositório do projeto. Senão fica (`unregistered_change`). A prova não usa a configuração, os hooks nem os filtros da cópia.
- Não há regra genérica para jobs filhos: um filho de fluxo gerenciado passa pelas mesmas provas da sua categoria.

`registerArtifact` repete com segurança depois da retirada: com o artefato já registrado, confere a identidade no repositório e não lê mais o `work/`. Duas chamadas simultâneas registram uma vez só.

Nos exames passivos (inclusive design) e avaliadores somente leitura, a retenção também retira `review-artifact/` logo depois de `work/`, somando as duas cópias na prévia; ficam sempre `request.json`, `input/`, `output/`, `planning/`, o `review-artifact/` de programador, logs, recibos, diário de retirada e banco. Para outras retenções (artefatos), use o ponto de integração `JobRetentionExtension` em `runPersonalJobRetention(config, apply, {extensions})`. A função é a mesma que o vigia chama.

O mesmo comando também retém os artefatos registrados (worktrees de trabalhadores, imagens candidatas e temporários `ac-*` de rodadas). A ordem é a do AGENTS.md: primeiro o `work/` dos jobs, depois os artefatos. As etapas não dependem uma da outra. Se o registro de artefatos estiver danificado ou o banco cair, a outra etapa roda assim mesmo, e o comando informa a etapa que falhou e termina com erro. No vigia, isso aparece como `retention=failed`.

- **Arquivos ignorados num worktree:** o nome (`dist`, `coverage`, `node_modules`) não prova que o conteúdo possa ser descartado. Só um link simbólico ignorado é aceito, porque a remoção apaga o link e não o destino. Qualquer arquivo ou pasta ignorada com conteúdo próprio mantém o worktree.
- **Temporário com remoção interrompida:** antes de esvaziar a pasta, a retenção anota no registro privado, fora da pasta, a identidade e a hora de criação dela. Se a execução parar depois de apagar a marca de propriedade, a rodada seguinte termina a remoção dessa mesma pasta. Outra pasta no mesmo caminho é preservada.

A prova mensal restaura o backup mais novo num banco descartável no mesmo servidor, confere o `MANIFEST.txt`, conta projetos, conversas e pedidos, e apaga esse banco. O resultado fica em `<dataDirectory>/restore-proof.json`. Se falhar, chega "A prova mensal de restauração do backup falhou.".

`--remove` desliga e apaga esses oito units. Não mexe no gateway. Os timers voltam depois de um reboot se `loginctl enable-linger` estiver ativo para o seu usuário.

### Retenção de worktrees, imagens candidatas e temporários

O registro e a retenção de worktrees de trabalhadores, imagens candidatas de módulo e pastas `/tmp/ac-*` de rodadas estão em [`RETENCAO-ARTEFATOS.md`](RETENCAO-ARTEFATOS.md), com os comandos `--registrar-worktree`, `--registrar-imagem`, `--registrar-temporario`, `--encerrar-rodada` e `--retencao-artefatos` de `personal:maintenance`. Em `apply`, a retenção remove só imagem candidata registrada pelo produto, com pelo menos 24 h, sem pin e sem contêiner, e a opção `economy.imageRetention` ligada (padrão). Imagens fora do registro nunca são removidas por esta etapa; uma imagem aposentada só sai depois que a retenção a tira da instalação. No modo simples, com a imagem comum de `simple-tools-image.json` fixada e presente no daemon, os `deploy/modules/<módulo>/digest.txt` dos módulos 2 a 9 deixam de proteger as imagens deles (a imagem de `verify-image.json`, a de design e as citadas por exames seguem protegidas). As execuções de exame (`ac_verify_runs`) protegem a imagem de toda execução não terminal e, por projeto e módulo, a do exame terminal mais recente (uma medição com `--medir-correcao` não conta como exame); quando a imagem comum cobre o módulo, as terminais não protegem nada, e o módulo 1 nunca é coberto. Uma medição (`--medir-correcao`) de uma execução cuja imagem já saiu é recusada com `VERIFY_RECHECK_IMAGE_GONE`; rode um exame novo do módulo, que usa a imagem atual. Regras e limites: [economia/RELATORIO-RET-IMAGENS.md](economia/RELATORIO-RET-IMAGENS.md). Em `preview`, nada é removido.

## Testes do Agent Control

`npm test` roda o executor de CI (`scripts/test-ci.mjs`): um processo por arquivo, com bancos descartáveis. Ele precisa de `AC_TEST_DATABASE_URL` apontando para um Postgres descartável. Os arquivos que precisam do laboratório (Docker, SSH ou `sudo`) ficam fora e aparecem na lista `excluded` do resultado. Para rodar tudo, no laboratório: `npm run test:all`.

## Logs e atualização

Logs do gateway: `docker compose -f deploy/compose.personal.yml logs -f gateway`.

Para reaplicar a versão que já está no checkout usado pela unidade (com as dependências instaladas e o painel já compilado), rode:

```sh
npm run personal:update -- <instalação.json>
```

Se você passou um nome a `personal:services`, acrescente o mesmo nome ao comando. A atualização confere se a unidade aponta para esse checkout e arquivo de instalação. Em seguida usa `personal:backup` no destino padrão, com `restore-check`, executa `initialize` para migrar o banco e reinicia a unidade do gateway. Ela espera o serviço ficar ativo e estável por 15 segundos sem reinício automático e confirma que a porta local serve o HTML do painel. Em caso de falha, o comando para e indica a etapa e o que conferir. Se a falha ocorrer após a migração, preserve o backup conferido enquanto corrige a causa.

### Promover um commit revisado

O gateway e os timers (vigia a cada 2 minutos, retenção de hora em hora, backup e manutenção) rodam o TypeScript direto do checkout vivo. Por isso ninguém integra nele: os ramos são juntados num worktree de integração (`git worktree add <pasta> <ramo>` e `git worktree lock <pasta>`, que a retenção de worktrees nunca remove), revisados e testados com a suíte completa. Depois, no checkout vivo:

```sh
npm run personal:update -- <instalação.json> --para <commit-ou-ramo>
```

O comando recusa um checkout vivo com alteração rastreada não commitada, um alvo que não seja fast-forward do HEAD atual e, depois da primeira promoção, um HEAD que não seja o commit gravado em `promoted.json` (um commit feito no checkout vivo só passa com `--aceitar-head`, que diz que você o conferiu). Sem `--para`, `personal:update` só reaplica o código promovido: com `promoted.json` presente, recusa um checkout que difere dele.

Se `package-lock.json` ou `upstream/cezar/package-lock.json` mudou, ou se mudaram fontes de `upstream/cezar/packages/*/src` (o gateway importa o `dist`, que não fica no git), o comando para antes de mover qualquer coisa e diz como seguir: backup, parar os timers, avançar à mão com `git merge --ff-only`, rodar `npm ci` e/ou `npm --prefix upstream/cezar run build:server` e repetir com `--para <commit> --aceitar-head --desde <anterior>`. Quando o checkout já está no alvo, `--desde <commit>` (um ancestral do alvo) é a base das conferências; sem ele vale o commit promovido. Os lockfiles e as fontes do upstream que mudaram desde essa base viram um aviso para confirmar que os passos manuais foram feitos, e o filtro do Docker, os timers e o painel são decididos pelo mesmo diff. Na primeira promoção sem `--desde`, com o checkout já no alvo, não há base: o comando avisa que essas conferências não foram feitas e mostra o `git diff --name-only <antes> HEAD -- …` para conferir.

A promoção pode levar muitos minutos (backup com restore-check, até 15 minutos esperando uma execução agendada terminar, `initialize`). Rode-a em segundo plano ou com um limite de tempo longo, nunca com um timeout curto que a mate no meio. Ela diz numa linha que os timers estão parados e o comando que os religa, e a cada minuto qual serviço agendado está esperando. Interrompida (Ctrl-C, SIGTERM ou SIGHUP) antes do avanço, ela religa os timers habilitados e sai com erro; depois do avanço, imprime o caminho de volta (o `git reset --hard`, que `promoted.json` não foi gravado, o comando dos timers e como repetir com `--para <alvo> --aceitar-head`) e sai com erro. Ela também recusa começar com um exame em andamento (`npm run personal:status -- <instalação.json>`).

Janela aceita: durante o `initialize` o gateway antigo continua no ar e pode importar sob demanda ou disparar código do checkout já avançado sobre o banco antigo. Por isso não se promove com exame em andamento, e o vigia avisa quando o banco não confere com o código. Quando o modelo dos timers muda, `personal:timers` reescreve e habilita todos; os que estavam instalados e desabilitados voltam a ser desabilitados logo depois.

Fora isso: faz o backup, para os timers da instalação e espera (até 15 minutos) o fim de uma execução agendada em andamento, avança o checkout com `git merge --ff-only` (ele continua no mesmo ramo), roda `initialize`, reinicia o filtro do Docker quando `src/docker-filter.ts` mudou, reinicia o gateway, regrava os timers quando o modelo deles mudou (e sempre na primeira promoção), religa os timers habilitados e grava `<dataDirectory>/promoted.json` com o commit e a hora. Ele lembra de rodar `personal:services` quando o modelo da unidade do gateway mudou (e na primeira promoção) e `personal:painel` quando `web/` ou `upstream/cezar/packages/web` mudou. Se `initialize`, o reinício ou a conferência de estabilidade falharem depois do avanço, o comando sai com erro, diz que o checkout já avançou e que `promoted.json` não foi gravado, mostra o `git reset --hard <anterior>` que volta o código e deixa os timers parados, com o comando que os religa; voltar ou corrigir é decisão do gerente, nada é desfeito sozinho. Enquanto o banco não confere com o código (migração pendente, alterada ou à frente), a retenção e a manutenção agendadas não rodam: deixam uma linha no journal e saem com 0; `--retencao-automatica --aplicar` faz o mesmo (a prévia sem `--aplicar` ainda roda). O vigia manda o aviso de migração pendente e não roda a retenção dele nesse estado.

A cada passagem o vigia compara o HEAD do checkout vivo com `promoted.json` e procura alterações rastreadas não commitadas em `src/`, `scripts/`, `deploy/` e `db/`. Havendo diferença, manda um aviso ("o código da instalação viva difere do promovido"), repetido no máximo a cada 6 horas. Ele só avisa: não para o gateway nem os timers. Uma instalação antiga sem `promoted.json` não recebe aviso até a primeira promoção. Nunca rode `initialize` nem outro comando sobre os dados vivos a partir de um worktree que não seja o promovido.

Em uma instalação em Compose, depois do backup, aplique as migrações com `docker compose -f deploy/compose.personal.yml run --rm gateway node --import tsx src/server-main.ts initialize /data/installation.json` para acessar o banco pela rede interna. Em seguida, suba o Compose de novo. Não use `git push --force`.

## Servidor SSH com usuário e senha

Em "Novo projeto" → "Outro servidor (SSH)" → "Adicionar servidor", informe host, porta, usuário e senha, toque em "Conferir identidade" e depois em "Confirmar e conectar". A senha é usada uma única vez, só depois de você confirmar a identidade do servidor, para instalar a chave do Agent Control no `~/.ssh/authorized_keys` desse usuário; ela não é guardada. As conexões seguintes usam a chave. Cinco senhas erradas bloqueiam novas tentativas naquele servidor por 10 minutos. Quem preferir pode usar "Prefiro colar a chave eu mesmo" e confirmar sem senha.
