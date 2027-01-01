export const ELICITATION_HTML = String.raw`<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>사용자 입력 설정 · Tools Gateway</title>
<style>
:root {color-scheme:dark;--bg:#0d1117;--panel:#151b24;--line:#303a48;--text:#e6edf5;--muted:#a0b2c7;--blue:#86c1ff;--mint:#66e2b9;--warn:#ffc779}
* {box-sizing:border-box}
body {margin:0;background:var(--bg);color:var(--text);font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;word-break:keep-all;overflow-wrap:anywhere}
main {width:min(960px,92%);margin:auto;padding:34px 0 56px}
a {color:var(--blue);text-decoration:none}
a:hover {text-decoration:underline}
nav,header,footer,.controls,.toggle {display:flex;align-items:center;gap:12px}
nav,header,footer {justify-content:space-between}
nav {font-size:14px;margin-bottom:30px}
nav a:first-child,p,.tag,.hint,footer {color:var(--muted)}
h1,h2,p {margin:0}
h1 {letter-spacing:-.7px;font-size:clamp(25px,4vw,32px)}
h2 {font-size:19px;font-family:ui-monospace,monospace;min-width:0}
p {margin-top:5px}
.tag {border:1px solid var(--line);border-radius:6px;padding:2px 9px;font-size:13px;white-space:nowrap}
article {background:var(--panel);border:1px solid var(--line);border-radius:15px;margin:18px 0 0}
header,footer {padding:16px 22px}
header {border-bottom:1px solid var(--line)}
footer {border-top:1px solid var(--line);font-size:14px}
.fields {padding:21px 22px;display:grid;grid-template-columns:2fr 3fr;gap:32px}
fieldset {min-width:0;border:0;margin:0;padding:0}
label {font-weight:600}
button,input,textarea {font:inherit}
input {cursor:pointer;width:40px;height:23px;flex-shrink:0;background:#465467;appearance:none;margin:0;border:1px solid #65758a;border-radius:20px}
input::after {content:"";display:block;width:15px;height:15px;background:#f1f6fb;border-radius:50%;margin:3px}
input:checked {background:var(--mint);border-color:var(--mint)}
input:checked::after {background:#102c26;transform:translateX(17px)}
textarea {display:block;resize:vertical;width:100%;margin-top:9px;min-height:78px;border:1px solid #43526a;background:#0e141e;border-radius:8px;color:var(--text);padding:8px 12px;font:14px/1.5 ui-monospace,monospace}
textarea::placeholder {color:#899bb3}
button {border:1px solid #425269;border-radius:8px;padding:8px 14px;background:#1d2633;cursor:pointer;font-weight:600;white-space:nowrap}
button:enabled:hover {border-color:var(--blue)}
button:disabled {opacity:.48;cursor:default}
button.save {background:#93caff;color:#0e2238;border-color:transparent}
:focus-visible {outline:3px solid var(--blue);outline-offset:4px}
.hint {display:block;font-size:13px;margin-top:7px}
.warning {color:var(--warn)}
.ok {color:var(--mint)}
#status {margin-top:24px}
#status:empty {display:none}
aside {color:var(--muted);font-size:13px;margin-top:24px}
@media(max-width:650px) {
  main {padding-top:20px}
  nav {margin-bottom:22px}
  .fields {grid-template-columns:1fr;gap:20px}
  header,.fields,footer {padding:16px}
  footer {align-items:flex-start;flex-direction:column}
  .controls {align-self:stretch}
  .controls button {flex:1}
}
</style>
</head>
<body>
<main>
<nav><a href="/">← 대시보드</a><a href="/catalog">MCP 공개 설정 →</a></nav>
<h1>사용자 입력 설정</h1>
<p>연결된 MCP 서버가 작업 중 사용자에게 물어볼 수 있는 입력 방식을 선택하세요.</p>
<p id="status" role="status">서버 설정을 불러오는 중…</p>
<section id="servers" aria-label="서버별 사용자 입력 설정"></section>
<aside>설정은 다음 호출부터 적용됩니다. 기존 도구 권한과 공개 범위는 그대로 유지됩니다. 클라이언트와 서버가 모두 지원할 때만 입력 요청이 표시됩니다. 비밀번호나 API 키는 폼에 입력하지 마세요.</aside>
</main>
<template id="editor">
<article>
  <header><h2></h2><span class="tag"></span></header>
  <div class="fields">
    <fieldset>
      <label class="toggle"><input role="switch" type="checkbox">확인 폼 허용</label>
      <span class="hint">저장 승인이나 작업에 필요한 추가 정보를 요청할 수 있습니다.</span>
    </fieldset>
    <fieldset>
      <label>외부 링크 허용 도메인<textarea rows="2" spellcheck="false" autocomplete="off" placeholder="login.example.com"></textarea></label>
      <span class="hint">HTTPS 호스트를 한 줄에 하나씩 최대 16개 입력하세요. 하위 도메인은 각각 등록하고 외부 링크를 차단하려면 비워 두세요.</span>
    </fieldset>
  </div>
  <footer>
    <span role="status" aria-live="polite"></span>
    <div class="controls"><button class="reset">변경 취소</button><button class="save">변경 저장</button></div>
  </footer>
</article>
</template>
<script>
const find = id => document.getElementById(id);
const errors = {
  invalid_domain:'도메인을 확인하세요. 경로, IP 주소, 와일드카드는 사용할 수 없습니다.',
  version_conflict:'다른 변경이 있습니다. 페이지를 새로 열어 확인하세요.',
  access_changed:'서버 관리 권한이 변경되었습니다.', inactive_account:'다시 로그인해 주세요.',
  unauthorized:'다시 로그인해 주세요.', managed_account:'조직 관리 계정으로는 설정을 변경할 수 없습니다.',
  unknown_server:'서버가 삭제되었거나 권한이 없습니다.'
};
async function api(body) {
  const response = await fetch('/api/v1/catalog', {method:'POST', credentials:'same-origin',
    headers:{'Content-Type':'application/json','X-Requested-With':'tools-gateway'}, body:JSON.stringify(body)});
  const data = await response.json();
  if (!response.ok) throw new Error(errors[data.error] || '설정을 처리하지 못했습니다. 잠시 후 다시 시도하세요.');
  return data;
}
const unsaved = new Set();
function editor(initial) {
  let saved = initial, busy = false;
  const box = find('editor').content.firstElementChild.cloneNode(true);
  const q = s => box.querySelector(s);
  const form = q('input'), domains = q('textarea'), save = q('.save'), reset = q('.reset'), status = q('[role=status]');
  q('h2').textContent = saved.prefix;
  q('.tag').textContent = saved.personal ? '개인' : saved.organization ? '조직 전용' : '공용';
  if (!saved.personal && saved.prefix === 'knowledge') {
    q('fieldset .hint').textContent = '폼을 차단하면 지식 저장과 학습 후보 승인·거절을 완료할 수 없습니다.';
  }
  form.setAttribute('aria-label', saved.prefix + ' 확인 폼 허용');
  domains.setAttribute('aria-label', saved.prefix + ' 외부 링크 허용 도메인');
  function read() { return domains.value.split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(Boolean); }
  function update(note, style) {
    const hosts = read();
    const dirty = saved.form !== form.checked || hosts.join('\n') !== saved.domains.join('\n');
    if (dirty) unsaved.add(box); else unsaved.delete(box);
    const invalid = hosts.length > 16 || hosts.some(h => h.length > 253);
    save.disabled = busy || !dirty || invalid || !!document.documentElement.dataset.readonly;
    reset.disabled = busy || !dirty;
    form.disabled = domains.disabled = busy || !!document.documentElement.dataset.readonly;
    status.textContent = invalid ? '도메인은 253자 이내로 최대 16개까지 입력하세요.' : note || (dirty ? '저장 전 변경 사항이 있습니다.' :
      saved.changed ? '연결 정보가 바뀌어 기존 설정이 중지됐습니다.' :
      '확인 폼 ' + (saved.form ? '허용' : '차단') + ' · 외부 링크 ' + (saved.domains.length ? saved.domains.length + '곳 허용' : '차단'));
    status.className = style || (invalid || dirty || saved.changed ? 'warning' : '');
  }
  function restore(note, style) {
    form.checked = saved.form;
    domains.value = saved.domains.join('\n');
    update(note, style);
  }
  form.onchange = domains.oninput = () => update();
  reset.onclick = () => restore();
  save.onclick = async () => {
    if (busy || save.disabled) return;
    busy = true;
    update('저장 중…');
    try {
      saved = await api({action:'saveInput', id:saved.id, version:saved.version, form:form.checked, domains:read()});
      busy = false;
      restore('저장했습니다.', 'ok');
    } catch (error) { busy = false; update(error.message, 'warning'); }
  };
  restore();
  find('servers').append(box);
}
window.addEventListener('beforeunload', e => { if (unsaved.size) { e.preventDefault(); e.returnValue = ''; } });
window.addEventListener('pageshow', e => { if (e.persisted) location.reload(); });
api({action:'inputSettings'}).then(data => {
  find('status').textContent = data.servers.length ? '' : '관리할 수 있는 서버가 없습니다. 공용 서버와 조직 전용 서버의 설정은 관리자만 변경할 수 있습니다.';
  for (const server of data.servers) editor(server);
}).catch(error => { find('status').textContent = error.message; });
</script>
</body>
</html>`;
