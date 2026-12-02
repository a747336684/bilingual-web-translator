const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(projectRoot, 'background.js'), 'utf8');
const storageData = {};
const sentMessages = [];
let fetchImpl = async () => { throw new Error('fetch mock not configured'); };

const chrome = {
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
    }
  },
  scripting: { async executeScript() {} }
};

const context = vm.createContext({
  console,
  chrome,
  crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
  AbortController,
  URL,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  fetch: (...args) => fetchImpl(...args)
});
vm.runInContext(source, context, { filename: 'background.js' });

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

async function run() {
  const sample = {
    id: 'gpt-5.6-sol',
    mapped_model: 'internal-mapped-model',
    supported_reasoning_efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    default_reasoning_effort: 'medium'
  };

  assert.deepEqual(plain(context.extractApi4ModelDetails(sample)), [sample]);
  const details = plain(context.extractApi4ModelDetails({ data: ['gpt-5.6-sol', sample, 'legacy-model'] }));
  assert.deepEqual(details, [sample, { id: 'legacy-model' }]);
  assert.equal(context.resolveApi4ReasoningEffort(details, sample.id, 'xhigh'), 'max');
  assert.equal(context.resolveApi4ReasoningEffort(details, sample.id, 'invalid'), 'max');
  assert.equal(context.resolveApi4ReasoningEffort(details, 'legacy-model', 'high'), null);
  assert.equal(context.resolveApi4ReasoningEffort([], sample.id, 'high'), null);

  let requestBody;
  fetchImpl = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return {
      ok: true,
      async json() {
        return { choices: [{ message: { content: '[{"id":"row-1","text":"译文"}]' } }] };
      }
    };
  };

  await context.executeCustomApiTranslation(
    [{ id: 'row-1', text: 'source' }],
    'zh-CN',
    1,
    'test-key',
    sample.id,
    'high'
  );
  assert.equal(requestBody.reasoning_effort, 'high');

  await context.executeCustomApiTranslation(
    [{ id: 'row-2', text: 'source' }],
    'zh-CN',
    1,
    'test-key',
    'legacy-model',
    null
  );
  assert.equal(Object.hasOwn(requestBody, 'reasoning_effort'), false);

  Object.assign(storageData, {
    activeKeyIndex: 'local',
    selectedModel: 'legacy-model',
    selectedReasoningEffort: 'high'
  });
  await context.persistApi4Models(['legacy-model'], 'legacy-list', []);
  assert.equal(storageData.selectedReasoningEffort, null);
  assert.deepEqual(plain(storageData.api4ModelDetails), []);

  assert.ok(sentMessages.some(message => message.action === 'UPDATE_TRANSLATION'));
  console.log('reasoning-effort tests: ok');
}

run().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
