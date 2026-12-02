// v1.4.7 回归测试：API 1-6 请求负载均衡 + “API 本地”编号迁移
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


const keys6 = { apiKey2: 'K2', apiKey3: 'K3', apiKey4: 'K4', apiKey5: 'K5', apiKey6: 'K6', apiSlotsVersion: 2 };
const count = list => list.reduce((acc, k) => ({ ...acc, [k]: (acc[k] || 0) + 1 }), {});
const watchdog = setTimeout(() => { console.error('balance tests: timeout'); process.exit(1); }, 90000);

(async () => {
  // ---- 1) 6 个 Key 依次请求：轮流打到每个 API，而不是一个用到限流才换 ----
  reset(keys6);
  const seen = [];
  fetchImpl = async (url, init) => { seen.push(keyOf(url)); return okResponse(init.body); };
  let router = await routerFor();
  assert.equal(router.size(), 6);
  for (let i = 0; i < 12; i += 1) {
    const r = await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
    assert.equal(r.ok, true);
  }
  assert.deepEqual(seen, ['K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K1', 'K2', 'K3', 'K4', 'K5', 'K6']);
  assert.ok(!sent.some(m => m.action === 'TRANSLATOR_NOTICE'), '正常轮流分配不弹“已切换”提示');

  // ---- 2) 并发请求同时发出：分散到不同 API ----
  reset(keys6);
  seen.length = 0;
  router = await routerFor();
  await Promise.all(Array.from({ length: 6 }, () => read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null)));
  assert.deepEqual([...seen].sort(), ['K1', 'K2', 'K3', 'K4', 'K5', 'K6']);

  // ---- 3) 模型优先级不变：最高级模型先在 6 个 API 上摊满，才轮到下一个模型 ----
  reset({ ...keys6, geminiModels: [{ ...MODEL, rpm: 2 }, MODEL2] });
  const modelCalls = [];
  fetchImpl = async (url, init) => { modelCalls.push(`${modelOf(url)}@${keyOf(url)}`); return okResponse(init.body); };
  router = await routerFor();
  for (let i = 0; i < 13; i += 1) await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null);
  const top = modelCalls.slice(0, 12);
  assert.ok(top.every(c => c.startsWith('gemini-9-flash@')), '前 12 次都用最高级模型');
  assert.deepEqual(Object.values(count(top.map(c => c.split('@')[1]))), [2, 2, 2, 2, 2, 2], '每个 API 各 2 次（RPM 2）');
  assert.match(modelCalls[12], /^gemini-8-flash@/);

  // ---- 4) 一个 API 限流 / 出错：其余 API 照常分担，不影响别的 ----
  reset(keys6);
  seen.length = 0;
  fetchImpl = async (url, init) => {
    seen.push(keyOf(url));
    return keyOf(url) === 'K2' ? errResponse(500, 'Internal error') : okResponse(init.body);
  };
  router = await routerFor();
  for (let i = 0; i < 6; i += 1) assert.equal((await read('sendGeminiWithRouting')(batch, 'zh-CN', 7, router, null)).ok, true);
  assert.equal(seen.filter(k => k === 'K2').length, 1, 'K2 出错后进入冷却，不再被选中');
  assert.equal(new Set(seen.filter(k => k !== 'K2')).size, 5);

  // ---- 5) API 编号迁移：旧版的 API 4 = 本地服务 → 'local'；新版 4 号是 Gemini Key ----
  const resolve = read('resolveActiveKeyIndex');
  assert.equal(resolve({ activeKeyIndex: '4' }), 'local');
  assert.equal(resolve({ activeKeyIndex: '4', apiSlotsVersion: 2 }), '4');
  assert.equal(resolve({ activeKeyIndex: 'local', apiSlotsVersion: 2 }), 'local');
  assert.equal(resolve({ activeKeyIndex: '6', apiSlotsVersion: 2 }), '6');
  assert.equal(resolve({}), '1');

  // 新版选中 API 4（Gemini）且只填了 Key 4：走 Gemini。
  reset({ apiKey1: '', apiKey4: 'K4', activeKeyIndex: '4', apiSlotsVersion: 2, reviewEnabled: false });
  const urls = [];
  fetchImpl = async (url, init) => { urls.push(url); return okResponse(init.body); };
  await read('processTranslationJobs')(payloadOf(3), 'zh-CN', 7, read('startRun(7)'));
  assert.ok(urls.length > 0 && urls.every(u => u.includes('generativelanguage.googleapis.com') && keyOf(u) === 'K4'));

  // 旧版存的 activeKeyIndex = '4'（没有 apiSlotsVersion）：仍然是本地服务。
  reset({ activeKeyIndex: '4', selectedModel: 'local-model', reviewEnabled: false });
  delete storageData.apiSlotsVersion;
  urls.length = 0;
  fetchImpl = async (url, init) => {
    urls.push(url);
    const body = JSON.parse(init.body);
    const ids = Array.from(String(body.messages[0].content).matchAll(/"id":\s*"(p\d+)"/g), m => m[1]);
    const content = JSON.stringify(ids.map(id => ({ id, text: `本地-${id}` })));
    return { ok: true, status: 200, headers, async json() { return { choices: [{ message: { content } }] }; }, async text() { return content; } };
  };
  await read('processTranslationJobs')(payloadOf(3), 'zh-CN', 7, read('startRun(7)'));
  assert.ok(urls.length > 0 && urls.every(u => u.startsWith('http://127.0.0.1:8787/')), `应走本地服务，实际 ${urls[0]}`);
  assert.equal(finalText().get('p1'), '本地-p1');

  clearTimeout(watchdog);
  console.log('balance tests: ok');
})().catch(error => { console.error(error); process.exit(1); });
