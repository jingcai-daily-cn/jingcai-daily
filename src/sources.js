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
 * 从 500 竞彩投注页抓取赛程 + 真实 SP，返回与 fetchSporttery 相同结构 { [businessDate]: [matchObj,...] }。
 * 作为体彩网被 WAF 拦截（GitHub Actions Azure IP）时的备源。
 * 数据源：https://trade.500.com/jczq/ ，GBK 编码。每场 <tr class="bet-tb-tr"> 带 data-* 属性：
 *   data-processdate 业务日、data-matchnum 场次、data-simpleleague 联赛、
 *   data-homesxname/data-awaysxname 队名、data-matchtime 开赛、data-rangqiu 让球数；
 *   SP 在 <p class="betbtn" data-type="nspf|spf" data-value="3|1|0" data-sp="x.xx">。
 *   nspf=不让球胜平负（data-value 3/1/0 → 胜/平/负），spf=让球胜平负。
 * 其余玩法（比分/进球/半全场）静态页未取到，写空对象由上层标「未获取到」，不编造。
 */
export async function fetch500Schedule({ date = '', timeoutMs = 30000 } = {}) {
  // date 为 YYYY-MM-DD 时查历史投注页；留空查当天。
  // 实测该接口可回溯约两周（当前 2026-12-03 时可查到 11-20），更早会回落到当天数据。
  const url = date ? `https://trade.500.com/jczq/?date=${date}` : 'https://trade.500.com/jczq/';
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      Referer: 'https://www.500.com/',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`500 投注页 HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  let html;
  try { html = new TextDecoder('gbk').decode(buf); }
  catch { html = new TextDecoder('utf-8').decode(buf); }

  // class 可能带修饰（如 "bet-tb-tr bet-tb-end"），用包含匹配而非精确等于
  const rowRe = /<tr\b([^>]*\bclass="[^"]*bet-tb-tr[^"]*"[^>]*)>([\s\S]*?)<\/tr>/gi;
  const byDate = {};
  let m;
  while ((m = rowRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    const body = m[2] || '';
    const attr = (name) => (attrs.match(new RegExp(`\\bdata-${name}="([^"]*)"`)) || [])[1] || '';

    const businessDate = attr('processdate');
    const no = attr('matchnum');
    const league = attr('simpleleague');
    const home = attr('homesxname');
    const away = attr('awaysxname');
    if (!businessDate || !no || !home || !away) continue;

    // SP：按 data-type 分组，data-value 3/1/0 → h/d/a
    const spBtns = [...body.matchAll(/data-type="(nspf|spf)"\s+data-value="([301])"\s+data-sp="([\d.]+)"/g)];
    const grab = (type) => {
      const o = {};
      for (const b of spBtns) {
        if (b[1] !== type) continue;
        o[{ '3': 'h', '1': 'd', '0': 'a' }[b[2]]] = b[3];
      }
      return o;
    };
    const had = grab('nspf');   // 不让球胜平负
    const hhadSp = grab('spf'); // 让球胜平负
    const rq = attr('rangqiu');

    const oddsText = [
      had.h && had.d && had.a ? `胜${had.h}/平${had.d}/负${had.a}` : '',
      hhadSp.h && hhadSp.d && hhadSp.a && rq
        ? `让球(${rq}) ${hhadSp.h}/${hhadSp.d}/${hhadSp.a}` : '',
    ].filter(Boolean).join('，') || '未获取到';

    // 历史赛果（投注页自带）：data-isend=1 表示已结束；<a class="score">2:0</a> 为真实比分；
    // <p class="betbtn betbtn-ok" data-type="nspf|spf" data-value="3|1|0"> 标出中奖项，
    // 3/1/0 → 胜/平/负。由比分可直接算进球数；半全场需另取详情页，此处不编造。
    const isEnd = attr('isend') === '1';
    const scoreM = body.match(/class="score"[^>]*>\s*([^<]+?)\s*<\/a>/);
    const finalScore = scoreM ? scoreM[1].trim() : '';
    const okBtns = [...body.matchAll(/<p\b([^>]*\bbetbtn-ok\b[^>]*)>/g)];
    const okOf = (type) => {
      const p = okBtns.find(b => new RegExp(`data-type="${type}"`).test(b[1]));
      const v = p ? (p[1].match(/data-value="([301])"/) || [])[1] : '';
      return { '3': '胜', '1': '平', '0': '负' }[v] || '';
    };
    const result = {
      ended: isEnd,
      score: finalScore,               // 如 "2:0"，主队在前
      result_1x2: okOf('nspf'),        // 不让球胜平负结果
      result_hhad: okOf('spf'),        // 让球胜平负结果
      goals: finalScore ? String(
        finalScore.split(':').reduce((a, b) => a + (parseInt(b, 10) || 0), 0)) : '',
    };

    if (!byDate[businessDate]) byDate[businessDate] = [];
    byDate[businessDate].push({
      match_no: no, league,
      home_team: home, away_team: away,
      kickoff: attr('matchtime'),
      odds: oddsText,
      fid: attr('fixtureid'),   // 500 比赛详情ID，用于抓半场比分推半全场
      singles: [],
      had, hhad: { ...hhadSp, goalLine: rq }, crs: {}, ttg: {}, hafu: {},
      result,
    });
  }
  return byDate;
}

/**
 * 抓 500 比赛详情页的真实半场比分，推导半全场结果（如 平平、平胜）。
 * 数据源：https://live.500.com/detail.php?fid=<fixtureid>（GBK）。
 * 页面的「半场：x-x」与全场 <span class="score">x - x</span> 均为真实赛果。
 * 取不到返回 null，由上层写「未获取到」，不编造。
 */
export async function fetch500HTFT({ fid, timeoutMs = 20000 } = {}) {
  if (!fid) return null;
  const url = `https://live.500.com/detail.php?fid=${encodeURIComponent(fid)}`;
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Referer: 'https://trade.500.com/',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    let html;
    try { html = new TextDecoder('gbk').decode(buf); }
    catch { html = new TextDecoder('utf-8').decode(buf); }
    const hm = html.match(/半场[：:]\s*(\d+)\s*[-:]\s*(\d+)/);
    const fm = html.match(/<span class="score"[^>]*>\s*(\d+)\s*-\s*(\d+)/);
    if (!hm || !fm) return null;
    const side = (a, b) => (Number(a) > Number(b) ? '胜' : Number(a) < Number(b) ? '负' : '平');
    return {
      half: `${hm[1]}-${hm[2]}`,
      full: `${fm[1]}-${fm[2]}`,
      htft: side(hm[1], hm[2]) + side(fm[1], fm[2]),
    };
  } catch (e) {
    console.log(`[sources] 半全场抓取失败 fid=${fid}: ${e.message}`);
    return null;
  }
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
 * 抓取 500 彩票网 wanchang 赛果页，返回「联赛,主队,客队,比分,状态」文本行数组。
 * 页面为 GBK 编码。每行 <tr gy="联赛,主队,客队"> 带队名，比分为 <td class="red">x - y</td>，
 * 状态「完/改期/延期」在主队前。这样 LLM 能精确定位某场比赛，不再只拿到裸比分。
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

  const rowRe = /<tr\b([^>]*\bgy="[^"]*"[^>]*)>([\s\S]*?)<\/tr>/gi;
  const strip = (s) => s.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const lines = [];
  let m;
  while ((m = rowRe.exec(html)) !== null) {
    const attrs = m[1] || '';
    const body = m[2] || '';
    const gy = (attrs.match(/\bgy="([^"]*)"/) || [])[1] || '';
    const parts = gy.split(',');
    if (parts.length < 3) continue;
    const [league, home, away] = parts.map(s => s.trim());
    // 比分：优先 class="red" 的 td（如 1 - 1），并排除让球盘口里的数字
    const scoreCell = (body.match(/<td[^>]*class="red"[^>]*>\s*([\d\s-:]+?)\s*<\/td>/) || [])[1] || '';
    const score = strip(scoreCell);
    if (!/\d\s*[-:]\s*\d/.test(score)) continue;
    // 状态：完 / 改期 / 延期 / 未
    const status = /<span class="red">完<\/span>/.test(body) ? '完'
      : /改期/.test(body) ? '改期'
      : /延期/.test(body) ? '延期' : '未';
    lines.push(`${league},${home},${away},${score},${status}`);
  }
  return lines.slice(0, 400);
}
