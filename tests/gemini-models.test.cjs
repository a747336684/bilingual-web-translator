// API 1-6 模型探测 + 限额调度（v1.5.0）回归测试
// 覆盖：Text-out 过滤、AI Studio 限额表解析、RPD 少 → 最新排序、429 解析、
// 同模型先换 API / 全部 API 限流才换模型、每日额度用完跳过、探测流程。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(projectRoot, 'background.js'), 'utf8');

const storageData = {};
let sentMessages = [];
let fetchImpl = async () => { throw new Error('fetch mock not configured'); };

const chromeStub = {
  runtime: {
    lastError: null,
    onMessage: { addListener() {} },
    sendMessage(_message, callback) { if (callback) callback(); },
    getPlatformInfo(callback) { if (callback) callback({ os: 'linux' }); }
  },
  commands: { onCommand: { addListener() {} } },
  storage: {
    local: {
      async get(keys) {
        if (!Array.isArray(keys)) return { ...storageData };
        return Object.fromEntries(keys.filter(key => key in storageData).map(key => [key, storageData[key]]));
      },
      async set(patch) { Object.assign(storageData, patch); }
    }
  },
  tabs: {
    async query() { return []; },
    sendMessage(_tabId, message, callback) {
      sentMessages.push(message);
      if (callback) callback();
    },
    onRemoved: { addListener() {} },
    onUpdated: { addListener() {} }
  },
  scripting: { async executeScript() {} }
};

const context = vm.createContext({
  console: { log() {}, warn() {}, error() {}, debug() {}, info() {} },
  chrome: chromeStub,
  crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
  fetch: (...args) => fetchImpl(...args),
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  AbortController,
  URL,
  TextEncoder,
  TextDecoder
});
context.self = context;
context.globalThis = context;
context.Intl = Intl;
vm.runInContext(source, context, { filename: 'background.js' });

const read = expression => vm.runInContext(expression, context);

(async () => {
  // ---- 1) Text-out 过滤与系列归并 ----
  const fam = id => { const r = read(`parseGeminiFamily(${JSON.stringify(id)})`); return r ? r.family : null; };
  assert.equal(fam('models/gemini-2.0-flash-001'), 'gemini-2-flash');
  assert.equal(fam('models/gemini-2.5-flash-preview-09-2025'), 'gemini-2.5-flash');
  assert.equal(fam('models/gemini-2.5-flash-lite'), 'gemini-2.5-flash-lite');
  assert.equal(fam('models/gemini-4-argon'), 'gemini-4-argon');
  ['models/gemini-2.5-flash-preview-tts', 'models/gemini-2.5-flash-image', 'models/gemini-embedding-001',
    'models/gemini-2.5-flash-native-audio-preview-09-2025', 'models/gemma-3-27b-it', 'models/gemini-flash-latest',
    'models/gemini-robotics-er-1.5-preview', 'models/gemini-2.5-computer-use-preview-10-2025', 'models/gemini-live-2.5-flash']
    .forEach(id => assert.equal(fam(id), null, id));
  assert.equal(read('geminiFamilyFromDisplayName("Gemini 3.1 Flash Lite")'), 'gemini-3.1-flash-lite');

  // ---- 2) AI Studio 限额表解析（含“已用 / 上限”与其他分类干扰） ----
  const table = `Model\tCategory\tRPM\tTPM\tRPD
Antigravity\tAgents\t0 / 60\t0 / 100K\t0 / 1K
Gemini 2.5 Flash Preview TTS\tMulti-modal generative models\t0 / 3\t0 / 10K\t0 / 15
Gemini 2.5 Flash\tText-out models\t0 / 5\t0 / 250K\t3 / 20
Gemini 3.8 Flash\nText-out models\n0 / 5\n0 / 250K\n0 / 25
Gemini 3.1 Flash Lite\tText-out models\t0 / 15\t0 / 250K\t0 / 500
Gemini 2.5 Pro\tText-out models\t0 / 0\t0 / 0\t0 / 0`;
  const parsed = JSON.parse(JSON.stringify(read(`parseAiStudioRateTable(${JSON.stringify(table)})`)));
  assert.deepEqual(parsed['gemini-2.5-flash'], { rpm: 5, tpm: 250000, rpd: 20 });
  assert.deepEqual(parsed['gemini-3.8-flash'], { rpm: 5, tpm: 250000, rpd: 25 });
  assert.deepEqual(parsed['gemini-3.1-flash-lite'], { rpm: 15, tpm: 250000, rpd: 500 });
  assert.deepEqual(parsed['gemini-2.5-pro'], { rpm: 0, tpm: 0, rpd: 0 });
  assert.equal(Object.keys(parsed).length, 4);

  // ---- 3) 目录：排除额度 0，按 RPD 少 → 最新排序 ----
  const listing = ['gemini-2.0-flash', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro', 'gemini-3-flash-preview',
    'gemini-3.1-pro-preview', 'gemini-3.1-flash-lite', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash',
    'gemini-4-argon', 'gemini-2.5-flash-preview-tts', 'text-embedding-004']
    .map(id => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] }));
  const catalog = JSON.parse(JSON.stringify(read(`buildGeminiCatalog(${JSON.stringify([{ index: '1', models: listing }])})`)));
  assert.deepEqual(catalog.models.map(m => m.id), [
    'gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3-flash-preview', 'gemini-2.5-flash', 'gemini-2.5-flash-lite',
    'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'
  ]);
  assert.deepEqual(catalog.excluded.map(m => m.family).sort(),
    ['gemini-2-flash', 'gemini-2.5-pro', 'gemini-3.1-pro', 'gemini-4-argon']);
  assert.equal(catalog.models[0].rpm, 5);

  // 导入值比内置新：3.8 Flash 改成 RPD 25 后排到 RPD 20 档之后。
  const withImport = JSON.parse(JSON.stringify(read(`buildGeminiCatalog(${JSON.stringify([{ index: '1', models: listing }])}, { imported: ${JSON.stringify(parsed)}, importedAt: Date.now() })`)));
  assert.equal(withImport.models.find(m => m.id === 'gemini-3.8-flash').rpd, 25);
  assert.equal(withImport.models[0].id, 'gemini-3.6-flash');
  assert.equal(withImport.models.find(m => m.id === 'gemini-2.5-flash').rpdEstimated, false);

  // ---- 4) 429 解析 ----
  const dayBody = JSON.stringify({ error: { code: 429, message: 'Quota exceeded', status: 'RESOURCE_EXHAUSTED', details: [
    { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] },
    { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '38s' }] } });
  const dayInfo = JSON.parse(JSON.stringify(read(`parseGeminiQuotaError(${JSON.stringify(dayBody)})`)));
  assert.equal(dayInfo.scope, 'day');
  assert.equal(dayInfo.limits.rpd, 20);
  assert.equal(dayInfo.retryDelayMs, 38000);
  const minuteBody = dayBody.replace('PerDay', 'PerMinute').replace('"20"', '"5"');
  const minuteInfo = JSON.parse(JSON.stringify(read(`parseGeminiQuotaError(${JSON.stringify(minuteBody)})`)));
  assert.equal(minuteInfo.scope, 'minute');
  assert.equal(minuteInfo.limits.rpm, 5);

  // ---- 5) 调度：同模型先换 API，全部 API 限流才换下一个模型 ----
  Object.assign(storageData, {
    apiKey1: 'K1', apiKey2: 'K2', apiKey3: 'K3', activeKeyIndex: '1', selectedModel: 'auto',
    geminiModels: catalog.models.filter(m => ['gemini-3.8-flash', 'gemini-3.1-flash-lite'].includes(m.id))
  });
  const calls = [];
  fetchImpl = async (url) => {
    const model = decodeURIComponent(url.match(/models\/([^:]+):/)[1]);
    const key = url.match(/key=([^&]+)/)[1];
    calls.push(`${model}@${key}`);
    if (model === 'gemini-3.8-flash') {
      return { ok: false, status: 429, headers: { get: () => null }, async text() { return minuteBody; } };
    }
    return {
      ok: true, status: 200, headers: { get: () => null },
      async json() { return { candidates: [{ content: { parts: [{ text: '{"p1":"你好"}' }] } }] }; },
      async text() { return ''; }
    };
  };
  const router = await read('createGeminiRouter')(storageData, '1', 'auto');
  const result = await read('sendGeminiWithRouting')([{ id: 'p1', text: 'hello' }], 'zh-CN', 7, router, null);
  assert.equal(result.ok, true);
  // v1.4.7 负载均衡：换模型后同样挑最空闲的 API（三个 Key 负载相同 → 最久没被选中的 K1）。
  assert.deepEqual(calls, ['gemini-3.8-flash@K1', 'gemini-3.8-flash@K2', 'gemini-3.8-flash@K3', 'gemini-3.1-flash-lite@K1']);
  assert.ok(sentMessages.some(m => m.action === 'TRANSLATOR_NOTICE' && /Gemini 3.8 Flash 在所有 API 上都已限流/.test(m.text)));

  // 每日限流被记成“今日用完”，下一次直接跳过，不再浪费请求。
  calls.length = 0;
  fetchImpl = async (url) => {
    const model = decodeURIComponent(url.match(/models\/([^:]+):/)[1]);
    calls.push(model);
    return { ok: false, status: 429, headers: { get: () => null }, async text() { return dayBody; } };
  };
  const router2 = await read('createGeminiRouter')({ ...storageData, apiKey2: '', apiKey3: '' }, '1', 'auto');
  router2.book.cooldownUntil = {};
  const r2 = await read('sendGeminiWithRouting')([{ id: 'p1', text: 'hello' }], 'zh-CN', 7, router2, null);
  assert.equal(r2.exhausted, true);
  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.1-flash-lite']);

  // 手动选具体模型：它排第一，其余仍按优先级兜底。
  const chain = JSON.parse(JSON.stringify(read(`buildGeminiModelChain(${JSON.stringify(catalog.models)}, 'gemini-3.1-flash-lite')`)));
  assert.equal(chain[0].id, 'gemini-3.1-flash-lite');
  assert.equal(chain[1].id, 'gemini-3.8-flash');

  // ---- 6) 探测：models.list + 合并限额 ----
  Object.keys(storageData).forEach(k => delete storageData[k]);
  Object.assign(storageData, { apiKey1: 'K1', apiKey3: 'BAD', activeKeyIndex: '1', selectedModel: 'gemini-9-flash', geminiRateImportText: table, geminiRateImportAt: Date.now() });
  fetchImpl = async (url) => {
    if (url.includes('key=BAD')) return { ok: false, status: 400, async text() { return JSON.stringify({ error: { message: 'API key not valid.' } }); } };
    return { ok: true, status: 200, async json() { return { models: listing }; } };
  };
  const probe = JSON.parse(JSON.stringify(await read('probeGeminiModels')()));
  assert.equal(probe.ok, true);
  assert.equal(probe.models[0].id, 'gemini-3.6-flash');
  assert.equal(probe.importedCount, 4);
  assert.deepEqual(probe.keyStatus.map(k => [k.index, k.ok]), [['1', true], ['3', false]]);
  assert.equal(storageData.selectedModel, 'auto');
  assert.equal(storageData.geminiModels.length, 7);

  console.log('gemini-models tests: ok');
})().catch(error => { console.error(error); process.exit(1); });
