'use strict';
import { createHash } from 'node:crypto';
/**
 * 五种任务模式的业务逻辑。
 * 模式：main0800 / main1130 / supplement1300 / picks1700 / supplement2000
 *
 * 设计原则（沿用原 5 条任务口径）：
 * - 所有数据只写云数据库，不写任何本地文件、不发布网页
 * - 取不到的数据写「未获取到」，绝不编造
 * - analysis 由免密钥 LLM 完成（系统提示中强制五维度 + 不编造 + 严格输出格式）
 * - 写库严格按 read → DELETE(带 WHERE) → INSERT → 验证 顺序
 */

import {
  initCloud, dbSelect, dbInsert, dbUpdate, dbDelete,
  llmComplete, nowBJ, todayBJ, dayOffsetBJ,
} from './cloud.js';
import { fetchSporttery, fetch500Results, fetch500Schedule, fetch500HTFT, impliedProb } from './sources.js';
import { initNews, tavilySearch, buildMatchQuery, newsStatus, stampText, extractCached } from './news.js';

const OMIT = '未获取到';
const log = (...a) => console.log('[runner]', ...a);

function init(config) {
  initCloud(config);
  const ns = initNews(config);
  log('新闻检索模式:', ns.mode, '上限', ns.maxPerRun, '次/轮');
  return config;
}

// ---------- 通用：赛果回填 ----------
/**
 * 从 500 投注页按日期取「真实赛果」直接回填，不再走 wanchang 页 + LLM 猜测。
 * 原因：live.500.com/wanchang.php?date= 的 date 参数已失效（任意日期返回同一份赛果），
 * 导致旧回查匹配不到比赛、连续多日回填 0 场。trade.500.com/jczq/?date= 的
 * data-isend / class="score" / betbtn-ok 是真实赛果，历史倒查已验证可用。
 * 半全场另走 500 比赛详情页 live.500.com/detail.php?fid= 的真实半场比分推导，
 * 取不到写「未获取到」，绝不编造。
 */
export async function backfillResults() {
  const dates = [dayOffsetBJ(-2), dayOffsetBJ(-1), dayOffsetBJ(0)];
  log('回查日期', dates.join(', '));
  const rows = await dbSelect(
    'predictions',
    `select=match_no,match_date,home_team,away_team,result_1x2,result_htft&match_date=in.(${dates.join(',')})&or=(result_1x2.is.null,result_1x2.eq.${encodeURIComponent(OMIT)},result_htft.is.null,result_htft.eq.${encodeURIComponent(OMIT)})`,
  );
  if (!Array.isArray(rows) || rows.length === 0) {
    log('无待回填行，跳过');
    return { filled: 0, checked: 0 };
  }
  log('待回填', rows.length, '场');
  let filled = 0;
  for (const d of dates) {
    const group = rows.filter(r => r.match_date === d);
    if (!group.length) continue;
    let source = null;
    // Azure 出口偶发 fetch failed / 500 网关抖动，重试 2 次避免整轮回填作废
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const byDate = await fetch500Schedule({ date: d });
        // 当天查询会同时返回未来日期分组，必须只取目标业务日
        if (byDate && Array.isArray(byDate[d]) && byDate[d].length) {
          source = byDate[d];
          break;
        }
      } catch (e) {
        log('抓取 500 投注页赛果失败', d, `第${attempt}次`, e.message);
        if (attempt < 3) await new Promise(res => setTimeout(res, 2000 * attempt));
      }
    }
    if (!source) { log('500 赛果最终不可用', d, '本日回填跳过，不编造'); continue; }
    const ended = source.filter(m => m.result && m.result.ended && m.result.result_1x2);
    log('500 赛果', d, '共', source.length, '场，已结束', ended.length, '场');
    const byNo = new Map(ended.map(m => [m.match_no, m]));
    for (const r of group) {
      const m = byNo.get(r.match_no) || ended.find(x =>
        x.home_team === r.home_team && x.away_team === r.away_team);
      if (!m) { log('未匹配到赛果', d, r.match_no, r.home_team, r.away_team); continue; }
      // 半全场：详情页真实半场比分推导；只覆盖仍缺的场次，取不到写「未获取到」
      let htftValue = r.result_htft && r.result_htft !== OMIT ? r.result_htft : OMIT;
      if (htftValue === OMIT && m.fid) {
        const h = await fetch500HTFT({ fid: m.fid });
        if (h && h.htft) {
          htftValue = h.htft;
          log('半全场回填', d, r.match_no, `半场${h.half} 全场${h.full}`, h.htft);
        }
      }
      const patch = {
        result_1x2: m.result.result_1x2,
        result_htft: htftValue,
        result_score: m.result.score ? m.result.score.replace(':', '-') : OMIT,
        result_goals: m.result.goals || OMIT,
        collected_at: nowBJ(),
      };
      try {
        await dbUpdate('predictions', patch,
          `match_date=eq.${d}&match_no=eq.${encodeURIComponent(r.match_no)}`);
        filled++;
        log('回填成功', d, r.match_no, patch.result_1x2, patch.result_score, '半全场', htftValue);
      } catch (e) { log('回填写入失败', r.match_no, e.message); }
    }
  }
  log('回填完成', filled, '场');
  return { filled, checked: rows.length };
}

// ---------- 通用：LLM 分析单场（基于 Tavily 真实新闻） ----------
async function analyzeMatch(match, mode, cachedText = '') {
  const prob = impliedProb(match.had);
  const probText = prob
    ? `胜平负隐含概率 胜${(prob.h * 100).toFixed(1)}%/平${(prob.d * 100).toFixed(1)}%/负${(prob.a * 100).toFixed(1)}%`
    : `胜平负隐含概率 ${OMIT}`;
  const crsMin = (() => {
    const entries = Object.entries(match.crs || {})
      .filter(([k, v]) => /^s\d+s\d+$/.test(k) && parseFloat(v) > 0)
      .sort((a, b) => parseFloat(a[1]) - parseFloat(b[1]));
    return entries.slice(0, 5).map(([k, v]) => `${k}=${v}`).join(' ') || OMIT;
  })();

  // 优先复用 4 小时内同场真实检索结果（keyless 有 IP 级限流），否则重新检索
  const phase = (mode === 'main0800' || mode === 'main1130') ? 'main' : 'supplement';
  const cached = extractCached(cachedText, 4);
  let nr;
  if (cached) {
    nr = { ok: true, cached: true, items: [], text: cached, answer: '' };
    log('复用缓存新闻', match.match_no);
  } else {
    nr = await tavilySearch(buildMatchQuery(match, phase), {
      topic: 'news',
      timeRange: phase === 'main' ? 'week' : 'day',
    });
    if (nr.ok) log('新闻检索成功', match.match_no, nr.items.length, '条');
    else log('新闻检索降级', match.match_no, nr.reason || '', String(nr.detail || '').slice(0, 120));
  }
  const newsText = (nr.text || OMIT).slice(0, 2500);
  const newsSources = nr.items.slice(0, 3).map(x => x.url).filter(Boolean).join(' | ') || OMIT;

  const resultFormat = `{"prediction":"胜|平|负","confidence":"高（约X%）|中高（约X%）|中（约X%）|低（约X%）","half_pred":"两字组合如胜胜/平胜/平负","score_pred":"2-1","goals_pred":"3","rationale":"四段中文分析"}`;
  const prompt = `请分析这场竞彩足球比赛并给出预测。
比赛：${match.league} ${match.home_team} vs ${match.away_team}，开赛 ${match.kickoff}
体彩网官方SP：${match.odds}
${probText}
单关开放玩法：${(match.singles || []).join(',') || OMIT}
比分SP最低5项：${crsMin}
总进球SP：${JSON.stringify(match.ttg || {})}
半全场SP：${JSON.stringify(match.hafu || {})}

【Tavily 真实新闻检索片段（${nr.ok ? '已获取' : '未获取到'}）】
${newsText}

任务模式：${mode === 'main0800' || mode === 'main1130' ? '完整预测' : '依据补充'}
请综合分析，必须纳入五维度：①赛事参与度与重视程度（多线作战、阶段压力、轮换风险、国家队征召）②体彩网SP与隐含概率 ③单关开放与冷门风险 ④初盘与历史同赔（无数据则写未获取到）⑤动态新闻——**只能依据上面的 Tavily 检索片段归纳**，片段未覆盖的具体事件、人名、时间一律写「${OMIT}」，严禁凭常识编造。
rationale 必须拼成四段：【体彩网数值参考】…【单关·冷门·技战术对垒】…【初盘与历史同赔】…【动态新闻】…（动态新闻段须来自检索片段；检索为空则写「${OMIT}」）。
公开数据无法确认的一律写「${OMIT}」，严禁编造具体新闻、伤停或比分事实。
仅输出一行 JSON（不要 Markdown 代码块）：${resultFormat}`;

  const system = '你是严谨的足球竞彩分析助手。只基于给定数据与 Tavily 检索片段推演，绝不编造未提供的情报。动态新闻维度严禁虚构具体事件、人名或时间。所有预测仅为分析推演，不构成投注建议。输出严格 JSON 单行。';
  const out = await llmComplete(system, prompt, { temperature: 0.6, maxTextChars: 4000 });
  const m = out.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('分析输出非 JSON');
  const r = JSON.parse(m[0]);
  const norm = (v) => (v === undefined || v === null || v === '') ? OMIT : String(v);
  return {
    prediction: ['胜', '平', '负'].includes(r.prediction) ? r.prediction : OMIT,
    confidence: norm(r.confidence),
    half_pred: norm(r.half_pred),
    score_pred: norm(r.score_pred),
    goals_pred: norm(r.goals_pred),
    rationale: norm(r.rationale),
    news_ok: nr.ok,
    news_text: nr.ok ? stampText(newsText) : OMIT,
    news_sources: newsSources,
  };
}

// ---------- 模式 1/2：主预测（08:00 / 11:30）----------
async function runMain(mode) {
  const today = todayBJ();
  log('主预测开始', mode, today);
  const bf = await backfillResults();

  const byDate = await fetchSporttery();
  const matches = byDate[today] || [];
  if (!matches.length) {
    log('当日无竞彩场次，不删不写');
    return { mode, date: today, backfilled: bf.filled, matches: 0 };
  }
  log('当日场次', matches.length);

  // 严格顺序：先 read（含缓存新闻）再 delete 再 insert
  const prior = await dbSelect('predictions', `select=match_no,home_news&match_date=eq.${today}`);
  const newsCache = Object.fromEntries(
    (Array.isArray(prior) ? prior : []).map(r => [r.match_no, r.home_news]),
  );
  const del = await dbDelete('predictions', `match_date=eq.${today}`);
  log('已删除当日旧数据', Array.isArray(del) ? del.length : 0, '行');

  const now = nowBJ();
  const rows = [];
  for (const m of matches) {
    let a;
    try { a = await analyzeMatch(m, mode, newsCache[m.match_no] || ''); }
    catch (e) { log('分析失败', m.match_no, e.message); a = {
      prediction: OMIT, confidence: OMIT, half_pred: OMIT,
      score_pred: OMIT, goals_pred: OMIT, rationale: `分析未完成：${e.message}`,
    }; }
    rows.push({
      match_no: m.match_no, match_date: today, league: m.league,
      home_team: m.home_team, away_team: m.away_team, kickoff: m.kickoff,
      odds: m.odds,
      home_h2h10: OMIT, away_h2h10: OMIT, h2h10: OMIT,
      home_form: OMIT, away_form: OMIT,
      home_tactics: OMIT, away_tactics: OMIT,
      home_news: a.news_ok ? `${(a.news_text || '').slice(0, 900)}（主客队合并检索）` : OMIT,
      away_news: a.news_ok ? `${(a.news_text || '').slice(0, 900)}（主客队合并检索）` : OMIT,
      venue: OMIT, weather: OMIT, home_focus: OMIT, away_focus: OMIT,
      prediction: a.prediction, confidence: a.confidence, half_pred: a.half_pred,
      score_pred: a.score_pred, goals_pred: a.goals_pred, rationale: a.rationale,
      collected_at: now,
    });
  }
  const inserted = await dbInsert('predictions', rows);
  const verify = await dbSelect('predictions',
    `select=match_no,prediction,score_pred,goals_pred&match_date=eq.${today}&order=match_no`);
  log('写入验证', Array.isArray(verify) ? verify.length : 0, '行');
  return { mode, date: today, backfilled: bf.filled, matches: inserted.length, verify };
}

// ---------- 模式 3/5：动态新闻补充（13:00 / 20:00，Tavily 真实检索）----------
async function runSupplement(mode) {
  const today = todayBJ();
  const label = mode === 'supplement1300' ? '13:00' : '20:00';
  log('动态补充开始', mode, today);
  const bf = await backfillResults();

  const rows = await dbSelect('predictions',
    `select=match_no,home_team,away_team,rationale,home_news,away_news,home_focus,away_focus,prediction,confidence,score_pred,goals_pred,half_pred,kickoff&match_date=eq.${today}&order=match_no`);
  if (!Array.isArray(rows) || !rows.length) {
    log('当天无预测数据，结束');
    return { mode, date: today, backfilled: bf.filled, updated: 0 };
  }
  let updated = 0, newsOk = 0;
  for (const r of rows) {
    // 4 小时内的真实检索结果直接复用，过期才重新检索
    const cached = extractCached(r.home_news, 4);
    let nr;
    if (cached) {
      nr = { ok: true, cached: true, items: [], text: cached, answer: '' };
      log('补充复用缓存新闻', r.match_no);
    } else {
      nr = await tavilySearch(buildMatchQuery(r, 'supplement'), {
        topic: 'news', timeRange: 'day',
      });
      if (nr.ok) log('补充新闻检索成功', r.match_no, nr.items.length, '条');
      else log('补充新闻检索降级', r.match_no, nr.reason || '', String(nr.detail || '').slice(0, 120));
    }
    if (nr.ok) newsOk++;
    const newsText = (nr.text || OMIT).slice(0, 2500);

    const prompt = `现在是 ${label}（北京时间）。请对这场比赛做「分析依据补充」：
比赛：${r.home_team} vs ${r.away_team}（${r.match_no}），开赛 ${r.kickoff}
当前预测：${r.prediction} / ${r.confidence} / 半全场 ${r.half_pred} / 比分 ${r.score_pred} / 进球 ${r.goals_pred}
当前依据：${(r.rationale || '').slice(0, 1200)}

【Tavily 真实新闻检索片段（截至 ${label}）】
${newsText}

请**仅依据上述真实检索片段**归纳截至当前的动态（转会/换帅/罢训/合同/纪律处罚/财务欠薪/场馆/首发泄漏/发布会/国家队征召/天气交通/裁判VAR/赔率异动/舆情）。
片段中没有的具体事件、人名、时间一律写「${OMIT}」，严禁编造真实新闻。
若检索为空或无相关结果，news_summary 必须写「${OMIT}」。
仅输出一行 JSON：{"news_summary":"3-6条要点或${OMIT}","impact":"对阵容强度/重视程度/走势的影响","adjust":"维持原预测|调整","note":"如调整，写明理由"}
不要输出其他文字。`;
    try {
      const out = await llmComplete(
        '你是足球赛前情报分析助手。只能基于提供的 Tavily 真实检索片段归纳，绝不编造具体新闻事实。输出严格 JSON 单行。',
        prompt, { temperature: 0.5, maxTextChars: 2000 },
      );
      const m = out.match(/\{[\s\S]*\}/);
      if (!m) { log('补充解析无 JSON', r.match_no); continue; }
      const x = JSON.parse(m[0]);
      const appendix = `\n【动态新闻补充（${label}·Tavily真实检索${nr.ok ? '' : '降级'}）】${x.news_summary || OMIT}；影响：${x.impact || OMIT}；${x.adjust === '维持原预测' ? '维持原预测' : `调整：${x.note || OMIT}`}`;
      const patch = {
        rationale: (r.rationale || '') + appendix,
        home_news: (r.home_news || '') + (nr.cached
          ? ''
          : (nr.ok
            ? ` 【${label}·Tavily】${stampText(newsText.slice(0, 600))}`
            : ` 【${label}】${OMIT}`)),
        collected_at: nowBJ(),
      };
      // 仅当有重大变化且未开赛时才调整预测（本环境无法可靠判断开赛状态，默认维持）
      await dbUpdate('predictions', patch,
        `match_date=eq.${today}&match_no=eq.${encodeURIComponent(r.match_no)}`);
      updated++;
    } catch (e) { log('补充失败', r.match_no, e.message); }
  }
  const verify = await dbSelect('predictions', `select=match_no,prediction&match_date=eq.${today}`);
  log('补充完成', updated, '场，其中真实新闻', newsOk, '场');
  return { mode, date: today, backfilled: bf.filled, updated, newsOk, verify: verify.length };
}

// ---------- 模式 4：今日精选（17:00）----------
function parseConfidence(text) {
  const m = String(text || '').match(/(\d+)\s*%/);
  return m ? parseInt(m[1], 10) : 0;
}

async function runPicks() {
  const today = todayBJ();
  log('精选开始', today);
  const rows = await dbSelect('predictions',
    `select=match_no,league,home_team,away_team,kickoff,prediction,confidence,score_pred,goals_pred,odds,rationale,result_1x2&match_date=eq.${today}&order=match_no`);
  if (!Array.isArray(rows) || !rows.length) {
    log('当日无预测数据，未生成精选');
    return { mode: 'picks1700', date: today, picks: 0 };
  }
  const pending = rows.filter(r => !r.result_1x2 || r.result_1x2 === OMIT);
  const pool = pending.length ? pending : rows;
  const sorted = [...pool].sort((a, b) => parseConfidence(b.confidence) - parseConfidence(a.confidence));
  const n = sorted.length;
  const k = n >= 5 ? 5 : (n >= 3 ? 3 : n);
  const chosen = sorted.slice(0, k);

  const briefs = [];
  for (const c of chosen) {
    const prompt = `为这场竞彩生成一句≤50字的中文概述，结构：「<主队>对阵<客队>，看好<胜/平/负>，<核心理由>，预测<比分>/<进球数>球。」
比赛：${c.home_team} vs ${c.away_team}（${c.league}）
预测：${c.prediction} / ${c.confidence} / 比分 ${c.score_pred} / 进球 ${c.goals_pred}
依据：${(c.rationale || '').slice(0, 600)}
理由须体现赛事重视程度/战意/伤停/赔率支持中的一点。必须≤50字，超过就删减。只输出概述本身，不要引号、不要解释。`;
    let brief;
    try {
      brief = await llmComplete('你是体育编辑，擅长50字内的赛事概述。只输出概述本身。', prompt,
        { temperature: 0.4, maxTextChars: 200 });
    } catch (e) { brief = `${c.home_team}对阵${c.away_team}，看好${c.prediction}，预测${c.score_pred}/${c.goals_pred}球。`; }
    brief = brief.trim().replace(/^["「]|["」]$/g, '').slice(0, 50);
    briefs.push({ c, brief });
  }

  // 严格顺序：read → delete → insert → 验证
  await dbSelect('daily_picks', `select=match_no&pick_date=eq.${today}`);
  await dbDelete('daily_picks', `pick_date=eq.${today}`);
  const now = nowBJ();
  const payload = briefs.map(({ c, brief }, i) => ({
    pick_date: today, match_no: c.match_no, league: c.league,
    home_team: c.home_team, away_team: c.away_team,
    prediction: c.prediction, confidence: c.confidence,
    score_pred: c.score_pred, goals_pred: c.goals_pred,
    brief, pick_rank: i + 1, collected_at: now,
  }));
  const inserted = await dbInsert('daily_picks', payload);
  const verify = await dbSelect('daily_picks',
    `select=match_no,brief,pick_rank&pick_date=eq.${today}&order=pick_rank`);
  log('精选完成', inserted.length, '场');
  return { mode: 'picks1700', date: today, picks: inserted.length, verify };
}

// ---------- 历史倒查模式 ----------
// 从 500 投注页按日期倒查赛程+真实SP+真实赛果，写入云端 predictions。
// 默认用隐含概率客观推导预测（快速、可复现、无配额风险）；
// HISTORY_LLM=1 时改用 LLM 生成更丰富的依据（慢，适合小范围）。
// 取不到的数据一律写 OMIT，绝不编造。
// 用法：HISTORY_START=YYYY-MM-DD HISTORY_END=YYYY-MM-DD node src/index.js history
function predictFromOdds(match) {
  const prob = impliedProb(match.had);
  if (!prob) {
    // 只有让球盘（无不让球SP）时，参考让球隐含概率，但胜平负结果不可靠，标注说明
    const hp = impliedProb(match.hhad);
    const text = hp
      ? `仅让球(${match.hhad?.goalLine || ''})盘口SP，隐含概率 胜${(hp.h*100).toFixed(0)}%/平${(hp.d*100).toFixed(0)}%/负${(hp.a*100).toFixed(0)}%；无不让球SP，胜平负方向仅供参考。`
      : '未获取到有效SP，无法推导。';
    return {
      prediction: OMIT, confidence: OMIT, half_pred: OMIT, score_pred: OMIT, goals_pred: OMIT,
      rationale: `【历史SP客观推导】${text} 本场为历史倒查记录，动态情报未获取到。`,
      news_ok: false, news_text: OMIT,
    };
  }
  const maxK = prob.h >= prob.d && prob.h >= prob.a ? 'h' : (prob.d >= prob.a ? 'd' : 'a');
  const label = { h: '胜', d: '平', a: '负' }[maxK];
  const pct = prob[maxK] * 100;
  const conf = pct >= 65 ? `高（约${pct.toFixed(0)}%）`
    : pct >= 50 ? `中高（约${pct.toFixed(0)}%）`
    : pct >= 38 ? `中（约${pct.toFixed(0)}%）` : `低（约${pct.toFixed(0)}%）`;
  // 比分/进球按隐含概率最强项给保守参考，标明为SP推导而非情报预测
  const g = prob.h >= 0.6 ? '2-1' : prob.a >= 0.6 ? '0-2' : '1-1';
  const goals = g.split('-').reduce((a, b) => a + Number(b), 0).toString();
  const rationale = `【历史SP客观推导】不让球SP ${match.odds}；隐含概率 胜${(prob.h*100).toFixed(1)}%/平${(prob.d*100).toFixed(1)}%/负${(prob.a*100).toFixed(1)}%，最强项${label}(${pct.toFixed(1)}%)。本场为历史倒查记录，比分/进球为SP推导参考，动态情报未获取到，不编造。`;
  return {
    prediction: label, confidence: conf, half_pred: OMIT, score_pred: g, goals_pred: goals,
    rationale, news_ok: false, news_text: OMIT,
  };
}

async function runHistory(config) {
  const start = config?.historyStart || dayOffsetBJ(-1);
  const end = config?.historyEnd || start;
  const useLLM = String(process.env.HISTORY_LLM || '') === '1';
  log('历史倒查开始', start, '→', end, '| 模式:', useLLM ? 'LLM' : 'SP客观推导');

  // 生成日期列表（含首尾）
  const dates = [];
  for (let d = new Date(start + 'T00:00:00Z'); d <= new Date(end + 'T00:00:00Z');
       d = new Date(d.getTime() + 86400000)) {
    dates.push(d.toISOString().slice(0, 10));
  }

  let totalMatches = 0, totalResults = 0, totalSkipped = 0;
  const perDay = [];
  for (const date of dates) {
    let byDate;
    try {
      byDate = await fetch500Schedule({ date, timeoutMs: 30000 });
    } catch (e) {
      log('历史抓取失败', date, e.message);
      perDay.push({ date, error: e.message });
      continue;
    }
    // 校验返回的业务日确实匹配请求日期，防止落到当天数据造成污染
    const matches = byDate[date] || [];
    if (!matches.length) {
      log('历史日期无场次或超出回溯范围，跳过', date,
        '返回日期:', Object.keys(byDate).join(','));
      perDay.push({ date, matches: 0, skipped: true, returnedDates: Object.keys(byDate) });
      totalSkipped++;
      continue;
    }
    log('历史日期场次', date, matches.length);

    // 先读已有预测，避免重复写入（幂等：同日期+场次已存在则跳过）
    const existing = await dbSelect('predictions',
      `select=match_no&match_date=eq.${date}`);
    const have = new Set((Array.isArray(existing) ? existing : []).map(r => r.match_no));

    const now = nowBJ();
    const rows = [];
    for (const m of matches) {
      if (have.has(m.match_no)) {
        log('已存在，跳过', date, m.match_no);
        continue;
      }
      let a;
      try { a = useLLM ? await analyzeMatch(m, 'history') : predictFromOdds(m); }
      catch (e) {
        log('历史分析失败', date, m.match_no, e.message);
        a = {
          prediction: OMIT, confidence: OMIT, half_pred: OMIT,
          score_pred: OMIT, goals_pred: OMIT,
          rationale: `历史分析未完成：${e.message}`, news_ok: false, news_text: OMIT,
        };
      }
      // 真实赛果（来自 500 投注页，非 LLM 猜测）
      const res = m.result || {};
      rows.push({
        match_no: m.match_no, match_date: date, league: m.league,
        home_team: m.home_team, away_team: m.away_team, kickoff: m.kickoff,
        odds: m.odds,
        home_h2h10: OMIT, away_h2h10: OMIT, h2h10: OMIT,
        home_form: OMIT, away_form: OMIT,
        home_tactics: OMIT, away_tactics: OMIT,
        home_news: a.news_ok ? `${(a.news_text || '').slice(0, 900)}（主客队合并检索）` : OMIT,
        away_news: a.news_ok ? `${(a.news_text || '').slice(0, 900)}（主客队合并检索）` : OMIT,
        venue: OMIT, weather: OMIT, home_focus: OMIT, away_focus: OMIT,
        prediction: a.prediction, confidence: a.confidence, half_pred: a.half_pred,
        score_pred: a.score_pred, goals_pred: a.goals_pred, rationale: a.rationale,
        collected_at: now,
        result_1x2: res.result_1x2 || OMIT,
        result_htft: OMIT, // 半全场需详情页，静态投注页无，不编造
        result_score: res.score ? res.score.replace(':', '-') : OMIT,
        result_goals: res.goals || OMIT,
      });
    }
    if (rows.length) {
      const inserted = await dbInsert('predictions', rows);
      totalMatches += inserted.length;
      totalResults += rows.filter(r => r.result_1x2 !== OMIT).length;
      log('历史写入', date, inserted.length, '场，其中带真实赛果',
        rows.filter(r => r.result_1x2 !== OMIT).length, '场');
      perDay.push({ date, matches: inserted.length,
        withResults: rows.filter(r => r.result_1x2 !== OMIT).length });
    } else {
      perDay.push({ date, matches: 0, note: '全部已存在或无新增' });
    }
  }
  return {
    mode: 'history', range: `${start}~${end}`,
    matches: totalMatches, withResults: totalResults, skippedDays: totalSkipped,
    perDay,
  };
}

// ---------- 5 天并行试跑审计留痕 ----------
// 指纹只覆盖核心数据字段，排除 collected_at / rationale / home_news 等会自然变化的字段，
// 以便对比「云端写出内容」与「每日终态」是否一致，识别本地任务是否覆盖了云端写入。
const FP_FIELDS = ['match_no', 'league', 'home_team', 'away_team', 'odds',
  'prediction', 'confidence', 'half_pred', 'score_pred', 'goals_pred'];

function dataFingerprint(rows) {
  const norm = (rows || []).map(r => FP_FIELDS.map(f => String(r[f] ?? '')).join('\u0001')).sort();
  return createHash('sha256').update(norm.join('\n')).digest('hex').slice(0, 16);
}

function qualitySummary(preds, picks) {
  const total = preds.length;
  const spOk = preds.filter(r => r.odds && !String(r.odds).includes(OMIT)).length;
  const predOk = preds.filter(r => r.prediction && !String(r.prediction).includes(OMIT)).length;
  const newsOk = preds.filter(r => r.home_news && !String(r.home_news).includes(OMIT)).length;
  const resultOk = preds.filter(r => r.result_1x2 && !String(r.result_1x2).includes(OMIT)).length;
  const briefOk = picks.filter(r => r.brief && !String(r.brief).includes(OMIT) && r.brief.length <= 50).length;
  return {
    matches: total, sp_ok: spOk, pred_ok: predOk,
    news_ok: newsOk, result_filled: resultOk,
    picks: picks.length, brief_ok: briefOk,
  };
}

async function writeAudit(event) {
  try {
    await dbInsert('trial_audit', {
      ...event,
      event_time: new Date().toISOString(),
      bj_time: nowBJ(),
      github_run_id: process.env.GITHUB_RUN_ID || null,
    });
  } catch (e) { log('审计留痕失败（不影响主流程）', e.message); }
}

/** 每次云端写入成功后调用：记录「云端此刻写出」的核心数据指纹与质量指标 */
async function auditCloudWrite(mode, result) {
  const bizDate = result?.date || todayBJ();
  const preds = await dbSelect('predictions',
    `select=${FP_FIELDS.join(',')},home_news,result_1x2,collected_at&match_date=eq.${bizDate}&order=match_no`);
  const picks = await dbSelect('daily_picks',
    `select=match_no,pick_rank,brief,prediction,score_pred,goals_pred,collected_at&pick_date=eq.${bizDate}&order=pick_rank`);
  const plist = Array.isArray(preds) ? preds : [];
  const picksList = Array.isArray(picks) ? picks : [];
  await writeAudit({
    event_type: 'cloud_write', source: 'cloud', run_mode: mode, biz_date: bizDate,
    match_count: plist.length,
    fingerprint: dataFingerprint(plist),
    payload: {
      // collected_at 是关键来源判据：云端写作用的 nowBJ() 与本地任务写入时刻通常不同，
      // 配合 github_run_id（云端有值/本地为空）可判定终态由哪一侧最后写入。
      matches: plist.map(r => ({ no: r.match_no, odds: r.odds, pred: r.prediction,
        conf: r.confidence, score: r.score_pred, goals: r.goals_pred,
        result: r.result_1x2, newsOk: !String(r.home_news || '').includes(OMIT),
        collected_at: r.collected_at })),
      picks: picksList.map(r => ({ no: r.match_no, rank: r.pick_rank, brief: r.brief })),
    },
    quality: {
      ...qualitySummary(plist, picksList),
      backfilled: result?.backfilled ?? null,
      updated: result?.updated ?? null,
      newsOk: result?.newsOk ?? null,
    },
    note: `${mode} 云端写入留痕`,
  });
}

/** audit 模式：采集当日 21:00 终态快照，与当天各次 cloud_write 指纹对比，识别双写覆盖 */
async function runAudit() {
  const bizDate = todayBJ();
  const preds = await dbSelect('predictions',
    `select=${FP_FIELDS.join(',')},home_news,result_1x2,collected_at&match_date=eq.${bizDate}&order=match_no`);
  const picks = await dbSelect('daily_picks',
    `select=match_no,pick_rank,brief,prediction,score_pred,goals_pred,collected_at&pick_date=eq.${bizDate}&order=pick_rank`);
  const plist = Array.isArray(preds) ? preds : [];
  const picksList = Array.isArray(picks) ? picks : [];
  const fp = dataFingerprint(plist);
  const quality = qualitySummary(plist, picksList);
  await writeAudit({
    event_type: 'daily_snapshot', source: 'snapshot', run_mode: 'audit', biz_date: bizDate,
    match_count: plist.length, fingerprint: fp,
    payload: {
      matches: plist.map(r => ({ no: r.match_no, odds: r.odds, pred: r.prediction,
        conf: r.confidence, score: r.score_pred, goals: r.goals_pred,
        result: r.result_1x2, collected_at: r.collected_at })),
      picks: picksList.map(r => ({ no: r.match_no, rank: r.pick_rank, brief: r.brief,
        collected_at: r.collected_at })),
    },
    quality,
    note: `每日终态快照（${nowBJ()}）`,
  });
  return { mode: 'audit', date: bizDate, fingerprint: fp, ...quality };
}

// ---------- 入口 ----------
export async function run(mode, config) {
  init(config);
  let result;
  switch (mode) {
    case 'main0800':
    case 'main1130':
      result = await runMain(mode); break;
    case 'supplement1300':
    case 'supplement2000':
      result = await runSupplement(mode); break;
    case 'picks1700':
      result = await runPicks(); break;
    case 'audit':
      return runAudit();
    case 'history':
      return runHistory(config);
    case 'probe': {
      const t = todayBJ();
      const rows = await dbSelect('predictions', `select=match_no&match_date=eq.${t}`);
      // 数据源自检：体彩网 + 500 赛程备源 + 500 赛果，确认当前出口 IP 的可用性
      let sourceProbe = {};
      try {
        const byDate = await fetchSporttery({ timeoutMs: 20000 });
        const n = (byDate[t] || []).length;
        sourceProbe.schedule = { ok: n > 0, matches: n };
      } catch (e) { sourceProbe.schedule = { ok: false, error: String(e.message).slice(0, 120) }; }
      try {
        const lines = await fetch500Results(t, { timeoutMs: 20000 });
        sourceProbe.results500 = { ok: lines.length > 0, lines: lines.length };
      } catch (e) { sourceProbe.results500 = { ok: false, error: String(e.message).slice(0, 120) }; }
      const nr = await tavilySearch('热刺 富勒姆 赛前 伤停 首发 最新消息', {
        topic: 'news', timeRange: 'week', maxResults: 2,
      });
      result = {
        mode: 'probe', date: t, count: rows.length, time: nowBJ(),
        sourceProbe,
        news: newsStatus(),
        newsProbe: {
          ok: nr.ok, reason: nr.reason || '', items: nr.items.length,
          sample: nr.items[0]
            ? { title: nr.items[0].title, url: nr.items[0].url, published_date: nr.items[0].published_date }
            : null,
        },
      };
      break;
    }
    default:
      throw new Error(`未知模式: ${mode}`);
  }
  // 写模式完成后留痕（probe/audit 不触发）
  if (['main0800', 'main1130', 'supplement1300', 'supplement2000', 'picks1700'].includes(mode)) {
    try { await auditCloudWrite(mode, result); }
    catch (e) { log('审计留痕异常（不影响主流程）', e.message); }
  }
  return result;
}
