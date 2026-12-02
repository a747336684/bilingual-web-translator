// v1.4.7 回归测试：API 1-6 合并审校（审校模型 = API 1-6 默认模型）
// + 高峰期“繁忙”不再判死、学到的 0 限额不落盘、今日限流的组合会定期复查。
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
  Object.assign(storageData, { apiKey1: 'K1', activeKeyIndex: '1', selectedModel: 'auto', geminiModels: [MODEL] }, extra);
  sent = [];
  hangMode = false;
  read(`Object.assign(geminiQuotaBook, { cooldownUntil: {}, minuteHits: {}, failStreak: {}, failAt: {}, busyStreak: {}, busyAt: {}, keyBlockedUntil: {}, lastReason: {}, lastPickAt: {}, lastNoticeAt: 0 }); geminiQuotaBook.state.exhausted = {}; geminiQuotaBook.state.recheck = {}; geminiQuotaBook.state.used = {};`);
}
const payloadOf = n => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, text: `hello ${i}` }));
const updates = () => sent.filter(m => m.action === 'UPDATE_TRANSLATION');
const finalText = () => {
  const out = new Map();
  updates().forEach(m => { if (!m.error) out.set(m.id, m.translatedText); });
  return out;
};
const routerFor = () => read('createGeminiRouter')(storageData, '1', 'auto');
const modelOf = url => decodeURIComponent(url.match(/models\/([^:]+):/)[1]);
const promptOf = init => JSON.parse(init.body).contents[0].parts[0].text;
const isReview = init => promptOf(init).startsWith('QUALITY');
const reviewResponse = init => {
  const prompt = promptOf(init);
  const data = JSON.parse(prompt.slice(prompt.indexOf('[{"batch"')));
  const out = data.flatMap(cell => cell.items.map(item => ({ id: item.id, text: `审校-${item.translation}` })));
  return { ok: true, status: 200, headers, async json() { return { candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }; }, async text() { return ''; } };
};
const busy503 = () => errResponse(503, JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.' } }));
const busy429 = () => errResponse(429, JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'The model is overloaded due to high demand. Please try again later.' } }));
const batch = [{ id: 'p1', text: 'hi' }];
const combo9 = '1|gemini-9-flash';

const watchdog = setTimeout(() => { console.error('review-busy tests: timeout'); process.exit(1); }, 90000);

(async () => {
  // ---- 1) API 1-6 合并审校：默认开启，走 Gemini generateContent，审校模型 = 默认调度出的模型 ----
  reset();
  const calls = [];
  fetchImpl = async (url, init) => {
    assert.ok(url.startsWith('https://generativelanguage.googleapis.com/'), '审校不能走 API 本地');
    calls.push({ model: modelOf(url), review: isReview(init) });
    return isReview(init) ? reviewResponse(init) : okResponse(init.body);
  };
  await read('processTranslationJobs')(payloadOf(12), 'zh-CN', 7, read('startRun(7)'));
  let texts = finalText();
  assert.equal(calls.filter(c => c.review).length, 1, '12 段 = 2 批 = 1 组审校');
  assert.ok(calls.filter(c => c.review).every(c => c.model === 'gemini-9-flash'), '审校沿用 API 1-6 默认模型');
  for (let i = 0; i < 12; i += 1) assert.equal(texts.get(`p${i}`), `审校-译文-p${i}`);
  assert.equal(updates().filter(m => m.error).length, 0);

  // 显式关闭时不审校。
  reset({ reviewEnabled: false });
  calls.length = 0;
  await read('processTranslationJobs')(payloadOf(12), 'zh-CN', 7, read('startRun(7)'));
  assert.equal(calls.filter(c => c.review).length, 0);
  assert.equal(finalText().get('p3'), '译文-p3');

  // 第一遍失败、自动重新翻译救回来的段落也会补审校。
  reset();
  calls.length = 0;
  let failLeft = 4;
  fetchImpl = async (url, init) => {
    calls.push({ model: modelOf(url), review: isReview(init) });
    if (isReview(init)) return reviewResponse(init);
    if (/hello 10/.test(promptOf(init)) && failLeft > 0) { failLeft -= 1; return errResponse(400, 'bad request'); }
    return okResponse(init.body);
  };
  await read('processTranslationJobs')(payloadOf(12), 'zh-CN', 7, read('startRun(7)'));
  texts = finalText();
  assert.equal(calls.filter(c => c.review).length, 2, '第一遍 1 组 + 补回段落 1 组');
  for (let i = 0; i < 12; i += 1) assert.equal(texts.get(`p${i}`), `审校-译文-p${i}`, `p${i} 应被审校`);

  // ---- 2) 高峰期繁忙（503 / 429 high demand）：短冷却，不判今日用完，冷却后回来再试 ----
  reset({ geminiModels: [MODEL, MODEL2] });
  let busyLeft = 1;
  const seq = [];
  fetchImpl = async (url, init) => {
    const model = modelOf(url);
    seq.push(model);
    if (model === 'gemini-9-flash' && busyLeft > 0) { busyLeft -= 1; return busy503(); }
    return okResponse(init.body);
  };
  let router = await routerFor();
  let r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(seq, ['gemini-9-flash', 'gemini-8-flash']);
  const book = () => read('geminiQuotaBook');
  assert.ok(!book().state.exhausted[combo9], '繁忙不算今日用完');
  const cooldown = book().cooldownUntil[combo9] - clock;
  assert.ok(cooldown > 0 && cooldown <= 10000, `繁忙只短暂冷却，实际 ${cooldown}ms`);
  assert.match(book().lastReason[combo9], /繁忙/);
  assert.ok(sent.some(m => m.action === 'TRANSLATOR_NOTICE' && /暂时繁忙/.test(m.text)));

  seq.length = 0;
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.deepEqual(seq, ['gemini-8-flash'], '冷却期间先用别的模型');

  clock += 11000;
  seq.length = 0;
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(seq, ['gemini-9-flash'], '冷却结束后回到最高级模型');

  // 429 但只是 high demand、没有配额证据：同样按繁忙处理；真正的配额 429 仍是限流。
  assert.equal(read('classifyGeminiHttpError')(429, await busy429().text()), 'model_busy');
  assert.equal(read('classifyGeminiHttpError')(429, await dayLimit().text()), 'rate_limit');
  assert.equal(read('classifyGeminiHttpError')(503, await busy503().text()), 'server_unavailable');
  reset({ geminiModels: [MODEL, MODEL2] });
  busyLeft = 1;
  seq.length = 0;
  fetchImpl = async (url, init) => {
    const model = modelOf(url);
    seq.push(model);
    if (model === 'gemini-9-flash' && busyLeft > 0) { busyLeft -= 1; return busy429(); }
    return okResponse(init.body);
  };
  router = await routerFor();
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.ok(!book().state.exhausted[combo9]);
  assert.ok(!storageData.geminiLearnedRateLimits, '繁忙不学习限额');

  // 连续繁忙冷却逐级加长但封顶 60 秒；久未繁忙则重新从 10 秒算。
  reset({ geminiModels: [MODEL, MODEL2] });
  router = await routerFor();
  const pick9 = () => ({ entry: router.keys[0], model: router.chain.find(m => m.id === 'gemini-9-flash'), pickedAt: clock });
  const ladder = [1, 2, 3, 4, 5, 6].map(() => router.markBusy(pick9(), 'busy'));
  assert.deepEqual(ladder, [10000, 20000, 40000, 60000, 60000, 60000]);
  clock += 10 * 60000;
  assert.equal(router.markBusy(pick9(), 'busy'), 10000);

  // ---- 3) 学到的 0 限额不落盘、旧数据里的 0 也不再把模型永久踢出 ----
  reset({
    geminiModels: [{ ...MODEL, rpd: 0, rateSource: 'learned' }, MODEL2],
    geminiLearnedRateLimits: { 'gemini-9-flash': { rpd: 0, at: clock } }
  });
  router = await routerFor();
  assert.ok(router.chain.some(m => m.id === 'gemini-9-flash'), '旧版学到的 0 限额不应把模型永久排除');
  await read('learnGeminiRateLimits')('gemini-9-flash', { rpd: 0, rpm: 5 });
  assert.equal(storageData.geminiLearnedRateLimits['gemini-9-flash'].rpm, 5);
  assert.equal(storageData.geminiLearnedRateLimits['gemini-9-flash'].rpd, 0, '旧值保持原样，但不会写入新的 0');
  await read('learnGeminiRateLimits')('gemini-8-flash', { rpd: 0 });
  assert.ok(!storageData.geminiLearnedRateLimits['gemini-8-flash'], '0 不落盘');

  // ---- 4) 今日限流（RPD 20）：先换模型，若干分钟后自动复查，成功即恢复 ----
  reset({ geminiModels: [MODEL, MODEL2] });
  let dayBlocked = true;
  seq.length = 0;
  fetchImpl = async (url, init) => {
    const model = modelOf(url);
    seq.push(model);
    if (model === 'gemini-9-flash' && dayBlocked) return dayLimit();
    return okResponse(init.body);
  };
  router = await routerFor();
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(seq, ['gemini-9-flash', 'gemini-8-flash']);
  assert.ok(book().state.exhausted[combo9] > clock, '今日限流先标记');
  assert.ok(book().state.recheck[combo9] && book().state.recheck[combo9].at - clock <= 30 * 60000, '安排了复查');

  seq.length = 0;
  await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.deepEqual(seq, ['gemini-8-flash'], '复查时间未到先不打扰');

  // 复查时间到但仍限流：继续用别的模型，再往后排复查。
  clock = book().state.recheck[combo9].at + 1000;
  seq.length = 0;
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(seq, ['gemini-9-flash', 'gemini-8-flash']);
  assert.ok(book().state.recheck[combo9].at > clock, '再次安排复查');

  // 额度回来了（或者之前只是误判）：复查成功立即恢复使用。
  clock = book().state.recheck[combo9].at + 1000;
  dayBlocked = false;
  seq.length = 0;
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(seq, ['gemini-9-flash']);
  assert.ok(!book().state.exhausted[combo9], '复查成功后解除标记');
  assert.ok(!book().state.recheck[combo9]);

  // ---- 5) 升级迁移：旧版记下的“今日不可用”没有复查时间 → 装上新版后马上复查一次 ----
  reset({ geminiModels: [MODEL, MODEL2] });
  const today = read('geminiQuotaDay()');
  storageData.geminiQuotaState = { day: today, used: { [combo9]: 3 }, exhausted: { [combo9]: clock + 8 * 3600000 } };
  read('geminiQuotaBook.loaded = false;');
  seq.length = 0;
  fetchImpl = async (url, init) => { seq.push(modelOf(url)); return okResponse(init.body); };
  router = await routerFor();
  r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  assert.equal(r.ok, true);
  assert.deepEqual(seq, ['gemini-9-flash'], '旧版遗留的今日不可用标记应立即复查');
  assert.ok(!book().state.exhausted[combo9]);

  // ---- 6) 旧版探测时因学到 0 被排除的模型，不用重新探测也会回到调度链（按 RPD 优先级） ----
  reset({
    geminiModels: [MODEL2],
    geminiExcludedModels: [{ ...MODEL, id: 'gemini-3.8-flash', family: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', rpd: 0, rpm: 0, rateSource: 'learned' }],
    geminiLearnedRateLimits: { 'gemini-3.8-flash': { rpd: 0, rpm: 0, at: clock } }
  });
  router = await routerFor();
  assert.equal(router.chain[0].id, 'gemini-3.8-flash', '3.8 Flash（RPD 20）回到第一优先');
  assert.equal(router.chain[0].rpd, 20);
  // 导入表 / 内置快照里确实为 0 的仍然排除。
  reset({ geminiModels: [MODEL2], geminiExcludedModels: [{ ...MODEL, rpd: 0, rateSource: 'import' }] });
  router = await routerFor();
  assert.ok(!router.chain.some(m => m.id === 'gemini-9-flash'));

  clearTimeout(watchdog);
  console.log('review-busy tests: ok');
})().catch(error => { console.error(error); process.exit(1); });
