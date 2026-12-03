'use strict';
/**
 * Tavily 真实新闻检索（平台无关，仅用 Node 20 内置 fetch）
 *
 * 两种鉴权自动选择：
 *   1) 配置 TAVILY_API_KEY → Authorization: Bearer tvly-...（免费 1000 credits/月）
 *   2) 未配置            → X-Tavily-Access-Mode: keyless（官方免费无 key 模式，有频控）
 *
 * 设计原则：
 *   - 返回的是 Tavily 真实检索片段（标题/正文摘要/URL/发布日期），供 LLM 归纳
 *   - 失败、限流、超额一律降级为 degraded，绝不编造新闻
 *   - 单次运行有搜索次数上限，避免 keyless 频控拖垮整轮任务
 */

const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';

let _state = {
  apiKey: '', mode: 'keyless', maxResults: 5, maxPerRun: 8,
  contentChars: 600, used: 0,
};

function clampInt(v, min, max, d) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
}

/** 初始化。配置来自 runner 的 config（环境变量注入）。 */
export function initNews({ apiKey, tavilyMaxResults, tavilyMaxPerRun, tavilyContentChars } = {}) {
  const key = String(apiKey || '').trim();
  _state = {
    apiKey: key,
    mode: key ? 'keyed' : 'keyless',
    maxResults: clampInt(tavilyMaxResults, 1, 10, 5),
    maxPerRun: clampInt(tavilyMaxPerRun, 0, 30, 8),
    contentChars: clampInt(tavilyContentChars, 200, 1500, 600),
    used: 0,
  };
  return newsStatus();
}

export function newsStatus() {
  return {
    enabled: true,
    mode: _state.mode,
    hasKey: !!_state.apiKey,
    used: _state.used,
    maxPerRun: _state.maxPerRun,
  };
}

function degraded(reason, detail = '') {
  return { ok: false, degraded: true, reason, detail: String(detail).slice(0, 240), items: [], text: '', answer: '' };
}

/** 把检索结果格式化为可直接注入 LLM prompt 的原文片段。 */
export function formatItems(items) {
  if (!Array.isArray(items) || !items.length) return '';
  return items.map((x, i) => {
    const date = x.published_date ? `（${x.published_date}）` : '';
    const src = x.url ? ` （来源：${x.url}）` : '';
    return `[${i + 1}] ${x.title || '(无标题)'}${date}：${x.content}${src}`;
  }).join('\n');
}

/**
 * 执行一次 Tavily Search。
 * @param {string} query 检索词
 * @param {object} opts { topic, searchDepth, timeRange, maxResults, startDate, timeoutMs }
 * @returns {{ok:boolean, degraded:boolean, reason?:string, items:Array, text:string, answer:string}}
 */
export async function tavilySearch(query, opts = {}) {
  if (_state.maxPerRun <= 0) return degraded('DISABLED_BY_QUOTA');
  if (_state.used >= _state.maxPerRun) return degraded('QUOTA_SKIP');

  const body = {
    query: String(query || '').slice(0, 300),
    topic: opts.topic || 'news',
    search_depth: opts.searchDepth || 'basic',
    max_results: Math.min(parseInt(opts.maxResults, 10) || _state.maxResults, 10),
    include_answer: false,
    time_range: opts.timeRange || 'week',
  };
  if (opts.startDate) body.start_date = String(opts.startDate).slice(0, 10);

  const headers = {
    'Content-Type': 'application/json',
    ...(_state.apiKey
      ? { Authorization: `Bearer ${_state.apiKey}` }
      : { 'X-Tavily-Access-Mode': 'keyless' }),
  };

  let res, text;
  try {
    res = await fetch(TAVILY_SEARCH_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs || 25000),
    });
    text = await res.text();
  } catch (e) {
    return degraded('NETWORK', e?.message || String(e));
  }

  if (!res.ok) return degraded(`HTTP_${res.status}`, text);

  let json;
  try { json = JSON.parse(text); }
  catch { return degraded('BAD_JSON', text); }

  _state.used++;

  const items = (Array.isArray(json.results) ? json.results : []).map(r => ({
    title: String(r.title || '').replace(/\s+/g, ' ').trim().slice(0, 180),
    url: String(r.url || '').slice(0, 300),
    content: String(r.content || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, _state.contentChars),
    published_date: r.published_date ? String(r.published_date).slice(0, 40) : '',
    score: Number(r.score) || 0,
  })).filter(x => x.title || x.content);

  return {
    ok: true,
    degraded: false,
    items,
    text: formatItems(items),
    answer: String(json.answer || ''),
  };
}

/**
 * 给真实新闻文本加时间戳标记，写入 home_news 后供后续轮次复用。
 * keyless 限流严格（IP 级 10 分钟），缓存可避免同日多轮重复检索。
 */
export function stampText(text) {
  if (!text || text === '未获取到') return text;
  return `【Tavily真实检索@${new Date().toISOString()}】${text}`;
}

/** 若缓存文本在 ttlHours 内，返回去标记原文；否则返回空串。 */
export function extractCached(text, ttlHours = 4) {
  const s = String(text || '');
  const m = s.match(/【Tavily真实检索@([^】]+)】/);
  if (!m) return '';
  const age = Date.now() - Date.parse(m[1]);
  if (!Number.isFinite(age) || age < 0 || age > ttlHours * 3600 * 1000) return '';
  return s.replace(m[0], '');
}

/**
 * 依据比赛构造检索词。中文查询，聚焦赛前动态。
 * @param {object} match { home_team, away_team, league }
 * @param {'main'|'supplement'} phase
 */
export function buildMatchQuery(match, phase = 'main') {
  const teams = [match.home_team, match.away_team, match.league]
    .filter(x => x && x !== '未获取到').join(' ');
  const suffix = phase === 'supplement'
    ? '最新消息 伤停 首发 换帅 转会 战意 舆情 赛前'
    : '赛前分析 伤停 首发 战意 近期动态';
  return `${teams} ${suffix}`.trim();
}
