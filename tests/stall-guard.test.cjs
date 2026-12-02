// v1.4.6 回归测试：API 1-6 防卡死（等待有时限、快速换组合、额度用完立即收尾）
// + 探测出的模型可手动删除 / 恢复。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.join(path.resolve(__dirname, '..'), 'background.js'), 'utf8');

// ---- 假时钟：计时器立即触发并把时钟往前拨；hangMode 下请求超时计时器也会触发 ----
let clock = Date.UTC(2026, 9, 21, 12, 0, 0);
let hangMode = false;
const timers = new Map();
let nextTimer = 1;
const fakeSetTimeout = (fn, ms = 0, ...args) => {
  const id = nextTimer++;
  if (ms >= 65000 && !hangMode) { timers.set(id, null); return id; } // 请求超时计时器：正常情况永不触发
  const real = setTimeout(() => { timers.delete(id); clock += ms; fn(...args); }, 0);
  timers.set(id, real);
  return id;
};
const fakeClearTimeout = id => {
  const real = timers.get(id);
  if (real) clearTimeout(real);
  timers.delete(id);
};

const storageData = {};
let sent = [];
let fetchImpl = async () => { throw new Error('fetch mock not configured'); };
const messageListeners = [];

const chromeStub = {
  runtime: {
    lastError: null,
    onMessage: { addListener(fn) { messageListeners.push(fn); } },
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
    sendMessage(_tabId, message, callback) { sent.push(message); if (callback) callback(); },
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
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  setInterval: () => 0,
  clearInterval: () => {},
  AbortController, URL, TextEncoder, TextDecoder, Intl,
  __now: () => clock
});
context.self = context;
context.globalThis = context;
vm.runInContext('Date.now = () => __now();', context);
vm.runInContext(source, context, { filename: 'background.js' });
const read = expression => vm.runInContext(expression, context);
const json = value => JSON.parse(JSON.stringify(value));

const MODEL = { id: 'gemini-9-flash', family: 'gemini-9-flash', label: 'Gemini 9 Flash', version: '9', tier: 'flash', rpm: null, tpm: null, rpd: null };
const MODEL2 = { id: 'gemini-8-flash', family: 'gemini-8-flash', label: 'Gemini 8 Flash', version: '8', tier: 'flash', rpm: null, tpm: null, rpd: null };

const headers = { get: () => null };
const okResponse = (body) => {
  const out = {};
  Array.from(String(body).matchAll(/p\d+/g), m => m[0]).forEach(id => { out[id] = `译文-${id}`; });
  return { ok: true, status: 200, headers, async json() { return { candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }; }, async text() { return ''; } };
};
const errResponse = (status, text) => ({ ok: false, status, headers, async text() { return text; } });
const minuteLimit = retryDelay => errResponse(429, JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota', details: [
  { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '5' }] },
  { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay }] } }));
const dayLimit = () => errResponse(429, JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota', details: [
  { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '20' }] }] } }));
const keyOf = url => url.match(/key=([^&]+)/)[1];

function reset(extra = {}) {
  Object.keys(storageData).forEach(k => delete storageData[k]);
  Object.assign(storageData, { apiKey1: 'K1', activeKeyIndex: '1', selectedModel: 'auto', geminiModels: [MODEL], reviewEnabled: false }, extra);
  sent = [];
  hangMode = false;
  read(`Object.assign(geminiQuotaBook, { cooldownUntil: {}, minuteHits: {}, failStreak: {}, failAt: {}, busyStreak: {}, busyAt: {}, keyBlockedUntil: {}, lastReason: {}, lastPickAt: {}, lastNoticeAt: 0 }); geminiQuotaBook.state.exhausted = {}; geminiQuotaBook.state.recheck = {}; geminiQuotaBook.state.used = {};`);
}
const payloadOf = n => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, text: `hello ${i}` }));
const updates = () => sent.filter(m => m.action === 'UPDATE_TRANSLATION');
const errors = () => updates().filter(m => m.error);
const successIds = () => new Set(updates().filter(m => !m.error).map(m => m.id));
const notices = () => sent.filter(m => m.action === 'TRANSLATOR_NOTICE').map(m => m.text);
const routerFor = (extra = {}) => read('createGeminiRouter')(storageData, '1', 'auto');
const batch = [{ id: 'p1', text: 'hi' }];

(async () => {
  // ---- 1) 所有组合都要冷却很久：不在批次里傻等，立刻返回 blocked ----
  reset();
  let calls = 0;
  fetchImpl = async () => { calls += 1; return minuteLimit('50s'); };
  let t0 = clock;
  let router = await routerFor();
  let r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.blocked, true);
  assert.equal(calls, 1);
  assert.equal(clock - t0, 0, '等不起就不应该睡');
  assert.match(r.message, /所有 API 与模型都在冷却中/);
  assert.ok(r.retryInMs > 45000);

  // ---- 2) 冷却不长：在预算内等，等完继续，页面有提示 ----
  reset();
  calls = 0;
  fetchImpl = async (url, init) => { calls += 1; return calls === 1 ? minuteLimit('20s') : okResponse(init.body); };
  t0 = clock;
  router = await routerFor();
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.equal(calls, 2);
  assert.ok(clock - t0 >= 20000 && clock - t0 < 23000, `实际等了 ${clock - t0}ms`);
  assert.ok(notices().some(text => /所有 API 与模型都在冷却中.*秒后继续/s.test(text)));

  // ---- 3) 连续失败的组合冷却翻倍（8s → 16s → 32s → 上限 60s），成功后清零 ----
  reset();
  router = await routerFor();
  let pick = router.pick();
  assert.deepEqual([1, 2, 3, 4, 5].map(() => router.markFailed(pick)), [8000, 16000, 32000, 60000, 60000]);
  router.markSuccess(pick);
  assert.equal(router.markFailed(pick), 8000);

  // ---- 4) 请求卡住：保留完整 180 秒超时后立刻换下一个 API，且卡住的组合被冷却 ----
  reset({ apiKey2: 'K2' });
  hangMode = true;
  const seen = [];
  fetchImpl = async (url, init) => {
    seen.push(keyOf(url));
    if (keyOf(url) === 'K1') {
      return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    }
    return okResponse(init.body);
  };
  t0 = clock;
  router = await routerFor();
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(seen, ['K1', 'K2']);
  assert.ok(clock - t0 >= read('GEMINI_REQUEST_TIMEOUT_MS') && clock - t0 < read('GEMINI_REQUEST_TIMEOUT_MS') + 2000, `超时后应立刻换组合，实际 ${clock - t0}ms`);
  assert.equal(read('GEMINI_REQUEST_TIMEOUT_MS'), 180000);
  assert.ok(router.book.cooldownUntil['1|gemini-9-flash'] - clock >= 29000, '超时的组合至少冷却 30 秒');
  hangMode = false;

  // 慢模型 175 秒正常返回：不误判超时，也不切 API。
  reset({ apiKey2: 'K2' });
  const slowCalls = [];
  fetchImpl = async (url, init) => { slowCalls.push(keyOf(url)); clock += 175000; return okResponse(init.body); };
  router = await routerFor();
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(slowCalls, ['K1']);

  // HTTP 错误立即返回并切换，不需要等 180 秒；503 没有配额证据不算限流。
  const rate503 = JSON.stringify({ error: { status: 'RESOURCE_EXHAUSTED', message: 'rate limit exceeded' } });
  for (const [status, body, kind] of [
    [429, 'quota exceeded', 'rate_limit'],
    [503, rate503, 'rate_limit'],
    [503, 'The model is overloaded. Please try again later.', 'server_unavailable'],
    [504, 'Gateway timeout', 'server_timeout'],
    [500, 'Internal error', 'server_error']
  ]) {
    reset({ apiKey2: 'K2' });
    fetchImpl = async () => errResponse(status, body);
    const failure = await read('requestGeminiBatch')(batch, 'zh-CN', 'K1', MODEL.id, null);
    assert.equal(failure.errorKind, kind);
    assert.equal(failure.rateLimited, kind === 'rate_limit');
    assert.equal(!!failure.timeout, false);
    const fastCalls = [];
    fetchImpl = async (url, init) => {
      fastCalls.push(keyOf(url));
      return keyOf(url) === 'K1' ? errResponse(status, body) : okResponse(init.body);
    };
    t0 = clock;
    router = await routerFor();
    r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
    assert.equal(r.ok, true);
    assert.deepEqual(fastCalls, ['K1', 'K2']);
    assert.equal(clock - t0, 0, `HTTP ${status} 应立即切换，不等超时`);
    assert.equal(!!router.book.state.exhausted['1|gemini-9-flash'], false);
  }

  // 非本地计时器触发的 AbortError 不能冒充 180 秒超时。
  reset();
  fetchImpl = async () => { throw Object.assign(new Error('connection aborted'), { name: 'AbortError' }); };
  r = await read('requestGeminiBatch')(batch, 'zh-CN', 'K1', MODEL.id, null);
  assert.equal(r.timeout, false);
  assert.equal(r.errorKind, 'network_error');

  // 用户取消仍立即中止，不计为超时 / 限流。
  const cancelledRun = read('startRun(99)');
  read('cancelRun(99, { silent: true })');
  r = await read('requestGeminiBatch')(batch, 'zh-CN', 'K1', MODEL.id, cancelledRun);
  assert.equal(r.cancelled, true);
  assert.equal(r.rateLimited, false);

  // ---- 5) Key 无效：这个 Key 下所有模型一起暂停，之后的请求不再先撞它 ----
  reset({ apiKey2: 'K2', geminiModels: [MODEL, MODEL2] });
  const invalidCalls = [];
  fetchImpl = async (url, init) => {
    invalidCalls.push(keyOf(url));
    return keyOf(url) === 'K1'
      ? errResponse(400, '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}')
      : okResponse(init.body);
  };
  router = await routerFor();
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(invalidCalls, ['K1', 'K2']);
  invalidCalls.length = 0;
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(invalidCalls, ['K2'], 'K1 已被暂停，不再先撞一次');
  assert.ok(router.book.keyBlockedUntil['1'] > clock);

  // 同一模型所有 API 都失败后，当场继续试下一个模型（不用等到下一轮）
  reset({ apiKey2: 'K2', geminiModels: [MODEL, MODEL2] });
  const modelCalls = [];
  fetchImpl = async (url, init) => {
    const model = decodeURIComponent(url.match(/models\/([^:]+):/)[1]);
    modelCalls.push(`${model}@${keyOf(url)}`);
    return model === 'gemini-9-flash' ? errResponse(503, 'overloaded') : okResponse(init.body);
  };
  router = await routerFor();
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(modelCalls, ['gemini-9-flash@K1', 'gemini-9-flash@K2', 'gemini-8-flash@K1']); // v1.4.7：换模型后也挑最空闲的 API
  assert.ok(notices().some(text => /Gemini 9 Flash 在所有 API 上暂时繁忙（高峰期，稍后会自动再试它），已改用 Gemini 8 Flash/.test(text)));

  // ---- 6) 今日额度全部用完：不干等 6 轮，立刻收尾并说明原因 ----
  reset();
  calls = 0;
  fetchImpl = async () => { calls += 1; return dayLimit(); };
  t0 = clock;
  await read('processTranslationJobs')(payloadOf(12), 'zh-CN', 7, read('startRun(7)'));
  assert.equal(errors().length, 12);
  errors().forEach(m => assert.match(m.error, /今日额度都已用完/));
  assert.ok(!notices().some(text => /第 1\/6 轮/.test(text)), '额度用完不该再等重试轮次');
  assert.ok(calls <= 2, `只应该发出第一遍的请求，实际 ${calls}`);
  assert.ok(clock - t0 < 10000, `收尾应该很快，实际 ${clock - t0}ms`);

  // ---- 7) 第一遍全部被冷却挡住：不各自傻等，第 1 轮等到恢复后全部译出，总耗时有界 ----
  reset();
  calls = 0;
  const startAt = clock;
  fetchImpl = async (url, init) => {
    calls += 1;
    return clock - startAt < 50000 ? minuteLimit('50s') : okResponse(init.body);
  };
  await read('processTranslationJobs')(payloadOf(12), 'zh-CN', 7, read('startRun(7)'));
  assert.equal(errors().length, 0);
  assert.equal(successIds().size, 12);
  assert.ok(notices().some(text => /第 1\/6 轮/.test(text)));
  assert.ok(calls <= 6, `请求次数应该很少，实际 ${calls}`);
  assert.ok(clock - startAt < 80000, `总耗时应该接近冷却时间，实际 ${clock - startAt}ms`);
  if (process.env.SHOW_TIMING) console.log(`场景7 总耗时 ${Math.round((clock - startAt) / 1000)}s，请求 ${calls} 次`);

  // ---- 8) 一直失败：总耗时有界（不会转半天），最终标红且原因是真实错误而不是“冷却中” ----
  reset({ apiKey2: 'K2' });
  fetchImpl = async () => errResponse(500, 'Internal error');
  t0 = clock;
  await read('processTranslationJobs')(payloadOf(30), 'zh-CN', 7, read('startRun(7)'));
  assert.equal(errors().length, 30);
  if (process.env.SHOW_TIMING) console.log(`场景8 总耗时 ${Math.round((clock - t0) / 1000)}s`);
  assert.ok(clock - t0 <= 12 * 60000, `总耗时必须有上限，实际 ${Math.round((clock - t0) / 1000)}s`);
  errors().forEach(m => assert.match(m.error, /^已自动重新翻译 \d 轮仍失败：.*HTTP 500/));

  // ---- 9) 删除 / 恢复模型 ----
  const listing = ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.8-flash']
    .map(id => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] }));
  const catalog = json(read(`buildGeminiCatalog(${JSON.stringify([{ index: '1', models: listing }])})`));
  const ids = catalog.models.map(m => m.id);
  assert.equal(ids[0], 'gemini-3.8-flash');

  reset({ geminiModels: catalog.models, selectedModel: 'gemini-3.6-flash' });
  let res = json(await read('removeGeminiModel')('gemini-3.6-flash'));
  assert.equal(res.ok, true);
  assert.equal(res.models.length, ids.length - 1);
  assert.ok(!res.models.some(m => m.id === 'gemini-3.6-flash'));
  assert.equal(storageData.geminiRemovedModels.length, 1);
  assert.equal(storageData.selectedModel, 'auto', '删掉正选着的模型要回到自动');

  // 调度链跳过已删除模型，手动选它也不会把它排到第一
  router = await read('createGeminiRouter')({ ...storageData, selectedModel: 'gemini-3.6-flash' }, '1', 'gemini-3.6-flash');
  assert.ok(!router.chain.some(m => m.family === 'gemini-3.6-flash'));
  assert.equal(router.chain[0].id, 'gemini-3.8-flash');

  // 重新探测不会把它加回来，但“已删除”里保留并刷新
  Object.assign(storageData, { apiKey1: 'K1' });
  fetchImpl = async () => ({ ok: true, status: 200, async json() { return { models: listing }; } });
  const probe = json(await read('probeGeminiModels')());
  assert.equal(probe.ok, true);
  assert.ok(!probe.models.some(m => m.family === 'gemini-3.6-flash'));
  assert.equal(probe.models.length, ids.length - 1);
  assert.equal(probe.removed.length, 1);
  assert.equal(probe.removed[0].family, 'gemini-3.6-flash');

  // 至少保留一个；没有的模型 / 没有已删除的模型都有明确提示
  reset({ geminiModels: [catalog.models[0]] });
  res = json(await read('removeGeminiModel')(catalog.models[0].id));
  assert.equal(res.ok, false);
  assert.match(res.error, /至少要保留一个/);
  res = json(await read('removeGeminiModel')('gemini-nope'));
  assert.equal(res.ok, false);
  res = json(await read('restoreGeminiModels')());
  assert.equal(res.ok, false);

  // 全部探测结果都被删光：给出明确提示而不是空列表
  reset({ geminiModels: catalog.models });
  for (const id of ids.slice(1)) await read('removeGeminiModel')(id);
  assert.equal(storageData.geminiModels.length, 1);
  Object.assign(storageData, { geminiRemovedModels: [...storageData.geminiRemovedModels, ...catalog.models.slice(0, 1)] });
  const allGone = json(await read('probeGeminiModels')());
  assert.equal(allGone.ok, false);
  assert.match(allGone.error, /恢复已删除/);

  // 恢复：放回列表并按最新限额重新排序
  reset({ geminiModels: catalog.models });
  await read('removeGeminiModel')('gemini-3.8-flash');
  await read('removeGeminiModel')('gemini-2.5-flash');
  assert.equal(storageData.geminiRemovedModels.length, 2);
  res = json(await read('restoreGeminiModels')());
  assert.equal(res.ok, true);
  assert.equal(res.restoredCount, 2);
  assert.deepEqual(res.models.map(m => m.id), ids);
  assert.equal(storageData.geminiRemovedModels.length, 0);

  // 消息通道：弹窗通过消息调用
  const call = (request) => new Promise(resolve => {
    const handled = messageListeners.some(fn => fn(request, {}, resolve) === true);
    if (!handled) resolve({ handled: false });
  });
  reset({ geminiModels: catalog.models });
  res = await call({ action: 'REMOVE_GEMINI_MODEL', modelId: 'gemini-3.5-flash-lite' });
  assert.equal(res.ok, true);
  assert.equal(res.removed.length, 1);
  res = await call({ action: 'RESTORE_GEMINI_MODELS' });
  assert.equal(res.ok, true);
  assert.equal(res.models.length, ids.length);

  console.log('stall-guard tests: ok');
})().catch(error => { console.error(error); process.exit(1); });
