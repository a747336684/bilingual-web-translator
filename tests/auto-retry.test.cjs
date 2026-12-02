// API 1-6 失败自动重新翻译（v1.4.5）回归测试
// 覆盖：非限流错误当场换 API、第一遍失败的段落自动重新翻译、全部轮次失败才标红、
// 重新翻译时重新读取配置（中途填 Key 生效）、取消后不再重试也不标红。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(projectRoot, 'background.js'), 'utf8');

// ---- 假时钟：等待类计时器立即触发并把时钟往前拨；请求超时等长计时器永不触发 ----
let clock = Date.UTC(2026, 9, 21, 12, 0, 0);
const timers = new Map();
let nextTimer = 1;
const fakeSetTimeout = (fn, ms = 0, ...args) => {
  const id = nextTimer++;
  if (ms >= 65000) { timers.set(id, null); return id; }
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
let onNotice = () => {};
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
      sent.push(message);
      if (message.action === 'TRANSLATOR_NOTICE') onNotice(message.text);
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
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  setInterval: () => 0,
  clearInterval: () => {},
  AbortController,
  URL,
  TextEncoder,
  TextDecoder,
  Intl,
  __now: () => clock
});
context.self = context;
context.globalThis = context;
vm.runInContext('Date.now = () => __now();', context);
vm.runInContext(source, context, { filename: 'background.js' });
const read = expression => vm.runInContext(expression, context);

const MODEL = { id: 'gemini-9-flash', family: 'gemini-9-flash', label: 'Gemini 9 Flash', rpm: null, tpm: null, rpd: null };
const okResponse = (url, body) => {
  const ids = Array.from(String(body).matchAll(/p\d+/g), m => m[0]);
  const out = {};
  ids.forEach(id => { out[id] = `译文-${id}`; });
  return {
    ok: true, status: 200, headers: { get: () => null },
    async json() { return { candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] } }] }; },
    async text() { return ''; }
  };
};
const errResponse = (status, text) => ({ ok: false, status, headers: { get: () => null }, async text() { return text; } });
const keyOf = url => url.match(/key=([^&]+)/)[1];

function reset(extra = {}) {
  Object.keys(storageData).forEach(k => delete storageData[k]);
  Object.assign(storageData, { apiKey1: 'K1', activeKeyIndex: '1', selectedModel: 'auto', geminiModels: [MODEL], reviewEnabled: false }, extra);
  sent = [];
  onNotice = () => {};
  read('geminiQuotaBook.cooldownUntil = {}; geminiQuotaBook.minuteHits = {}; geminiQuotaBook.state.exhausted = {}; geminiQuotaBook.state.recheck = {}; geminiQuotaBook.failStreak = {}; geminiQuotaBook.failAt = {}; geminiQuotaBook.busyStreak = {}; geminiQuotaBook.busyAt = {}; geminiQuotaBook.lastPickAt = {}; geminiQuotaBook.state.used = {};');
}
const payloadOf = n => Array.from({ length: n }, (_, i) => ({ id: `p${i}`, text: `hello ${i}` }));
const updates = () => sent.filter(m => m.action === 'UPDATE_TRANSLATION');
const errors = () => updates().filter(m => m.error);
const successIds = () => new Set(updates().filter(m => !m.error).map(m => m.id));

(async () => {
  // ---- 1) 非限流错误（500 / 过载）：当场换下一个 API 调用同一个模型 ----
  reset({ apiKey2: 'K2' });
  const calls = [];
  fetchImpl = async (url, init) => {
    calls.push(keyOf(url));
    return keyOf(url) === 'K1' ? errResponse(503, '{"error":{"message":"The model is overloaded."}}') : okResponse(url, init.body);
  };
  const router = await read('createGeminiRouter')(storageData, '1', 'auto');
  const r1 = await read('sendGeminiWithRouting')([{ id: 'p1', text: 'hi' }], 'zh-CN', 7, router, null);
  assert.equal(r1.ok, true);
  assert.deepEqual(calls, ['K1', 'K2']);

  // ---- 2) 第一遍失败（网络错误 / 超时 / 5xx）→ 自动重新翻译，最终全部译出且从不标红 ----
  reset();
  let failuresLeft = 4;
  fetchImpl = async (url, init) => {
    if (failuresLeft-- > 0) throw new TypeError('Failed to fetch');
    return okResponse(url, init.body);
  };
  await read('processTranslationJobs')(payloadOf(12), 'zh-CN', 7, read('startRun(7)'));
  assert.equal(errors().length, 0, '自动重新翻译成功的段落不应出现失败提示');
  assert.equal(successIds().size, 12);
  assert.ok(sent.some(m => m.action === 'TRANSLATOR_NOTICE' && /自动重新翻译（第 1\/6 轮）/.test(m.text)));
  assert.ok(sent.some(m => m.action === 'TRANSLATOR_NOTICE' && /已自动重新翻译完成/.test(m.text)));

  // 解析失败 / 空响应同样会自动重新翻译
  reset();
  let emptyLeft = 6;
  fetchImpl = async (url, init) => {
    if (emptyLeft-- > 0) return { ok: true, status: 200, headers: { get: () => null }, async json() { return { candidates: [] }; }, async text() { return ''; } };
    return okResponse(url, init.body);
  };
  await read('processTranslationJobs')(payloadOf(5), 'zh-CN', 7, read('startRun(7)'));
  assert.equal(errors().length, 0);
  assert.equal(successIds().size, 5);

  // ---- 3) 一直失败：全部轮次用完才标红，每段只标一次并注明已自动重试 ----
  reset();
  fetchImpl = async () => errResponse(500, 'Internal error');
  await read('processTranslationJobs')(payloadOf(7), 'zh-CN', 7, read('startRun(7)'));
  assert.equal(errors().length, 7);
  assert.equal(new Set(errors().map(m => m.id)).size, 7);
  errors().forEach(m => assert.match(m.error, /^已自动重新翻译 6 轮仍失败：/));
  assert.ok(sent.some(m => m.action === 'TRANSLATOR_NOTICE' && /第 6\/6 轮/.test(m.text)));

  // ---- 4) 没填 Key：不立刻标红；重新翻译时重新读配置，中途填上 Key 就自动接着译 ----
  reset({ apiKey1: '' });
  fetchImpl = async (url, init) => okResponse(url, init.body);
  onNotice = text => { if (/第 2\/6 轮/.test(text)) storageData.apiKey2 = 'K2'; };
  await read('processTranslationJobs')(payloadOf(3), 'zh-CN', 7, read('startRun(7)'));
  assert.equal(errors().length, 0);
  assert.equal(successIds().size, 3);

  // ---- 5) 重试等待期间用户取消：不再请求，也不标红 ----
  reset();
  let requests = 0;
  fetchImpl = async () => { requests += 1; return errResponse(500, 'Internal error'); };
  onNotice = text => { if (/第 2\/6 轮/.test(text)) read('cancelRun(7, { silent: true })'); };
  const run = read('startRun(7)');
  await read('processTranslationJobs')(payloadOf(2), 'zh-CN', 7, run);
  const requestsAtCancel = requests;
  assert.equal(errors().length, 0);
  assert.equal(run.cancelled, true);
  assert.equal(requests, requestsAtCancel);

  console.log('auto-retry tests: ok');
})().catch(error => { console.error(error); process.exit(1); });
