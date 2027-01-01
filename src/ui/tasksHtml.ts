import { CONNECTION_HTML, CONNECTION_SCRIPT, CONNECTION_STYLE } from "./webMcpConnection.js";

export const TASKS_HTML = String.raw`<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>작업 관리 · Tools Gateway</title>
<style>
:root {color-scheme:dark;--bg:#0d1117;--panel:#151b24;--line:#303a48;--text:#e6edf5;--muted:#a0b2c7;--blue:#86c1ff;--mint:#66e2b9;--warn:#ffc779}
* {box-sizing:border-box}
body {margin:0;background:var(--bg);color:var(--text);font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;word-break:keep-all;overflow-wrap:anywhere}
main {width:min(980px,92%);margin:auto;padding:32px 0 72px}
nav,header,.actions,.row {display:flex;align-items:center;gap:12px}
nav,header,.row {justify-content:space-between}
nav {font-size:14px;margin-bottom:30px}
a {color:var(--blue);text-decoration:none}
a:hover {text-decoration:underline}
nav a:first-child,p,.detail,.hint {color:var(--muted)}
h1,h2,p {margin:0}
h1 {letter-spacing:-.8px;font-size:clamp(25px,4vw,32px)}
h2 {font-size:20px;letter-spacing:-.5px}
p {margin-top:6px}
section {margin-top:30px}
strong {display:block;min-width:0;font-weight:600}
.tool {display:block;color:var(--muted);font:13px/1.5 ui-monospace,monospace}
@media(min-width:661px){#history .actions {width:162px;justify-content:flex-end}}
.list {background:var(--panel);border:1px solid var(--line);border-radius:14px;margin-top:14px;overflow:hidden}
.row {padding:18px 21px;border-top:1px solid var(--line)}
.row:first-child {border:0}
.row>div:first-child {flex:1;min-width:0}
.detail,.hint {font-size:13px;display:block;margin-top:4px}
.empty {padding:26px 18px;color:var(--muted);text-align:center}
.state {font-weight:600;font-size:14px;min-width:75px;white-space:nowrap;color:var(--muted)}
[data-status="completed"],[data-status="ok"] {color:var(--mint)}
[data-status="working"] {color:var(--blue)}
[data-status="input_required"],[data-status="failed"],[data-status="unavailable"],[data-status="denied"],[data-status="login"],[data-status="limit"] {color:var(--warn)}
button,select {font:inherit;font-size:14px;min-height:38px;color:var(--text);border:1px solid #425269;border-radius:8px;padding:6px 12px;background:#1d2633;cursor:pointer}
button:hover,select:hover {border-color:var(--blue)}
button:disabled {opacity:.55;cursor:default}
button.danger {color:#ffb4af}
button[aria-checked=true] {background:#163e36;color:var(--mint);border-color:#307260}
button[role=switch] {min-width:86px}
.actions {flex-wrap:wrap;gap:8px}
#notice {color:var(--warn);font-size:14px}
#notice:not(:empty) {padding:10px 13px;border:1px solid #614921;border-radius:8px;margin:16px 0}
dialog {padding:24px;width:min(430px,92%);background:var(--panel);color:var(--text);border:1px solid #465466;border-radius:14px}
dialog::backdrop {background:#0009}
dialog form {margin-top:24px;justify-content:flex-end}
:focus-visible {outline:3px solid var(--blue);outline-offset:3px}
@media(max-width:660px){
  main {padding-top:22px}
  header,.row {flex-wrap:wrap;gap:10px}
  .row {padding:16px}
  .row>div:first-child {flex-basis:100%}
  .actions {gap:6px}
  .actions:empty {display:none}
  button,select {min-height:42px;padding:7px 10px}
}
${CONNECTION_STYLE}
</style>
</head>
<body>
<main>
<nav><a href="/">← 대시보드</a><a href="/elicitation">사용자 입력 설정 →</a></nav>
<h1>MCP 작업 관리</h1>
<p>내 작업의 진행 상태를 확인하고 서버별로 Tasks 사용을 관리합니다.</p>
<div id="notice" role="status" aria-live="polite"></div>
${CONNECTION_HTML}
<section aria-labelledby="my">
<header><h2 id="my">내 작업</h2><div class="actions">
<select id="filter" aria-label="작업 상태 필터"><option value="all">전체 상태</option><option value="active">진행 중</option><option value="input_required">입력 대기</option><option value="ended">종료</option></select>
<button id="reload">목록 새로고침</button></div></header>
<p class="hint">최근 24시간 이내의 만료되지 않은 작업을 최대 100개까지 표시합니다. 결과와 확인 요청은 원래 MCP 클라이언트에서 열 수 있습니다.</p>
<div class="list" id="history" aria-live="polite"><div class="empty">작업 목록을 불러오는 중입니다.</div></div>
</section>
<section id="policy" aria-labelledby="sources" hidden>
<header><h2 id="sources">서버별 Tasks 허용</h2><button id="scan">지원 여부 다시 탐색</button></header>
<p class="hint">허용된 서버가 요청별로 비동기 실행을 결정합니다. 사용을 끄면 기존 작업 조회와 취소도 차단됩니다.</p>
<div class="list" id="servers"></div>
</section>
</main>
<dialog aria-labelledby="question">
<h2 id="question"></h2><p id="effect"></p>
<form class="actions" method="dialog"><button value="back" autofocus>돌아가기</button><button value="ok" class="danger" id="approve">확인</button></form>
</dialog>
<script>
'use strict';
${CONNECTION_SCRIPT}
const connection=mcpConnection('/tasks');
const byId=id=>document.getElementById(id);
const make=(tag,cls,text)=>{
  const el=document.createElement(tag);
  if(cls) el.className=cls;
  if(text!==undefined) el.textContent=text;
  return el;
};
const notice=message=>byId('notice').textContent=message;
const statuses={working:'처리 중',input_required:'입력 대기',completed:'처리 완료',cancelled:'취소됨',failed:'실패'};
const support={ok:'지원',unsupported:'미지원',unavailable:'연결 확인 필요',login:'MCP 연결 필요',denied:'위임 권한 확인 필요',busy:'연결 처리 중',limit:'응답 한도 초과'};
const active=row=>row.status==='working'||row.status==='input_required';
const time=value=>new Date(value).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
async function api(action,fields={}) {
  const reply=await fetch('/api/v1/catalog',{method:'POST',credentials:'same-origin',
    headers:{'Content-Type':'application/json','X-Requested-With':'tools-gateway'},body:JSON.stringify({action,...fields})});
  const data=await reply.json();
  if(!reply.ok) throw new Error(data.error||'unavailable');
  return data;
}
function error(e){
  if(e.message==='mcp_required')connection.required();
  const labels={mcp_required:'MCP를 연결한 뒤 다시 시도해 주세요.',mcp_busy:'MCP 연결 처리 중입니다. 잠시 후 다시 시도해 주세요.',unauthorized:'로그인 세션이 만료되었습니다. 대시보드에서 다시 로그인해 주세요.',
    version_conflict:'서버 설정이 변경됐습니다. 다시 탐색한 뒤 시도해 주세요.',
    task_unavailable:'만료된 작업이거나 현재 권한으로 접근할 수 없습니다.'};
  notice(labels[e.message]||'요청을 처리할 수 없습니다. 잠시 후 다시 시도해 주세요.');
}
function confirmAction(title,detail,button){
  const dialog=document.querySelector('dialog');
  byId('question').textContent=title;
  byId('effect').textContent=detail;
  byId('approve').textContent=button;
  dialog.returnValue='';
  dialog.showModal();
  return new Promise(resolve=>dialog.addEventListener('close',()=>resolve(dialog.returnValue==='ok'),{once:true}));
}
function run(button,fn){
  button.onclick=async()=>{
    notice('');button.disabled=true;
    try{await fn()}catch(e){error(e)}finally{button.disabled=false}
  };
  return button;
}
function createRow(root,name,detail){
  const row=make('article','row'),info=make('div'),state=make('span','state'),buttons=make('div','actions');
  info.append(make('strong','',name),make('span','detail',detail));
  row.append(info,state,buttons);root.append(row);
  return {state,buttons};
}
let rows=[];
function render(){
  const list=byId('history'),filter=byId('filter').value;
  list.replaceChildren();
  const visible=rows.filter(r=>filter==='all'||filter===r.status||(filter==='active'&&active(r))||(filter==='ended'&&!active(r)));
  if(!visible.length) list.append(make('div','empty',rows.length?'해당 상태의 작업이 없습니다.':'아직 표시할 작업이 없습니다.'));
  for(const row of visible){
    const detail='시작 '+time(row.created)+' · 마지막 확인 '+time(row.checked)+' · '+row.id.slice(0,8);
    const suffix=row.tool.split('.').slice(1).join('.');
    const names={commit_new_knowledge:'지식 저장',review_learning_knowledge_candidate:'학습 후보 검토',prepare_learning_session:'학습 세션 준비'};
    const label=row.tool.startsWith('knowledge.')&&Object.hasOwn(names,suffix)?names[suffix]:null;
    const {state,buttons}=createRow(list,label||row.tool,detail);
    const title=state.previousElementSibling.querySelector('strong');
    const name=make('span','tool',row.tool.replace(/([._])/g,'$1\u200B'));
    if(label) title.after(name);
    else title.replaceChildren(name);
    state.dataset.status=row.status;
    state.textContent=statuses[row.status]+(row.progress!=null?' '+row.progress+'%':'');
    if(!active(row)||document.documentElement.dataset.readonly) continue;
    const check=make('button','','상태 확인'),stop=make('button','danger','취소');
    async function refresh(){
      await api('taskControl',{operation:'refresh',id:row.id});
      await load();
    }
    buttons.append(run(check,refresh),run(stop,async()=>{
      if(!await confirmAction('이 작업을 취소할까요?',row.tool+' · 이미 반영된 변경은 유지됩니다.','작업 취소')) return;
      await api('taskControl',{operation:'cancel',id:row.id});
      notice('취소를 요청했습니다. 서버가 처리 중이면 나중에 상태를 다시 확인해 주세요.');
      await refresh();
    }));
  }
}
async function load(){rows=(await api('taskHistory')).history;render()}
async function scan(){
  const panel=byId('policy'),list=byId('servers');
  let items;
  try{
    const result=await api('taskSettings');
    items=result.servers;
    connection.init(result.mcp);
  }catch(e){if(e.message==='managed_account')return;throw e}
  panel.hidden=!items.length;
  list.replaceChildren();
  const pending=items.map(s=>{
    const detail=(s.personal?'개인 서버':'공용 서버')+(s.changed?' · 서버 정보가 변경되어 허용을 해제했습니다.':'');
    const {state,buttons}=createRow(list,s.prefix,detail);
    const toggle=make('button');
    toggle.setAttribute('role','switch');
    toggle.setAttribute('aria-label',s.prefix+' Tasks 허용');
    function reflect(){
      toggle.textContent=s.tasks?'허용 중':'사용 안 함';
      toggle.setAttribute('aria-checked',String(s.tasks));
    }
    reflect();
    toggle.disabled=!!document.documentElement.dataset.readonly;
    buttons.append(run(toggle,async()=>{
      if(s.tasks&&!await confirmAction('Tasks 사용을 끌까요?',s.prefix+' 서버에서 진행 중인 작업도 조회하거나 취소할 수 없게 됩니다.','사용 끄기')) return;
      const saved=await api('saveTasks',{id:s.id,version:s.version,enabled:!s.tasks});
      s.tasks=saved.enabled;s.version=saved.version;reflect();
      notice(s.prefix+' 설정을 저장했습니다.');
    }));
    state.textContent='탐색 대기';
    return async()=>{
      state.textContent='확인 중';
      try{
        const value=(await api('probeTasks',{id:s.id})).support;
        if(value==='login') connection.required();
        state.dataset.status=value;state.textContent=support[value];
      }catch(e){state.textContent='다시 확인 필요'}
    };
  });
  for(const inspect of pending) await inspect();
}
window.addEventListener('pageshow', e=>{if(e.persisted) location.reload()});
byId('filter').onchange=render;
run(byId('reload'),load);run(byId('scan'),scan);
byId('reload').click();byId('scan').click();
</script>
</body>
</html>`;
