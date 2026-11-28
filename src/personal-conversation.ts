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
export function personalComboRefusal(code:string){
 if(code==='CODEX_ACCOUNT_REQUIRED')return 'Falta uma conta Codex ativa. Nada foi alterado.';
 if(code==='CODEX_LOGIN_REQUIRED')return 'Nenhuma conta Codex ativa tem login (.codex/auth.json). Nada foi alterado. Faça o login com npm run gateway -- account-add <instalação> codex <nome>; a conta que ficou sem login sai com npm run gateway -- account-remove <instalação> <conta> --sim.';
 if(code==='CLAUDE_ACCOUNT_REQUIRED')return 'Falta uma conta Claude ativa. Nada foi alterado.';
 if(code==='GROK_ACCOUNT_REQUIRED')return 'Falta uma conta Grok ativa. Nada foi alterado.';
 if(code==='COMBO_NOT_FOUND')return 'Combo não encontrado. Nada foi alterado.';
 if(code==='COMBO_NAME_AMBIGUOUS')return 'Há mais de um combo com esse nome. Nada foi alterado.';
 if(code==='COMBO_TOO_MANY_PROGRAMMERS')return 'A soma dos programadores passa de 10. Nada foi alterado.';
 if(code==='COMBO_MINIMUM_REQUIRED')return 'Um combo precisa de pelo menos 3 programadores e de reserva no gerente, no revisor e nos programadores. Nada foi alterado.';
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
