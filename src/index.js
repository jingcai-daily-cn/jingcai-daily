'use strict';
/**
 * 统一入口：node src/index.js <mode>
 * mode: probe | main0800 | main1130 | supplement1300 | picks1700 | supplement2000
 *
 * 配置来自环境变量（GitHub Actions Secrets 注入）：
 *   CLOUD_ENDPOINT  — 应用 endpoint
 *   CLOUD_ACCESS_KEY — publishableKey（x-wb-webapp-access-key）
 *   TAVILY_API_KEY   — 可选；不配则用 Tavily 官方 keyless 免费模式（已实测可用）
 *   TAVILY_MAX_PER_RUN — 可选，单轮最多检索次数（默认 8，防 keyless 频控）
 */
import { run } from './runner.js';

async function main() {
  const mode = process.argv[2] || 'probe';
  const config = {
    endpoint: process.env.CLOUD_ENDPOINT,
    accessKey: process.env.CLOUD_ACCESS_KEY,
    apiKey: process.env.TAVILY_API_KEY,
    tavilyMaxPerRun: process.env.TAVILY_MAX_PER_RUN,
    tavilyMaxResults: process.env.TAVILY_MAX_RESULTS,
    tavilyContentChars: process.env.TAVILY_CONTENT_CHARS,
    historyStart: process.env.HISTORY_START,
    historyEnd: process.env.HISTORY_END,
  };
  const started = Date.now();
  console.log(`===== 启动 mode=${mode} ${new Date().toISOString()} =====`);
  try {
    const result = await run(mode, config);
    console.log('===== 结果 =====');
    console.log(JSON.stringify(result, null, 2));
    console.log(`===== 完成 耗时 ${((Date.now() - started) / 1000).toFixed(1)}s =====`);
  } catch (e) {
    console.error('===== 失败 =====');
    console.error(e?.stack || String(e));
    process.exitCode = 1;
  }
}

main();
