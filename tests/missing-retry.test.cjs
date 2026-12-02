// 缺段自动补译（v1.4.2）回归测试
// 覆盖：缺段在批次结束时立即补译并上屏（开不开审校都一样）、补译段进入合并审校、
// 补译没救回来时交给审校兜底而不标红、关审校时轮次用尽才标红、取消即停手、错误分流。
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
vm.runInContext(source, context, { filename: 'background.js' });

const read = expression => vm.runInContext(expression, context);
const MAX_ROUNDS = read('MISSING_RETRY_MAX_ROUNDS');
const FAILED_MESSAGE = read('MISSING_RETRY_FAILED_MESSAGE');
const MISSING_MESSAGE = read('MISSING_SEGMENT_MESSAGE');

function reply(content) {
  return {
    ok: true,
    status: 200,
    async json() { return { choices: [{ message: { content } }] }; },
    async text() { return ''; }
  };
}

function newRun() {
  return { cancelled: false, controllers: new Set(), wakeups: new Set(), tasks: [] };
}

function reset() {
  sentMessages = [];
}

function successes() {
  return sentMessages.filter(m => m.action === 'UPDATE_TRANSLATION' && !m.error);
}

function failures() {
  return sentMessages.filter(m => m.action === 'UPDATE_TRANSLATION' && m.error);
}

const BATCH = [{ id: 'a', text: 'Alpha.' }, { id: 'b', text: 'Beta.' }];

async function run() {
  // ---------- 1. 开着合并审校：缺段仍在批次结束时立即补译，译好即上屏 ----------
  {
    reset();
    let calls = 0;

    fetchImpl = async () => {
      calls += 1;
      return calls === 1
        ? reply('[{"id":"a","text":"译文 A"}]')  // 只回 a，b 缺译文
        : reply('[{"id":"b","text":"译文 B"}]');
    };

    const submitted = [];
    const slot = { submit: (batch, results) => submitted.push({ batch, results }) };

    await context.executeCustomApiTranslation(
      BATCH, 'zh-CN', 1, 'test-key', 'gpt-5.4', null, 0, newRun(), slot
    );

    assert.equal(calls, 2, '开着审校也要立即补译，不能等到审校组跑完');
    assert.equal(failures().length, 0, '补译成功后不能出现 [翻译失败]');
    assert.deepEqual(
      successes().map(m => [m.id, m.translatedText]),
      [['a', '译文 A'], ['b', '译文 B']],
      '补回来的段落要和第一遍一样立即上屏，不等审校'
    );
    assert.equal(submitted.length, 1, '这一批只登记一次审校');
    assert.deepEqual(
      Array.from(submitted[0].batch, item => item.id),
      ['a', 'b'],
      '整批原文照旧进入审校载荷'
    );
    assert.deepEqual(
      Array.from(submitted[0].results, item => item.id).sort(),
      ['a', 'b'],
      '补译回来的段落也要并进审校结果，否则它不会被审校'
    );
  }

  // ---------- 1a. 开着审校 + 补译轮次用尽：不标红，缺段带原文、译文留空进审校 ----------
  {
    reset();
    let calls = 0;

    fetchImpl = async () => {
      calls += 1;
      return calls === 1 ? reply('[{"id":"a","text":"译文 A"}]') : reply('[]');
    };

    const submitted = [];
    const slot = { submit: (batch, results) => submitted.push({ batch, results }) };

    await context.executeCustomApiTranslation(
      BATCH, 'zh-CN', 1, 'test-key', 'gpt-5.4', null, 0, newRun(), slot
    );

    assert.equal(calls, 1 + MAX_ROUNDS, `缺段应自动补译 ${MAX_ROUNDS} 轮`);
    assert.equal(failures().length, 0, '审校还没跑，这时不能标红');
    assert.deepEqual(Array.from(submitted[0].results, item => item.id), ['a'], '仍缺的段落译文留空交给审校兜底');
  }

  // ---------- 1b. 开着审校 + 整批失败：先立即补译上屏，真实原因随载荷带给审校 ----------
  {
    reset();
    let calls = 0;

    fetchImpl = async () => {
      calls += 1;
      if (calls === 1) {
        return { ok: false, status: 500, async json() { return {}; }, async text() { return 'boom'; } };
      }
      return reply('[{"id":"a","text":"译文 A"},{"id":"b","text":"译文 B"}]');
    };

    const submitted = [];
    const slot = {
      submit: (batch, results, options) => submitted.push({ batch, results, options })
    };

    await context.executeCustomApiTranslation(
      BATCH, 'zh-CN', 1, 'test-key', 'gpt-5.4', null, 0, newRun(), slot
    );

    assert.equal(failures().length, 0, '整批失败但补译成功，不能标红');
    assert.deepEqual(
      successes().map(m => m.id).sort(),
      ['a', 'b'],
      '整批失败后补回来的段落同样要立即上屏'
    );
    assert.equal(submitted.length, 1, '这一批仍须登记，否则该组等不满 3 批');
    assert.deepEqual(Array.from(submitted[0].results, item => item.id).sort(), ['a', 'b']);
    assert.match(submitted[0].options.failureNote, /HTTP 500/, '真实原因随载荷带给审校收尾时报错');
  }

  // ---------- 1c. 关掉审校：缺段同样立即自动补译（行为与开着审校时一致） ----------
  {
    reset();
    let calls = 0;
    const bodies = [];

    fetchImpl = async (_url, options) => {
      bodies.push(JSON.parse(options.body));
      calls += 1;
      return calls === 1
        ? reply('[{"id":"a","text":"译文 A"}]')
        : reply('[{"id":"b","text":"译文 B"}]');
    };

    await context.executeCustomApiTranslation(
      BATCH, 'zh-CN', 1, 'test-key', 'gpt-5.4', null, 0, newRun(), null
    );

    assert.equal(calls, 2, '缺段必须立即自动重走翻译流程');
    assert.equal(failures().length, 0, '补译成功后不能出现 [翻译失败]');
    assert.deepEqual(
      successes().map(m => [m.id, m.translatedText]),
      [['a', '译文 A'], ['b', '译文 B']],
      '补译回来的段落要直接上屏'
    );

    // 补译请求只带缺失的那一段，输入更短、更不容易再被截断
    assert.ok(bodies[1].messages[0].content.includes('Beta.'), '补译请求必须包含缺失段原文');
    assert.ok(!bodies[1].messages[0].content.includes('Alpha.'), '已成功的段落不该重复请求');
  }

  // ---------- 2. 关掉审校 + 补译轮次用尽 → 这时才标红 ----------
  {
    reset();
    let calls = 0;

    fetchImpl = async () => {
      calls += 1;
      return calls === 1 ? reply('[{"id":"a","text":"译文 A"}]') : reply('[]');
    };

    await context.executeCustomApiTranslation(
      BATCH, 'zh-CN', 1, 'test-key', 'gpt-5.4', null, 0, newRun(), null
    );

    assert.equal(calls, 1 + MAX_ROUNDS, `缺段应自动补译 ${MAX_ROUNDS} 轮`);
    assert.deepEqual(failures().map(m => m.id), ['b'], '只有仍缺的段落被标红');
    assert.equal(failures()[0].error, FAILED_MESSAGE, '错误文案应说明已自动补译过');
    assert.notEqual(failures()[0].error, MISSING_MESSAGE, '不再直接抛出旧的“请重试”文案');
    assert.deepEqual(successes().map(m => m.id), ['a'], '成功段不受影响');
  }

  // ---------- 3. 取消翻译：立即停手，不补译也不标红 ----------
  {
    reset();
    let calls = 0;
    const runState = newRun();

    fetchImpl = async () => {
      calls += 1;
      if (calls === 1) {
        // 第一遍返回后立刻取消，补译等待期会被唤醒并退出
        setTimeout(() => {
          runState.cancelled = true;
          runState.wakeups.forEach(wake => wake());
          runState.wakeups.clear();
        }, 20);
        return reply('[{"id":"a","text":"译文 A"}]');
      }
      return reply('[{"id":"b","text":"译文 B"}]');
    };

    await context.executeCustomApiTranslation(
      BATCH, 'zh-CN', 1, 'test-key', 'gpt-5.4', null, 0, runState, null
    );

    assert.equal(calls, 1, '取消后不再发补译请求');
    assert.equal(failures().length, 0, '取消不能把段落标红');
  }

  // ---------- 4. 错误分流：配置类错误不做无意义的自动重试 ----------
  {
    const shouldRetry = read('shouldAutoRetryBatchError');
    assert.equal(shouldRetry('请求超时(180秒)，请重试或改用更快的模型'), true);
    assert.equal(shouldRetry('译文不是可识别的 JSON（未找到完整数组）'), true);
    assert.equal(shouldRetry('HTTP 401: unauthorized'), false);
    assert.equal(shouldRetry('HTTP 403: forbidden'), false);
    assert.equal(shouldRetry('HTTP 429: too many requests'), false);
    assert.equal(shouldRetry('没有可用的 API Key'), false);
  }

  // ---------- 5. applyTranslationResults 的默认行为不变 ----------
  {
    reset();
    const apply = read('applyTranslationResults');
    const outcome = apply(1, BATCH, [{ id: 'a', text: '译文 A' }]);
    assert.deepEqual(Array.from(outcome.missingIds), ['b']);
    assert.equal(failures()[0].error, MISSING_MESSAGE, '不传 options 时仍按旧行为立即报错');
  }

  console.log('missing-retry tests: ok');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
