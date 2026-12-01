let token = sessionStorage.getItem('finsoft_session') || '';

/** 本机控制台的授权和请求入口。 */
export async function api(path, body, { signal } = {}) {
  const init = {
    method: body === undefined ? 'GET' : 'POST',
    signal,
    headers: { Authorization: `Bearer ${token}` }
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(path, init);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401) {
      token = '';
      sessionStorage.removeItem('finsoft_session');
    }
    const error = new Error(data.error || `请求失败 (${response.status})`);
    error.code = data.code;
    error.status = response.status;
    throw error;
  }
  return data;
}

export async function bootstrapSession() {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  const launch = hash.get('session');
  if (launch) {
    history.replaceState(null, '', '/');
    const response = await fetch('/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: launch })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || '一次性授权链接已失效，请从托盘重新打开控制台');
    token = data.session;
    sessionStorage.setItem('finsoft_session', token);
  }
  if (!token) {
    throw new Error('缺少本机访问凭据，请从 Windows 托盘点击「打开控制台」或使用终端一次性链接。');
  }
}
