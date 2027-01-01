import { CONNECTION_HTML, CONNECTION_SCRIPT, CONNECTION_STYLE } from "./webMcpConnection.js";

export const CATALOG_HTML = `<!DOCTYPE html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>MCP 공개 설정 · Tools Gateway</title>
<style>
:root {
  color-scheme:dark; --bg:#0d1117; --panel:#151b24; --line:#2b3543; --text:#e6edf5; --muted:#9caec3;
  --accent:#79baff; --on:#64deb3; --warn:#f5c275; --mono:ui-monospace,"SFMono-Regular",Consolas,monospace;
}
* { box-sizing:border-box }
[hidden] { display:none!important }
body { margin:0; background:var(--bg); color:var(--text); font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; word-break:keep-all; overflow-wrap:anywhere }
main { width:min(1136px,94%); margin:auto; padding:30px 0 50px }
a { color:var(--accent); text-decoration:none }
a:hover { text-decoration:underline }
button,input,select { font:inherit; color:inherit }
button,a,select,input[type=checkbox] { cursor:pointer }
button,select,input[type=search] { border:1px solid #3a4658; border-radius:8px; background:#1a222e; padding:8px 13px }
button:disabled { opacity:.45; cursor:default }
button:hover:enabled { border-color:var(--accent) }
:focus-visible { outline:3px solid var(--accent); outline-offset:3px }
p,h1,h2 { margin:0 }
h1 { font-size:clamp(23px,3vw,30px); letter-spacing:-.7px; margin:21px 0 5px }
h2 { font-size:21px; font-family:var(--mono) }
p,.muted { color:var(--muted) }
svg { vertical-align:middle; flex-shrink:0 }
.back,.line,.identity,.foot,.filters,.choice,.sideTitle,.tabs,.actions { display:flex; align-items:center; gap:10px }
.back { width:max-content; color:var(--muted); font-weight:600 }
.layout { margin-top:26px; display:grid; grid-template-columns:240px minmax(0,1fr); gap:20px; align-items:start }
.card { overflow:hidden; background:var(--panel); border:1px solid var(--line); border-radius:14px }
.sideTitle,.line,.foot { justify-content:space-between }
.sideTitle { font-weight:600; padding:16px 17px 12px }
#serverList { padding:0 8px 8px; max-height:67vh; overflow:auto }
#serverList button { display:block; width:100%; text-align:left; padding:13px 12px; border:1px solid transparent; background:none; margin-bottom:3px }
#serverList button:hover { background:#1b2634 }
#serverList button[aria-current=true] { background:#172c43; border-color:#30577e }
#serverList strong { display:block; font:600 14px/1.6 var(--mono); overflow-wrap:anywhere }
#serverList small { display:block; color:var(--muted); font-size:12px; margin-top:3px }
#serverList button[aria-current=true] strong { color:var(--accent) }
#serverPicker { width:100%; display:none }
#detail { min-width:0 }
.top { padding:21px 24px 16px }
.identity,.filters,.tabs { flex-wrap:wrap }
.badge { border:1px solid #3d5268; color:#b6d3f4; border-radius:6px; padding:2px 8px; font-size:12px }
#scope { margin-top:8px; font-size:13px }
#refresh { white-space:nowrap; font-size:13px; background:transparent }
#refresh svg { margin-right:5px }
.filters { justify-content:space-between; padding:3px 24px 16px; border-bottom:1px solid var(--line) }
.tabs { gap:3px; background:#0e141d; padding:4px; border-radius:9px; border:1px solid var(--line) }
.tabs button { border:0; padding:5px 12px; border-radius:6px; font-size:13px; color:var(--muted); background:none }
.tabs button[aria-pressed=true] { background:#29384c; color:var(--text); font-weight:600 }
input[type=search] { width:220px; max-width:100%; min-width:0; font-size:13px; background:var(--bg) }
#notice { margin:0 24px 16px; padding:12px 14px; border:1px solid #624c30; border-radius:8px; color:var(--warn); background:#292219; font-size:13px }
#rows { max-height:55vh; overflow:auto }
.choice { padding:17px 24px; gap:15px; cursor:pointer; align-items:flex-start }
.choice + .choice { border-top:1px solid var(--line) }
.choice:hover { background:#192330 }
.choice>div { flex:1; min-width:0 }
.choice strong { font-size:15px; margin-left:9px; vertical-align:middle }
.choice p { margin:5px 0; font-size:13px }
code { display:block; font:12px/1.65 var(--mono); color:#b1c8df; margin-top:5px; overflow-wrap:anywhere }
.type { display:inline-block; text-transform:uppercase; font:600 10px/1.5 var(--mono); letter-spacing:.45px; padding:2px 6px; border-radius:4px; background:#19334f; color:#87c7ff }
.prompt { background:#31274b; color:#c7afff }
.toggle { display:flex; gap:9px; align-items:center; color:var(--muted); font-size:13px; margin:auto 0; flex-shrink:0 }
input[role=switch] { appearance:none; margin:0; height:23px; width:40px; padding:3px; background:#414e60; border-radius:20px }
input[role=switch]::before { display:block; content:""; width:17px; height:17px; border-radius:50%; background:#fff }
input[role=switch]:checked { background:var(--on) }
input[role=switch]:checked::before { transform:translateX(17px); background:#0e3027 }
.toggle:has(:checked),#status.success { color:var(--on) }
.warn,#status.warn,#serverList small.warn { color:var(--warn) }
.empty { padding:55px 24px; text-align:center; color:var(--muted) }
.foot { padding:16px 24px; border-top:1px solid var(--line); background:#111821; flex-wrap:wrap }
#status { font-size:13px; color:var(--muted); flex:1; min-width:150px }
#save { font-weight:600; background:var(--accent); border-color:var(--accent); color:#09131e }
#help { margin:18px 0 0; font-size:13px }
#landing { margin-top:24px }
@media(max-width:880px) {
  main { width:94%; padding:20px 0 }
  .layout { grid-template-columns:minmax(0,1fr); gap:12px }
  aside { display:none }
  #serverPicker { display:block }
  #rows { max-height:49vh }
  .top,.choice,.foot { padding:16px }
  .filters { padding:0 16px 14px }
  #notice { margin:0 16px 14px }
}
@media(max-width:580px) {
  input[type=search] { width:100%; font-size:16px }
  .tabs { width:100%; gap:0 }
  .tabs button { flex:1; padding:6px 4px; white-space:nowrap; font-size:12px }
  .choice { gap:10px }
  .choice strong { display:block; margin:5px 0 0 }
  .toggle { flex-direction:column-reverse; gap:4px; font-size:12px }
  .foot { gap:12px }
  .actions,.actions button { flex:1; white-space:nowrap }
  .actions,#status { min-width:100% }
  #refresh { padding:8px }
}
${CONNECTION_STYLE}
</style>
</head>
<body>
<main>
  <a class="back" href="/"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M14 8H2m5-5L2 8l5 5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>Tools Gateway</a>
  <h1>MCP 공개 설정</h1>
  <p>서버에서 찾은 리소스와 프롬프트를 MCP 클라이언트에 공개할 수 있습니다. 새 항목은 기본 비공개입니다.</p>
  ${CONNECTION_HTML}
  <div id="landing" class="card empty" role="status">연결된 서버를 확인하고 있습니다…</div>
  <div id="layout" class="layout" hidden>
    <aside class="card">
      <div class="sideTitle">연결된 서버 <span class="muted" id="count"></span></div>
      <nav id="serverList" aria-label="연결된 서버"></nav>
    </aside>
    <select id="serverPicker" aria-label="서버 선택"></select>
    <section class="card" id="detail" aria-labelledby="prefix">
      <div class="top">
        <div class="line">
          <div class="identity"><h2 id="prefix"></h2><span class="badge" id="owner"></span></div>
          <button id="refresh"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.6 7A5.8 5.8 0 1 0 13 11M14 2v5H9" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>다시 탐색</button>
        </div>
        <p id="scope"></p>
      </div>
      <div id="notice" hidden></div>
      <div class="filters">
        <div class="tabs" role="group" aria-label="항목 종류">
          <button data-filter="all" aria-pressed="true">전체</button>
          <button data-filter="resource" aria-pressed="false">Resources</button>
          <button data-filter="prompt" aria-pressed="false">Prompts</button>
        </div>
        <input type="search" id="search" placeholder="이름 또는 공개 주소 검색" aria-label="항목 검색">
      </div>
      <div id="rows"></div>
      <div class="foot">
        <div role="status" id="status"></div>
        <div class="actions"><button id="reset" disabled>변경 취소</button><button id="save" disabled>변경 저장</button></div>
      </div>
    </section>
  </div>
  <p id="help">이 화면을 열면 서버별 목록만 확인합니다. 본문과 프롬프트 결과는 호출할 때 가져옵니다. 리소스는 고정 URI만 지원합니다.</p>
</main>
<script>
'use strict';
${CONNECTION_SCRIPT}
const el = id => document.getElementById(id);
const node = (tag, text, cls) => {
  const child = document.createElement(tag);
  if (text !== undefined) child.textContent = text;
  if (cls) child.className = cls;
  return child;
};
const labels = { all: '전체', resource: 'Resources', prompt: 'Prompts' };
const errors = {
  unauthorized: '로그인이 만료되었습니다. 다시 로그인해 주세요.',
  managed_account: '회사 계정의 공개 범위는 조직 정책으로 관리합니다.',
  unknown_server: '등록이 해제된 서버입니다. 페이지를 새로고침해 주세요.',
  version_conflict: '다른 곳에서 설정이 변경되었습니다. 변경을 취소한 후 다시 탐색해 주세요.',
  catalog_changed: '서버 목록이 바뀌었거나 항목을 확인하지 못했습니다. 변경을 취소한 후 다시 탐색해 주세요.',
  scan_busy: '다른 탐색이 진행 중입니다. 잠시 후 다시 시도해 주세요.',
  selection_limit: '서버별로 각 종류 128개까지 공개할 수 있습니다. 공용과 개인은 각각 최대 16개 서버, 총 256개 항목까지 지원합니다.',
  invalid_selection: '공개 이름이 겹치는 항목이 있습니다. 선택을 확인해 주세요.'
};
const servers = [];
const connection = mcpConnection('/catalog', () => !servers.some(s => dirty(s) || s.saving));
let current, filter = 'all';
async function api(action, params) {
  const response = await fetch('/api/v1/catalog', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'tools-gateway' },
    body: JSON.stringify({action, ...params})
  });
  const data = await response.json();
  if (!response.ok) throw new Error(errors[data.error] || '설정을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.');
  return data;
}
const dirty = server => server.items?.some(item => item.selected !== server.draft.has(item.key));
function summary(server) {
  const busy = server.busy || !server.items;
  const hasIssue = ['resource','prompt'].some(kind => ['limit','unavailable','login','denied','busy'].includes(server[kind]));
  const text = (server.personal ? '개인' : '공용') + ' · ' +
    (server.failure ? '탐색 실패' : busy ? (server.busy ? '탐색 중…' : '탐색 대기') :
      dirty(server) ? '저장 전' : (hasIssue ? '확인 필요 · ' : '') + '공개 ' + server.count);
  server.note.textContent = text;
  server.note.className = hasIssue || server.failure || dirty(server) ? 'warn' : '';
  server.option.textContent = server.prefix + '  /  ' + text;
}
function footer() {
  const s = current;
  const changed = dirty(s);
  const diff = s.items?.filter(i => s.draft.has(i.key) !== i.selected).length || 0;
  el('reset').disabled = el('save').disabled = !changed || s.saving;
  el('refresh').disabled = !!(s.busy || changed || s.saving);
  const message = changed ? '변경 ' + diff + '개 · 저장 후 ' + s.draft.size + '개 공개' : '공개 설정 ' + s.count + '개';
  el('status').textContent = s.saving ? '저장 중…' : s.failure || s.error || s.success || message;
  el('status').className = s.failure || s.error ? 'warn' : s.success ? 'success' : '';
  summary(s);
}
function drawRows() {
  const rows = el('rows'), s = current;
  rows.replaceChildren();
  const query = el('search').value.trim().toLocaleLowerCase();
  for (const item of s.items || []) {
    if (filter !== 'all' && filter !== item.kind) continue;
    if (![item.name, item.exposed, item.grant].some(value => value.toLocaleLowerCase().includes(query))) continue;
    const row = node('label', undefined, 'choice');
    const info = node('div');
    info.append(node('span', item.kind, 'type ' + item.kind), node('strong', item.name));
    if (item.description) info.append(node('p', item.description));
    const address = node('code', item.exposed);
    address.title = '필요한 권한 패턴  ' + item.grant;
    info.append(address);
    if (!item.found) info.append(node('p', '현재 목록에서 확인되지 않음 · 공개 설정 해제 가능', 'warn'));
    const toggle = node('span', undefined, 'toggle');
    const label = node('span');
    const input = node('input');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', item.name + ' 공개');
    input.checked = s.draft.has(item.key);
    input.disabled = !!s.saving || !!document.documentElement.dataset.readonly;
    const describe = () => { label.textContent = input.checked ? '공개' : '비공개'; };
    input.onchange = () => {
      if (input.checked) s.draft.add(item.key);
      else s.draft.delete(item.key);
      describe();
      s.error = s.success = '';
      footer();
    };
    describe();
    toggle.append(label, input);
    row.append(info, toggle);
    rows.append(row);
  }
  if (!rows.childElementCount) {
    const message = s.busy || (!s.items && !s.failure) ? '서버 목록을 탐색하고 있습니다…'
      : s.failure ? '다시 탐색을 눌러 목록을 불러오세요.'
      : query ? '검색 조건에 맞는 항목이 없습니다.' : '공개할 수 있는 항목이 없습니다.';
    rows.append(node('div', message, 'empty'));
  }
}
function draw() {
  const s = current;
  el('prefix').textContent = s.prefix;
  el('owner').textContent = s.personal ? '개인 서버' : '공용 서버';
  el('scope').textContent = s.personal ? '내 계정으로 연결한 MCP 클라이언트에서만 사용할 수 있습니다.'
    : '이 서버의 항목별 권한 또는 ' + s.prefix + '.* 권한이 있는 사용자가 이용할 수 있습니다. 거부 규칙이 우선합니다.';
  const notes = [];
  if (s.origin === 'yaml') notes.push('현재 YAML 설정을 사용 중입니다. 저장하면 이 화면에서 선택한 항목으로 대체됩니다.');
  if (s.origin === 'changed') notes.push('서버 설정이 바뀌어 기존 공개를 중지했습니다. 항목을 다시 확인해 주세요.');
  const states = { unsupported:'미지원', limit:'탐색 한도 초과', unavailable:'응답 확인 실패', login:'MCP 연결 필요', denied:'위임 권한 확인 필요', busy:'연결 처리 중' };
  for (const kind of ['resource','prompt']) {
    if (states[s[kind]]) notes.push(labels[kind] + ' · ' + states[s[kind]]);
  }
  el('notice').hidden = !notes.length;
  el('notice').textContent = notes.join('  /  ');
  for (const btn of document.querySelectorAll('[data-filter]')) {
    const kind = btn.dataset.filter;
    const n = (s.items || []).filter(item => kind === 'all' || kind === item.kind).length;
    btn.textContent = labels[kind] + (s.items ? ' ' + n : '');
    btn.setAttribute('aria-pressed', String(filter === kind));
    btn.onclick = () => { filter = kind; draw(); };
  }
  el('search').disabled = !s.items?.length;
  drawRows();
  footer();
}
function select(server) {
  current = server;
  for (const s of servers) s.button.setAttribute('aria-current', String(server === s));
  el('serverPicker').value = server.id;
  filter = 'all';
  el('search').value = '';
  el('rows').scrollTop = 0;
  draw();
}
async function inspect(s) {
  if (s.busy || dirty(s) || s.saving) return;
  s.busy = true;
  s.success = s.error = s.failure = '';
  s.items = undefined;
  if (s === current) draw(); else summary(s);
  try {
    const data = await api('inspect', { id:s.id });
    Object.assign(s, data);
    if (s.resource === 'login' || s.prompt === 'login') connection.required();
    s.draft = new Set(s.items.filter(i => i.selected).map(i => i.key));
  } catch (error) {
    s.failure = error.message;
  } finally {
    s.busy = false;
    if (s === current) draw(); else summary(s);
  }
}
el('serverPicker').onchange = e => select(servers.find(s => s.id === e.target.value));
el('search').oninput = drawRows;
el('refresh').onclick = () => inspect(current);
el('reset').onclick = () => {
  current.draft = new Set(current.items.filter(i => i.selected).map(i => i.key));
  current.error = current.success = '';
  draw();
};
el('save').onclick = async () => {
  const s = current;
  if (s.saving || !dirty(s)) return;
  if (s.draft.size > 256) { s.error = errors.selection_limit; footer(); return; }
  s.saving = true;
  draw();
  try {
    const next = await api('publish', { id:s.id, version:s.version, keys:[...s.draft] });
    Object.assign(s, next);
    for (const item of s.items) item.selected = s.draft.has(item.key);
    s.items = s.items.filter(item => item.found || item.selected);
    s.error = '';
    s.success = '저장 완료 · 공개 ' + s.count + '개';
  } catch (error) { s.error = error.message; }
  finally {
    s.saving = false;
    if (s === current) draw(); else summary(s);
  }
};
window.addEventListener('beforeunload', e => {
  if (servers.some(dirty)) { e.preventDefault(); e.returnValue = true; }
});
window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
async function init() {
  const result = await api('servers');
  connection.init(result.mcp);
  if (!result.servers.length) {
    el('landing').textContent = '관리할 수 있는 서버가 없습니다. 대시보드에서 개인 MCP 서버를 등록하세요. 공용 서버는 관리자만 설정할 수 있습니다.';
    return;
  }
  const target = result.servers.findIndex(server => server.id === location.hash.slice(1));
  if (target > 0) result.servers.unshift(...result.servers.splice(target, 1));
  for (const server of result.servers) {
    const button = node('button'), note = node('small'), option = node('option');
    option.value = server.id;
    button.append(node('strong', server.prefix), note);
    button.onclick = () => select(server);
    Object.assign(server, { button, note, option });
    servers.push(server);
    summary(server);
    el('serverList').append(button);
    el('serverPicker').append(option);
  }
  el('count').textContent = String(servers.length);
  el('landing').hidden = true;
  el('layout').hidden = false;
  select(servers[0]);
  for (const s of servers) {
    if (!s.items && !s.busy) await inspect(s);
  }
}
init().catch(error => { el('landing').textContent = error.message; });
</script>
</body>
</html>`;
