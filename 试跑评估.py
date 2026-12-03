#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
5 天并行试跑评估报告。
读取云数据库 trial_audit 审计表 + predictions 终态，输出：
  1) 云端定时运行覆盖（每天 5 个节点是否齐全）
  2) 双写冲突证据（终态 collected_at 是否落在云端写入之后、有无本地覆盖迹象）
  3) 数据质量（SP/预测/新闻/赛果回填/精选合规率）
  4) 预测准确性（有赛果的场次命中率）
用法：python 试跑评估.py [起始日期 YYYY-MM-DD] [结束日期 YYYY-MM-DD]
默认评估最近 5 天（北京时间）。
"""
import sys, json, urllib.parse, urllib.request
from datetime import datetime, timedelta, timezone

EP = 'https://jingcai-daily-predict.app.workbuddy.host'
KEY = 'wbpk_dd6tOW8MLhoODXCnvqkJRJ_1TEMxSmIE77kPDsnlJgE9cwuFGtzyX6r'
BJ = timezone(timedelta(hours=8))


def rest(table, params):
    q = urllib.parse.urlencode(params)
    req = urllib.request.Request(
        f'{EP}/.cloud/database/rest/{table}?{q}',
        headers={'Origin': EP, 'x-wb-webapp-access-key': KEY},
    )
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def bj_today():
    return datetime.now(BJ).date()


def main():
    if len(sys.argv) >= 3:
        start = datetime.strptime(sys.argv[1], '%Y-%m-%d').date()
        end = datetime.strptime(sys.argv[2], '%Y-%m-%d').date()
    else:
        end = bj_today()
        start = end - timedelta(days=4)

    # urlencode 会覆盖重复 key，改用手动拼接范围
    q = urllib.parse.urlencode({
        'select': 'event_type,run_mode,biz_date,bj_time,github_run_id,match_count,fingerprint,payload,quality',
        'order': 'id',
    }) + f'&biz_date=gte.{start}&biz_date=lte.{end}'
    req = urllib.request.Request(f'{EP}/.cloud/database/rest/trial_audit?{q}',
        headers={'Origin': EP, 'x-wb-webapp-access-key': KEY})
    with urllib.request.urlopen(req, timeout=30) as r:
        audits = json.load(r)

    print(f'===== 5 天并行试跑评估（{start} ~ {end}）=====\n')
    print(f'审计记录总数: {len(audits)}')

    # 1) 每日运行覆盖
    print('\n【1】云端定时运行覆盖（每天 5 节点 + 审计快照）')
    modes = ['main0800', 'main1130', 'supplement1300', 'picks1700', 'supplement2000']
    d = start
    while d <= end:
        ds = str(d)
        day = [a for a in audits if a.get('biz_date') == ds]
        runs = [a for a in day if a.get('event_type') == 'cloud_write' and a.get('github_run_id')]
        snaps = [a for a in day if a.get('event_type') == 'daily_snapshot' and a.get('github_run_id')]
        hit = {m: sum(1 for r in runs if r.get('run_mode') == m) for m in modes}
        missing = [m for m in modes if hit[m] == 0]
        flag = '✅ 全' if not missing else '⚠️ 缺 ' + ','.join(missing)
        print(f'  {ds}: 云端写入 {len(runs)} 次, 快照 {len(snaps)} 次 | {flag}')
        d += timedelta(days=1)

    # 2) 双写冲突：比较云端最后一次写入的 collected_at 与终态快照 collected_at
    print('\n【2】双写冲突检测（终态 vs 云端最后写入）')
    d = start
    conflicts = 0
    while d <= end:
        ds = str(d)
        day = [a for a in audits if a.get('biz_date') == ds]
        clouds = [a for a in day if a.get('event_type') == 'cloud_write' and a.get('github_run_id')]
        snap = [a for a in day if a.get('event_type') == 'daily_snapshot' and a.get('github_run_id')]
        if not clouds or not snap:
            print(f'  {ds}: 数据不足，跳过')
            d += timedelta(days=1); continue
        last = max(clouds, key=lambda a: a.get('bj_time') or '')
        last_ca = (last.get('payload') or {}).get('matches', [{}])[0].get('collected_at')
        snap_ca = (max(snap, key=lambda a: a.get('bj_time') or {}).get('payload') or {}).get('matches', [{}])[0].get('collected_at')
        same = last_ca and last_ca == snap_ca
        if not same:
            conflicts += 1
            print(f'  {ds}: ⚠️ 终态 collected_at({snap_ca}) ≠ 云端最后写入({last_ca})，存在本地覆盖迹象')
        else:
            print(f'  {ds}: ✅ 终态与云端写入一致')
        d += timedelta(days=1)
    print(f'  可疑冲突天数: {conflicts}')

    # 3) 数据质量（取每日快照）
    print('\n【3】数据质量（每日 21:30 快照）')
    d = start
    while d <= end:
        ds = str(d)
        snaps = [a for a in audits if a.get('biz_date') == ds and a.get('event_type') == 'daily_snapshot']
        if not snaps:
            print(f'  {ds}: 无快照'); d += timedelta(days=1); continue
        s = max(snaps, key=lambda a: a.get('bj_time') or '')
        q = s.get('quality') or {}
        print(f"  {ds}: 场次 {q.get('matches')} | SP {q.get('sp_ok')} | 预测 {q.get('pred_ok')} | "
              f"新闻 {q.get('news_ok')} | 赛果 {q.get('result_filled')} | 精选合规 {q.get('brief_ok')}/{q.get('picks')}")
        d += timedelta(days=1)

    # 4) 预测准确性（读 predictions 终态，有赛果的场次）
    print('\n【4】预测准确性（赛果回填场次）')
    # 手动范围查询（urlencode 会覆盖重复 key）
    q = urllib.parse.urlencode({'select': 'match_date,match_no,home_team,away_team,prediction,score_pred,result_1x2,result_score', 'order': 'match_date'}) + f'&match_date=gte.{start}&match_date=lte.{end}'
    req = urllib.request.Request(f'{EP}/.cloud/database/rest/predictions?{q}', headers={'Origin': EP, 'x-wb-webapp-access-key': KEY})
    with urllib.request.urlopen(req, timeout=30) as r:
        preds = json.load(r)
    settled = [p for p in preds if p.get('result_1x2') and '未获取到' not in str(p['result_1x2'])]
    hit = 0
    for p in settled:
        ok = str(p.get('prediction', '')).strip() == str(p.get('result_1x2', '')).strip()
        hit += 1 if ok else 0
        print(f"  {p['match_date']} {p['match_no']} {p['home_team']}vs{p['away_team']}: "
              f"预测{p.get('prediction')} 赛果{p.get('result_1x2')} {'✅中' if ok else '❌'}")
    if settled:
        print(f'  命中率: {hit}/{len(settled)} = {hit/len(settled)*100:.0f}%')
    else:
        print('  暂无已回填赛果的场次（赛果回填依赖 500 赛果页，赛后更新）')

    print('\n===== 评估结束 =====')
    print('说明：')
    print(' - 「可疑冲突」仅作线索；LLM 每次生成比分有非确定性，需结合 collected_at 与 github_run_id 人工复核。')
    print(' - 本地任务写入不产生审计记录（本地跑旧代码），故本地覆盖表现为终态 collected_at 偏离云端写入。')
    print(' - 5 天试跑结束后据此决定是否暂停本地任务、转为完全云端。')


if __name__ == '__main__':
    main()
