// One authorization control for the two existing server-rendered management pages.
export const CONNECTION_STYLE = `
#mcp-link:not([hidden]) {display:flex;align-items:center;justify-content:space-between;gap:12px 20px;flex-wrap:wrap;margin-top:18px;padding:15px 18px;border-radius:12px;border:1px solid var(--line);background:var(--panel)}
#mcp-link>div {flex:1 1 260px;min-width:0}
#mcp-link strong {font-size:15px;font-weight:600}
#mcp-link p {margin:3px 0 0;font-size:14px}
#mcp-link button {min-height:44px;font-weight:600}
#mcp-link[data-mode=connect] button {color:var(--bg);background:var(--blue,var(--accent));border-color:transparent}
#mcp-link[data-mode=connect] button:enabled:hover {filter:brightness(1.12)}
#mcp-link[data-mode=connected] strong {color:var(--mint,var(--on))}
#mcp-link[data-mode=error] strong {color:var(--warn)}
@media (max-width:480px) {#mcp-link button {width:100%}}
@media (forced-colors:active) {#mcp-link button {border:1px solid ButtonText}}
`;

export const CONNECTION_HTML = `<div id="mcp-link" hidden>
  <div role="status" aria-live="polite"><strong id="mcp-title"></strong><p id="mcp-detail"></p></div>
  <button type="button" id="mcp-action" aria-describedby="mcp-detail"></button>
</div>`;

export const CONNECTION_SCRIPT = String.raw`
function mcpConnection(destination, canLeave = () => true) {
  const panel = document.getElementById('mcp-link'), title = document.getElementById('mcp-title');
  const detail = document.getElementById('mcp-detail'), button = document.getElementById('mcp-action');
  const messages = { cancelled:'MCP 연결을 취소했습니다.', expired:'연결 요청이 만료됐습니다.',
    failed:'MCP 연결에 실패했습니다. 웹에 로그인한 계정과 같은 계정을 선택해 주세요.' };
  const feedback = new URLSearchParams(location.search).get('mcp');
  if (feedback) history.replaceState(null, '', destination + location.hash);
  let mode = 'disconnected';
  function show(required) {
    const connected = mode === 'connected', disabled = mode === 'disabled';
    const reason = Object.hasOwn(messages, feedback) ? messages[feedback] : '';
    panel.hidden = !connected && !required && !reason;
    panel.dataset.mode = connected ? 'connected' : disabled ? 'error' : 'connect';
    title.textContent = connected ? 'MCP 연결됨' : disabled ? 'MCP 연결 설정 필요' : 'MCP 연결 필요';
    detail.textContent = connected ? '연결을 해제해도 이 브라우저의 웹 로그인은 유지됩니다.'
      : disabled ? '관리자에게 Gateway의 MCP 인증 설정을 요청하세요.'
      : (reason ? reason + ' ' : '') + '공용 서버의 지원 기능을 확인하고 내 작업을 관리하려면 현재 계정으로 MCP 접근에 동의하세요.';
    button.hidden = disabled;
    button.textContent = connected ? '연결 해제' : 'MCP 연결';
  }
  button.onclick = async () => {
    if (!canLeave()) {
      detail.textContent = '변경한 공개 설정을 먼저 저장하거나 되돌려 주세요.';
      return;
    }
    const connected = mode === 'connected';
    button.disabled = true;
    button.textContent = connected ? '해제 중…' : '연결 중…';
    try {
      if (connected) {
        await api('disconnectMcp', {});
        location.reload();
      } else {
        const { authorizationUrl } = await api('connectMcp', {destination});
        location.assign(authorizationUrl);
      }
    } catch {
      show(true);
      button.disabled = false;
      detail.textContent = '요청을 처리하지 못했습니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.';
    }
  };
  return {
    init(value) { mode = value || 'disabled'; show(false); },
    required() { if (mode !== 'disabled') mode = 'disconnected'; show(true); }
  };
}
`;
