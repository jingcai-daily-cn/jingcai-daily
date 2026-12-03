'use strict';
/**
 * 数据源抓取（平台无关，仅用 fetch）
 * - 体彩网官方竞彩计算器接口：赛程 + 各玩法 SP + 单关
 * - 500 彩票网 wanchang 赛果页：全场/半场比分（GBK → UTF-8）
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const UA_MOBILE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const POOLS = 'had,hhad,crs,ttg,hafu';

// 体彩网接口走腾讯云 WAF，GitHub Actions 的 Azure 出口 IP 可能被拦截（HTTP 567）。
// 这里准备多套「接口路径 × 请求头」组合，逐个尝试，任一成功即返回，提升无人值守稳定性。
const SPORTTERY_VARIANTS = [
  {
    name: 'jc/移动端全套',
    url: `https://webapi.sporttery.cn/gateway/jc/football/getMatchCalculatorV1.qry?channel=c&poolCode=${POOLS}`,
    headers: {
      'User-Agent': UA_MOBILE,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      Referer: 'https://m.sporttery.cn/mjc/jsq/zqspf/',
      Origin: 'https://m.sporttery.cn',
      'X-Requested-With': 'XMLHttpRequest',
    },
  },
  {
    name: 'uniform/移动端全套',
    url: `https://webapi.sporttery.cn/gateway/uniform/football/getMatchCalculatorV1.qry?channel=c&poolCode=${POOLS}`,
    headers: {
      'User-Agent': UA_MOBILE,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      Referer: 'https://m.sporttery.cn/mjc/jsq/zqspf/',
      Origin: 'https://m.sporttery.cn',
      'X-Requested-With': 'XMLHttpRequest',
    },
  },
  {
    name: 'jc/sporttery来源',
    url: `https://webapi.sporttery.cn/gateway/jc/football/getMatchCalculatorV1.qry?channel=c&poolCode=${POOLS}`,
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      Referer: 'https://www.sporttery.cn/',
      Origin: 'https://www.sporttery.cn',
      'X-Requested-With': 'XMLHttpRequest',
    },
  },
  {
    name: 'jc/lottery.gov来源',
    url: `https://webapi.sporttery.cn/gateway/jc/football/getMatchCalculatorV1.qry?channel=c&poolCode=${POOLS}`,
    headers: {
      'User-Agent': UA,
      Referer: 'https://www.lottery.gov.cn/',
      Accept: 'application/json, text/javascript, */*; q=0.01',
      Origin: 'https://www.lottery.gov.cn',
    },
  },
];

/**
 * 抓取体彩网官方竞彩数据，返回 { [businessDate]: [matchObj, ...] }
 * matchObj: { match_no, league, home_team, away_team, kickoff, odds, singles,
 *             had, hhad, crs, ttg, hafu, raw }
 */
export async function fetchSporttery({ timeoutMs = 30000 } = {}) {
  let json = null, lastErr = '';
  for (const v of SPORTTERY_VARIANTS) {
    try {
      const res = await fetch(v.url, {
        headers: v.headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) { lastErr = `${v.name} HTTP ${res.status}`; continue; }
      const text = await res.text();
      let parsed;
      try { parsed = JSON.parse(text); } catch { lastErr = `${v.name} 非JSON响应`; continue; }
      if (!parsed.success || !parsed.value?.matchInfoList) {
        lastErr = `${v.name} 返回异常结构`;
        continue;
      }
      json = parsed;
      break;
    } catch (e) {
      lastErr = `${v.name} ${e.message}`;
    }
  }
  // 体彩网被 WAF 全量拦截时，降级到 500 竞彩页（SP 静态拿不到，写「未获取到」，不编造）
  if (!json) {
    console.log(`[sources] 体彩网全部组合失败(${lastErr})，降级到 500 赛程备源`);
    return await fetch500Schedule({ timeoutMs });
  }

  const byDate = {};
  for (const group of json.value.matchInfoList) {
    const date = group.businessDate;
    const list = [];
    for (const m of (group.subMatchList || [])) {
      const had = m.had || {};
      const hhad = m.hhad || {};
      // 单关：以 poolList 各 pool 的 bettingSingle 为准（顶层不可靠）
      const singles = {};
      for (const p of (m.poolList || [])) {
        if (p.bettingSingle === 1 || p.single === 1) {
          singles[(p.poolCode || '').toLowerCase()] = true;
        }
      }
      const oddsText = [
        had.h && had.d && had.a ? `胜${had.h}/平${had.d}/负${had.a}` : '',
        hhad.goalLine && hhad.h && hhad.d && hhad.a
          ? `让球(${hhad.goalLine}) ${hhad.h}/${hhad.d}/${hhad.a}` : '',
      ].filter(Boolean).join('，') || '未获取到';

      list.push({
        match_no: m.matchNumStr || '未获取到',
        league: m.leagueAbbName || m.leagueAllName || '未获取到',
        home_team: m.homeTeamAllName || m.homeTeamAbbName || '未获取到',
        away_team: m.awayTeamAllName || m.awayTeamAbbName || '未获取到',
        kickoff: `${(m.matchDate || '').slice(5)} ${(m.matchTime || '').slice(0, 5)}`.trim() || '未获取到',
        odds: oddsText,
        singles: Object.keys(singles),
        had, hhad,
        crs: m.crs || {},
        ttg: m.ttg || {},
        hafu: m.hafu || {},
      });
    }
    byDate[date] = list;
  }
  return byDate;
}

/**
 * 从 500 竞彩足球页抓取赛程，返回与 fetchSporttery 相同结构 { [businessDate]: [matchObj,...] }。
 * 作为体彩网被 WAF 拦截（GitHub Actions Azure IP）时的备源。
 * 页面为 GBK；SP 赔率为前端 WebSocket 动态加载，静态 HTML 拿不到——此类字段写「未获取到」，不编造。
 */
export async function fetch500Schedule({ timeoutMs = 30000 } = {}) {
  const url = 'https://live.500.com/jczq.php';
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      Referer: 'https://www.500.com/',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`500 赛程页 HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  let html;
  try { html = new TextDecoder('gbk').decode(buf); }
  catch { html = new TextDecoder('utf-8').decode(buf); }

  // 比赛行：<tr ... gy="联赛,主队,客队" ... fid="..." ...>
  const rowRe = /<tr\b([^>]*\bgy="[^"]*"[^>]*)>([\s\S]*?)<\/tr>/gi;
  // 500 按开赛时间显示，凌晨场次会落到次日；但竞彩业务日以场次编号所属日为准。
  // 用北京时间「今天」作为统一业务日（fetch500Schedule 在当日运行），与体彩网口径一致。
  const bjDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const bjYear = Number(bjDate.slice(0, 4));
  const byDate = {};

  let m;
  while ((m = rowRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    const body = m[2] || '';
    const gy = (attrs.match(/\bgy="([^"]*)"/) || [])[1] || '';
    const parts = gy.split(',');
    if (parts.length < 3) continue;
    const [league, homeRaw, awayRaw] = parts.map(s => s.trim());

    // 场次编号：首列「周四001」文本
    const no = (body.match(/(周[一二三四五六日]\d{3})/) || [])[1] || '未获取到';
    // 开赛时间：形如 12-03 18:00
    const ko = (body.match(/(\d{2}-\d{2}\s+\d{2}:\d{2})/) || [])[1] || '未获取到';
    // 让球数：sp_rq 里的 (-1)
    const rq = (body.match(/sp_rq[^>]*>\s*\(([^)]+)\)/) || [])[1] || '';
    // 统一归入北京时间当天业务日（场次编号「周四」即当天），避免凌晨场次被分到次日
    const businessDate = bjDate;
    if (!byDate[businessDate]) byDate[businessDate] = [];
    byDate[businessDate].push({
      match_no: no, league,
      home_team: homeRaw, away_team: awayRaw,
      kickoff: ko,
      odds: rq ? `让球(${rq}) SP未获取到` : 'SP未获取到',
      singles: [],
      had: {}, hhad: { goalLine: rq }, crs: {}, ttg: {}, hafu: {},
    });
  }
  return byDate;
}

/** 隐含概率：从 SP 三元组推导 { h, d, a } 归一化概率 */
export function impliedProb({ h, d, a }) {
  const hv = parseFloat(h), dv = parseFloat(d), av = parseFloat(a);
  if (![hv, dv, av].every(v => Number.isFinite(v) && v > 0)) return null;
  const inv = [1 / hv, 1 / dv, 1 / av];
  const sum = inv.reduce((x, y) => x + y, 0);
  return { h: inv[0] / sum, d: inv[1] / sum, a: inv[2] / sum };
}

/**
 * 抓取 500 彩票网 wanchang 赛果页，返回指定日期的比分文本行数组。
 * 页面为 GBK 编码，需 TextDecoder('gbk')。
 */
export async function fetch500Results(date, { timeoutMs = 30000 } = {}) {
  const url = `https://live.500.com/wanchang.php?date=${date}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Referer: 'https://live.500.com/' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`500 赛果页 HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  let html;
  try { html = new TextDecoder('gbk').decode(buf); }
  catch { html = new TextDecoder('utf-8').decode(buf); }
  // 抽取包含比分的表格行（简化：返回纯文本行，交给 LLM 解析）
  const lines = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .split(/\r?\n/)
    .map(s => s.replace(/\s+/g, ' ').trim())
    .filter(s => s && /\d\s*[-:]\s*\d/.test(s));
  return lines.slice(0, 400);
}
