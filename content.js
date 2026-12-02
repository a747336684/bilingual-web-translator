
// ==========================================
// 1. 初始化防御 (极度重要：防止重复绑定监听器)
// ==========================================
if (window.__geminiTranslatorInit) {
  console.log("[Gemini Translator] 脚本已注入，跳过重复初始化。");
} else {
  window.__geminiTranslatorInit = true;

  // ✅ 页面级缓存池，刷新页面才会清空
  window.__geminiTranslationCache = window.__geminiTranslationCache || {};
  // 辅助对象：用于记录当前正在请求的 ID 对应的原文，方便 API 返回后存入缓存
  window.__geminiPendingOriginals = window.__geminiPendingOriginals || {};
  // 合并审校会让同一个 id 二次到达（初译 → 终稿），而 pending 在初译时已被清掉；
  // 这份不清理的副本让终稿也能找到原文，正确覆写缓存。
  window.__geminiSourceById = window.__geminiSourceById || {};

  // 注入加载动画和过渡效果的 CSS
  injectStyles();

  // 隔离译文上的点击，避免触发站点重渲染后译文被挤到文末
  installInteractionIsolation();

  // 当前页面是否有正在进行的翻译（用于“翻译途中再次点击 = 取消”）
  window.__geminiTranslating = window.__geminiTranslating || false;

  // 通知后台取消本标签页的翻译：中止在途请求 + 丢弃尚未发出的批次
  function cancelBackgroundTranslation() {
    try {
      chrome.runtime.sendMessage(
        { action: 'CANCEL_TRANSLATION' },
        () => void chrome.runtime.lastError
      );
    } catch (e) {}
  }

  // 2. 统一监听来自 popup 或 background 的消息
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {

    if (request.action === "START_TRANSLATE") {
      // ✅ 功能1：已有译文或翻译进行中 → 本次点击当作“取消 / 清除”，恢复未翻译状态
      const existingTranslations = document.querySelectorAll('.gemini-translation-result');
      const wasTranslating = window.__geminiTranslating === true;

      if (existingTranslations.length > 0 || wasTranslating) {
        console.log(`[Gemini Translator] ${wasTranslating ? '翻译进行中，执行取消' : '检测到已有翻译，执行清除'}，恢复未翻译状态...`);

        // 关键修复：先让后台停手（中止在途请求、丢弃未发批次）。
        // 否则只是清了 DOM，后台仍会按原计划把剩余批次一个个发出去，看起来就是“停不下来”。
        cancelBackgroundTranslation();
        window.__geminiTranslating = false;
        // 故意保留 __geminiPendingOriginals：取消后才回来的在途译文照旧写进缓存。
        // 缓存按原文 innerHTML 做键，写进去不会串段，下次点翻译还能秒出，省掉一批重复请求。

        // 移除所有译文节点
        existingTranslations.forEach(el => el.remove());
        // 移除标记，允许下次重新提取
        document.querySelectorAll('.gemini-translated-mark').forEach(el => el.classList.remove('gemini-translated-mark'));
        // 清理可能卡住的转圈圈
        document.querySelectorAll('.gemini-inline-spinner').forEach(el => el.remove());
        stopPlacementGuard();

        if (wasTranslating) showTranslatorToast('已取消翻译');

        sendResponse({ status: wasTranslating ? "cancelled" : "cleared" });
        return; // 结束执行，直接返回
      }

      console.log(`[Gemini Translator] 开始提取网页内容，目标语言：${request.targetLang}`);
      extractAndMarkText(request.targetLang);
      sendResponse({ status: "started" });
    }

    // 后台一轮批次全部结束（或被取消）：复位“正在翻译”状态
    if (request.action === "TRANSLATION_FINISHED") {
      window.__geminiTranslating = false;
      sendResponse({ status: "ok" });
      return;
    }

    // 后台因限流自动切换 API Key 时，在页面上给一个轻提示
    if (request.action === "TRANSLATOR_NOTICE") {
      showTranslatorToast(request.text);
      sendResponse({ status: "noticed" });
      return;
    }

    if (request.action === "UPDATE_TRANSLATION") {
      const { id, translatedText, error } = request;
      const resultEl = document.getElementById(id);
      const spinnerEl = document.getElementById(id + '-spinner');

      // ✅ 功能2 (写缓存)：如果没有报错，将返回的译文存入缓存字典
      // 审校终稿是同一个 id 的第二次到达，此时 pending 已清，必须回落到 sourceById，
      // 否则终稿写不进缓存，下次命中的仍是初译。
      const cachedSource = window.__geminiPendingOriginals[id] || window.__geminiSourceById[id];

      if (!error && cachedSource) {
        window.__geminiTranslationCache[cachedSource] = translatedText;
        delete window.__geminiPendingOriginals[id]; // 存完后清理内存
      }

      // 审校改稿是同一个 id 的第二次成功到达：此时圈圈早已被第一次到达移除，
      // 而 1.3 既有的 dataset.state 已经是 'done'，据此区分首译与审校改稿。
      const isRevision = !error && !!resultEl && resultEl.dataset.state === 'done';

      // 第一步：让段落末尾的圈圈淡出
      if (spinnerEl) {
        spinnerEl.style.opacity = '0';
      }

      // 等待 300ms 圈圈淡出动画结束后执行替换；
      // 审校改稿没有圈圈可等，立即替换，让反馈紧跟变化发生的那一刻。
      setTimeout(() => {
        if (spinnerEl) spinnerEl.remove();

        if (resultEl) {
          if (error) {
            // 已成功翻译的段落绝不被后续错误覆盖
            if (resultEl.dataset.state === 'done') return;
            resultEl.dataset.state = 'error';
            resultEl.textContent = `[翻译失败]: ${error}`;
            resultEl.style.color = '#c53929';
          } else {
            // 安全解析 HTML 以保留原文结构（同时剔除重复的图片/脚本等）
            resultEl.innerHTML = '';
            renderTranslatedHtml(resultEl, translatedText);
            // 之前若显示过失败（红字），自动重新翻译成功后恢复正常颜色。
            resultEl.style.color = '';
            // 标记该段落已成功翻译，后续任何错误回调都不得覆盖它。
            resultEl.dataset.state = 'done';
          }

          // 第二步：将原本不占空间的翻译容器显示出来
          revealTranslationNode(resultEl);

          // 第三步：审校改稿给一次短暂底色提示，让人看见「这一段刚被改过」。
          if (isRevision) flashReviewedNode(resultEl);
        }
      }, spinnerEl ? 300 : 0);

      sendResponse({ status: "updated" });
    }
  });

  // ==========================================
  // 注入所需的 CSS 样式
  // ==========================================
  function injectStyles() {
    if (document.getElementById('gemini-translator-styles')) return;
    const style = document.createElement('style');
    style.id = 'gemini-translator-styles';
    style.textContent = `
      @keyframes gemini-spin {
        0% { transform: rotate(0deg); }
        100% { transform: rotate(360deg); }
      }
      .gemini-inline-spinner {
        display: inline-block;
        width: 1em;
        height: 1em;
        border: 0.15em solid #ddd;
        border-top-color: #4285f4;
        border-radius: 50%;
        animation: gemini-spin 1s linear infinite;
        vertical-align: middle;
        margin-left: 0.5em;
        opacity: 0;
        transition: opacity 0.3s ease-in-out;
      }
      /* 译文节点会复用原站点的 class 以继承栅格/排版位置，
         这里清掉可能被一起继承的装饰性伪元素与列表符号，避免出现重复的标记。 */
      .gemini-translation-result::before,
      .gemini-translation-result::after {
        content: none !important;
      }
      .gemini-translation-result {
        list-style: none !important;
        counter-reset: none !important;
        counter-increment: none !important;
      }
      .gemini-translation-result > .gemini-translation-result { display: none !important; }

      /* 审校改稿的反馈：只动 background-color 与 box-shadow —— 两者都不参与布局，
         不会引起回流、不会改变行高或段落位置；也不碰 opacity 与 display，
         所以提示期间段落文字始终清晰可读。box-shadow 的 3px 扩散让底色略微
         溢出文本盒，无需 padding 就能看清，因而不会造成任何位移。 */
      @keyframes gemini-review-flash {
        0%   { background-color: rgba(66,133,244,0.20); box-shadow: 0 0 0 3px rgba(66,133,244,0.20); }
        70%  { background-color: rgba(66,133,244,0.20); box-shadow: 0 0 0 3px rgba(66,133,244,0.20); }
        100% { background-color: rgba(66,133,244,0);    box-shadow: 0 0 0 3px rgba(66,133,244,0); }
      }
      .gemini-review-flash {
        border-radius: 3px;
        animation: gemini-review-flash 1400ms ease-out;
      }
      /* 系统开启「减少动态效果」时保持同样的时长与提示强度，只去掉渐变过程 */
      @media (prefers-reduced-motion: reduce) {
        .gemini-review-flash { animation: gemini-review-flash 1400ms steps(1, end); }
      }
    `;
    document.head.appendChild(style);
  }

  // ==========================================
  // 页面内轻提示（例如“限流已自动切换 Key”）
  // ==========================================
  function showTranslatorToast(text) {
    if (!text) return;

    // 新提示直接顶掉旧提示：等待 / 切换类提示比较频繁，叠在同一位置会看不清。
    document.querySelectorAll('.gemini-translator-toast').forEach(el => el.remove());

    const toast = document.createElement('div');
    toast.className = 'gemini-translator-toast';
    toast.textContent = text;
    toast.style.cssText = [
      'position:fixed',
      'top:18px',
      'right:18px',
      'z-index:2147483647',
      'max-width:320px',
      'padding:10px 14px',
      'border-radius:10px',
      'background:rgba(31,31,29,0.92)',
      'color:#fff',
      'font-size:13px',
      'line-height:1.5',
      'white-space:pre-line',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
      'box-shadow:0 8px 24px rgba(0,0,0,0.18)',
      'opacity:0',
      'transition:opacity 0.25s ease'
    ].join(';');

    (document.body || document.documentElement).appendChild(toast);
    requestAnimationFrame(() => { toast.style.opacity = '1'; });

    setTimeout(() => {
      toast.style.opacity = '0';
      setTimeout(() => toast.remove(), 300);
    }, 4200);
  }

  // ==========================================
  // 通用工具
  // ==========================================

  // 完全不参与翻译的标签
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'CODE', 'PRE', 'KBD', 'SAMP', 'VAR',
    'SVG', 'CANVAS', 'MATH', 'IMG', 'PICTURE', 'VIDEO', 'AUDIO', 'IFRAME', 'OBJECT',
    'EMBED', 'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'PROGRESS', 'METER', 'MAP', 'AREA',
    'BR', 'HR', 'LINK', 'META', 'HEAD', 'TITLE'
  ]);

  // 译文里需要丢弃的节点（避免图片、脚本、表单被重复渲染一份）
  const DROP_IN_TRANSLATION = 'script,style,noscript,iframe,object,embed,canvas,svg,img,picture,video,audio,source,form,input,textarea,select,button,figure';

  // 块级 display（用于判断“这个元素里面还有更小的段落吗”）
  const BLOCK_DISPLAY = /^(block|flow-root|list-item|table|table-row|table-row-group|table-header-group|table-footer-group|table-cell|table-caption|flex|grid)$/;

  // 这些标签的译文直接放进元素内部，避免破坏列表序号 / 表格单元格 / 引用样式
  const INSERT_INSIDE_TAGS = new Set(['LI', 'TD', 'TH', 'DT', 'DD', 'BLOCKQUOTE', 'FIGCAPTION', 'CAPTION', 'SUMMARY', 'BUTTON', 'A', 'LABEL']);

  // 译文节点尽量沿用原标签，视觉与栅格行为最接近
  const MIRROR_TAGS = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'BLOCKQUOTE', 'DD', 'DT', 'FIGCAPTION', 'SECTION']);

  const HAS_LETTER = /[\p{L}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

  function hasLetters(el) {
    const text = el.textContent || '';
    return text.trim().length >= 2 && HAS_LETTER.test(text);
  }

  function safeComputedStyle(el) {
    try {
      return window.getComputedStyle(el);
    } catch (e) {
      return null;
    }
  }

  function isHidden(el) {
    const cs = safeComputedStyle(el);
    if (!cs) return false;
    return cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse';
  }

  function isOurNode(el) {
    return el.classList.contains('gemini-translation-result')
      || el.classList.contains('gemini-inline-spinner')
      || el.id === 'gemini-translator-styles';
  }

  // 是否是页面框架区域（导航、侧栏、页脚等）；
  // 注意：文章内部的 <header>（如 Substack 的标题区）不再被误伤。
  function isExcludedRegion(el, root) {
    if (el.matches('nav, aside, footer, [role="navigation"], [role="complementary"], [role="contentinfo"], .sidebar, .site-nav, .navbar')) {
      return true;
    }
    if (el.tagName === 'HEADER' || el.getAttribute('role') === 'banner') {
      // 只排除页面级页头，文章内部的页头保留
      return !root.contains(el) || el.parentElement === document.body || el.closest('body > header') === el;
    }
    return false;
  }

  function isSkippableAttr(el) {
    if (el.getAttribute('translate') === 'no') return true;
    if (el.classList.contains('notranslate')) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (el.isContentEditable) return true;
    return false;
  }

  // 判断元素内部是否还存在“带文字的块级子元素”。
  // 用计算样式而不是标签白名单，因此 Substack / Medium 这类
  // 大量使用 div + flex/grid/display:contents 的站点也能正确细分到段落级。
  function hasMeaningfulBlockChild(el) {
    for (const child of el.children) {
      if (isOurNode(child)) continue;
      if (SKIP_TAGS.has(child.tagName)) continue;
      if (!hasLetters(child)) continue;

      const cs = safeComputedStyle(child);
      const display = cs ? cs.display : '';

      if (display === 'none') continue;

      if (display === 'contents' || display === '') {
        // display:contents 的包装层本身不产生盒子，继续往里看
        if (hasMeaningfulBlockChild(child)) return true;
        continue;
      }

      if (BLOCK_DISPLAY.test(display)) return true;

      // 行内包装层里面可能还嵌着真正的块级段落
      if (hasMeaningfulBlockChild(child)) return true;
    }
    return false;
  }

  // 决定一个元素是：直接翻译(accept) / 继续往里找(skip) / 整棵子树跳过(reject)
  function classify(el, root) {
    if (SKIP_TAGS.has(el.tagName)) return 'reject';
    if (isOurNode(el)) return 'reject';
    if (el.classList.contains('gemini-translated-mark')) return 'reject';
    if (isSkippableAttr(el)) return 'reject';
    if (isExcludedRegion(el, root)) return 'reject';
    if (isHidden(el)) return 'reject';
    if (!hasLetters(el)) return 'reject';
    if (hasMeaningfulBlockChild(el)) return 'skip';
    return 'accept';
  }

  function collectUnits(el, root, units) {
    const verdict = classify(el, root);
    if (verdict === 'reject') return;
    if (verdict === 'accept') {
      units.push(el);
      return;
    }
    for (const child of Array.from(el.children)) {
      collectUnits(child, root, units);
    }
  }

  // 选择正文根容器：优先取正文量最大的 article / main，明显太短时回退到 body
  function pickRootContainer() {
    const candidates = Array.from(document.querySelectorAll(
      'article, main, [role="main"], .available-content, .post-content, .single-post-container'
    ));
    let best = null;
    let bestLen = 0;
    candidates.forEach(el => {
      if (isHidden(el)) return;
      const len = (el.textContent || '').trim().length;
      if (len > bestLen) {
        best = el;
        bestLen = len;
      }
    });
    if (best && bestLen >= 200) return best;
    return document.body;
  }

  // ==========================================
  // 译文节点的创建与插入（核心修复点）
  // ==========================================

  // 复用原段落的标签，必要时复用 class：
  // Substack 的正文是 CSS Grid（子元素按栅格列定位），
  // 直接插入一个裸 <div> 会被浏览器自动排布到栅格末尾 —— 这就是
  // “所有译文都堆到文章结尾”的真正原因。沿用原标签+class+列定位即可归位。
  function createTranslationNode(sourceEl, uniqueId) {
    const tagName = MIRROR_TAGS.has(sourceEl.tagName) ? sourceEl.tagName.toLowerCase() : 'div';
    const node = document.createElement(tagName);
    node.id = uniqueId;
    node.className = 'gemini-translation-result';
    node.dataset.geminiTranslation = '1';

    const cs = safeComputedStyle(sourceEl);
    if (cs) {
      node.style.color = cs.color;
      node.style.fontFamily = cs.fontFamily;
      node.style.fontSize = cs.fontSize;
      node.style.fontWeight = cs.fontWeight;
      node.style.fontStyle = cs.fontStyle;
      node.style.lineHeight = cs.lineHeight;
      node.style.textAlign = cs.textAlign;
      node.style.letterSpacing = cs.letterSpacing;
      node.style.whiteSpace = /pre/.test(cs.whiteSpace) ? cs.whiteSpace : 'normal';
      node.style.textDecoration = 'none';
    }
    if (sourceEl.getAttribute('dir')) node.setAttribute('dir', sourceEl.getAttribute('dir'));

    node.style.display = 'none';
    node.style.opacity = '0';
    node.style.transition = 'opacity 0.3s ease-in-out';
    node.style.marginTop = '4px';
    node.style.marginBottom = '8px';
    node.style.maxWidth = '100%';
    return node;
  }

  // 记录“显示时该用什么 display”，因为不同插入方式需要的值不同
  function revealTranslationNode(node) {
    node.style.display = node.dataset.geminiDisplay || 'block';
    void node.offsetWidth;
    node.style.opacity = '0.95';
  }

  // 审校改稿的反馈：给刚被改写的段落打一层短暂底色，随后自动褪去。
  // 刻意不复用首译的淡入：淡入要先把 opacity 归零，正在阅读的整段会消失一瞬，
  // 读者会丢失视线位置；底色提示则全程保持文字可读。
  function flashReviewedNode(node) {
    node.classList.remove('gemini-review-flash');
    void node.offsetWidth; // 强制重排，保证同一节点再次触发时动画能重新播放
    node.classList.add('gemini-review-flash');
    node.addEventListener('animationend', () => {
      node.classList.remove('gemini-review-flash');
    }, { once: true });
  }

  // 真正负责排版的父容器：display:contents 的包装层不产生盒子，
  // 它的子元素实际上是再上一层（如 Substack 的 grid 正文）的子项。
  function getLayoutParent(el) {
    let parent = el.parentElement;
    while (parent) {
      const cs = safeComputedStyle(parent);
      if (!cs || cs.display !== 'contents') return parent;
      parent = parent.parentElement;
    }
    return null;
  }

  // 沿用站点 class 时，必须剔除插件自己的标记类，否则译文节点会被误认为原文
  function mirroredClassName(anchor) {
    const raw = typeof anchor.className === 'string' ? anchor.className : '';
    const kept = raw
      .split(/\s+/)
      .filter(name => name && name.indexOf('gemini-') !== 0)
      .join(' ');
    return (kept ? kept + ' ' : '') + 'gemini-translation-result';
  }

  // 判断一个段落能不能安全地容纳一个块级子节点（用于内部插入）。
  // 排除行数截断、不换行、高度被裁剪的容器，避免译文被遮住。
  const INSIDE_SAFE_DISPLAY = /^(block|flow-root|list-item|table-cell)$/;

  function canHostBlockChild(el) {
    const cs = safeComputedStyle(el);
    if (!cs) return false;
    if (!INSIDE_SAFE_DISPLAY.test(cs.display)) return false;
    if (cs.webkitLineClamp && cs.webkitLineClamp !== 'none') return false;
    if (/nowrap/.test(cs.whiteSpace)) return false;
    const clipped = /hidden|clip|scroll|auto/.test(cs.overflowY);
    if (clipped && cs.maxHeight !== 'none') return false;
    if (clipped && el.scrollHeight > el.clientHeight + 1) return false;
    return true;
  }

  function nearestBlockAncestor(el, root) {
    let cur = el.parentElement;
    while (cur && cur !== root.parentElement) {
      const cs = safeComputedStyle(cur);
      if (cs && BLOCK_DISPLAY.test(cs.display)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  // 把译文放到“原文紧后面”，并根据父容器的布局方式做兼容处理
  function insertTranslationNode(sourceEl, node, root) {
    let anchor = sourceEl;
    const sourceCs = safeComputedStyle(sourceEl);
    const sourceDisplay = sourceCs ? sourceCs.display : 'block';

    // 行内单元（span / a / strong 等）：如果它基本就是所在块的全部内容，
    // 就把译文挂到这个块的后面，避免把一行文字从中间劈开。
    if (!BLOCK_DISPLAY.test(sourceDisplay)) {
      const blockAncestor = nearestBlockAncestor(sourceEl, root);
      if (blockAncestor && !blockAncestor.classList.contains('gemini-translated-mark')) {
        const ancestorText = (blockAncestor.textContent || '').trim();
        const selfText = (sourceEl.textContent || '').trim();
        if (ancestorText.length && selfText.length / ancestorText.length > 0.8) {
          anchor = blockAncestor;
        }
      }
    }

    // 列表项、单元格、引用等：放在元素内部最稳。
    // 更重要的是：只要原段落能安全容纳块级子节点，就优先把译文放进它内部。
    // Substack 等站点是 React 渲染的，站点重新渲染时会按自己的虚拟 DOM
    // 重新排列容器子节点，插在段落之间的“外来兄弟节点”会被挤到末尾；
    // 而放在段落内部的译文会跟着原段落一起移动，不会跑位。
    if (INSERT_INSIDE_TAGS.has(anchor.tagName) || canHostBlockChild(anchor)) {
      node.dataset.geminiDisplay = 'block';
      anchor.appendChild(node);
      return;
    }

    const parent = getLayoutParent(anchor);
    const parentCs = parent ? safeComputedStyle(parent) : null;
    const parentDisplay = parentCs ? parentCs.display : '';
    const anchorCs = safeComputedStyle(anchor);

    // --- Grid 父容器（Substack 正文即是此类） ---
    if (/grid/.test(parentDisplay)) {
      // 沿用原段落的 class，继承站点为栅格子项写的定位规则
      node.className = mirroredClassName(anchor);
      if (anchorCs) {
        // 显式对齐到同一列，并让行自动排在下一行
        node.style.gridColumnStart = anchorCs.gridColumnStart;
        node.style.gridColumnEnd = anchorCs.gridColumnEnd;
        node.style.gridRowStart = 'auto';
        node.style.gridRowEnd = 'auto';
        node.style.justifySelf = anchorCs.justifySelf;
        node.style.order = anchorCs.order;

        // 两种无法靠兄弟节点可靠归位的情况，直接把译文放进原段落内部，
        // 这样无论站点栅格怎么写，译文都一定紧跟在该段原文下方：
        // 1) 站点给子项写死了 grid-row（显式定位）；
        // 2) 段落本身是自动排布（没有列定位），兄弟节点可能被排到旁边的列。
        const autoColumn = !anchorCs.gridColumnStart || anchorCs.gridColumnStart === 'auto';
        const explicitRow = anchorCs.gridRowStart && anchorCs.gridRowStart !== 'auto';
        if (explicitRow || autoColumn) {
          node.dataset.geminiDisplay = 'block';
          node.className = 'gemini-translation-result';
          node.style.gridColumnStart = '';
          node.style.gridColumnEnd = '';
          anchor.appendChild(node);
          return;
        }
      }
      node.dataset.geminiDisplay = 'block';
      anchor.insertAdjacentElement('afterend', node);
      return;
    }

    // --- Flex 父容器 ---
    if (/flex/.test(parentDisplay)) {
      const columnLayout = /column/.test(parentCs.flexDirection || '');
      if (!columnLayout) {
        // 横向排列时兄弟节点会挤在同一行，放进内部更安全
        node.dataset.geminiDisplay = 'block';
        anchor.appendChild(node);
        return;
      }
      if (anchorCs) node.style.order = anchorCs.order;
      node.style.flex = '0 0 auto';
      node.style.alignSelf = 'stretch';
      node.dataset.geminiDisplay = 'block';
      anchor.insertAdjacentElement('afterend', node);
      return;
    }

    // --- 多栏 / 绝对定位等特殊情况：放进内部 ---
    if (anchorCs && (anchorCs.position === 'absolute' || anchorCs.position === 'fixed')) {
      node.dataset.geminiDisplay = 'block';
      anchor.appendChild(node);
      return;
    }

    // --- 普通文档流 ---
    node.dataset.geminiDisplay = 'block';
    anchor.insertAdjacentElement('afterend', node);
  }

  // 安全渲染译文 HTML：去掉脚本/表单，去掉会重复出现的图片等媒体，去掉 id 防止冲突
  function renderTranslatedHtml(container, html) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html || '', 'text/html');

    doc.body.querySelectorAll(DROP_IN_TRANSLATION).forEach(el => el.remove());
    doc.body.querySelectorAll('*').forEach(el => {
      Array.from(el.attributes).forEach(attr => {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on')) el.removeAttribute(attr.name);
        if ((name === 'href' || name === 'src') && /^\s*javascript:/i.test(attr.value)) el.removeAttribute(attr.name);
        if (name === 'id') el.removeAttribute(attr.name);
      });
    });

    Array.from(doc.body.childNodes).forEach(node => {
      const tagName = node.tagName ? node.tagName.toUpperCase() : '';
      if (!['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT'].includes(tagName)) {
        container.appendChild(node.cloneNode(true));
      }
    });
  }

  // ==========================================
  // 3. 核心逻辑：智能块级提取、DOM 标记、发送至后台
  // ==========================================
  // ==========================================
  // 位置保障：交互隔离 + 自修复
  // ==========================================

  // 原文节点 -> 译文节点 的配对登记表，供错位检测使用
  const placementRegistry = new Map();
  let placementObserver = null;
  let placementRoot = null;
  let repairScheduled = false;
  let repairing = false;

  function registerPlacement(id, sourceEl, node) {
    placementRegistry.set(id, { source: sourceEl, node: node, repairs: 0 });
  }

  // 点击译文时阻止事件冒泡到站点的事件代理层。
  // 这是“点一下译文就跑到文末”的直接诱因：React 在译文节点上找不到
  // 对应的内部实例，事件会被归给父容器的处理器，触发一次 setState 重渲染，
  // 重渲染又会把插入的外来节点挤到容器末尾。
  // 注意：只停止冒泡，不调 preventDefault，因此选中、复制仍然正常。
  function isolateEvent(event) {
    const target = event.target;
    if (!target || !target.closest) return;
    if (!target.closest('.gemini-translation-result')) return;
    // 译文里的链接、按钮仍然可以正常点击
    if (target.closest('a, button, input, textarea, select, label, [role="button"], [contenteditable="true"]')) return;
    event.stopPropagation();
  }

  function installInteractionIsolation() {
    if (window.__geminiIsolationInstalled) return;
    window.__geminiIsolationInstalled = true;
    ['mousedown', 'mouseup', 'click', 'dblclick', 'pointerdown', 'pointerup'].forEach(type => {
      document.addEventListener(type, isolateEvent, true);
    });
  }

  // 译文是否仍在应在的位置（原段落内部，或原段落紧后）
  function isPlacementOk(sourceEl, node) {
    if (!node.isConnected) return false;
    if (node.parentElement === sourceEl) return true;
    return sourceEl.nextElementSibling === node;
  }

  function resetPlacementStyles(node) {
    node.className = 'gemini-translation-result';
    ['gridColumnStart', 'gridColumnEnd', 'gridRowStart', 'gridRowEnd',
     'justifySelf', 'alignSelf', 'order', 'flex', 'width'].forEach(prop => {
      node.style[prop] = '';
    });
  }

  // 站点重渲染、懒加载、无限滚动等都可能把译文搬走或删掉，
  // 这里发现错位就把它重新插回原段落旁边，并保留已有的译文内容与状态。
  function repairPlacements() {
    if (!placementRegistry.size || !placementRoot) return;
    repairing = true;
    try {
      placementRegistry.forEach((entry, id) => {
        const sourceEl = entry.source;
        const node = entry.node;

        // 原文已被站点移除 → 译文也不能留在页面上，否则就变成文末的孤儿文本
        if (!sourceEl.isConnected) {
          node.remove();
          placementRegistry.delete(id);
          return;
        }

        if (isPlacementOk(sourceEl, node)) return;
        if (entry.repairs >= 30) return;
        entry.repairs++;

        const wasRevealed = node.dataset.state === 'done' || node.dataset.state === 'error';
        node.remove();
        resetPlacementStyles(node);
        insertTranslationNode(sourceEl, node, placementRoot);

        if (wasRevealed) {
          revealTranslationNode(node);
        } else {
          node.style.display = 'none';
          node.style.opacity = '0';
        }
      });
    } finally {
      repairing = false;
    }
  }

  function scheduleRepair() {
    if (repairScheduled) return;
    repairScheduled = true;
    setTimeout(() => {
      repairScheduled = false;
      repairPlacements();
    }, 120);
  }

  function startPlacementGuard(root) {
    placementRoot = root;
    if (placementObserver) return;
    if (typeof MutationObserver === 'undefined') return;
    placementObserver = new MutationObserver(() => {
      if (repairing) return;
      scheduleRepair();
    });
    placementObserver.observe(root, { childList: true, subtree: true });
  }

  function stopPlacementGuard() {
    if (placementObserver) {
      placementObserver.disconnect();
      placementObserver = null;
    }
    placementRegistry.clear();
    placementRoot = null;
  }

  function extractAndMarkText(targetLang) {
    const rootContainer = pickRootContainer();

    // --- 0. 预处理：把“会被漏掉的游离文本节点”包进 span ---
    // 只处理那些父元素里同时还有块级段落的散文本，尽量少改动页面结构。
    const walker = document.createTreeWalker(rootContainer, NodeFilter.SHOW_TEXT, null, false);
    const textNodesToWrap = [];
    let textNode;
    while ((textNode = walker.nextNode())) {
      const value = textNode.nodeValue || '';
      if (value.trim().length < 2 || !HAS_LETTER.test(value)) continue;
      const parent = textNode.parentNode;
      if (!parent || parent.nodeType !== 1) continue;
      if (SKIP_TAGS.has(parent.tagName)) continue;
      if (isOurNode(parent) || parent.closest('.gemini-translation-result')) continue;
      if (parent.classList.contains('gemini-text-block')) continue;
      // 父元素内部还有带文字的块级子元素 → 这段散文本会在下钻时被漏掉，需要包裹
      if (!hasMeaningfulBlockChild(parent)) continue;
      textNodesToWrap.push(textNode);
    }
    textNodesToWrap.forEach(node => {
      const span = document.createElement('span');
      span.className = 'gemini-text-block';
      node.parentNode.insertBefore(span, node);
      span.appendChild(node);
    });

    // --- 1. 收集翻译单元（段落级） ---
    const units = [];
    collectUnits(rootContainer, rootContainer, units);

    const translatePayload = [];

    units.forEach(el => {
      if (el.classList.contains('gemini-translated-mark')) return;
      if (el.closest('.gemini-translation-result')) return;
      if (el.closest('code, pre, script, style, noscript')) return;
      // 已经有译文跟在后面 / 内部了，不重复处理
      if (el.nextElementSibling && el.nextElementSibling.classList.contains('gemini-translation-result')) return;
      if (el.lastElementChild && el.lastElementChild.classList.contains('gemini-translation-result')) return;

      const pureText = (el.innerText || el.textContent || "").trim();
      if (pureText.length < 2) return;

      const htmlContent = el.innerHTML.trim();
      if (!htmlContent) return;
      el.classList.add('gemini-translated-mark');

      const uniqueId = (typeof crypto !== 'undefined' && crypto.randomUUID)
        ? 'gt-' + crypto.randomUUID()
        : 'gt-' + Date.now().toString(36) + '-' + Math.random().toString(36).substring(2);

      // --- 创建翻译结果的容器（默认隐藏），并按布局插到原文后面 ---
      const resultNode = createTranslationNode(el, uniqueId);
      insertTranslationNode(el, resultNode, rootContainer);
      registerPlacement(uniqueId, el, resultNode);

      // ✅ 功能2 (读缓存)：检查该内容是否已经翻译过
      const cachedTranslation = window.__geminiTranslationCache[htmlContent];

      if (cachedTranslation) {
        // [缓存命中]：直接解析并插入译文，不走后台 API
        renderTranslatedHtml(resultNode, cachedTranslation);
        resultNode.dataset.state = 'done';
        revealTranslationNode(resultNode);
      } else {
        // [缓存未命中]：走原有流程，添加圈圈动画，并推入发送队列
        window.__geminiPendingOriginals[uniqueId] = htmlContent;
        window.__geminiSourceById[uniqueId] = htmlContent; // 审校终稿回写缓存时要用

        const spinnerSpan = document.createElement('span');
        spinnerSpan.id = uniqueId + '-spinner';
        spinnerSpan.className = 'gemini-inline-spinner';
        el.appendChild(spinnerSpan);
        setTimeout(() => { spinnerSpan.style.opacity = '1'; }, 10);

        translatePayload.push({
          id: uniqueId,
          text: htmlContent
        });
      }
    });

    // 开启位置守护：站点重渲染把译文搬走时自动把它插回原段落旁边
    startPlacementGuard(rootContainer);

    if (translatePayload.length > 0) {
      console.log(`[Gemini Translator] 提取了 ${translatePayload.length} 个新文本块发送 API（其余秒出）...`);

      // 标记“正在翻译”：此后再次点击翻译就是取消
      window.__geminiTranslating = true;

      // 本次翻译的令牌：用户中途取消（或重新开始）后，旧的重连尝试不再发送。
      const runToken = (window.__geminiRunToken = (window.__geminiRunToken || 0) + 1);

      const markConnectionFailed = () => {
        window.__geminiTranslating = false;
        translatePayload.forEach(({ id }) => {
          const errorEl = document.getElementById(id);
          // 已成功翻译的段落绝不覆盖，避免后面批次的连接错误破坏前面已翻译内容。
          if (errorEl && errorEl.dataset.state === 'done') return;
          const spinnerEl = document.getElementById(id + '-spinner');

          if (spinnerEl) spinnerEl.style.opacity = '0';

          setTimeout(() => {
            if (spinnerEl) spinnerEl.remove();
            if (errorEl && errorEl.dataset.state !== 'done') {
              errorEl.dataset.state = 'error';
              errorEl.textContent = '翻译失败：无法连接后台服务，请刷新重试。';
              errorEl.style.color = '#c53929';
              revealTranslationNode(errorEl);
            }
          }, 300);
        });
      };

      // API 1-6：连不上后台（Service Worker 正在被唤醒 / 刚更新）时自动重发，不用手动再点翻译。
      const MAX_CONNECT_ATTEMPTS = 4;
      const sendProcessRequest = (attempt) => {
        chrome.runtime.sendMessage({
          action: "PROCESS_TRANSLATION",
          payload: translatePayload,
          targetLang: targetLang
        }, () => {
          if (!chrome.runtime.lastError) return;
          const lastMessage = chrome.runtime.lastError.message;
          console.error(`[Gemini Translator] 与后台通讯失败（第 ${attempt} 次）:`, lastMessage);

          // 已被取消或已开始新的翻译：不再重发。
          if (runToken !== window.__geminiRunToken || window.__geminiTranslating !== true) return;

          const retryOrFail = (activeKeyIndex) => {
            if (runToken !== window.__geminiRunToken || window.__geminiTranslating !== true) return;
            if (String(activeKeyIndex || '1') !== '4' && attempt < MAX_CONNECT_ATTEMPTS) {
              const delayMs = 1500 * attempt;
              showTranslatorToast(`连接后台失败，${Math.round(delayMs / 1000)} 秒后自动重新翻译`);
              setTimeout(() => {
                if (runToken !== window.__geminiRunToken || window.__geminiTranslating !== true) return;
                sendProcessRequest(attempt + 1);
              }, delayMs);
              return;
            }
            markConnectionFailed();
          };

          try {
            chrome.storage.local.get(['activeKeyIndex'], (result) => {
              if (chrome.runtime.lastError) { retryOrFail('1'); return; }
              retryOrFail(result && result.activeKeyIndex);
            });
          } catch (e) {
            // 扩展已被重新加载，上下文失效：没法再重连，直接提示。
            markConnectionFailed();
          }
        });
      };

      sendProcessRequest(1);
    } else {
      console.log("[Gemini Translator] 所有可见文本均已秒级命中缓存加载。");
    }
  }
}
