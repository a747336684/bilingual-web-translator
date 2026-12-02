document.addEventListener('DOMContentLoaded', () => {
  const saveBtn = document.getElementById('saveBtn');
  const translateBtn = document.getElementById('translateBtn');
  const statusDiv = document.getElementById('status');
  const activeKeySelect = document.getElementById('activeKeyIndex');
  const activeKeyHint = document.getElementById('activeKeyHint');
  const modelSelect = document.getElementById('modelSelect');
  const modelHint = document.getElementById('modelHint');
  const agentModelField = document.getElementById('agentModelField');
  const agentModelSelect = document.getElementById('agentModelSelect');
  let savedAgentModel = 'gemini-4-hydrogen';
  const modelSettingsRow = document.getElementById('modelSettingsRow');
  const reasoningField = document.getElementById('reasoningField');
  const reasoningEffortSelect = document.getElementById('reasoningEffortSelect');
  const targetLangSelect = document.getElementById('targetLang');
  const apiActionBtn = document.getElementById('apiSettingsBtn');
  const gearIcon = document.getElementById('gearIcon');
  const probeIcon = document.getElementById('probeIcon');
  const probeSpinner = document.getElementById('probeSpinner');
  const apiEditor = document.getElementById('apiEditor');
  const closeApiEditorBtn = document.getElementById('closeApiEditor');
  // v1.4.7：Gemini Key 扩充到 API 1-6；原来的 API 4（本地服务）改名“API 本地”，内部编号 'local'。
  const GEMINI_KEY_INDEXES = ['1', '2', '3', '4', '5', '6'];
  const LOCAL_API_INDEX = 'local';
  const API_SLOTS_VERSION = 2;
  const keyInputs = GEMINI_KEY_INDEXES.map(index => document.getElementById(`apiKey${index}`));

  // 旧版（没有 apiSlotsVersion）存的 '4' 指本地服务。
  function resolveActiveKeyIndex(stored = {}) {
    const raw = String((stored && stored.activeKeyIndex) || '1');
    if (raw === LOCAL_API_INDEX) return LOCAL_API_INDEX;
    if (raw === '4' && Number(stored.apiSlotsVersion) !== API_SLOTS_VERSION) return LOCAL_API_INDEX;
    return GEMINI_KEY_INDEXES.includes(raw) ? raw : '1';
  }

  function readKeyInputs() {
    return Object.fromEntries(GEMINI_KEY_INDEXES.map(index => [
      `apiKey${index}`,
      document.getElementById(`apiKey${index}`).value.trim()
    ]));
  }
  // API 1-6 模型探测（v1.5.0 新增）
  const apiRow = document.getElementById('apiRow');
  const geminiProbeBtn = document.getElementById('geminiProbeBtn');
  const geminiProbeIcon = document.getElementById('geminiProbeIcon');
  const geminiProbeSpinner = document.getElementById('geminiProbeSpinner');
  const rateImportText = document.getElementById('rateImportText');
  const geminiRestoreBtn = document.getElementById('geminiRestoreBtn');
  // 合并审校（v1.4.0 新增）
  const reviewField = document.getElementById('reviewField');
  const reviewBlock = document.getElementById('reviewBlock');
  const reviewToggle = document.getElementById('reviewToggle');
  const reviewControls = document.getElementById('reviewControls');
  const reviewModelSelect = document.getElementById('reviewModelSelect');
  const reviewReasoningField = document.getElementById('reviewReasoningField');
  const reviewReasoningSelect = document.getElementById('reviewReasoningSelect');
  const reviewBadge = document.getElementById('reviewBadge');
  const reviewInheritHint = document.getElementById('reviewInheritHint');

  const MODEL_GROUPS = {
    default: [
      { value: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite' },
      { value: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' }
    ],
    // API 本地未探测前的兜底列表；探测成功后会被持久化结果替换。
    api4: [
      { value: 'gpt-5.4', label: 'gpt-5.4' },
      { value: 'gemini-3.1-pro', label: 'gemini-3.1-pro' },
      { value: 'opus-4.6', label: 'opus-4.6' }
    ]
  };

  const MODEL_LABELS = Object.fromEntries(
    [...MODEL_GROUPS.default, ...MODEL_GROUPS.api4].map(item => [item.value, item.label])
  );

  const REASONING_EFFORT_LABELS = {
    none: 'None',
    minimal: 'Minimal',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    xhigh: 'Extra high',
    max: 'Max'
  };

  const GEMINI_AUTO_MODEL = 'auto';
  const GEMINI_AUTO_OPTION = { value: GEMINI_AUTO_MODEL, label: '自动 · RPD 少优先，同档选最新' };
  const ANTIGRAVITY_AGENT_ID = 'antigravity-preview-09-2026';
  const ANTIGRAVITY_OPTIONS = [
    { value: ANTIGRAVITY_AGENT_ID, label: 'Antigravity（智能体）' }
  ];
  function getAntigravityOption(modelId) {
    return modelId === ANTIGRAVITY_AGENT_ID || String(modelId || '').startsWith(`${ANTIGRAVITY_AGENT_ID}::`)
      ? ANTIGRAVITY_OPTIONS[0] : null;
  }

  const RATE_SOURCE_LABELS = { builtin: '内置', import: 'AI Studio 导入', learned: '限流时学习' };

  // 探测到并持久化的 API 1-6 Text-out 模型（已按 RPD 少 → 最新排序）
  let geminiModels = [];
  let geminiExcludedModels = [];
  let geminiRemovedModels = []; // 用户在列表里手动删除的模型（可恢复）
  let geminiModelsUpdatedAt = 0;
  let geminiProbing = false;

  // 探测到并持久化的 API 本地模型列表
  let api4Models = [];
  let api4ModelDetails = [];
  let probing = false;
  // 默认开启：只有用户显式关掉才会存成 false。
  let reviewEnabled = true;
  // API 本地的审校模型 / 思考强度设置：切到 API 1-6 时界面不显示，但保存时原样保留。
  let savedReviewModel = '';
  let savedReviewEffort = null;
  const enhancedSelects = new Map();

  function isApi4() {
    return activeKeySelect.value === LOCAL_API_INDEX;
  }

  function showStatus(message, isSuccess = false, sticky = false) {
    statusDiv.textContent = message;
    statusDiv.className = isSuccess ? 'success' : '';

    clearTimeout(window.__translatorStatusTimer);
    if (sticky) return;

    window.__translatorStatusTimer = setTimeout(() => {
      statusDiv.textContent = '';
      statusDiv.className = '';
    }, 3200);
  }

  function toggleApiEditor(shouldOpen) {
    const nextState = typeof shouldOpen === 'boolean'
      ? shouldOpen
      : apiEditor.hasAttribute('hidden');

    if (nextState) {
      apiEditor.removeAttribute('hidden');
    } else {
      apiEditor.setAttribute('hidden', 'hidden');
    }
  }

  function formatLimit(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '?';
    if (value >= 1000000) return `${+(value / 1000000).toFixed(1)}M`;
    if (value >= 1000) return `${+(value / 1000).toFixed(1)}K`;
    return String(value);
  }

  function geminiModelLabel(model) {
    const rpd = `${model.rpdEstimated ? '≈' : ''}${formatLimit(model.rpd)}`;
    return `${model.label || model.id} · ${formatLimit(model.rpm)} RPM · ${rpd} RPD`;
  }

  function getGeminiModelOptions() {
    const list = geminiModels.length
      ? geminiModels.filter(model => !getAntigravityOption(model.id))
        .map(model => ({ value: model.id, label: geminiModelLabel(model) }))
      : MODEL_GROUPS.default;
    // 固定选项不依赖 models.list，也不混入普通模型的“自动”调度。
    return [GEMINI_AUTO_OPTION, ...ANTIGRAVITY_OPTIONS, ...list];
  }

  function modelDisplayName(modelId) {
    if (modelId === GEMINI_AUTO_MODEL) return '自动选择模型';
    const agent = getAntigravityOption(modelId);
    if (agent) return agent.label;
    const gemini = geminiModels.find(model => model.id === modelId);
    if (gemini) return gemini.label || gemini.id;
    return MODEL_LABELS[modelId] || modelId;
  }

  function getAvailableModels(apiIndex) {
    if (String(apiIndex) !== LOCAL_API_INDEX) return getGeminiModelOptions();
    if (api4Models.length) {
      return api4Models.map(value => ({ value, label: MODEL_LABELS[value] || value }));
    }
    return MODEL_GROUPS.api4;
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[ch]);
  }

  function syncModelOptions(preferredModel) {
    if (getAntigravityOption(preferredModel)) preferredModel = ANTIGRAVITY_AGENT_ID;
    const models = getAvailableModels(activeKeySelect.value || '1');
    const nextValue = models.some(item => item.value === preferredModel)
      ? preferredModel
      : models[0].value;

    modelSelect.innerHTML = models
      .map(item => `<option value="${escapeHtml(item.value)}">${escapeHtml(item.label)}</option>`)
      .join('');

    modelSelect.value = nextValue;
    refreshCustomSelect(modelSelect);
  }

  function syncAgentModelOptions() {
    const previous = savedAgentModel || 'gemini-4-hydrogen';
    const choices = geminiModels.map(item => ({ id: item.id, label: item.label || item.id }));
    if (!choices.some(item => item.id === previous)) {
      choices.unshift({ id: previous, label: `${previous}（未在探测列表中）` });
    }
    agentModelSelect.innerHTML = choices.map(item =>
      `<option value="${escapeHtml(item.id)}">${escapeHtml(item.label)}</option>`).join('');
    agentModelSelect.value = previous;
    refreshCustomSelect(agentModelSelect);
    setHidden(agentModelField, isApi4() || !getAntigravityOption(modelSelect.value));
  }

  function normalizeApi4ModelDetails(details) {
    if (!Array.isArray(details)) return [];

    return details.reduce((result, item) => {
      if (!item || typeof item !== 'object') return result;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id || result.some(existing => existing.id === id)) return result;

      const efforts = Array.isArray(item.supported_reasoning_efforts)
        ? [...new Set(item.supported_reasoning_efforts
          .filter(value => typeof value === 'string')
          .map(value => value.trim())
          .filter(Boolean))]
        : [];
      const defaultEffort = typeof item.default_reasoning_effort === 'string'
        ? item.default_reasoning_effort.trim()
        : '';

      result.push({
        id,
        supported_reasoning_efforts: efforts,
        default_reasoning_effort: efforts.includes(defaultEffort) ? defaultEffort : ''
      });
      return result;
    }, []);
  }

  function getReasoningCapability(modelId = modelSelect.value) {
    if (!isApi4()) return null;
    const detail = api4ModelDetails.find(item => item.id === modelId);
    return detail && detail.supported_reasoning_efforts.length ? detail : null;
  }

  function reasoningEffortLabel(value) {
    return REASONING_EFFORT_LABELS[value] || value;
  }

  // 只有探测结果明确声明支持时才显示并发送思考强度；旧接口或探测不到时保持原行为。
  function syncReasoningOptions(preferredEffort) {
    if (!isApi4()) {
      // API 1-6 没有可操作的思考档位，不显示只读选择框；后台思考策略不变。
      setHidden(reasoningField, true);
      modelSettingsRow.classList.remove('has-reasoning');
      reasoningEffortSelect.innerHTML = '';
      reasoningEffortSelect.disabled = true;
      refreshCustomSelect(reasoningEffortSelect);
      return null;
    }
    reasoningEffortSelect.disabled = false;
    const capability = getReasoningCapability();
    const efforts = capability ? capability.supported_reasoning_efforts : [];
    const available = efforts.length > 0;

    setHidden(reasoningField, !available);
    modelSettingsRow.classList.toggle('has-reasoning', available);

    if (!available) {
      reasoningEffortSelect.innerHTML = '';
      refreshCustomSelect(reasoningEffortSelect);
      return null;
    }

    const nextValue = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'].find(level => efforts.includes(level)) || '';

    reasoningEffortSelect.innerHTML = [nextValue].filter(Boolean)
      .map(value => `<option value="${escapeHtml(value)}">${escapeHtml(reasoningEffortLabel(value))} · 自动</option>`)
      .join('');
    reasoningEffortSelect.value = nextValue;
    refreshCustomSelect(reasoningEffortSelect);
    return nextValue;
  }

  function getSelectedReasoningEffort() {
    const capability = getReasoningCapability();
    if (!capability) return null;
    return capability.supported_reasoning_efforts.includes(reasoningEffortSelect.value)
      ? reasoningEffortSelect.value
      : null;
  }

  // ==========================================
  // 合并审校（v1.4.0 新增，默认开启）
  // ==========================================
  // v1.4.7：API 1-6 与 API 本地都支持审校。API 1-6 固定沿用 API 1-6 默认模型（同一个调度器）；
  // API 本地可单独选审校模型，留空 = 沿用主译模型。
  // 思考强度复用 1.3 的同一套探测判定，只有明确支持时才显示并下发。
  function reviewModelValue() {
    return reviewModelSelect.value || '';
  }

  function applyReviewEnabledState() {
    reviewToggle.setAttribute('aria-checked', reviewEnabled ? 'true' : 'false');
    reviewBlock.classList.toggle('is-off', !reviewEnabled);
  }

  function syncReviewReasoningOptions(preferredEffort) {
    // 沿用主译模型时，思考强度也跟着主译，不单独出控件。
    const modelId = reviewModelValue();
    const capability = modelId ? getReasoningCapability(modelId) : null;
    const efforts = capability ? capability.supported_reasoning_efforts : [];
    const available = efforts.length > 0;

    setHidden(reviewReasoningField, !available);
    reviewControls.classList.toggle('has-reasoning', available);

    if (!available) {
      reviewReasoningSelect.innerHTML = '';
      refreshCustomSelect(reviewReasoningSelect);
      return;
    }

    const nextValue = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'].find(level => efforts.includes(level)) || '';

    reviewReasoningSelect.innerHTML = [nextValue].filter(Boolean)
      .map(value => `<option value="${escapeHtml(value)}">${escapeHtml(reasoningEffortLabel(value))} · 自动</option>`)
      .join('');
    reviewReasoningSelect.value = nextValue;
    refreshCustomSelect(reviewReasoningSelect);
  }

  function syncReviewOptions(preferredModel, preferredEffort) {
    const api4 = isApi4();
    setHidden(reviewField, false);
    if (reviewBadge) reviewBadge.textContent = api4 ? 'API 本地' : 'API 1-6';
    setHidden(reviewInheritHint, api4);
    setHidden(reviewControls, !api4);

    if (!api4) {
      if (preferredModel !== undefined && preferredModel !== null) savedReviewModel = preferredModel || '';
      if (preferredEffort !== undefined) savedReviewEffort = preferredEffort || null;
      applyReviewEnabledState();
      return;
    }

    const options = [{ value: '', label: '沿用主译模型' }, ...getAvailableModels(LOCAL_API_INDEX)];
    const nextValue = options.some(item => item.value === preferredModel) ? preferredModel : '';

    reviewModelSelect.innerHTML = options
      .map(item => `<option value="${escapeHtml(item.value)}">${escapeHtml(item.label)}</option>`)
      .join('');
    reviewModelSelect.value = nextValue;
    refreshCustomSelect(reviewModelSelect);

    syncReviewReasoningOptions(preferredEffort);
    applyReviewEnabledState();
    rememberReviewChoice();
  }

  function rememberReviewChoice() {
    if (!isApi4()) return;
    savedReviewModel = reviewModelValue();
    savedReviewEffort = getReviewReasoningEffort();
  }

  function getReviewReasoningEffort() {
    const modelId = reviewModelValue();
    if (!modelId) return null;
    const capability = getReasoningCapability(modelId);
    if (!capability) return null;
    return capability.supported_reasoning_efforts.includes(reviewReasoningSelect.value)
      ? reviewReasoningSelect.value
      : null;
  }

  // <svg> 没有 hidden 这个 IDL 属性，直接赋值不会反映到 DOM，必须操作 attribute
  function setHidden(element, hidden) {
    if (!element) return;
    if (hidden) element.setAttribute('hidden', 'hidden');
    else element.removeAttribute('hidden');
  }


  const SELECT_UI = {
    activeKeyIndex: {
      aria: '选择 API',
      icon: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="3.5" y="4" width="13" height="4.5" rx="1.5" stroke-width="1.4"/><rect x="3.5" y="11.5" width="13" height="4.5" rx="1.5" stroke-width="1.4"/><path d="M6.3 6.25h.01M6.3 13.75h.01" stroke-width="2" stroke-linecap="round"/></svg>'
    },
    modelSelect: {
      aria: '选择模型',
      icon: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m10 2.8 6.1 3.5v7L10 16.8l-6.1-3.5v-7L10 2.8Z" stroke-width="1.35" stroke-linejoin="round"/><path d="m4.2 6.5 5.8 3.3 5.8-3.3M10 9.8v6.6" stroke-width="1.35" stroke-linejoin="round"/></svg>'
    },
    agentModelSelect: {
      aria: '选择 Antigravity 底层模型',
      icon: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m10 2.8 6.1 3.5v7L10 16.8l-6.1-3.5v-7L10 2.8Z" stroke-width="1.35" stroke-linejoin="round"/><path d="m4.2 6.5 5.8 3.3 5.8-3.3M10 9.8v6.6" stroke-width="1.35" stroke-linejoin="round"/></svg>'
    },
    reasoningEffortSelect: {
      aria: '选择思考强度',
      compact: true
    },
    reviewModelSelect: {
      aria: '选择审校模型',
      icon: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M4.5 3.8h11v12.4H4.5V3.8Z" stroke-width="1.35" stroke-linejoin="round"/><path d="M7 7.4h6M7 10h6M7 12.6h3.5" stroke-width="1.25" stroke-linecap="round"/></svg>'
    },
    reviewReasoningSelect: {
      aria: '选择审校思考强度',
      compact: true
    },
    targetLang: {
      aria: '选择目标语言',
      icon: '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="6.6" stroke-width="1.35"/><path d="M3.8 10h12.4M10 3.4c1.7 1.8 2.6 4 2.6 6.6s-.9 4.8-2.6 6.6C8.3 14.8 7.4 12.6 7.4 10S8.3 5.2 10 3.4Z" stroke-width="1.25"/></svg>'
    }
  };

  function selectControlMarkup(select, option) {
    const ui = SELECT_UI[select.id] || SELECT_UI.modelSelect;
    const leading = ui.compact
      ? ''
      : `<span class="select-leading" aria-hidden="true">${ui.icon}</span>`;
    return `
      ${leading}
      <span class="select-value">${escapeHtml(option.textContent)}</span>
      <span class="select-chevron" aria-hidden="true">
        <svg viewBox="0 0 20 20" fill="none"><path d="m5.5 7.5 4.5 4.5 4.5-4.5" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </span>`;
  }

  // API 1-6 探测出来的具体模型可以从列表里删除（“自动”不能删；至少保留一个模型）。
  function isGeminiModelRemovable(select, optionValue) {
    return select === modelSelect
      && !isApi4()
      && geminiModels.length > 1
      && optionValue !== GEMINI_AUTO_MODEL
      && !getAntigravityOption(optionValue)
      && geminiModels.some(model => model.id === optionValue);
  }

  const REMOVE_ICON = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m5.5 5.5 9 9m0-9-9 9" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

  function selectOptionMarkup(select, option) {
    const selected = option.value === select.value;
    const searchText = `${option.textContent} ${option.value}`.toLocaleLowerCase();
    const removable = isGeminiModelRemovable(select, option.value);
    const removeButton = removable
      ? `<span class="option-remove" role="button" tabindex="-1" data-remove="${escapeHtml(option.value)}"
              title="从列表中删除此模型（Delete 键也可以）" aria-label="删除 ${escapeHtml(option.textContent)}">${REMOVE_ICON}</span>`
      : '';
    // API 1-6 的模型选项分两行：模型名 / “5 RPM · 20 RPD”，限额不再被省略号截掉。
    const parts = String(option.textContent).split(' · ');
    const twoLine = select === modelSelect && !isApi4() && parts.length > 1;
    const labelHtml = twoLine
      ? `<span class="option-label is-two-line"><span class="option-name">${escapeHtml(parts[0])}</span><span class="option-meta">${escapeHtml(parts.slice(1).join(' · '))}</span></span>`
      : `<span class="option-label">${escapeHtml(option.textContent)}</span>`;
    return `
      <button type="button" class="select-option${removable ? ' has-remove' : ''}" role="option"
              data-value="${escapeHtml(option.value)}"
              data-search="${escapeHtml(searchText)}"
              aria-selected="${selected}">
        ${labelHtml}
        ${removeButton}
        <svg class="option-check" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="m4.5 10.4 3.3 3.2 7.7-7.4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>
      </button>`;
  }

  function filterSelectOptions(select, query = '') {
    const state = enhancedSelects.get(select);
    if (!state) return [];

    const normalized = String(query).trim().toLocaleLowerCase();
    const items = Array.from(state.list.querySelectorAll('.select-option'));
    const visible = [];

    items.forEach(item => {
      const matches = !normalized || (item.dataset.search || '').includes(normalized);
      item.hidden = !matches;
      if (matches) visible.push(item);
    });

    state.empty.hidden = visible.length > 0;
    if (!state.popover.hidden) {
      requestAnimationFrame(() => positionCustomPopover(state));
    }
    return visible;
  }

  function refreshCustomSelect(select) {
    const state = enhancedSelects.get(select);
    if (!state) return;

    const options = Array.from(select.options);
    const selected = options.find(option => option.value === select.value) || options[0];

    if (!selected) {
      state.control.innerHTML = '<span class="select-value">暂无可用选项</span>';
      state.control.disabled = true;
      state.list.innerHTML = '';
      state.search.hidden = true;
      state.empty.hidden = false;
      return;
    }

    const ui = SELECT_UI[select.id] || { aria: '选择选项' };
    state.control.disabled = !!select.disabled;
    state.control.setAttribute('aria-disabled', String(!!select.disabled));
    state.control.innerHTML = selectControlMarkup(select, selected);
    state.control.setAttribute('aria-label', `${ui.aria}：${selected.textContent}`);
    state.list.innerHTML = options.map(option => selectOptionMarkup(select, option)).join('');

    const searchable = (select.id === 'modelSelect' || select.id === 'reviewModelSelect' || select.id === 'agentModelSelect') && options.length > 8;
    state.search.hidden = !searchable;
    if (!searchable) state.searchInput.value = '';
    filterSelectOptions(select, searchable ? state.searchInput.value : '');
  }

  function closeCustomSelect(select, restoreFocus = false) {
    const state = enhancedSelects.get(select);
    if (!state || state.popover.hidden) return;

    state.popover.hidden = true;
    state.shell.classList.remove('is-open');
    state.control.setAttribute('aria-expanded', 'false');
    state.searchInput.value = '';
    filterSelectOptions(select, '');
    if (restoreFocus) state.control.focus({ preventScroll: true });
  }

  function closeAllCustomSelects(exceptSelect = null) {
    enhancedSelects.forEach((_, select) => {
      if (select !== exceptSelect) closeCustomSelect(select);
    });
  }

  const SELECT_POPOVER_GAP = 6;
  const SELECT_POPOVER_VIEWPORT_MARGIN = 8;

  // 将下拉层固定在视口中，并根据上下空间自动选择展开方向。
  // 这样下拉层不会增加 popup 的 scrollHeight，也就不会引发外层滚动条和布局偏移。
  function positionCustomPopover(state) {
    const { control, popover } = state;
    const controlRect = control.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const viewportHeight = document.documentElement.clientHeight;
    const maxPopoverWidth = Math.max(1, viewportWidth - SELECT_POPOVER_VIEWPORT_MARGIN * 2);
    const popoverWidth = Math.min(controlRect.width, maxPopoverWidth);
    const popoverLeft = Math.min(
      Math.max(SELECT_POPOVER_VIEWPORT_MARGIN, controlRect.left),
      Math.max(SELECT_POPOVER_VIEWPORT_MARGIN, viewportWidth - SELECT_POPOVER_VIEWPORT_MARGIN - popoverWidth)
    );

    popover.style.left = `${Math.round(popoverLeft)}px`;
    popover.style.width = `${Math.round(popoverWidth)}px`;
    popover.style.top = '0px';
    popover.style.maxHeight = `${Math.max(1, viewportHeight - SELECT_POPOVER_VIEWPORT_MARGIN * 2)}px`;

    const naturalHeight = popover.offsetHeight;
    const spaceBelow = Math.max(
      0,
      viewportHeight - controlRect.bottom - SELECT_POPOVER_GAP - SELECT_POPOVER_VIEWPORT_MARGIN
    );
    const spaceAbove = Math.max(
      0,
      controlRect.top - SELECT_POPOVER_GAP - SELECT_POPOVER_VIEWPORT_MARGIN
    );
    const openBelow = spaceBelow >= naturalHeight
      || (spaceAbove < naturalHeight && spaceBelow >= spaceAbove);
    const availableHeight = openBelow ? spaceBelow : spaceAbove;

    popover.style.maxHeight = `${Math.max(1, Math.floor(availableHeight))}px`;

    const popoverHeight = popover.offsetHeight;
    const preferredTop = openBelow
      ? controlRect.bottom + SELECT_POPOVER_GAP
      : controlRect.top - SELECT_POPOVER_GAP - popoverHeight;
    const popoverTop = Math.max(
      SELECT_POPOVER_VIEWPORT_MARGIN,
      Math.min(preferredTop, viewportHeight - SELECT_POPOVER_VIEWPORT_MARGIN - popoverHeight)
    );

    popover.style.top = `${Math.round(popoverTop)}px`;
    popover.dataset.placement = openBelow ? 'bottom' : 'top';
  }

  function keepSelectedOptionVisible(state, selectedOption) {
    if (!selectedOption) return;

    const optionRect = selectedOption.getBoundingClientRect();
    const listRect = state.list.getBoundingClientRect();

    if (optionRect.top < listRect.top) {
      state.list.scrollTop -= listRect.top - optionRect.top + 2;
    } else if (optionRect.bottom > listRect.bottom) {
      state.list.scrollTop += optionRect.bottom - listRect.bottom + 2;
    }
  }

  function openCustomSelect(select) {
    const state = enhancedSelects.get(select);
    if (!state || !select.options.length) return;

    closeAllCustomSelects(select);
    refreshCustomSelect(select);
    state.popover.style.visibility = 'hidden';
    state.popover.hidden = false;
    state.shell.classList.add('is-open');
    state.control.setAttribute('aria-expanded', 'true');
    positionCustomPopover(state);
    state.popover.style.visibility = '';

    requestAnimationFrame(() => {
      positionCustomPopover(state);
      const selectedOption = state.list.querySelector('[aria-selected="true"]');
      keepSelectedOptionVisible(state, selectedOption);

      if (!state.search.hidden) {
        state.searchInput.focus({ preventScroll: true });
      } else {
        (selectedOption || state.list.querySelector('.select-option'))?.focus({ preventScroll: true });
      }
    });
  }

  function enhanceSelect(select) {
    const shell = select.closest('.select-shell');
    if (!shell || enhancedSelects.has(select)) return;

    const ui = SELECT_UI[select.id] || { aria: '选择选项' };
    const control = document.createElement('button');
    const popover = document.createElement('div');
    const search = document.createElement('div');
    const list = document.createElement('div');
    const empty = document.createElement('div');
    const searchInput = document.createElement('input');
    const listId = `${select.id}-options`;

    control.type = 'button';
    control.className = 'select-control';
    control.setAttribute('role', 'combobox');
    control.setAttribute('aria-haspopup', 'listbox');
    control.setAttribute('aria-expanded', 'false');
    control.setAttribute('aria-controls', listId);
    control.setAttribute('aria-label', ui.aria);

    popover.className = 'select-popover';
    popover.hidden = true;

    search.className = 'select-search';
    search.hidden = true;
    search.innerHTML = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="8.7" cy="8.7" r="4.7" stroke-width="1.5"/><path d="m12.2 12.2 3.6 3.6" stroke-width="1.5" stroke-linecap="round"/></svg>';
    searchInput.type = 'search';
    searchInput.placeholder = '搜索模型';
    searchInput.autocomplete = 'off';
    searchInput.spellcheck = false;
    searchInput.setAttribute('aria-label', '搜索模型');
    search.append(searchInput);

    list.id = listId;
    list.className = 'select-menu';
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-label', ui.aria);

    empty.className = 'select-empty';
    empty.textContent = '没有匹配的模型';
    empty.hidden = true;

    popover.append(search, list, empty);
    shell.classList.add('is-enhanced');
    shell.append(control);
    document.body.append(popover);
    enhancedSelects.set(select, { shell, control, popover, search, searchInput, list, empty });
    refreshCustomSelect(select);

    control.addEventListener('click', () => {
      if (popover.hidden) openCustomSelect(select);
      else closeCustomSelect(select);
    });

    control.addEventListener('keydown', event => {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
        event.preventDefault();
        openCustomSelect(select);
      }
    });

    list.addEventListener('click', event => {
      const removeTarget = event.target.closest('.option-remove');
      if (removeTarget) {
        event.preventDefault();
        event.stopPropagation();
        removeGeminiModelFromList(removeTarget.dataset.remove);
        return;
      }

      const item = event.target.closest('.select-option');
      if (!item) return;
      select.value = item.dataset.value;
      refreshCustomSelect(select);
      select.dispatchEvent(new Event('change', { bubbles: true }));
      closeCustomSelect(select, true);
    });

    list.addEventListener('keydown', event => {
      const items = Array.from(list.querySelectorAll('.select-option:not([hidden])'));
      const current = items.indexOf(document.activeElement);

      if (event.key === 'Escape') {
        event.preventDefault();
        closeCustomSelect(select, true);
        return;
      }

      if (event.key === 'Delete' && current >= 0 && items[current].classList.contains('has-remove')) {
        event.preventDefault();
        const neighbor = items[current + 1] || items[current - 1];
        removeGeminiModelFromList(items[current].dataset.value).then(done => {
          if (done && neighbor) {
            const again = list.querySelector(`.select-option[data-value="${CSS.escape(neighbor.dataset.value)}"]`);
            if (again) again.focus({ preventScroll: true });
          }
        });
        return;
      }

      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();

      let next = current;
      if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = items.length - 1;
      else if (event.key === 'ArrowDown') next = Math.min(items.length - 1, current + 1);
      else next = Math.max(0, current - 1);
      items[next]?.focus();
    });

    searchInput.addEventListener('input', () => {
      filterSelectOptions(select, searchInput.value);
    });

    searchInput.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeCustomSelect(select, true);
        return;
      }

      const items = filterSelectOptions(select, searchInput.value);
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        (items.find(item => item.getAttribute('aria-selected') === 'true') || items[0])?.focus();
      } else if (event.key === 'Enter' && items.length) {
        event.preventDefault();
        items[0].click();
      }
    });
  }

  function initCustomSelects() {
    document.querySelectorAll('.select-shell > select').forEach(enhanceSelect);

    document.addEventListener('click', event => {
      const eventPath = typeof event.composedPath === 'function' ? event.composedPath() : [];
      enhancedSelects.forEach((state, select) => {
        const clickedInside = eventPath.length
          ? eventPath.includes(state.shell) || eventPath.includes(state.popover)
          : state.shell.contains(event.target) || state.popover.contains(event.target);
        if (!clickedInside) closeCustomSelect(select);
      });
    });

    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') closeAllCustomSelects();
    });

    const repositionOpenPopovers = () => {
      enhancedSelects.forEach(state => {
        if (!state.popover.hidden) positionCustomPopover(state);
      });
    };

    window.addEventListener('resize', repositionOpenPopovers);
    window.addEventListener('scroll', repositionOpenPopovers, { passive: true });
  }

  // 右侧按钮：API 1-6 是「编辑 Key」，API 本地变成「模型探测」
  function updateActionButton() {
    const api4 = isApi4();

    // API 1-6：齿轮旁边多一个“探测模型与限额”按钮
    apiRow.classList.toggle('has-probe', !api4);
    setHidden(geminiProbeBtn, api4);
    setHidden(geminiProbeIcon, geminiProbing);
    setHidden(geminiProbeSpinner, !geminiProbing);
    geminiProbeBtn.disabled = geminiProbing;
    geminiProbeBtn.classList.toggle('probing', geminiProbing);

    if (probing) {
      setHidden(gearIcon, true);
      setHidden(probeIcon, true);
      setHidden(probeSpinner, false);
      apiActionBtn.disabled = true;
      apiActionBtn.classList.add('probing');
      apiActionBtn.title = '正在探测模型…';
      apiActionBtn.setAttribute('aria-label', '正在探测模型');
      return;
    }

    setHidden(probeSpinner, true);
    apiActionBtn.disabled = false;
    apiActionBtn.classList.remove('probing');
    setHidden(gearIcon, api4);
    setHidden(probeIcon, !api4);

    const title = api4 ? '探测 API 本地支持的模型' : '编辑 API Keys';
    apiActionBtn.title = title;
    apiActionBtn.setAttribute('aria-label', title);

    if (api4) toggleApiEditor(false);
  }

  function formatTime(ms) {
    const date = new Date(ms);
    const pad = value => String(value).padStart(2, '0');
    return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function updateModelHint() {
    const api4 = isApi4();
    setHidden(modelHint, !api4);
    syncAgentModelOptions();

    // “恢复已删除的模型”只在 API 1-6 且确实删过模型时出现
    const removedCount = geminiRemovedModels.length;
    setHidden(geminiRestoreBtn, api4 || !removedCount);
    geminiRestoreBtn.textContent = `恢复已删除的 ${removedCount} 个模型`;

    if (!api4) {
      const agent = getAntigravityOption(modelSelect.value);
      if (reviewInheritHint) reviewInheritHint.textContent = agent
        ? `审校：使用 Antigravity 和 ${savedAgentModel}；只换 Key，不降级。`
        : '审校：沿用 API 1-6 的模型调度和思考配置。';
      modelHint.textContent = '';
      return;
    }

    const capability = getReasoningCapability();
    if (capability) {
      const highest = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'].find(level => capability.supported_reasoning_efforts.includes(level));
      modelHint.textContent = highest ? `已探测到 ${capability.supported_reasoning_efforts.length} 档思考强度 · 自动使用 ${reasoningEffortLabel(highest)}。` : '思考档位无法排序，未自动设置。';
      return;
    }

    modelHint.textContent = '点击 API 右侧按钮更新模型；未检测到思考强度时保持原请求。';
  }

  function updateActiveKeyHint() {
    const activeIndex = activeKeySelect.value || '1';

    if (activeIndex === LOCAL_API_INDEX) {
      activeKeyHint.textContent = '本地服务 · 点击右侧按钮检测模型。';
      return;
    }

    const activeInput = document.getElementById(`apiKey${activeIndex}`);
    const hasValue = activeInput && activeInput.value.trim().length > 0;
    const filledCount = keyInputs.filter(input => input && input.value.trim().length > 0).length;

    if (!hasValue) {
      activeKeyHint.textContent = `API ${activeIndex} 未配置 · 点击右侧按钮添加 Key。`;
      return;
    }

    activeKeyHint.textContent = filledCount > 1
      ? `已配置 ${filledCount} 个 Key · 每次请求自动分配给最空闲的 API。`
      : `API ${activeIndex} 已配置 · 添加更多 Key 可分摊请求。`;
  }

  function getFormConfig() {
    return {
      ...readKeyInputs(),
      geminiRateImportText: rateImportText.value.trim(),
      activeKeyIndex: activeKeySelect.value,
      apiSlotsVersion: API_SLOTS_VERSION,
      selectedModel: modelSelect.value,
      antigravityModel: savedAgentModel,
      selectedReasoningEffort: getSelectedReasoningEffort(),
      targetLang: targetLangSelect.value,
      reviewEnabled,
      reviewModel: isApi4() ? reviewModelValue() : savedReviewModel,
      reviewReasoningEffort: isApi4() ? getReviewReasoningEffort() : savedReviewEffort
    };
  }

  function handleApiChange(preferredModel, preferredReasoningEffort, preferredReviewModel, preferredReviewEffort) {
    refreshCustomSelect(activeKeySelect);
    syncModelOptions(preferredModel || modelSelect.value);
    syncReasoningOptions(preferredReasoningEffort);
    syncReviewOptions(
      preferredReviewModel === undefined ? savedReviewModel : preferredReviewModel,
      preferredReviewEffort === undefined ? savedReviewEffort : preferredReviewEffort
    );
    updateActionButton();
    updateModelHint();
    updateActiveKeyHint();
  }

  // ==========================================
  // API 本地模型探测
  // ==========================================
  async function runModelProbe() {
    if (probing) return;

    probing = true;
    updateActionButton();
    showStatus('正在探测 API 本地支持的模型，请稍候…', true, true);

    try {
      const response = await chrome.runtime.sendMessage({ action: 'PROBE_API4_MODELS' });

      if (!response || !response.ok) {
        const reason = response && response.error ? response.error : '未知原因';
        showStatus(`模型探测失败：${reason}`);
        return;
      }

      api4Models = Array.isArray(response.models) ? response.models : [];
      api4ModelDetails = normalizeApi4ModelDetails(response.modelDetails);

      const stored = await chrome.storage.local.get([
        'selectedModel',
        'selectedReasoningEffort',
        'reviewModel',
        'reviewReasoningEffort'
      ]);
      syncModelOptions(stored.selectedModel || modelSelect.value);
      syncReasoningOptions(stored.selectedReasoningEffort);
      syncReviewOptions(stored.reviewModel || '', stored.reviewReasoningEffort);
      updateModelHint();

      await chrome.storage.local.set({
        selectedModel: modelSelect.value,
        selectedReasoningEffort: getSelectedReasoningEffort(),
        reviewModel: reviewModelValue(),
        reviewReasoningEffort: getReviewReasoningEffort()
      });
      showStatus(getReasoningCapability()
        ? '模型与思考强度已更新并保存。'
        : '模型列表已更新；未检测到思考强度。', true);
    } catch (error) {
      showStatus(`模型探测失败：${error.message}`);
    } finally {
      probing = false;
      updateActionButton();
    }
  }

  // ==========================================
  // API 1-6：从模型列表里手动删除 / 恢复
  // ==========================================
  // 删除后的模型不会参与调度，重新探测也不会加回来；随时可以点“恢复已删除的模型”找回。
  async function removeGeminiModelFromList(modelId) {
    if (isApi4()) return false;
    const model = geminiModels.find(item => item.id === modelId);
    if (!model) return false;

    if (geminiModels.length <= 1) {
      showStatus('至少要保留一个模型，不能全部删除。');
      return false;
    }

    try {
      const response = await chrome.runtime.sendMessage({ action: 'REMOVE_GEMINI_MODEL', modelId });
      if (!response || !response.ok) {
        showStatus(`删除失败：${(response && response.error) || '未知原因'}`);
        return false;
      }

      geminiModels = Array.isArray(response.models) ? response.models : [];
      geminiRemovedModels = Array.isArray(response.removed) ? response.removed : [];

      // 正好选着被删的模型：回到“自动”。
      const preferred = modelSelect.value === modelId ? GEMINI_AUTO_MODEL : modelSelect.value;
      syncModelOptions(preferred);
      updateModelHint();
      await chrome.storage.local.set({ selectedModel: modelSelect.value });

      showStatus(`已删除 ${model.label || model.id}，不再使用；可点「恢复已删除的模型」找回。`, true);
      return true;
    } catch (error) {
      showStatus(`删除失败：${error.message}`);
      return false;
    }
  }

  async function restoreRemovedGeminiModels() {
    try {
      const response = await chrome.runtime.sendMessage({ action: 'RESTORE_GEMINI_MODELS' });
      if (!response || !response.ok) {
        showStatus(`恢复失败：${(response && response.error) || '未知原因'}`);
        return;
      }

      geminiModels = Array.isArray(response.models) ? response.models : [];
      geminiRemovedModels = Array.isArray(response.removed) ? response.removed : [];
      syncModelOptions(modelSelect.value);
      updateModelHint();
      showStatus(`已恢复 ${response.restoredCount || 0} 个模型，并按最新限额重新排序。`, true);
    } catch (error) {
      showStatus(`恢复失败：${error.message}`);
    }
  }

  // ==========================================
  // API 1-6 模型探测（同时拉取限额信息）
  // ==========================================
  // 先保存 Key 与限额表，后台才能用最新的输入去探测。
  async function saveGeminiProbeInputs() {
    const stored = await chrome.storage.local.get(['geminiRateImportText']);
    const text = rateImportText.value.trim();
    const patch = {
      ...readKeyInputs(),
      geminiRateImportText: text
    };
    if (text !== (stored.geminiRateImportText || '')) patch.geminiRateImportAt = Date.now();
    await chrome.storage.local.set(patch);
  }

  async function runGeminiProbe() {
    if (geminiProbing) return;

    if (!keyInputs.some(input => input.value.trim())) {
      toggleApiEditor(true);
      showStatus('请先填写至少一个 API Key，再探测模型。');
      return;
    }

    geminiProbing = true;
    updateActionButton();
    showStatus('正在探测模型与思考参数（每个模型最多 5 次真实请求，可能消耗额度）…', true, true);

    try {
      await saveGeminiProbeInputs();
      const response = await chrome.runtime.sendMessage({ action: 'PROBE_GEMINI_MODELS' });

      if (!response || !response.ok) {
        if (response && Array.isArray(response.removed)) {
          geminiRemovedModels = response.removed;
          updateModelHint();
        }
        showStatus(`模型探测失败：${(response && response.error) || '未知原因'}`);
        return;
      }

      geminiModels = Array.isArray(response.models) ? response.models : [];
      geminiExcludedModels = Array.isArray(response.excluded) ? response.excluded : [];
      geminiRemovedModels = Array.isArray(response.removed) ? response.removed : geminiRemovedModels;
      geminiModelsUpdatedAt = response.updatedAt || Date.now();

      const stored = await chrome.storage.local.get(['selectedModel']);
      syncModelOptions(stored.selectedModel || modelSelect.value);
      updateModelHint();
      await chrome.storage.local.set({ selectedModel: modelSelect.value });

      const badKeys = (response.keyStatus || []).filter(item => !item.ok).map(item => `API ${item.index}`);
      const keyNote = badKeys.length ? `；${badKeys.join('、')} 拉取失败，请检查 Key` : '';
      const importNote = response.importedCount ? `，已导入 ${response.importedCount} 条 AI Studio 限额` : '';
      const first = geminiModels[0];
      const removedNote = geminiRemovedModels.length ? `，已跳过你删除的 ${geminiRemovedModels.length} 个` : '';
      const agent = getAntigravityOption(modelSelect.value);
      const selectionNote = agent
        ? `；保留 ${agent.label} 选择（未验证智能体权限）`
        : `，首选 ${first.label || first.id}`;
      const verified = geminiModels.filter(item => item.thinkingProbe && item.thinkingProbe.status === 'verified').length;
      showStatus(`已探测 ${geminiModels.length} 个模型，${verified} 个思考参数验证成功；其他未确认${importNote}${removedNote}${selectionNote}${keyNote}`, !badKeys.length);
    } catch (error) {
      showStatus(`模型探测失败：${error.message}`);
    } finally {
      geminiProbing = false;
      updateActionButton();
    }
  }

  // ==========================================
  // 初始化
  // ==========================================
  syncModelOptions(GEMINI_AUTO_MODEL);
  initCustomSelects();

  chrome.storage.local.get([
    ...GEMINI_KEY_INDEXES.map(index => `apiKey${index}`),
    'activeKeyIndex',
    'apiSlotsVersion',
    'selectedModel',
    'antigravityModel',
    'selectedReasoningEffort',
    'targetLang',
    'api4Models',
    'api4ModelDetails',
    'geminiModels',
    'geminiExcludedModels',
    'geminiRemovedModels',
    'geminiModelsUpdatedAt',
    'geminiRateImportText',
    'lastGeminiModelSwitch',
    'lastKeySwitch',
    'reviewEnabled',
    'reviewModel',
    'reviewReasoningEffort'
  ], (result) => {
    GEMINI_KEY_INDEXES.forEach(index => {
      if (result[`apiKey${index}`]) document.getElementById(`apiKey${index}`).value = result[`apiKey${index}`];
    });
    if (result.geminiRateImportText) rateImportText.value = result.geminiRateImportText;

    savedAgentModel = result.antigravityModel || (String(result.selectedModel || '').startsWith(`${ANTIGRAVITY_AGENT_ID}::`) ? result.selectedModel.split('::')[1] : 'gemini-4-hydrogen');
    geminiModels = Array.isArray(result.geminiModels) ? result.geminiModels : [];
    geminiExcludedModels = Array.isArray(result.geminiExcludedModels) ? result.geminiExcludedModels : [];
    geminiRemovedModels = Array.isArray(result.geminiRemovedModels) ? result.geminiRemovedModels : [];
    geminiModelsUpdatedAt = result.geminiModelsUpdatedAt || 0;

    api4Models = Array.isArray(result.api4Models) ? result.api4Models : [];
    api4ModelDetails = normalizeApi4ModelDetails(result.api4ModelDetails);

    activeKeySelect.value = resolveActiveKeyIndex(result);
    if (Number(result.apiSlotsVersion) !== API_SLOTS_VERSION) {
      chrome.storage.local.set({ activeKeyIndex: activeKeySelect.value, apiSlotsVersion: API_SLOTS_VERSION });
    }
    targetLangSelect.value = result.targetLang || 'zh-CN';
    refreshCustomSelect(activeKeySelect);
    refreshCustomSelect(targetLangSelect);

    // 默认开启：只有存过 false 才关。
    reviewEnabled = result.reviewEnabled !== false;

    handleApiChange(
      result.selectedModel || GEMINI_AUTO_MODEL,
      result.selectedReasoningEffort,
      result.reviewModel || '',
      result.reviewReasoningEffort
    );

    // 后台因限流自动切过 Key 时，打开弹窗能看到提示
    const lastSwitch = result.lastKeySwitch;
    const lastModelSwitch = result.lastGeminiModelSwitch;
    const recent = item => item && Date.now() - (item.at || 0) < 30 * 60 * 1000;
    if (recent(lastModelSwitch) && (!recent(lastSwitch) || lastModelSwitch.at >= lastSwitch.at)) {
      showStatus(`上次因所有 API 限流已换模型：${lastModelSwitch.fromLabel} → ${lastModelSwitch.toLabel}`, true);
    } else if (recent(lastSwitch)) {
      showStatus(`上次因限流已自动切换：API ${lastSwitch.from} → API ${lastSwitch.to}`, true);
    }
  });

  activeKeySelect.addEventListener('change', () => {
    handleApiChange();
  });

  modelSelect.addEventListener('change', () => {
    refreshCustomSelect(modelSelect);
    syncReasoningOptions();
    updateModelHint();
  });

  agentModelSelect.addEventListener('change', () => {
    savedAgentModel = agentModelSelect.value;
    refreshCustomSelect(agentModelSelect);
    chrome.storage.local.set({ antigravityModel: savedAgentModel });
    updateModelHint();
  });

  reviewModelSelect.addEventListener('change', () => {
    syncReviewReasoningOptions();
    rememberReviewChoice();
  });

  reviewReasoningSelect.addEventListener('change', rememberReviewChoice);

  reviewToggle.addEventListener('click', () => {
    reviewEnabled = !reviewEnabled;
    applyReviewEnabledState();
    chrome.storage.local.set({ reviewEnabled });
    showStatus(reviewEnabled
      ? '已开启合并审校：每 3 批追加一次。'
      : '已关闭合并审校：仅保留第一遍译文。', true);
  });

  keyInputs.forEach(input => input.addEventListener('input', updateActiveKeyHint));

  geminiProbeBtn.addEventListener('click', () => {
    runGeminiProbe();
  });

  geminiRestoreBtn.addEventListener('click', () => {
    restoreRemovedGeminiModels();
  });

  apiActionBtn.addEventListener('click', () => {
    if (isApi4()) {
      runModelProbe();
      return;
    }
    toggleApiEditor(apiEditor.hasAttribute('hidden'));
  });

  closeApiEditorBtn.addEventListener('click', () => {
    toggleApiEditor(false);
  });

  // 后台自动切换 Key / 更新模型列表后，同步弹窗显示
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;

    let modelCapabilitiesChanged = false;

    if (changes.api4Models) {
      api4Models = Array.isArray(changes.api4Models.newValue) ? changes.api4Models.newValue : [];
      modelCapabilitiesChanged = true;
    }

    if (changes.api4ModelDetails) {
      api4ModelDetails = normalizeApi4ModelDetails(changes.api4ModelDetails.newValue);
      modelCapabilitiesChanged = true;
    }

    // 429 学习到真实限额后，后台会刷新 geminiModels，这里同步下拉显示。
    if (changes.geminiRemovedModels) {
      geminiRemovedModels = Array.isArray(changes.geminiRemovedModels.newValue) ? changes.geminiRemovedModels.newValue : [];
      updateModelHint();
    }

    if (changes.geminiModels) {
      geminiModels = Array.isArray(changes.geminiModels.newValue) ? changes.geminiModels.newValue : [];
      if (!isApi4()) syncModelOptions(modelSelect.value);
      updateModelHint();
    }

    if (modelCapabilitiesChanged) {
      if (isApi4()) {
        syncModelOptions(modelSelect.value);
        syncReasoningOptions(reasoningEffortSelect.value);
        syncReviewOptions(reviewModelValue(), reviewReasoningSelect.value);
      }
      updateModelHint();
    }

    if (changes.activeKeyIndex) {
      const nextIndex = resolveActiveKeyIndex({ activeKeyIndex: changes.activeKeyIndex.newValue, apiSlotsVersion: API_SLOTS_VERSION });
      if (nextIndex !== activeKeySelect.value) {
        activeKeySelect.value = nextIndex;
        handleApiChange(undefined, reasoningEffortSelect.value);
        showStatus(`检测到限流，已自动切换到 API ${nextIndex}`, true);
      }
    }
  });

  // 后台实时通知（弹窗开着时）
  chrome.runtime.onMessage.addListener((request) => {
    if (request && request.action === 'API_MODEL_SWITCHED') {
      showStatus(request.text || `已自动切换到 ${request.to}`, true);
    }
    if (request && request.action === 'API_KEY_SWITCHED') {
      showStatus(request.text || `已自动切换到 API ${request.to}`, true);
    }
  });

  saveBtn.addEventListener('click', () => {
    const config = getFormConfig();
    chrome.storage.local.get(['geminiRateImportText'], stored => {
      if (config.geminiRateImportText !== (stored.geminiRateImportText || '')) {
        chrome.storage.local.set({ geminiRateImportAt: Date.now() });
      }
    });
    chrome.storage.local.set(config, () => {
      updateActiveKeyHint();
      toggleApiEditor(false);
      showStatus('设置已保存。', true);
    });
  });

  translateBtn.addEventListener('click', async () => {
    const config = getFormConfig();
    const api4 = config.activeKeyIndex === LOCAL_API_INDEX;

    if (!api4) {
      // 当前选中的 Key 是空的：直接自动改用第一个已填写的 Key，无需手动切换
      let activeApiKey = config[`apiKey${config.activeKeyIndex}`];

      if (!activeApiKey) {
        const fallbackIndex = GEMINI_KEY_INDEXES.find(index => config[`apiKey${index}`]);

        if (!fallbackIndex) {
          toggleApiEditor(true);
          showStatus(`请先在齿轮中填写 API ${config.activeKeyIndex}。`);
          return;
        }

        activeKeySelect.value = fallbackIndex;
        config.activeKeyIndex = fallbackIndex;
        activeApiKey = config[`apiKey${fallbackIndex}`];
        handleApiChange(config.selectedModel, config.selectedReasoningEffort);
        config.selectedModel = modelSelect.value;
        config.selectedReasoningEffort = getSelectedReasoningEffort();
        showStatus(`原选中的 Key 为空，已自动改用 API ${fallbackIndex}。`, true);
      }
    }

    const modelLabel = modelDisplayName(config.selectedModel);
    // 状态栏顺便告诉用户这次走了哪个审校模型（API 1-6 固定沿用默认模型）。
    const reviewModelId = config.reviewModel || config.selectedModel;
    const reviewLabel = !config.reviewEnabled
      ? ''
      : api4
        ? ` · 审校 ${MODEL_LABELS[reviewModelId] || reviewModelId}`
        : ' · 审校 沿用默认模型';

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

      if (!tab || !tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('edge://')
                 || tab.url.startsWith('about:') || tab.url.startsWith('chrome-extension://')) {
        showStatus('无法在此特殊页面运行翻译插件');
        return;
      }

      await chrome.storage.local.set(config);

      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content.js']
      });

      chrome.tabs.sendMessage(tab.id, {
        action: 'START_TRANSLATE',
        targetLang: config.targetLang
      }, (response) => {
        if (chrome.runtime.lastError) {
          console.debug('sendMessage lastError:', chrome.runtime.lastError.message);
          return;
        }

        // 翻译途中再次点击 = 取消；已有译文时 = 清除
        if (response && response.status === 'cancelled') {
          showStatus('已取消翻译，剩余批次不再发送。', true);
        } else if (response && response.status === 'cleared') {
          showStatus('已清除译文，恢复原文。', true);
        }
      });

      updateActiveKeyHint();
      showStatus(`已使用 API ${config.activeKeyIndex} · ${modelLabel}${reviewLabel} 启动翻译`, true);
    } catch (error) {
      console.error('注入或发送消息失败:', error);
      showStatus('启动翻译失败，请刷新页面后重试');
    }
  });
});
