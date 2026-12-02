// 普通 Gemini 最高思考配置回归：模拟 HTTP，无真实调用。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
const AGENT = 'antigravity-preview-09-2026';
const MODEL = 'gemini-3.8-flash';
const URL_BASE = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const translated = '[{"id":1,"text":"你好，世界。"}]';
const copy = value => JSON.parse(JSON.stringify(value));
const completed = (text = translated, id = 'task-1') => ({
  id, status: 'completed', agent: AGENT,
  steps: [{ type: 'model_output', content: [{ type: 'text', text }] }]
});
const response = (data, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get(name) { return headers[name.toLowerCase()] ?? null; } },
  async json() { return copy(data); },
  async text() { return typeof data === 'string' ? data : JSON.stringify(data); }
});

function fixture(initial = {}) {
  const storage = { apiSlotsVersion: 2, ...initial };
  const calls = [];
  const messages = [];
  const timers = new Set();
  let mock = async () => { throw new Error('unexpected mocked request'); };
  const later = (fn, ms) => {
    const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
    timers.add(id);
    return id;
  };
  const clear = id => { timers.delete(id); clearTimeout(id); };
  const chrome = {
    runtime: {
      lastError: null,
      onMessage: { addListener() {} },
      sendMessage(_m, callback) { callback?.(); },
      getPlatformInfo(callback) { callback?.({ os: 'linux' }); }
    },
    commands: { onCommand: { addListener() {} } },
    storage: { local: {
      async get(keys) {
        return Object.fromEntries((Array.isArray(keys) ? keys : Object.keys(storage))
          .filter(key => key in storage).map(key => [key, storage[key]]));
      },
      async set(patch) { Object.assign(storage, patch); }
    } },
    tabs: {
      async query() { return []; },
      sendMessage(_tab, message, callback) { messages.push(message); callback?.(); },
      onRemoved: { addListener() {} }, onUpdated: { addListener() {} }
    },
    scripting: { async executeScript() {} }
  };
  const ctx = vm.createContext({
    chrome, console: { log() {}, warn() {}, error() {}, debug() {}, info() {} },
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
    fetch: async (url, options = {}) => { calls.push({ url, ...options }); return mock(url, options); },
    setTimeout: later, clearTimeout: clear, setInterval, clearInterval,
    AbortController, URL, TextEncoder, TextDecoder, Intl
  });
  ctx.self = ctx;
  ctx.globalThis = ctx;
  vm.runInContext(source, ctx, { filename: 'background.js' });
  return {
    ctx, storage, calls, messages,
    read: expr => vm.runInContext(expr, ctx),
    fetch(fn) { mock = fn; },
    close() { timers.forEach(clearTimeout); timers.clear(); }
  };
}


(async () => {
  const f = fixture();
  let checks = 0;
  try {
    const policies = [
      ['gemini-4-hydrogen', {thinkingLevel:'xhigh'}],
      ['gemini-4-carbon', {thinkingLevel:'high'}],
      ['gemini-4-argon', {thinkingLevel:'high'}],
      ['models/gemini-4-argon', {thinkingLevel:'high'}],
      ['gemini-3.8-flash', {thinkingLevel:'high'}],
      ['gemini-3.6-flash', {thinkingLevel:'high'}],
      ['gemini-3.5-flash', {thinkingLevel:'high'}],
      ['gemini-3.5-flash-lite', {thinkingLevel:'high'}],
      ['gemini-3.1-pro-preview', {thinkingLevel:'high'}],
      ['gemini-3.1-flash-lite', {thinkingLevel:'high'}],
      ['gemini-3-pro-preview', {thinkingLevel:'high'}],
      ['gemini-3-flash-preview', {thinkingLevel:'high'}],
      ['gemini-2.5-pro', {thinkingBudget:32768}],
      ['gemini-2.5-pro-preview-06-05', {thinkingBudget:32768}],
      ['gemini-2.5-flash', {thinkingBudget:24576}],
      ['gemini-2.5-flash-lite', {thinkingBudget:24576}],
      ['gemini-2.0-flash', null],
      ['gemini-3.8-flash-image', null],
      ['gemini-3.8-flash-tts', null],
      ['gemma-3-27b-it', null],
      ['unknown-model', null],
      [AGENT, null],
      [`${AGENT}::gemini-4-argon`, null]
    ];
    for (const [model, expected] of policies) {
      assert.deepEqual(copy(f.read(`getGeminiMaxThinkingConfig(${JSON.stringify(model)})`)), expected, model);
      checks++;
    }
    f.fetch(async () => response({candidates:[{content:{parts:[{thought:true,text:'not translation'},{text:translated}]}}]}));
    for (const [model, expected] of policies.filter(([model]) => model.startsWith('gemini-') && !/image|tts/.test(model))) {
      const result = await f.read(`requestGeminiBatch([{id:"p0",text:"source"}], "zh-CN", "key-1", ${JSON.stringify(model)})`);
      assert.equal(result.rawResult, translated);
      const body = JSON.parse(f.calls.at(-1).body);
      assert.equal(body.reasoning_effort, undefined);
      assert.equal(body.generation_config, undefined);
      assert.deepEqual(body.generationConfig?.thinkingConfig ?? null, expected);
      if (expected) assert.equal(Object.keys(body.generationConfig.thinkingConfig).length,1);
      checks++;
    }
    f.ctx.router = await f.read('createGeminiRouter({apiKey1:"key-1",geminiModels:[{id:"gemini-4-argon",family:"gemini-4-argon"}]}, "1", "gemini-4-argon")');
    await f.read('requestGeminiReviewRaw("REVIEW-MAX",router,null,null)');
    assert.equal(JSON.parse(f.calls.at(-1).body).contents[0].parts[0].text,'REVIEW-MAX');
    assert.deepEqual(JSON.parse(f.calls.at(-1).body).generationConfig.thinkingConfig,{thinkingLevel:'high'});
    checks++;
    await f.read('requestGeminiRaw([{id:"p0",text:"repair"}],"zh-CN",router,null,null)');
    assert.deepEqual(JSON.parse(f.calls.at(-1).body).generationConfig.thinkingConfig,{thinkingLevel:'high'});
    checks++;

    // 不支持 xhigh 才继续探测 high；限流/网络错误不得误标不支持。
    f.fetch(async (_url, options) => {
      const level = JSON.parse(options.body).generationConfig.thinkingConfig.thinkingLevel;
      return level === 'xhigh' ? response({error:{message:'thinking_level xhigh is not supported'}},400) : response({candidates:[]});
    });
    let capability = copy(await f.read('probeThinkingForModel({id:"gemini-3.8-flash"}, "key")'));
    assert.equal(capability.status, 'verified');
    assert.deepEqual(capability.config, {thinkingLevel:'high'});
    f.fetch(async () => response({error:{message:'rate limit'}},429));
    capability = copy(await f.read('probeThinkingForModel({id:"gemini-3.8-flash"}, "key")'));
    assert.equal(capability.status, 'unknown');
    assert.match(capability.reason, /429/);
    f.fetch(async () => response({candidates:[{content:{parts:[{text:translated}]}}]}));
    f.ctx.router = await f.read('createGeminiRouter({apiKey1:"key",geminiModels:[{id:"gemini-3.8-flash",family:"gemini-3.8-flash",thinkingProbe:{status:"verified",config:{thinkingLevel:"medium"}}}]}, "1", "gemini-3.8-flash")');
    await f.read('sendGeminiWithRouting([{id:"p0",text:"source"}],"zh-CN",null,router,null)');
    assert.equal(JSON.parse(f.calls.at(-1).body).generationConfig.thinkingConfig.thinkingLevel, 'medium');
    checks += 3;
  } finally { f.close(); }

  const route = fixture();
  try {
    route.ctx.router = await route.read('createGeminiRouter({apiKey1:"key-1",geminiModels:[{id:"gemini-4-argon",family:"gemini-4-argon"},{id:"gemini-3.8-flash",family:"gemini-3.8-flash"}]}, "1", "gemini-4-argon")');
    route.fetch(async url => url.includes('gemini-4-argon')
      ? response({error:{message:'temporarily overloaded'}},503)
      : response({candidates:[{content:{parts:[{text:translated}]}}]}));
    const result = await route.read('sendGeminiWithRouting([{id:"p0",text:"source"}],"zh-CN",null,router,null)');
    assert.equal(result.ok,true);
    assert.equal(route.calls.length,2);
    route.calls.forEach(call=>assert.deepEqual(JSON.parse(call.body).generationConfig.thinkingConfig,{thinkingLevel:'high'}));
    checks++;
  } finally { route.close(); }
  console.log(`max-thinking tests: ok (${checks} policy/request checks; mocked HTTP only)`);
})().catch(error=>{console.error(error);process.exitCode=1;});
