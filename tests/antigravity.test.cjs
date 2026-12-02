// Antigravity 智能体回归：全部使用模拟 HTTP，不访问网络、不产生 API 费用。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const source = fs.readFileSync(path.resolve(__dirname, '../background.js'), 'utf8');
const AGENT = 'antigravity-preview-09-2026';
const MODEL = 'gemini-4-hydrogen';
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

async function request(f, options = {}, model = AGENT) {
  f.ctx.testOptions = options;
  return f.read(`requestGeminiBatch([{id:1,text:"Hello world."}], "zh-CN", "test-key", ${JSON.stringify(model)}, null, testOptions)`);
}

let count = 0;
async function test(name, fn, initial = {}) {
  const f = fixture(initial);
  try {
    await fn(f);
    count += 1;
  } catch (error) {
    error.message = `${name}: ${error.message}`;
    throw error;
  } finally { f.close(); }
}

(async () => {
  await test('explicit agent and model config', async f => {
    const body = copy(f.read('buildAntigravityRequest("翻译测试")'));
    assert.equal(body.agent, AGENT);
    assert.equal(body.agent_config.type, 'antigravity');
    assert.equal(body.agent_config.model, MODEL);
    assert.equal(body.agent_config.max_total_tokens, 65536);
    assert.equal(body.background, true);
    assert.equal(body.store, true);
    assert.equal(body.environment, 'remote');
    assert.deepEqual(body.tools, []);
    assert.equal(body.input, '翻译测试');
    ['model', 'contents', 'generation_config', 'response_format', 'temperature', 'max_output_tokens']
      .forEach(key => assert.equal(body[key], undefined, key));
  });

  await test('agent-only chain, separate unknown limits', async f => {
    const chain = copy(f.read(`buildGeminiModelChain([{id:"gemini-3.8-flash",family:"gemini-3.8-flash",rpm:5,rpd:20}], "${AGENT}")`));
    assert.equal(chain.length, 1);
    assert.equal(chain[0].id, AGENT);
    assert.equal(chain[0].rpm, null);
    assert.equal(chain[0].rpd, null);
    assert.match(chain[0].label, /Gemini 4 Hydrogen/);
    const auto = copy(f.read(`buildGeminiModelChain([{id:"${AGENT}",family:"${AGENT}"}], "auto")`));
    assert.ok(auto.length > 0);
    assert.ok(auto.every(item => item.id !== AGENT));
  });

  await test('all six key slots support the agent without model-list permissions', async f => {
    f.ctx.stored = Object.fromEntries([1, 2, 3, 4, 5, 6].map(i => [`apiKey${i}`, `key-${i}`]));
    f.ctx.stored.geminiModels = [{ id: MODEL, family: MODEL, probedKeys: ['1', '2'], keys: ['1'] }];
    f.ctx.router = await f.read(`createGeminiRouter(stored, "1", "${AGENT}")`);
    assert.equal(f.ctx.router.size(), 6);
    assert.equal(f.ctx.router.capacity(), 6);
    const picked = [];
    for (let i = 0; i < 6; i++) {
      const pick = f.ctx.router.pick();
      picked.push(pick.entry.index);
      assert.equal(pick.model.id, `${AGENT}::${MODEL}`);
      f.ctx.router.markUnavailable(pick);
    }
    assert.equal(new Set(picked).size, 6);
    assert.equal(f.ctx.router.pick().entry, null);
    assert.match(f.read('geminiExhaustedMessage(router)'), /未改用普通模型/);
  });

  await test('user-selected underlying model reaches agent translation and review', async f => {
    f.ctx.router = await f.read(`createGeminiRouter({apiKey1:"key",antigravityModel:"gemini-3.8-flash"}, "1", "${AGENT}")`);
    f.fetch(async () => response(completed()));
    await f.read('requestGeminiReviewRaw("REVIEW", router, null, null)');
    assert.equal(JSON.parse(f.calls[0].body).agent_config.model, 'gemini-3.8-flash');
    assert.equal(JSON.parse(f.calls[0].body).generation_config, undefined);
  });

  await test('final model output excludes source, thoughts and tool results', async f => {
    f.ctx.data = {
      status: 'completed', steps: [
        { type: 'user_input', content: [{ type: 'text', text: 'SOURCE' }] },
        { type: 'model_output', content: [{ type: 'text', text: 'progress report' }] },
        { type: 'thought', content: [{ type: 'text', text: 'THINKING' }] },
        { type: 'function_result', content: [{ type: 'text', text: 'TOOL' }] },
        { type: 'model_output', content: [
          { type: 'thought', text: 'SECRET' },
          { type: 'text', thought: true, text: 'ALSO SECRET' },
          { type: 'text', text: translated }
        ] }
      ]
    };
    assert.equal(f.read('extractAntigravityText(data)'), translated);
    assert.equal(f.read('extractAntigravityText({output_text:"flat"})'), 'flat');
    assert.equal(f.read('extractAntigravityText({outputs:[{type:"text",text:"old"}]})'), 'old');
    assert.equal(f.read('extractAntigravityText({steps:[{type:"function_result",text:"not output"}]})'), '');
  });

  await test('immediate completion uses official endpoint and explicit model', async f => {
    f.fetch(async () => response(completed()));
    const result = await request(f);
    assert.equal(result.ok, true);
    assert.equal(result.rawResult, translated);
    assert.equal(result.baseModel, MODEL);
    assert.equal(f.calls.length, 1);
    const call = f.calls[0];
    assert.equal(call.url, URL_BASE);
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['x-goog-api-key'], 'test-key');
    assert.equal(call.headers['Api-Revision'], '2026-05-20');
    assert.ok(!call.url.includes('test-key'));
    assert.equal(JSON.parse(call.body).agent_config.model, MODEL);
  });

  await test('poll until completed without re-creating task', async f => {
    let polls = 0;
    f.fetch(async (_url, options) => options.method === 'POST'
      ? response({ id: 'task-1', status: 'in_progress' })
      : response(++polls < 2 ? { id: 'task-1', status: 'in_progress' } : completed()));
    const result = await request(f, { pollIntervalMs: 1 });
    assert.equal(result.rawResult, translated);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
    assert.equal(f.calls.filter(call => call.method === 'GET').length, 2);
    assert.ok(f.calls.slice(1).every(call => call.url === `${URL_BASE}/task-1`));
  });

  await test('transient poll network and 503 errors retry same task', async f => {
    let polls = 0;
    f.fetch(async (_url, options) => {
      if (options.method === 'POST') return response({ id: 'task-1', status: 'in_progress' });
      polls += 1;
      if (polls === 1) throw new Error('temporary disconnect');
      if (polls === 2) return response({ error: { message: 'temporary unavailable' } }, 503);
      return response(completed());
    });
    const result = await request(f, { pollIntervalMs: 1 });
    assert.equal(result.ok, true);
    assert.equal(polls, 3);
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1);
  });

  await test('creation quota error keeps quota metadata', async f => {
    f.fetch(async () => response({ error: {
      code: 429, message: 'quota exceeded', details: [{
        '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
        violations: [{ quotaId: 'RequestsPerDay', quotaValue: '20' }]
      }]
    } }, 429, { 'retry-after': '2' }));
    const result = await request(f);
    assert.equal(result.rateLimited, true);
    assert.equal(result.quota.scope, 'day');
    assert.equal(result.retryAfterMs, 2000);
  });

  await test('failed interaction retains service quota classification', async f => {
    f.fetch(async () => response({ id: 'task-1', status: 'failed', error: {
      status: 'RESOURCE_EXHAUSTED', message: 'quota exceeded per day'
    } }));
    const result = await request(f);
    assert.equal(result.ok, false);
    assert.equal(result.rateLimited, true);
    assert.equal(result.quota.scope, 'day');
    assert.equal(f.calls.length, 1);
  });

  for (const status of ['incomplete', 'cancelled']) {
    await test(`${status} is not accepted as a complete translation`, async f => {
      f.fetch(async () => response({ ...completed(), status }));
      const result = await request(f);
      assert.equal(result.ok, false);
      assert.equal(result.errorKind, `agent_${status}`);
      assert.equal(f.calls.length, 1);
    });
  }

  await test('requires_action is rejected and remote task is cancelled', async f => {
    f.fetch(async url => response(url.endsWith('/cancel')
      ? { id: 'task-1', status: 'cancelled' } : { id: 'task-1', status: 'requires_action' }));
    const result = await request(f);
    assert.equal(result.errorKind, 'agent_requires_action');
    assert.equal(f.calls.length, 2);
    assert.equal(f.calls[1].url, `${URL_BASE}/task-1/cancel`);
    assert.equal(f.calls[1].signal.aborted, false);
  });

  await test('empty final output is a failure', async f => {
    f.fetch(async () => response(completed('')));
    const result = await request(f);
    assert.equal(result.ok, false);
    assert.equal(result.errorKind, 'empty_response');
  });

  await test('unknown status is rejected and cleanup attempted', async f => {
    f.fetch(async url => response({ id: 'task-1', status: url.endsWith('/cancel') ? 'cancelled' : 'unexpected' }));
    const result = await request(f);
    assert.equal(result.errorKind, 'agent_protocol_error');
    assert.equal(f.calls.length, 2);
  });

  await test('timeout aborts fetch and separately cancels known remote task', async f => {
    f.fetch(async (url, options) => {
      if (url.endsWith('/cancel')) return response({ status: 'cancelled' });
      if (options.method === 'POST') return response({ id: 'task-1', status: 'in_progress' });
      return new Promise((_resolve, reject) => {
        const fail = () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); };
        if (options.signal.aborted) fail();
        else options.signal.addEventListener('abort', fail, { once: true });
      });
    });
    const result = await request(f, { timeoutMs: 20, pollIntervalMs: 1 });
    assert.equal(result.timeout, true);
    const cancel = f.calls.find(call => call.url.endsWith('/cancel'));
    assert.ok(cancel);
    assert.equal(cancel.signal.aborted, false);
  });

  await test('page cancellation interrupts polling wait and cancels server task', async f => {
    f.ctx.run = f.read('startRun(7)');
    f.fetch(async url => {
      if (url.endsWith('/cancel')) return response({ status: 'cancelled' });
      setTimeout(() => f.read('cancelRun(7)'), 5);
      return response({ id: 'task-1', status: 'in_progress' });
    });
    const result = await f.read(`requestGeminiBatch([{id:1,text:"Hello"}], "zh-CN", "test-key", "${AGENT}", run)`);
    assert.equal(result.cancelled, true);
    assert.equal(f.calls.filter(call => call.method === 'GET').length, 0);
    assert.equal(f.calls[1].url, `${URL_BASE}/task-1/cancel`);
    assert.equal(f.ctx.run.controllers.size, 0);
  });

  await test('already-cancelled run never creates a task', async f => {
    f.ctx.run = { cancelled: true };
    const result = await f.read(`requestGeminiBatch([], "zh-CN", "test-key", "${AGENT}", run)`);
    assert.equal(result.cancelled, true);
    assert.equal(f.calls.length, 0);
  });

  await test('review uses same agent and explicit base model', async f => {
    f.ctx.router = await f.read(`createGeminiRouter({apiKey1:"key-1"}, "1", "${AGENT}")`);
    f.fetch(async () => response(completed()));
    const text = await f.read('requestGeminiReviewRaw("REVIEW-PROMPT", router, null, null)');
    assert.equal(text, translated);
    const body = JSON.parse(f.calls[0].body);
    assert.equal(body.input, 'REVIEW-PROMPT');
    assert.equal(body.agent, AGENT);
    assert.equal(body.agent_config.model, MODEL);
  });

  await test('translation parser accepts agent output and delivers matching IDs', async f => {
    f.ctx.router = await f.read(`createGeminiRouter({apiKey1:"key-1"}, "1", "${AGENT}")`);
    f.ctx.translated = f.read('new Map()');
    f.fetch(async () => response(completed('[{"id":"p0","text":"你好，世界。"}]')));
    const failures = await f.read('executeGeminiTranslation([{id:"p0",text:"Hello world."}], "zh-CN", 7, router, null, {collectFailures:true,translated})');
    assert.equal(failures.length, 0, JSON.stringify(failures));
    assert.equal(f.ctx.translated.get('p0'), '你好，世界。');
    assert.ok(f.messages.some(message => message.action === 'UPDATE_TRANSLATION' && message.id === 'p0'));
    assert.equal(JSON.parse(f.calls[0].body).agent_config.model, MODEL);
  });

  await test('key failover never switches to a plain Gemini model', async f => {
    f.ctx.router = await f.read(`createGeminiRouter({apiKey1:"key-1",apiKey6:"key-6",geminiModels:[{id:"gemini-3.5-flash"}]}, "1", "${AGENT}")`);
    f.fetch(async (_url, options) => options.headers['x-goog-api-key'] === 'key-1'
      ? response({ error: { code: 429, message: 'quota exceeded per day' } }, 429)
      : response(completed()));
    const result = await f.read('sendGeminiWithRouting([{id:1,text:"Hello"}], "zh-CN", null, router, null)');
    assert.equal(result.ok, true);
    assert.equal(result.pick.entry.index, '6');
    assert.equal(f.calls.length, 2);
    f.calls.forEach(call => {
      assert.equal(call.url, URL_BASE);
      assert.equal(JSON.parse(call.body).agent_config.model, MODEL);
    });
  });

  await test('all unsupported keys stop without ordinary-model fallback', async f => {
    f.ctx.router = await f.read(`createGeminiRouter({apiKey1:"key-1",apiKey2:"key-2",geminiModels:[{id:"gemini-3.5-flash"}]}, "1", "${AGENT}")`);
    f.fetch(async () => response({ error: { message: 'agent not found' } }, 404));
    const result = await f.read('sendGeminiWithRouting([{id:1,text:"Hello"}], "zh-CN", null, router, null)');
    assert.equal(result.exhausted, true);
    assert.match(result.message, /未改用普通模型/);
    assert.equal(f.calls.length, 2);
    assert.ok(f.calls.every(call => call.url === URL_BASE));
  });

  await test('ordinary model probe does not reset selected agent', async f => {
    f.fetch(async url => {
      if (url.includes(':generateContent')) return response({candidates:[]});
      assert.ok(url.includes('/v1beta/models?'));
      return response({ models: [{ name: `models/${MODEL}`, supportedGenerationMethods: ['generateContent'] }] });
    });
    const result = await f.read('probeGeminiModels()');
    assert.equal(result.ok, true);
    assert.equal(f.storage.selectedModel, AGENT);
    assert.ok(!f.calls.some(call => call.url === URL_BASE && call.method === 'POST'));
    assert.ok(f.calls.some(call => call.url.includes(':generateContent')));
  }, { apiKey1: 'key-1', activeKeyIndex: '1', selectedModel: AGENT });

  await test('ordinary Gemini keeps endpoint and uses highest thinking', async f => {
    f.fetch(async () => response({ candidates: [{ content: { parts: [{ text: translated }] } }] }));
    const result = await request(f, {}, MODEL);
    assert.equal(result.rawResult, translated);
    assert.ok(f.calls[0].url.includes(`/models/${MODEL}:generateContent?key=test-key`));
    const body = JSON.parse(f.calls[0].body);
    assert.deepEqual(Object.keys(body), ['contents', 'generationConfig']);
    assert.deepEqual(body.generationConfig, { thinkingConfig: { thinkingLevel: 'xhigh' } });
    assert.equal(body.agent, undefined);
  });


  const AGENT4 = `${AGENT}::gemini-4-argon`;
  await test('Gemini 4 agent profile is fixed and isolated', async f => {
    const chain = copy(f.read(`buildGeminiModelChain([{id:"gemini-3.8-flash"}], "${AGENT4}")`));
    assert.equal(chain.length, 1);
    assert.equal(chain[0].id, AGENT4);
    assert.equal(chain[0].rpm, null);
    const body = copy(f.read(`buildAntigravityRequest("test", "${AGENT4}")`));
    assert.equal(body.agent, AGENT);
    assert.equal(body.agent_config.model, 'gemini-4-argon');
    assert.equal(body.agent_config.thinking_level, undefined);
    assert.equal(body.generation_config, undefined);
    const auto = copy(f.read(`buildGeminiModelChain([{id:"${AGENT4}",family:"${AGENT4}"}], "auto")`));
    assert.ok(auto.every(item => !item.id.includes('antigravity')));
  });

  await test('Gemini 4 creates the same official agent with a different underlying model', async f => {
    f.fetch(async () => response({ ...completed(), agent_config: { type: 'antigravity', model: 'gemini-4-argon' } }));
    const result = await request(f, {}, AGENT4);
    assert.equal(result.ok, true);
    assert.equal(result.requestedModel, 'gemini-4-argon');
    assert.equal(result.baseModel, 'gemini-4-argon');
    assert.equal(result.serverConfiguredModel, 'gemini-4-argon');
    assert.equal(result.serverReportedModel, null);
    assert.equal(result.modelVerification, 'server_config_echoed');
    assert.equal(result.thinkingControl, 'agent_managed');
    assert.equal(f.calls[0].url, URL_BASE);
    assert.equal(JSON.parse(f.calls[0].body).agent_config.model, 'gemini-4-argon');
  });

  await test('missing server model data is not claimed as verified', async f => {
    f.fetch(async () => response(completed()));
    const result = await request(f, {}, AGENT4);
    assert.equal(result.ok, true);
    assert.equal(result.modelVerification, 'not_reported');
    assert.equal(result.serverConfiguredModel, null);
    assert.equal(result.serverReportedModel, null);
  });

  await test('explicit server model report remains distinct from request configuration', async f => {
    f.fetch(async () => response({ ...completed(), model: 'gemini-4-argon' }));
    const result = await request(f, {}, AGENT4);
    assert.equal(result.ok, true);
    assert.equal(result.modelVerification, 'server_model_reported');
    assert.equal(result.serverReportedModel, 'gemini-4-argon');
  });

  for (const field of ['model', 'agent_config']) {
    await test(`weaker ${field} response is rejected for Gemini 4`, async f => {
      const data = completed();
      data[field] = field === 'model' ? 'gemini-3.8-flash' : { model: 'gemini-3.8-flash' };
      f.fetch(async () => response(data));
      const result = await request(f, {}, AGENT4);
      assert.equal(result.ok, false);
      assert.equal(result.modelMismatch, true);
      assert.equal(result.rawResult, undefined);
      assert.equal(result.errorKind, 'agent_model_mismatch');
      assert.equal(f.calls.length, 1);
    });
  }

  await test('Gemini 4 review and repair both keep underlying model fixed', async f => {
    f.ctx.router = await f.read(`createGeminiRouter({apiKey1:"key-1"}, "1", "${AGENT4}")`);
    f.fetch(async () => response(completed()));
    await f.read('requestGeminiReviewRaw("FOUR-REVIEW", router, null, null)');
    await f.read('requestGeminiRaw([{id:"p0",text:"repair"}], "zh-CN", router, null, null)');
    assert.equal(f.calls.length, 2);
    assert.equal(JSON.parse(f.calls[0].body).input, 'FOUR-REVIEW');
    f.calls.forEach(call => {
      const body = JSON.parse(call.body);
      assert.equal(body.agent, AGENT);
      assert.equal(body.agent_config.model, 'gemini-4-argon');
      assert.equal(body.generation_config, undefined);
    });
  });

  await test('Gemini 4 key failover cannot downgrade to 3.8', async f => {
    f.ctx.router = await f.read(`createGeminiRouter({apiKey1:"key-1",apiKey6:"key-6"}, "1", "${AGENT4}")`);
    f.fetch(async (_url, options) => options.headers['x-goog-api-key'] === 'key-1'
      ? response({ error: { message: 'agent model not found' } }, 404)
      : response({ ...completed(), agent_config: { model: 'gemini-4-argon' } }));
    const result = await f.read('sendGeminiWithRouting([{id:"p0",text:"Hello"}], "zh-CN", null, router, null)');
    assert.equal(result.ok, true);
    assert.equal(f.calls.length, 2);
    f.calls.forEach(call => assert.equal(JSON.parse(call.body).agent_config.model, 'gemini-4-argon'));
  });

  await test('model probe preserves selected Gemini 4 agent', async f => {
    f.fetch(async () => response({ models: [{ name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] }] }));
    const result = await f.read('probeGeminiModels()');
    assert.equal(result.ok, true);
    assert.equal(f.storage.selectedModel, AGENT4);
  }, { apiKey6: 'key-6', activeKeyIndex: '6', selectedModel: AGENT4 });

  console.log(`antigravity tests: ok (${count} scenarios; mocked HTTP only)`);
})().catch(error => { console.error(error); process.exitCode = 1; });