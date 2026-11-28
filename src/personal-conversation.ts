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
export function personalFailureText(code:string|null|undefined){return code==='REVIEW_SESSION_NOT_FRESH'?REVIEW_SESSION_NOT_FRESH_TEXT:null;}
const ACCOUNT_PROBLEM:Record<string,string>={missing:'não existe nesta instalação',disabled:'está desativada',login:'está sem login',
 provider:'é de outro provedor',ambiguous:'tem o mesmo nome de outra conta (use o id)',unsupported:'é de um provedor ainda sem suporte'};
/** `account` names the account an account-bound slot needs (ComboAccountRefusal). */
export function personalComboRefusal(code:string,account?:{account:string;detail?:string}){
 const name=account?.account??'';
 if(code==='COMBO_ACCOUNT_ROLE_UNMAPPED')return `O combo usa a conta ${name}, que não está mapeada. Defina "accountRoles": {"${name.replace(/^@/,'')}": "<label ou id da conta>"} no installation.json. Nada foi alterado.`;
 if(code==='COMBO_ACCOUNT_UNAVAILABLE')return `A conta ${name} ${ACCOUNT_PROBLEM[account?.detail??'']??'não pode ser usada'}. Nada foi alterado.`;
 if(code==='COMBO_ACCOUNT_CAP_EXCEEDED')return `A conta ${name} não aceita ${account?.detail??'esse modelo e esforço'} (accountCaps no installation.json). Nada foi alterado.`;
 if(code==='COMBO_SLOT_OPTIONAL_INVALID')return 'Só vagas de programador podem ser opcionais. Nada foi alterado.';
 if(code==='GEMINI_ACCOUNT_REQUIRED')return 'O Gemini ainda não tem suporte; marque a vaga como opcional ou use outra conta. Nada foi alterado.';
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
