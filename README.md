# 网页翻译插件 · Bilingual Web Translator (`v1.4.10`)

> 🌐 **在线项目展示页（含实拍效果与交互对比）**：https://a747336684.github.io/bilingual-web-translator/  
> 📝 **Notion 项目深度复盘**：https://app.notion.com/p/Bilingual-Web-Translator-42b6cc5288fa8076a23dc914ef24010c

一款面向 Edge / Chrome（Manifest V3）的**逐段双语对照网页翻译扩展**。

开发这个插件最初是因为市面上的传统翻译工具（如网易有道翻译，即便宣称接入大模型）在长文章与技术博客上仍经常出现译文不准、语义生硬的问题。因此我构建了一个坚持**“一段英文紧跟一段中文”**、可自由选配前沿大模型、并带有跨批次审校与排版防错位能力的浏览器扩展。

![真实浏览器运行效果：一段英文紧跟一段中文，超链接与排版完整保留](./docs/assets/demo-bilingual.png)

---

## 核心特性

1. **抗重排双语对照排版（`content.js`）**
   - 优先将译文嵌入原段落标签内部末尾，针对 CSS Grid / Flex 布局（如 Substack 等现代站点）做列对齐镜像；
   - 通过点击事件冒泡隔离与 `MutationObserver` 位置自愈守卫，彻底避免站点重渲染导致“英文堆叠在一起、译文被挤到文末”。
2. **首译即显 + 五层 JSON 容错抢救（`background.js`）**
   - 按每 10 段切批、最高 5 路并发请求，译完一批立刻上屏，不阻塞阅读；
   - 面对无结构化函数调用强锁的纯文本输出，内置五层容错抢救（剥离思考块 → 提取代码块 → 配平括号 → 修复截断 → 逐条打捞）。
3. **Marker3 跨批次合并审校（默认开启）**
   - 第一遍主译路径保持稳定不变；后台异步另开通道，按网页真实阅读顺序每 3 批合并审校一次（仅增约 `33.3%` 调用量），统一跨段术语、专名与语气；
   - 尾组不足 3 批同样审校，切换网页即重置；替换页面前校验 **HTML 标签签名**，防止审校误删超链接或格式标签；
   - 在 27 篇连续 3 批网页盲评上，同级模型自审校（GPT-5.4）将全文一致性提升 `+1.636 / 20`、逐段质量提升 `+0.240 / 15`；用强模型审校 `Gemini 3.5 Flash` 初译可将质量提升 `+1.017 / 15`（26 胜 0 负 1 平）。
4. **多路调度、双向兜底与能力实测**
   - 支持 **API 1–6（官方 Gemini 多 Key 负载均衡 + 高峰繁忙重试 + 末尾自动重译）**、**Google Antigravity 智能体（默认 `gemini-4-hydrogen`，支持自选已探测底层模型）** 以及 **本地 OpenAI 兼容服务**；
   - 批末缺段即时补译，审校层同时担任漏译第一道兜底，审校后仍缺再触发二次补译；
   - 探测模型时实测最高可用的思考参数；对未回报执行模型名或无法强制指定思考档位的智能体接口诚实标注，绝不静默降级或伪造能力。

---

## 目录结构

```text
.
├── manifest.json            # Manifest V3 扩展清单与快捷键（Alt+S / Cmd+Shift+S）
├── background.js            # 多路调度、5 层 JSON 解析、Marker3 审校与 Antigravity 支持
├── content.js               # 正文提取、防堆叠内嵌定位、事件隔离与位置自愈守卫
├── popup.html / popup.js    # 简洁卡片式设置面板、API 探测与限额表导入
├── icons/                   # 扩展图标（16 / 48 / 128）
├── tests/                   # 10 套 Node.js 自动化回归测试（全部使用 Mock HTTP）
├── package.json             # npm test 脚本入口
└── README-Antigravity.md    # v1.4.10 模型选择、思考参数与隐私边界说明
```

---

## 本地安装与使用

1. 下载或克隆本仓库代码到本地目录（确认目录根部直接包含 `manifest.json`）。
2. 在 Edge 打开 `edge://extensions`（Chrome 打开 `chrome://extensions`），开启右上角 **开发人员模式**。
3. 点击 **加载解压缩的扩展**，选择本仓库根目录。
4. 刷新需要翻译的网页，点击插件图标填入自己的 API Key（支持 API 1–6 或本地 OpenAI 兼容接口），点击 **保存设置 → 翻译当前页**（或使用快捷键 `Alt+S`）。

> API Key 仅保存在浏览器本地扩展存储（`chrome.storage.local`）中；仓库内不包含任何真实 API Key。

---

## 运行自动化回归测试

项目内含 10 套基于 Node.js 原生测试运行器的回归测试（全量使用模拟 HTTP 响应，不消耗真实 API 额度）：

```bash
npm test
```

覆盖范围：
- `marker3.test.cjs`：审校提示词黄金契约、按页顺序重组、标签签名护栏与中途取消
- `missing-retry.test.cjs`：批末补译与审校双向兜底闭环
- `review-busy.test.cjs`：API 1–6 合并审校与高峰繁忙识别
- `antigravity.test.cjs`：33 项智能体翻译、审校、轮询与远程取消场景
- `max-thinking.test.cjs`：45 项思考参数策略与请求体合规校验
- `reasoning-effort.test.cjs` / `gemini-models.test.cjs` / `auto-retry.test.cjs` / `stall-guard.test.cjs` / `balance.test.cjs`

---

## 相关说明文档

- [Antigravity 模型选择与思考参数说明（v1.4.10）](./README-Antigravity.md)
