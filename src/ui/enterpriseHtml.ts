export const ENTERPRISE_HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>회사 도구 · Tools Gateway</title>
<style>
  *{box-sizing:border-box} body{margin:0;background:#0d1117;color:#e6edf3;font:15px/1.6 system-ui,sans-serif}
  main{max-width:1040px;margin:auto;padding:32px 18px} a{color:#82bdff;text-decoration:none}
  header,form,.row{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px}
  h1{font-size:26px;margin:20px 0 4px} h2{font-size:18px;margin:0 0 8px}
  section,form{background:#161b22;border:1px solid #30363d;border-radius:12px;padding:20px;margin-top:18px}
  p,small{color:#aab6c5;margin:4px 0} form{justify-content:flex-start;align-items:flex-end}
  label{flex:1 1 220px;font-size:13px;color:#bdcad9} input,button{font:inherit;color:inherit;border-radius:7px;padding:9px 12px}
  input{width:100%;margin-top:5px;background:#0d1117;border:1px solid #455262} button{cursor:pointer;background:#84c5ff;color:#0d1926;border:0;font-weight:650}
  button.secondary{background:#253345;color:#cfe7ff} button:disabled{opacity:.6} [hidden]{display:none!important}
  .row{border-top:1px solid #30363d;padding:12px 0;overflow-wrap:anywhere}.row:last-child{padding-bottom:0}
  strong{font-size:14px} small{display:block}.warn{color:#ffca81} #message{margin-top:16px}
  @media(max-width:540px){main{padding:18px 12px}form,section{padding:15px}label{flex-basis:100%}}
</style>
</head>
<body><main>
<header><strong>Tools Gateway</strong><a href="/">내 도구로 돌아가기</a></header>
<h1>회사 도구와 호출 이력</h1>
<p>도구를 호출할 때마다 권한을 확인합니다. 기기 증명이 필요한 도구는 현재 사용할 수 없습니다.</p>
<form id="filters">
  <label id="admin" hidden>관리할 조직 ID<input id="org" maxlength="128" autocomplete="off" placeholder="비워 두면 내 이력만 조회"></label>
  <label>사건 ID<input id="event" maxlength="36" autocomplete="off" placeholder="비워 두면 최근 50건 조회"></label>
  <button id="search" type="submit">조회</button><button type="button" class="secondary" id="reset">내 이력</button>
</form>
<p id="message" role="status"></p><div id="result"></div>
</main>
<script>
const byId = id => document.getElementById(id);
const org = byId('org'), eventId = byId('event'), output = byId('result'), message = byId('message');
const reasons = {device_proof_unavailable:'기기 증명 미지원', permission_denied:'권한 없음', authorization_changed:'호출 직전 인가 실패',
  upstream_unavailable:'위임 또는 연결 실패', check_on_call:'호출 시 확인', SUCCESS:'도구 응답 성공', FORBIDDEN:'차단', SECURITY_VIOLATION:'보안 검사 차단', ERROR:'오류'};
const time = value => new Date(value).toLocaleString('ko-KR');
function node(tag, text) {
  const item = document.createElement(tag);
  item.textContent = text;
  return item;
}
function section(title, note) {
  const item = document.createElement('section');
  item.append(node('h2', title), node('p', note));
  output.append(item);
  return item;
}
function row(parent, title, detail, state, warn) {
  const line = document.createElement('div'), label = document.createElement('div'), badge = node('strong', state);
  line.className = 'row';
  if (warn) badge.className = 'warn';
  label.append(node('strong', title), node('small', detail));
  line.append(label, badge);
  parent.append(line);
}
function render(data) {
  if (data.view !== 'organization') byId('admin').hidden = !data.administration;
  if (data.view === 'personal') {
    message.textContent = '현재 계정에 배정된 회사 도구가 없습니다.';
    return;
  }
  const admin = data.view === 'organization';
  message.textContent = (admin ? '조직 관리 · ' : '내 이력 · ') + data.organization + ' · Gateway 정책 v' + data.revision
    + (admin ? ' · 배정 계정 ' + data.assigned_users + '개' : '') + ' · ' + time(Date.now()) + ' 조회';
  const tools = section('조직 도구', admin ? '이 목록은 조직 정책입니다. 실제 권한은 사용자마다 다릅니다.' : '개인 MCP와 자동 라우팅은 이 계정의 회사 도구에 포함되지 않습니다.');
  for (const tool of data.tools) {
    const device = tool.requires === 'registered-device';
    row(tools, tool.name, device ? '등록 기기 필요' : '사용자 인가 필요',
      reasons[tool.state] || (device ? '기기 증명 미지원' : '사용자별 확인'), device || tool.state === 'permission_denied');
  }
  const history = section('호출 이력', 'Gateway가 확인한 호출 결과입니다. 외부 전송 성공이나 기기 신원을 증명하지 않습니다.');
  if (!data.events.length) history.append(node('p', '조건에 맞는 기록이 없습니다. 최근 호출은 저장 후 표시됩니다.'));
  for (const entry of data.events) {
    row(history, entry.tool_name + ' · ' + time(entry.created_at),
      (admin ? entry.user_id + ' · ' : '') + '정책 v' + entry.revision + ' · 사건 ' + entry.event_id,
      reasons[entry.reason] || reasons[entry.status] || '미확인', entry.status !== 'SUCCESS');
  }
  if (admin) {
    const reports = section('기기별 마지막 보고', '보고가 도착한 기기만 표시합니다. IAM 등록 상태와 원격 호출 기기는 별도로 확인해야 합니다.');
    if (data.reports.truncated) reports.append(node('p','최대 100대까지만 표시됩니다.'));
    if (!data.reports.devices.length) reports.append(node('p','수신한 기기 보고가 없습니다.'));
    for (const d of data.reports.devices) {
      const delayed = d.freshness !== 'fresh';
      const state = delayed ? '보고 지연' : d.connection !== 'connected' ? '연결 미확인'
        : d.policy?.state === 'expired' ? '정책 만료' : d.execution === 'blocked' ? '실행 차단'
        : d.policy?.state === 'valid' && d.execution === 'preflight_passed' ? '사전 검사 통과' : '미확인';
      row(reports, d.device + ' · ' + d.subject, '로컬 정책 ' + (d.policy?.revision ? 'v' + d.policy.revision : '미확인')
        + ' · 관측 ' + time(d.observed_at) + ' · 수신 ' + time(d.received_at), state, state !== '사전 검사 통과');
    }
  }
}
let generation = 0;
function clearResults() {
  generation++;
  output.replaceChildren(); message.textContent = ''; byId('search').disabled = false;
}
async function load() {
  clearResults();
  const current = generation;
  message.textContent = '권한과 이력을 확인하고 있습니다.';
  byId('search').disabled = true;
  try {
    const response = await fetch('/api/v1/enterprise/overview', {
      method:'POST', cache:'no-store', signal:AbortSignal.timeout(12000),
      headers:{'Content-Type':'application/json','X-Requested-With':'tools-gateway'},
      body:JSON.stringify({organization:org.value.trim() || undefined, event:eventId.value.trim() || undefined})
    });
    const data = await response.json();
    if (generation !== current) return;
    if (!response.ok) {
      message.textContent = ({400:'조직 ID와 사건 ID 형식을 확인하세요.',401:'다시 로그인하세요.',403:'이 조직을 조회할 권한이 없습니다.'})[response.status] || '조회할 수 없습니다. 잠시 후 다시 시도하세요.';
      return;
    }
    render(data);
  } catch {
    if (generation === current) { output.replaceChildren(); message.textContent = '조회에 실패했습니다. 다시 시도하세요.'; }
  } finally { if (generation === current) byId('search').disabled = false; }
}
org.oninput = () => { eventId.value = ''; clearResults(); };
eventId.oninput = clearResults;
byId('filters').onsubmit = e => { e.preventDefault(); load(); };
byId('reset').onclick = () => { org.value = ''; eventId.value = ''; load(); };
window.addEventListener('pagehide', clearResults);
load();
</script></body></html>`;
