const CHANGE=/\b(adicione|adicionar|crie|criar|implemente|implementar|corrija|corrigir|remova|remover|atualize|atualizar|refatore|mude|altere|inclua|faça|faz|add|create|implement|fix|remove|update|refactor)\b/i;
export function classifyPersonalText(text:string):'answer'|'plan'{
 const trimmed=text.trim();
 if(CHANGE.test(trimmed))return 'plan';
 if(trimmed.endsWith('?')||/^(o que|qual|quais|quem|como|por que|porque|quando|onde|explique|resuma|what|why|how|when|where)\b/i.test(trimmed))return 'answer';
 return 'plan';
}
/** "use o combo <nome>" applies that team. The name may contain spaces. */
export function personalComboRequest(text:string):string|null{
 const match=/^use o combo\s+(\S.*)$/i.exec(text.trim());
 const name=match?.[1]?.trim()??'';
 return name.length>0&&name.length<=80?name:null;
}
/** Owner-facing text for a review the product refused before launch. */
export const REVIEW_SESSION_NOT_FRESH_TEXT='Revisão recusada antes de começar: o pedido do revisor citava o job, a sessão ou a vaga do programador, e o revisor precisa começar numa sessão nova, sem nada de quem escreveu. Nada foi revisado; a etapa precisa ser refeita.';
/** Owner-facing text for a task that changed front-end files below the delicate level (simple and native finalizers). */
export const FRONTEND_CHANGE_REQUIRES_DELICATE_TEXT='A tarefa mudou arquivos de front-end sem estar no nível delicado, e o front-end só é escrito pelo programador delicado (Opus). Nada foi integrado; o gerente precisa replanejar a tarefa com level "delicate".';
/** Owner-facing text for a plan with front-end work when the project's team has no delicate programmer. */
export const PLAN_DELICATE_TIER_REQUIRED_TEXT='O plano tem tarefa de front-end, e o combo aplicado neste projeto não tem programador delicado. Aplique um combo com o nível delicado ("use o combo intermediário", "complexo" ou "economia" o trazem; "use o combo equilibrado" pede antes "accountRoles" com reserva, claude e codex no installation.json) e peça o plano de novo.';
export function personalFailureText(code:string|null|undefined){
 if(code==='REVIEW_SESSION_NOT_FRESH')return REVIEW_SESSION_NOT_FRESH_TEXT;
 if(code==='FRONTEND_CHANGE_REQUIRES_DELICATE')return FRONTEND_CHANGE_REQUIRES_DELICATE_TEXT;
 if(code==='PLAN_DELICATE_TIER_REQUIRED')return PLAN_DELICATE_TIER_REQUIRED_TEXT;
 if(code==='GEMINI_ACCOUNT_CONFIG_PRESENT')return 'A conta Gemini parou: a home dela ganhou configuração de usuário do agy (regras, hooks, MCP, plugins, skills ou um link) ou mudou desde a fixação. Revise a home e rode npm run gateway -- gemini-repin <instalação> <conta>.';
 if(code==='GEMINI_CLI_CHANGED'||code==='GEMINI_CLI_MISSING')return 'A conta Gemini parou: o agy no PATH não é o binário fixado (atualização ou troca). Confira e rode npm run gateway -- gemini-repin <instalação> <conta>.';
 if(code==='GEMINI_SIMPLE_ISOLATION_REQUIRED')return 'O Gemini só roda no isolamento simples, no host; no modo strict, em design e nos exames a vaga Gemini fica de fora.';
 if(code==='PLAN_FRONTEND_REQUIRES_DELICATE')return 'O plano tem tarefa que escreve front-end sem level "delicate". Peça o plano de novo; o planejador marca essas tarefas como delicadas.';
 return null;
}
const ACCOUNT_PROBLEM:Record<string,string>={missing:'não existe nesta instalação',disabled:'está desativada',login:'está sem login',
 provider:'é de outro provedor',ambiguous:'tem o mesmo nome de outra conta (use o id)',unsupported:'é de um provedor ainda sem suporte',
 cap:'não aceita esse modelo e esforço (accountCaps no installation.json)',isolation:'só roda no isolamento simples'};
/** `account` names the account an account-bound slot needs (ComboAccountRefusal). */
export function personalComboRefusal(code:string,account?:{account:string;detail?:string}){
 const name=account?.account??'';
 if(code==='COMBO_ACCOUNT_ROLE_UNMAPPED')return `O combo usa a conta ${name}, que não está mapeada. Defina "accountRoles": {"${name.replace(/^@/,'')}": "<label ou id da conta>"} no installation.json. Nada foi alterado.`;
 if(code==='COMBO_ACCOUNT_UNAVAILABLE')return `A conta ${name} ${ACCOUNT_PROBLEM[account?.detail??'']??'não pode ser usada'}. Nada foi alterado.`;
 if(code==='COMBO_ACCOUNT_CAP_EXCEEDED')return `A conta ${name} não aceita ${account?.detail??'esse modelo e esforço'} (accountCaps no installation.json). Nada foi alterado.`;
 if(code==='COMBO_SLOT_OPTIONAL_INVALID')return 'Só vagas de programador podem ser opcionais. Nada foi alterado.';
 if(code==='COMBO_PANEL_EDIT_UNSUPPORTED')return 'Esse combo usa contas, cadeia de reservas, vaga opcional, Gemini ou nível delicado, que a tela Equipe ainda não edita. Edite o combos.json. Nada foi alterado.';
 if(code==='FRONTEND_CHANGE_REQUIRES_DELICATE')return FRONTEND_CHANGE_REQUIRES_DELICATE_TEXT;
 if(code==='GEMINI_ACCOUNT_REQUIRED')return 'Falta uma conta Gemini ativa. Adote o login do agy com npm run gateway -- account-add <instalação> gemini <nome> --adotar-home <pasta>, ou marque a vaga como opcional. Nada foi alterado.';
 if(code==='CODEX_ACCOUNT_REQUIRED')return 'Falta uma conta Codex ativa. Nada foi alterado.';
 if(code==='CODEX_LOGIN_REQUIRED')return 'Nenhuma conta Codex ativa tem login (.codex/auth.json). Nada foi alterado. Faça o login com npm run gateway -- account-add <instalação> codex <nome>; a conta que ficou sem login sai com npm run gateway -- account-remove <instalação> <conta> --sim.';
 if(code==='CLAUDE_ACCOUNT_REQUIRED')return 'Falta uma conta Claude ativa. Nada foi alterado.';
 if(code==='GROK_ACCOUNT_REQUIRED')return 'Falta uma conta Grok ativa. Nada foi alterado.';
 if(code==='COMBO_NOT_FOUND')return 'Combo não encontrado. Nada foi alterado.';
 if(code==='COMBO_NAME_AMBIGUOUS')return 'Há mais de um combo com esse nome. Nada foi alterado.';
 if(code==='COMBO_TOO_MANY_PROGRAMMERS')return 'A soma dos programadores passa de 10. Nada foi alterado.';
 if(code==='COMBO_MINIMUM_REQUIRED')return 'Um combo precisa de gerente, revisor e pelo menos 1 programador padrão que não seja opcional. Nada foi alterado.';
 if(code==='PROJECT_OWNER_REQUIRED')return 'Só o dono da instalação pode aplicar um combo. Nada foi alterado.';
 return 'Não foi possível aplicar o combo. Nada foi alterado.';
}
export function personalControlWord(text:string):'approve'|'discard'|'stop'|'team'|null{
 const word=text.trim().toLowerCase();
 if(word==='aprovar'||word==='approve')return 'approve';
 if(word==='descartar'||word==='discard')return 'discard';
 if(word==='equipe'||word==='status'||word==='team')return 'team';
 if(word==='pare'||word==='parar'||word==='cancelar'||word==='stop')return 'stop';
 return null;
}
export function personalProgressLabel(state:string){
 if(state==='failed')return 'falhou';
 if(state==='done'||state==='integrated')return 'integrado';
 if(state==='review')return 'revisão';
 if(state==='qa')return 'QA';
 if(state==='running')return 'programando';
 return 'na fila';
}
