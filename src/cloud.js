'use strict';
/**
 * 云服务 REST 客户端（平台无关，仅用 Node 20 内置 fetch）
 *
 * 鉴权方式经 2026-12-03 实测确认：
 *   站外环境只需带 header `x-wb-webapp-access-key: <publishableKey>`，
 *   并带 `Origin: <endpoint>`，即可对公开表做 SELECT / INSERT / UPDATE / DELETE，
 *   也可调用免密钥 LLM 流式端点。publishableKey 不是密钥泄露风险——它本身
 *   不携带权限，服务端按应用维度校验。
 */

let _config = null;

export function initCloud(config) {
  const endpoint = (config.endpoint || '').replace(/\/$/, '');
  const accessKey = config.accessKey || '';
  if (!endpoint || !accessKey) {
    throw new Error('initCloud 需要 endpoint 与 accessKey');
  }
  _config = {
    endpoint,
    accessKey,
    dbRest: `${endpoint}/.cloud/database/rest`,
    llm: `${endpoint}/.cloud/llm/chat/completions`,
  };
  return _config;
}

function cfg() {
  if (!_config) throw new Error('请先调用 initCloud()');
  return _config;
}

function headers(extra = {}) {
  const c = cfg();
  return {
    Origin: c.endpoint,
    'x-wb-webapp-access-key': c.accessKey,
    'Content-Type': 'application/json',
    ...extra,
  };
}

async function check(res, action) {
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    throw new Error(`${action} 失败 HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
  }
  return body;
}

/** SELECT。params 为 PostgREST 查询串，如 'select=*&match_date=eq.2026-12-03&order=match_no' */
export async function dbSelect(table, query = 'select=*', { timeoutMs = 30000 } = {}) {
  const c = cfg();
  const url = `${c.dbRest}/${table}?${query}`;
  const res = await fetch(url, { headers: headers(), signal: AbortSignal.timeout(timeoutMs) });
  return check(res, `SELECT ${table}`);
}

/** INSERT 一行或多行，返回写入后的行（Prefer: return=representation） */
export async function dbInsert(table, rows, { timeoutMs = 30000 } = {}) {
  const c = cfg();
  const payload = Array.isArray(rows) ? rows : [rows];
  const res = await fetch(`${c.dbRest}/${table}`, {
    method: 'POST',
    headers: headers({ Prefer: 'return=representation' }),
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return check(res, `INSERT ${table}`);
}

/** UPDATE，matchQuery 为过滤串，如 'match_date=eq.2026-12-03&match_no=eq.周四001' */
export async function dbUpdate(table, patch, matchQuery, { timeoutMs = 30000 } = {}) {
  const c = cfg();
  if (!matchQuery || !/=[^=]/.test(matchQuery) || matchQuery.includes('select=')) {
    throw new Error(`dbUpdate 拒绝无 WHERE 的更新: ${table}?${matchQuery}`);
  }
  const res = await fetch(`${c.dbRest}/${table}?${matchQuery}`, {
    method: 'PATCH',
    headers: headers({ Prefer: 'return=representation' }),
    body: JSON.stringify(patch),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return check(res, `UPDATE ${table}`);
}

/** DELETE，matchQuery 必须带过滤条件 */
export async function dbDelete(table, matchQuery, { timeoutMs = 30000 } = {}) {
  const c = cfg();
  if (!matchQuery || !/=[^=]/.test(matchQuery) || matchQuery.includes('select=')) {
    throw new Error(`dbDelete 拒绝无 WHERE 的删除: ${table}?${matchQuery}`);
  }
  const res = await fetch(`${c.dbRest}/${table}?${matchQuery}`, {
    method: 'DELETE',
    headers: headers({ Prefer: 'return=representation' }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return check(res, `DELETE ${table}`);
}

/**
 * 免密钥 LLM 流式调用，收集完整文本返回。
 * @param {string} systemPrompt 系统提示（必须，作为 messages[0]）
 * @param {string} userPrompt 用户提示
 * @param {object} opts { model, temperature, maxTextChars, timeoutMs }
 */
export async function llmComplete(systemPrompt, userPrompt, opts = {}) {
  const c = cfg();
  const model = opts.model || 'auto';
  const temperature = opts.temperature ?? 0.7;
  const timeoutMs = opts.timeoutMs || 180000;
  const body = {
    model,
    messages: [
      { role: 'system', content: systemPrompt || '你是助手。请简洁准确。' },
      { role: 'user', content: userPrompt },
    ],
    stream: true,
    temperature,
  };
  const res = await fetch(c.llm, {
    method: 'POST',
    headers: headers(),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`LLM HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let lastErr = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') continue;
      if (!data) continue;
      try {
        const ev = JSON.parse(data);
        if (ev.error) lastErr = ev.error;
        const delta = ev.choices?.[0]?.delta;
        if (delta?.content) content += delta.content;
      } catch { /* 忽略半帧 */ }
    }
  }
  if (lastErr) throw new Error(`LLM 流错误: ${JSON.stringify(lastErr).slice(0, 200)}`);
  if (!content.trim()) throw new Error('LLM 返回空内容');
  const cap = opts.maxTextChars || 20000;
  return content.length > cap ? content.slice(0, cap) : content;
}

/** 当前北京时间 ISO 字符串（YYYY-MM-DDTHH:MM:SS+08:00） */
export function nowBJ() {
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  return fmt.format(new Date()).replace(' ', 'T') + '+08:00';
}

/** 今天北京时间 YYYY-MM-DD */
export function todayBJ() {
  return nowBJ().slice(0, 10);
}

/** 日期偏移（相对今天，天），返回 YYYY-MM-DD */
export function dayOffsetBJ(offsetDays) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  });
  return fmt.format(d);
}
