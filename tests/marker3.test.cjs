// 合并审校（Marker3）回归测试
// 覆盖：提示词 golden、分组与页面顺序、重试与回退、HTML 标签护栏、不阻塞、默认开启、取消。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(projectRoot, 'background.js'), 'utf8');

// 与 abtest/src/marker3.js 逐字节对齐的提示词（3 批 / zh-CN / 无 HTML）。
// 这个字面量就是实验包的输出，骨干一旦被改写这里就会红。
const GOLDEN_PROMPT = [
  'QUALITY',
  '逐段对照英文原文审校简体中文译文，只修正误译、漏译、术语不一致和不自然表达；正确内容保持不变。',
  '三批之间保持术语、专名和语气一致，确保中文准确、完整、自然。',
  '',
  'FORMAT',
  '只输出严格 JSON 数组，每项仅含 {"id":"原 id","text":"完整审校后译文"}，顺序和 id 必须与输入完全一致。',
  '必须返回三个批次的全部项目；不要输出说明、Markdown 或代码围栏。',
  '',
  'THREE_BATCHES',
  '[{"batch":1,"items":[{"id":"1","source":"Source sentence 1.","translation":"译文一。"},{"id":"2","source":"Source sentence 2.","translation":"译文二。"}]},{"batch":2,"items":[{"id":"3","source":"Source sentence 3.","translation":"译文三。"},{"id":"4","source":"Source sentence 4.","translation":"译文四。"}]},{"batch":3,"items":[{"id":"5","source":"Source sentence 5.","translation":"译文五。"},{"id":"6","source":"Source sentence 6.","translation":"译文六。"}]}]'
].join('\n');

let fetchImpl = async () => { throw new Error('fetch mock not configured'); };
let sentMessages = [];
let prompts = [];

const storageData = {};
const chromeStub = {
  runtime: {
    lastError: null,
    onMessage: { addListener() {} },
    onInstalled: { addListener() {} },
    onStartup: { addListener() {} },
    sendMessage(_message, callback) { if (callback) callback(); },
    getPlatformInfo(callback) { if (callback) callback({ os: 'linux' }); }
  },
  commands: { onCommand: { addListener() {} } },
  action: { onClicked: { addListener() {} } },
  alarms: { create() {}, clear() {}, onAlarm: { addListener() {} } },
  storage: {
    local: {
      async get(keys) {
        if (!Array.isArray(keys)) return { ...storageData };
        return Object.fromEntries(keys.filter(k => k in storageData).map(k => [k, storageData[k]]));
      },
      async set(patch) { Object.assign(storageData, patch); }
    },
    onChanged: { addListener() {} }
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
  scripting: { async executeScript() {} },
  contextMenus: { create() {}, onClicked: { addListener() {} }, removeAll(cb) { if (cb) cb(); } }
};

const context = vm.createContext({
  console: { log() {}, warn() {}, error() {}, debug() {}, info() {} },
  chrome: chromeStub,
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
vm.runInContext(source, context);

const read = expression => vm.runInContext(expression, context);
const GROUP_SIZE = read('MARKER3_GROUP_SIZE');
const MAX_ATTEMPTS = read('MARKER3_MAX_ATTEMPTS');

function newRun() {
  return { cancelled: false, controllers: new Set(), wakeups: new Set(), tasks: [] };
}

function reset() {
  sentMessages = [];
  prompts = [];
}

// 把回复内容包成 API 本地的响应形状
function reply(content) {
  return {
    ok: true,
    status: 200,
    async json() { return { choices: [{ message: { content } }] }; },
    async text() { return ''; }
  };
}

// 每次请求都记下提示词，并用 handler 决定返回什么
function mockReview(handler) {
  fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    const prompt = body.messages[0].content;
    prompts.push(prompt);
    return handler(prompt, prompts.length, body);
  };
}

// 取提示词最后一行的 JSON 载荷
function payloadOf(prompt) {
  return JSON.parse(prompt.slice(prompt.lastIndexOf('\n') + 1));
}

const SETTINGS = { enabled: true, model: 'gpt-5.4', inherited: true, reasoningEffort: null };

function updates() {
  return sentMessages.filter(m => m.action === 'UPDATE_TRANSLATION' && !m.error);
}

async function run() {
  // ---------- 1. 提示词 golden：与 abtest 逐字节一致 ----------
  {
    const build = read('buildMarker3ReviewPrompt');
    const segments = [1, 2, 3, 4, 5, 6].map(n => ({
      reviewId: String(n),
      source: `Source sentence ${n}.`,
      translation: ['', '译文一。', '译文二。', '译文三。', '译文四。', '译文五。', '译文六。'][n]
    }));
    const cells = [segments.slice(0, 2), segments.slice(2, 4), segments.slice(4, 6)];
    assert.equal(build(cells, 'zh-CN'), GOLDEN_PROMPT, '提示词骨干必须与 abtest 逐字节一致');
    assert.equal(read('MARKER3_PROMPT_VERSION'), 'marker3-zhcn-v1');
    assert.equal(GROUP_SIZE, 3, '必须每 3 批审校一次');
  }

  // ---------- 2. 默认开启 ----------
  {
    const resolve = read('resolveMarker3Settings');
    assert.equal(resolve({}, true, 'gpt-5.4').enabled, true, '未设过 = 默认开启');
    assert.equal(resolve({ reviewEnabled: true }, true, 'gpt-5.4').enabled, true);
    assert.equal(resolve({ reviewEnabled: false }, true, 'gpt-5.4').enabled, false, '只有显式 false 才关');
    // v1.4.7：API 1-6 也审校，审校模型固定沿用 API 1-6 默认模型。
    const gemini = resolve({ reviewModel: 'opus-4.6' }, false, 'auto');
    assert.equal(gemini.enabled, true, 'API 1-6 默认也开启审校');
    assert.equal(gemini.provider, 'gemini');
    assert.equal(gemini.model, 'auto', 'API 1-6 审校沿用默认模型，不受 API 本地审校模型设置影响');
    assert.equal(resolve({ reviewEnabled: false }, false, 'auto').enabled, false);
    assert.equal(resolve({}, true, 'gpt-5.4').model, 'gpt-5.4', '审校模型留空时沿用主译');
    assert.equal(resolve({ reviewModel: 'opus-4.6' }, true, 'gpt-5.4').model, 'opus-4.6');
  }

  // ---------- 3. 分组与页面顺序（乱序完成）+ 尾组不丢 ----------
  {
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const batches = Array.from({ length: 7 }, (_, i) => [{ id: `seg-${i}`, text: `S${i}` }]);
    mockReview(prompt => {
      const ids = payloadOf(prompt).flatMap(b => b.items.map(x => x.id));
      return reply(JSON.stringify(ids.map(id => ({ id, text: `R${id}` }))));
    });

    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun());
    // 故意乱序提交，模拟 5 并发下的真实完成顺序
    for (const i of [2, 0, 1, 5, 4, 3, 6]) {
      coordinator.slotFor(i).submit(batches[i], [{ id: `seg-${i}`, text: `T${i}` }]);
    }
    await coordinator.drain();

    assert.equal(prompts.length, 3, '7 批 = 2 个整组 + 1 个尾组，共 3 次审校');

    // 组内顺序必须是批次序号顺序，不是完成顺序
    assert.deepEqual(payloadOf(prompts[0]), [
      { batch: 1, items: [{ id: '1', source: 'S0', translation: 'T0' }] },
      { batch: 2, items: [{ id: '2', source: 'S1', translation: 'T1' }] },
      { batch: 3, items: [{ id: '3', source: 'S2', translation: 'T2' }] }
    ], '第一组必须按页面顺序排列');
    assert.deepEqual(payloadOf(prompts[1]).flatMap(b => b.items.map(x => x.source)), ['S3', 'S4', 'S5']);

    // 尾组：只有 1 批，改用 BATCHES 标签与“本组”表述，但不能被丢掉
    assert.deepEqual(payloadOf(prompts[2]), [{ batch: 1, items: [{ id: '1', source: 'S6', translation: 'T6' }] }]);
    assert.ok(prompts[2].includes('\nBATCHES\n'), '不足 3 批时不能谎称 THREE_BATCHES');
    assert.ok(prompts[2].includes('本组'), '尾组表述应为“本组”');

    assert.equal(updates().length, 7, '7 段均应被审校稿覆盖');
    assert.deepEqual(updates().map(m => m.id).sort(), batches.flat().map(b => b.id).sort());
  }

  // ---------- 4. 缺段→重试；仍缺→逐段回退 ----------
  {
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const batches = [
      [{ id: 'a', text: 'A' }],
      [{ id: 'b', text: 'B' }],
      [{ id: 'c', text: 'C' }]
    ];
    // 两次都只返回第一段
    mockReview(() => reply(JSON.stringify([{ id: '1', text: '审校 A' }])));

    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun());
    batches.forEach((batch, i) => coordinator.slotFor(i).submit(batch, [{ id: batch[0].id, text: `T${i}` }]));
    await coordinator.drain();

    assert.equal(prompts.length, MAX_ATTEMPTS, '缺段应重试到上限为止');
    const ids = updates().map(m => m.id);
    assert.deepEqual(ids, ['a'], '只有返回的段落被覆盖，其余段保留初译');
    assert.equal(updates()[0].translatedText, '审校 A');
  }

  // ---------- 5. 审校请求全部失败 → 不动页面 ----------
  {
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const batches = [[{ id: 'a', text: 'A' }], [{ id: 'b', text: 'B' }], [{ id: 'c', text: 'C' }]];
    mockReview(() => { throw new Error('boom'); });

    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun());
    batches.forEach((batch, i) => coordinator.slotFor(i).submit(batch, [{ id: batch[0].id, text: `T${i}` }]));
    await coordinator.drain();

    assert.equal(updates().length, 0, '审校挂了不能让页面倒退或清空');
  }

  // ---------- 6. id 对不上 → 丢弃，维持初译 ----------
  {
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const batches = [[{ id: 'a', text: 'A' }], [{ id: 'b', text: 'B' }], [{ id: 'c', text: 'C' }]];
    mockReview(() => reply(JSON.stringify([
      { id: '99', text: '不存在的 id' },
      { id: 'seg-a', text: '也不对' }
    ])));

    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun());
    batches.forEach((batch, i) => coordinator.slotFor(i).submit(batch, [{ id: batch[0].id, text: `T${i}` }]));
    await coordinator.drain();

    assert.equal(updates().length, 0, '绝不按位置猜对应关系');
  }

  // ---------- 7. HTML 标签护栏 ----------
  {
    const signature = read('marker3TagSignature');
    assert.equal(
      signature('<a href="/x">看</a>'),
      signature('<a href="/x" class="c">看这里</a>'),
      '只看标签名与 href/src，其余属性和文字不影响签名'
    );
    assert.notEqual(signature('<a href="/x">看</a>'), signature('看'), '丢标签必须被看出来');
    assert.notEqual(signature('<a href="/x">看</a>'), signature('<a href="/evil">看</a>'), '改链接必须被看出来');

    // 7a. 审校稿弄丢了 <a> → 拒收，保留初译
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const html = '<a href="/docs">Read the docs</a>';
    const batches = [
      [{ id: 'a', text: html }],
      [{ id: 'b', text: 'Plain sentence.' }],
      [{ id: 'c', text: 'Another one.' }]
    ];
    mockReview(() => reply(JSON.stringify([
      { id: '1', text: '阅读文档' },                                  // 标签没了
      { id: '2', text: '普通句子。' },
      { id: '3', text: '又一句。' }
    ])));

    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun());
    coordinator.slotFor(0).submit(batches[0], [{ id: 'a', text: '<a href="/docs">读文档</a>' }]);
    coordinator.slotFor(1).submit(batches[1], [{ id: 'b', text: '初译二' }]);
    coordinator.slotFor(2).submit(batches[2], [{ id: 'c', text: '初译三' }]);
    await coordinator.drain();

    const ids = updates().map(m => m.id);
    assert.ok(!ids.includes('a'), '丢标签的审校稿必须被拒收（否则页面上的链接会消失）');
    assert.deepEqual(ids.sort(), ['b', 'c'], '其余纯文本段落正常覆盖');

    // 7b. 标签保住 → 正常采纳
    reset();
    mockReview(() => reply(JSON.stringify([
      { id: '1', text: '<a href="/docs">阅读文档</a>' },
      { id: '2', text: '普通句子。' },
      { id: '3', text: '又一句。' }
    ])));
    const coordinator2 = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun());
    coordinator2.slotFor(0).submit(batches[0], [{ id: 'a', text: '<a href="/docs">读文档</a>' }]);
    coordinator2.slotFor(1).submit(batches[1], [{ id: 'b', text: '初译二' }]);
    coordinator2.slotFor(2).submit(batches[2], [{ id: 'c', text: '初译三' }]);
    await coordinator2.drain();

    assert.deepEqual(updates().map(m => m.id).sort(), ['a', 'b', 'c'], '标签完整时必须采纳审校稿');
    assert.equal(updates().find(m => m.id === 'a').translatedText, '<a href="/docs">阅读文档</a>');

    // 7c. 原文含 HTML 时，提示词里必须带标签约束
    assert.ok(prompts[0].includes('HTML'), '原文含标签时应追加标签保留规则');
  }

  // ---------- 8. 审校不能阻塞第一遍（不占 worker） ----------
  {
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const batches = [[{ id: 'a', text: 'A' }], [{ id: 'b', text: 'B' }], [{ id: 'c', text: 'C' }]];

    let release = null;
    const gate = new Promise(resolve => { release = resolve; });
    mockReview(async () => {
      await gate;
      return reply(JSON.stringify([{ id: '1', text: 'RA' }, { id: '2', text: 'RB' }, { id: '3', text: 'RC' }]));
    });

    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun());
    coordinator.slotFor(0).submit(batches[0], [{ id: 'a', text: 'T0' }]);
    coordinator.slotFor(1).submit(batches[1], [{ id: 'b', text: 'T1' }]);

    // 第 3 批提交会触发审校；submit 必须同步返回，不能等审校。
    const returned = coordinator.slotFor(2).submit(batches[2], [{ id: 'c', text: 'T2' }]);
    assert.equal(returned, undefined, 'submit 必须是同步方法，不能返回 Promise 让 worker await');
    assert.equal(updates().length, 0, '审校还卡在网络上');

    // worker 循环应该已经自由了；现在才放行审校
    release();
    await coordinator.drain();
    assert.equal(updates().length, 3, 'drain() 必须等到审校真正写完');
  }

  // ---------- 9. 取消后不得再写页面 ----------
  {
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const batches = [[{ id: 'a', text: 'A' }], [{ id: 'b', text: 'B' }], [{ id: 'c', text: 'C' }]];
    mockReview(() => reply(JSON.stringify([{ id: '1', text: 'RA' }, { id: '2', text: 'RB' }, { id: '3', text: 'RC' }])));

    const runState = newRun();
    runState.cancelled = true;
    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, runState);
    batches.forEach((batch, i) => coordinator.slotFor(i).submit(batch, [{ id: batch[0].id, text: `T${i}` }]));
    await coordinator.drain();

    assert.equal(prompts.length, 0, '已取消时不应再发审校请求');
    assert.equal(updates().length, 0, '已取消时不应再写页面');
  }

  // ---------- 10. 解析容错：代码围栏 / 前后缀废话 ----------
  {
    const parse = read('parseMarker3Review');
    assert.equal(parse('```json\n[{"id":"1","text":"好"}]\n```').get('1'), '好', '应剥除代码围栏');
    assert.equal(parse('好的，结果：[{"id":"1","text":"好"}] 完成').get('1'), '好', '应能从废话里切出数组');
    assert.equal(parse('不是 JSON').size, 0);
    assert.equal(parse('').size, 0);
    assert.equal(parse('[{"id":"1","text":"   "}]').size, 0, '空白译文不能覆盖初译');

    // 10b. 审校解析必须与主译逐例一致（同一个 parseTranslationJson），
    // 而不是自己一次 JSON.parse 不过就整组（最多 3 批）放弃审校。
    const parseTranslation = read('parseTranslationJson');
    const TRICKY_RAWS = [
      '[{"id":"1","text":"第一段"},{"id":"2","text":"第二段没写完',
      '[{"id":"1","text":"甲"},{"id":"2","text":"乙"},]',
      '```json\n[{"id":"1","text":"围栏"}]\n```',
      '好的，结果：[{"id":"1","text":"夹废话"}] 完成',
      '{"items":[{"id":"1","text":"对象包装"}]}',
      '{"1":"id 到文本的映射","2":"第二段"}',
      '{"id":"1","text":"甲"}\n{"id":"2","text":"乙"}',
      '[{"text":"没有 id 的段"}]',
      '["纯字符串数组"]',
      '不是 JSON'
    ];

    TRICKY_RAWS.forEach(raw => {
      let expected = [];
      try {
        // 与审校一样不传批次：不允许按位置猜 id
        expected = parseTranslation(raw, null)
          .filter(item => item && item.id && typeof item.text === 'string' && item.text.trim());
      } catch (error) {
        expected = [];
      }

      const got = parse(raw);
      assert.equal(got.size, expected.length, `审校解析结果必须与主译一致：${raw}`);
      expected.forEach(item => {
        assert.equal(got.get(String(item.id)), item.text.trim(), `同一输入下译文必须一致：${raw}`);
      });
    });

    // 截断时至少要救回已完整的段落，不能整组放弃
    assert.equal(
      parse('[{"id":"1","text":"第一段"},{"id":"2","text":"第二段没写完').get('1'),
      '第一段',
      '审校输出被截断时，已完整的段落必须采纳'
    );

    // 10c. 但兜底不能开“按位置猜 id”的后门（审校一次跨 3 批，猜错就是整页串段）
    assert.equal(parse('[{"text":"没有 id 的段"}]').size, 0, 'id 缺失时不得按下标对位');
    assert.equal(parse('["纯字符串数组"]').size, 0, '纯字符串数组没有 id，一概不采纳');
  }

  // ---------- 11. 覆盖不全重试：两次结果取并集 ----------
  {
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const batches = [[{ id: 'a', text: 'A' }], [{ id: 'b', text: 'B' }], [{ id: 'c', text: 'C' }]];

    let round = 0;
    mockReview(() => {
      round += 1;
      // 第一轮只回 1、2；第二轮只回 2、3（而且 2 的译文不同）。
      return round === 1
        ? reply(JSON.stringify([{ id: '1', text: '审校 A' }, { id: '2', text: '审校 B' }]))
        : reply(JSON.stringify([{ id: '2', text: '第二轮 B' }, { id: '3', text: '审校 C' }]));
    });

    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun());
    batches.forEach((batch, i) => coordinator.slotFor(i).submit(batch, [{ id: batch[0].id, text: `初译${i}` }]));
    await coordinator.drain();

    assert.equal(round, 2, '覆盖不全应重试一次');

    const byId = new Map(updates().map(m => [m.id, m.translatedText]));
    assert.deepEqual(Array.from(byId.keys()).sort(), ['a', 'b', 'c'], '两轮取并集后三段都要被审校覆盖');
    assert.equal(byId.get('a'), '审校 A', '第二轮没返回的段落不得丢掉第一轮的成果');
    assert.equal(byId.get('c'), '审校 C', '第二轮新增的段落要补上');
    assert.equal(byId.get('b'), '审校 B', '重复返回时保留最早拿到的那份');
  }

  // ---------- 12. 审校兜底：第一遍缺译文的段落也送审，由审校直接译出 ----------
  {
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const batches = [
      [{ id: 'a', text: 'Alpha.' }],
      [{ id: 'b', text: 'Beta.' }],
      [{ id: 'c', text: 'Gamma.' }]
    ];

    mockReview(() => reply(JSON.stringify([
      { id: '1', text: '审校 A' },
      { id: '2', text: '审校 B' },
      { id: '3', text: '审校 C' }
    ])));

    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun());
    coordinator.slotFor(0).submit(batches[0], [{ id: 'a', text: '初译 A' }]);
    coordinator.slotFor(1).submit(batches[1], []);  // 这一批第一遍没拿到译文
    coordinator.slotFor(2).submit(batches[2], [{ id: 'c', text: '初译 C' }]);
    await coordinator.drain();

    const flat = payloadOf(prompts[0]).flatMap(cell => cell.items);
    assert.equal(flat.length, 3, '缺译文的段落也必须进入审校载荷');
    assert.equal(flat.find(item => item.source === 'Beta.').translation, '', '缺译段的 translation 传空字符串');
    assert.ok(prompts[0].includes('translation 为空'), '有缺译段时提示词要写明直接译出');

    const byId = new Map(updates().map(m => [m.id, m.translatedText]));
    assert.equal(byId.get('b'), '审校 B', '审校必须能把第一遍缺的段落译出来');
    assert.equal(sentMessages.filter(m => m.error).length, 0, '审校补上了就不该有失败提示');
  }

  // ---------- 13. 审校没补上 → 缺段自动补译做第二道兜底 ----------
  {
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const batches = [
      [{ id: 'a', text: 'Alpha.' }],
      [{ id: 'b', text: 'Beta.' }],
      [{ id: 'c', text: 'Gamma.' }]
    ];

    // 审校两轮都只回 a 和 c，b 一直缺
    mockReview(() => reply(JSON.stringify([{ id: '1', text: '审校 A' }, { id: '3', text: '审校 C' }])));

    const retried = [];
    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun(), {
      requestRaw: async chunk => {
        retried.push(chunk.map(item => item.id).join(','));
        return JSON.stringify(chunk.map(item => ({ id: item.id, text: `补译 ${item.id}` })));
      }
    });
    coordinator.slotFor(0).submit(batches[0], [{ id: 'a', text: '初译 A' }]);
    coordinator.slotFor(1).submit(batches[1], []);
    coordinator.slotFor(2).submit(batches[2], [{ id: 'c', text: '初译 C' }]);
    await coordinator.drain();

    assert.deepEqual(retried, ['b'], '只对审校之后仍没有译文的段落补译');
    const byId = new Map(updates().map(m => [m.id, m.translatedText]));
    assert.equal(byId.get('b'), '补译 b', '第二道兜底要把段落补回来');
    assert.equal(sentMessages.filter(m => m.error).length, 0, '两道兜底之一成功就不标红');
  }

  // ---------- 14. 两道兜底都没救回来 → 才标红，并带上整批失败的真实原因 ----------
  {
    reset();
    const createCoordinator = read('createMarker3Coordinator');
    const batches = [
      [{ id: 'a', text: 'Alpha.' }],
      [{ id: 'b', text: 'Beta.' }],
      [{ id: 'c', text: 'Gamma.' }]
    ];

    mockReview(() => reply(JSON.stringify([{ id: '1', text: '审校 A' }, { id: '3', text: '审校 C' }])));

    // 不传 requestRaw：模拟第二道兜底也没能把译文拿回来
    const coordinator = createCoordinator(batches, 'zh-CN', 1, SETTINGS, newRun());
    coordinator.slotFor(0).submit(batches[0], [{ id: 'a', text: '初译 A' }]);
    coordinator.slotFor(1).submit(batches[1], [], { failureNote: '批次错误: HTTP 500' });
    coordinator.slotFor(2).submit(batches[2], [{ id: 'c', text: '初译 C' }]);
    await coordinator.drain();

    const failed = sentMessages.filter(m => m.error);
    assert.deepEqual(failed.map(m => m.id), ['b'], '只有两道兜底都没救回来的段落才标红');
    assert.equal(failed[0].error, '批次错误: HTTP 500', '标红文案要带上整批失败的真实原因');
  }

  console.log('marker3 tests: ok');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
