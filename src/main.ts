/*
 * 伴生译文·整篇翻译 —— Obsidian 插件
 *
 * 点一下，把当前 md 整篇调用大语言模型翻译，生成同目录的伴生译文 md。
 * 关键设计：
 *   - 按字数分块（默认 5000 字）在段落边界先切后译，防止 AI 把整篇概括压缩；
 *   - 提示词模板可新建 / 编辑 / 删除 / 切换 / 保存（默认模板要求人名书名学术概念中外对照）；
 *   - 源文件的 YAML frontmatter 不参与翻译；伴生文件已存在会弹窗确认再覆盖；
 *   - 绝不改动原文，只新建伴生文件。
 */

import {
  App, Modal, Notice, Plugin, PluginSettingTab, Setting, TFile, requestUrl,
} from "obsidian";

/* ============================ 供应商 ============================ */

type ProviderKind = "anthropic" | "openai";
interface ProviderDef { label: string; kind: ProviderKind; baseUrl: string; defaultModel: string; editableBaseUrl?: boolean; }

const PROVIDERS: Record<string, ProviderDef> = {
  Claude:   { label: "Claude (Anthropic)", kind: "anthropic", baseUrl: "https://api.anthropic.com", defaultModel: "claude-sonnet-4-6" },
  OpenAI:   { label: "OpenAI",             kind: "openai",    baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4o-mini" },
  DeepSeek: { label: "DeepSeek",           kind: "openai",    baseUrl: "https://api.deepseek.com", defaultModel: "deepseek-chat" },
  Kimi:     { label: "Kimi (Moonshot)",    kind: "openai",    baseUrl: "https://api.moonshot.cn/v1", defaultModel: "moonshot-v1-32k" },
  Qwen:     { label: "通义千问 Qwen",       kind: "openai",    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", defaultModel: "qwen-plus" },
  GLM:      { label: "智谱 GLM",            kind: "openai",    baseUrl: "https://open.bigmodel.cn/api/paas/v4", defaultModel: "glm-4-plus" },
  Custom:   { label: "自定义 OpenAI 兼容端点", kind: "openai",  baseUrl: "", defaultModel: "", editableBaseUrl: true },
};

/* ============================ 默认提示词模板 ============================ */

const DEFAULT_TEMPLATE_NAME = "默认（学术·中外对照）";
const DEFAULT_TEMPLATE_BODY =
`你是专业的学术翻译。请把用户提供的文本【完整、逐句】翻译为简体中文。

硬性要求：
1. 忠实完整：不得概括、省略、压缩、合并或改写；原文有多少内容，译文就有多少内容。
2. 保持结构：保留原文的段落、换行、标题层级(# ##)、列表、引用、脚注标记等 Markdown 结构，不要新增或删除。
3. 术语对照：人名、书名（文献/期刊名）、重要学术概念，首次出现时用「中文（原文）」并列，例如：马克斯·韦伯（Max Weber）、《新教伦理与资本主义精神》（Die protestantische Ethik）、市民阶层（Bürgertum）。同一术语后续可只用中文。
4. 以原文语言自身的语义为准，不要用中文现成的框架去套；拿不准的地方在括号里保留原文词。
5. 这是长文档的一部分，只翻译给你的这一段，不要添加引言、总结或"以下是翻译"之类的话，直接输出译文本身。`;

/* ============================ 设置 ============================ */

interface Template { name: string; body: string; }

interface TranslatorSettings {
  provider: string;
  keys: Record<string, string>;
  models: Record<string, string>;
  customBaseUrl: string;
  chunkChars: number;         // 每块最大字数
  concurrency: number;        // 并发块数
  maxTokens: number;          // 单次回复上限
  suffix: string;             // 伴生文件后缀，如 "译文" → 原名.译文.md
  templates: Template[];
  activeTemplate: string;     // 当前模板名
}

const DEFAULT_SETTINGS: TranslatorSettings = {
  provider: "Claude",
  keys: {},
  models: {},
  customBaseUrl: "",
  chunkChars: 5000,
  concurrency: 3,
  maxTokens: 8000,
  suffix: "译文",
  templates: [{ name: DEFAULT_TEMPLATE_NAME, body: DEFAULT_TEMPLATE_BODY }],
  activeTemplate: DEFAULT_TEMPLATE_NAME,
};

/* ============================ 分块 ============================ */

interface Chunk { text: string; sep: string; } // sep = 拼接时放在这一块前面的分隔符

function hardSlice(s: string, max: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max));
  return out;
}

// 把超长段落按句子边界再切；句子本身还超长则硬切。
function splitLongParagraph(para: string, max: number): string[] {
  const sentences = para.match(/[^。！？!?\n]*[。！？!?\n]|[^。！？!?\n]+$/g) || [para];
  const pieces: string[] = [];
  let cur = "";
  for (const st of sentences) {
    if (st.length > max) {
      if (cur) { pieces.push(cur); cur = ""; }
      pieces.push(...hardSlice(st, max));
      continue;
    }
    if (cur.length + st.length > max) { pieces.push(cur); cur = st; }
    else cur += st;
  }
  if (cur) pieces.push(cur);
  return pieces;
}

function splitIntoChunks(text: string, max: number): Chunk[] {
  const paras = text.split(/\n{2,}/);
  const chunks: Chunk[] = [];
  let cur = "";
  const flush = () => { if (cur) { chunks.push({ text: cur, sep: "\n\n" }); cur = ""; } };
  for (const para of paras) {
    if (para.length > max) {
      flush();
      const pieces = splitLongParagraph(para, max);
      pieces.forEach((p, i) => chunks.push({ text: p, sep: i === 0 ? "\n\n" : "" }));
      continue;
    }
    if (cur && cur.length + 2 + para.length > max) { flush(); cur = para; }
    else cur = cur ? cur + "\n\n" + para : para;
  }
  flush();
  return chunks;
}

// 并发池：最多 concurrency 个同时跑，结果按原下标回填（保证顺序）；
// 任一块失败就停止派发新任务，并抛出「第几块失败」。onDone 报告已完成数量。
async function runPool<T, R>(
  items: T[], concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  onDone: (completed: number) => void,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0, completed = 0;
  let failure: { i: number; e: any } | null = null;
  const runner = async () => {
    while (true) {
      if (failure) return;
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await worker(items[i], i);
      } catch (e) {
        if (!failure) failure = { i, e };
        return;
      }
      completed++;
      onDone(completed);
    }
  };
  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: n }, () => runner()));
  if (failure) throw new Error(`第 ${failure.i + 1}/${items.length} 块失败：${failure.e?.message || failure.e}`);
  return results;
}

// 分离源文件开头的 YAML frontmatter，不参与翻译。
function splitFrontmatter(content: string): { fm: string; body: string } {
  const m = content.match(/^(---\n[\s\S]*?\n---\n?)([\s\S]*)$/);
  if (m) return { fm: m[1], body: m[2] };
  return { fm: "", body: content };
}

/* ============================ 插件主体 ============================ */

export default class TranslatorPlugin extends Plugin {
  settings: TranslatorSettings;
  private running = false;

  async onload() {
    await this.loadSettings();
    this.addRibbonIcon("languages", "翻译当前笔记生成伴生译文", () => this.translateActive());
    this.addCommand({
      id: "translate-active-note",
      name: "翻译当前笔记 → 生成伴生译文 md",
      callback: () => this.translateActive(),
    });
    this.addSettingTab(new TranslatorSettingTab(this.app, this));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    if (!this.settings.templates || this.settings.templates.length === 0) {
      this.settings.templates = [{ name: DEFAULT_TEMPLATE_NAME, body: DEFAULT_TEMPLATE_BODY }];
      this.settings.activeTemplate = DEFAULT_TEMPLATE_NAME;
    }
  }
  async saveSettings() { await this.saveData(this.settings); }

  private activeTemplateBody(): string {
    const t = this.settings.templates.find((x) => x.name === this.settings.activeTemplate);
    return (t?.body || DEFAULT_TEMPLATE_BODY).trim();
  }

  /* ---------- 主流程 ---------- */

  async translateActive() {
    if (this.running) { new Notice("已有一个翻译任务在跑，请等它结束"); return; }
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") { new Notice("请先打开一篇 Markdown 笔记"); return; }

    const { def, key } = this.currentProvider();
    if (!key) { new Notice(`请先在插件设置里填入 ${def.label} 的 API Key`); return; }

    const raw = await this.app.vault.read(file);
    const { fm, body } = splitFrontmatter(raw);
    if (!body.trim()) { new Notice("这篇笔记正文是空的"); return; }

    // 目标伴生文件路径：同目录，<原名>.<后缀>.md
    const suffix = (this.settings.suffix || "译文").trim();
    const targetPath = file.path.replace(/\.md$/i, `.${suffix}.md`);
    const existing = this.app.vault.getAbstractFileByPath(targetPath);
    if (existing instanceof TFile) {
      const ok = await confirmModal(this.app,
        `伴生文件已存在：\n${targetPath}\n\n覆盖它吗？（不会动原文，只覆盖这个译文文件）`);
      if (!ok) { new Notice("已取消"); return; }
    }

    const chunks = splitIntoChunks(body, this.settings.chunkChars);
    const sys = this.activeTemplateBody();

    this.running = true;
    const conc = Math.max(1, this.settings.concurrency);
    const notice = new Notice(`翻译中… 0/${chunks.length} 块`, 0);
    let outParts: string[];
    try {
      const results = await runPool(
        chunks, conc,
        (c) => this.callLLM(sys, c.text),
        (done) => notice.setMessage(`翻译中… ${done}/${chunks.length} 块完成（并发 ${conc}，${def.label}）`),
      );
      outParts = results.map((out, i) => (i === 0 ? "" : chunks[i].sep) + (out || "").trim());
    } catch (e: any) {
      notice.hide();
      this.running = false;
      new Notice("翻译中断：" + (e?.message || String(e)), 10000);
      return;
    }

    const header = this.buildHeader(file, def, fm);
    const finalText = header + outParts.join("");

    let result = this.app.vault.getAbstractFileByPath(targetPath);
    if (result instanceof TFile) await this.app.vault.modify(result, finalText);
    else result = await this.app.vault.create(targetPath, finalText);

    notice.hide();
    this.running = false;
    new Notice(`完成：${targetPath}`, 6000);
    if (result instanceof TFile) {
      await this.app.workspace.getLeaf(true).openFile(result);
    }
  }

  private buildHeader(file: TFile, def: ProviderDef, sourceFm: string): string {
    const model = (this.settings.models[this.settings.provider] || "").trim() || def.defaultModel;
    const now = window.moment ? window.moment().format("YYYY-MM-DD HH:mm") : new Date().toISOString();
    const lines = [
      "---",
      `译自: "[[${file.basename}]]"`,
      `翻译引擎: ${def.label} / ${model}`,
      `提示词模板: ${this.settings.activeTemplate}`,
      `翻译时间: ${now}`,
      "---",
      "",
      `> [!info] 机器翻译，仅供参考。原文：[[${file.basename}]]`,
      "",
      "",
    ];
    return lines.join("\n");
  }

  /* ---------- LLM 调用 ---------- */

  private currentProvider() {
    const pid = this.settings.provider;
    const def = PROVIDERS[pid] || PROVIDERS["Claude"];
    const key = (this.settings.keys[pid] || "").trim();
    const model = (this.settings.models[pid] || "").trim() || def.defaultModel;
    const baseUrl = def.editableBaseUrl
      ? (this.settings.customBaseUrl || "").trim().replace(/\/+$/, "")
      : def.baseUrl;
    return { def, key, model, baseUrl };
  }

  async callLLM(system: string, user: string): Promise<string> {
    const { def, key, model, baseUrl } = this.currentProvider();
    if (!key) throw new Error(`未填 ${def.label} 的 API Key`);
    if (def.editableBaseUrl && !baseUrl) throw new Error("未填自定义端点根地址");
    if (!model) throw new Error("未填模型名");

    if (def.kind === "anthropic") {
      const res = await requestUrl({
        url: baseUrl + "/v1/messages",
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({
          model, max_tokens: this.settings.maxTokens, system,
          messages: [{ role: "user", content: user }],
        }),
        throw: false,
      });
      if (res.status >= 400) throw new Error(this.errMsg(res));
      const parts = (res.json?.content || []) as any[];
      const stop = res.json?.stop_reason;
      const txt = parts.map((p) => p?.text || "").join("");
      if (stop === "max_tokens") throw new Error("回复被 max_tokens 截断，请在设置里调大「单次回复上限」或调小「每块字数」");
      return txt;
    }

    const res = await requestUrl({
      url: baseUrl + "/chat/completions",
      method: "POST",
      headers: { "content-type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify({
        model, temperature: 0.2, max_tokens: this.settings.maxTokens,
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      }),
      throw: false,
    });
    if (res.status >= 400) throw new Error(this.errMsg(res));
    const choice = res.json?.choices?.[0];
    const content = choice?.message?.content;
    if (!content) throw new Error("模型没有返回内容（响应格式异常）");
    if (choice?.finish_reason === "length") throw new Error("回复被 max_tokens 截断，请调大「单次回复上限」或调小「每块字数」");
    return String(content);
  }

  private errMsg(res: any): string {
    let detail = "";
    try { const j = res.json; detail = j?.error?.message || j?.message || JSON.stringify(j); }
    catch { detail = (res.text || "").slice(0, 300); }
    return `HTTP ${res.status}：${detail}`;
  }
}

/* ============================ 确认弹窗 ============================ */

function confirmModal(app: App, message: string): Promise<boolean> {
  return new Promise((resolve) => {
    const m = new Modal(app);
    m.contentEl.createEl("p", { text: message }).style.whiteSpace = "pre-wrap";
    const row = m.contentEl.createDiv({ cls: "modal-button-container" });
    const yes = row.createEl("button", { text: "覆盖", cls: "mod-warning" });
    const no = row.createEl("button", { text: "取消" });
    yes.onclick = () => { resolve(true); m.close(); };
    no.onclick = () => { resolve(false); m.close(); };
    m.onClose = () => resolve(false);
    m.open();
  });
}

/* ============================ 设置面板 ============================ */

class TranslatorSettingTab extends PluginSettingTab {
  plugin: TranslatorPlugin;
  constructor(app: App, plugin: TranslatorPlugin) { super(app, plugin); this.plugin = plugin; }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;

    containerEl.createEl("h3", { text: "AI 供应商" });

    new Setting(containerEl)
      .setName("供应商")
      .setDesc("选一个，填它的 Key 与模型。各家 Key 分别保存，切换不丢。Key 只存本地。")
      .addDropdown((dd) => {
        for (const [id, def] of Object.entries(PROVIDERS)) dd.addOption(id, def.label);
        dd.setValue(s.provider).onChange(async (v) => { s.provider = v; await this.plugin.saveSettings(); this.display(); });
      });

    const def = PROVIDERS[s.provider];
    new Setting(containerEl)
      .setName(`${def.label} · API Key`)
      .addText((t) => {
        t.inputEl.type = "password";
        t.setPlaceholder("sk-...").setValue(s.keys[s.provider] || "")
          .onChange(async (v) => { s.keys[s.provider] = v.trim(); await this.plugin.saveSettings(); });
      });
    new Setting(containerEl)
      .setName(`${def.label} · 模型`)
      .setDesc(`留空用默认：${def.defaultModel || "（需自填）"}。报「模型不存在」就来这里换。`)
      .addText((t) => t.setPlaceholder(def.defaultModel || "模型名").setValue(s.models[s.provider] || "")
        .onChange(async (v) => { s.models[s.provider] = v.trim(); await this.plugin.saveSettings(); }));
    if (def.editableBaseUrl) {
      new Setting(containerEl).setName("自定义端点根地址").setDesc("如 https://xxx/v1，末尾不要带 /chat/completions")
        .addText((t) => t.setValue(s.customBaseUrl).onChange(async (v) => { s.customBaseUrl = v.trim(); await this.plugin.saveSettings(); }));
    }

    containerEl.createEl("h3", { text: "分块与输出" });

    new Setting(containerEl)
      .setName("每块最大字数")
      .setDesc("先按此字数在段落边界切块再逐块翻译，防止整篇被概括压缩。默认 5000。")
      .addSlider((sl) => sl.setLimits(1000, 12000, 500).setValue(s.chunkChars).setDynamicTooltip()
        .onChange(async (v) => { s.chunkChars = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("并发块数")
      .setDesc("同时翻译几块。越大越快，但太高会撞供应商限流(429)。建议 2–4；不确定就用 3。设 1 即顺序翻译。")
      .addSlider((sl) => sl.setLimits(1, 8, 1).setValue(s.concurrency).setDynamicTooltip()
        .onChange(async (v) => { s.concurrency = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("单次回复上限 (max_tokens)")
      .setDesc("每块译文的最长输出。太小会被截断。中文较费 token，建议 ≥ 每块字数的 1.5 倍。")
      .addSlider((sl) => sl.setLimits(2000, 16000, 1000).setValue(s.maxTokens).setDynamicTooltip()
        .onChange(async (v) => { s.maxTokens = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("伴生文件后缀")
      .setDesc("生成的文件名为「原名.后缀.md」，同目录。例如后缀 译文 → 某书.译文.md")
      .addText((t) => t.setValue(s.suffix).onChange(async (v) => { s.suffix = v.trim() || "译文"; await this.plugin.saveSettings(); }));

    /* ---------- 提示词模板 ---------- */
    containerEl.createEl("h3", { text: "提示词模板" });
    containerEl.createEl("div", {
      text: "默认模板要求：人名/书名/学术概念首次出现用「中文（原文）」并列，逐句完整翻译不压缩。你可以新建自己的模板并保存、随时切换。",
      cls: "setting-item-description",
    });

    new Setting(containerEl)
      .setName("当前使用的模板")
      .addDropdown((dd) => {
        for (const t of s.templates) dd.addOption(t.name, t.name);
        dd.setValue(s.activeTemplate).onChange(async (v) => { s.activeTemplate = v; await this.plugin.saveSettings(); this.display(); });
      })
      .addButton((b) => b.setButtonText("新建").onClick(async () => {
        const name = await promptModal(this.app, "新模板名字：", "我的模板");
        if (!name) return;
        if (s.templates.some((t) => t.name === name)) { new Notice("已有同名模板"); return; }
        s.templates.push({ name, body: DEFAULT_TEMPLATE_BODY });
        s.activeTemplate = name;
        await this.plugin.saveSettings();
        this.display();
      }))
      .addButton((b) => b.setButtonText("删除").setWarning().onClick(async () => {
        if (s.templates.length <= 1) { new Notice("至少保留一个模板"); return; }
        s.templates = s.templates.filter((t) => t.name !== s.activeTemplate);
        s.activeTemplate = s.templates[0].name;
        await this.plugin.saveSettings();
        this.display();
      }));

    const active = s.templates.find((t) => t.name === s.activeTemplate) || s.templates[0];
    const ta = containerEl.createEl("textarea", { cls: "companion-template-editor" });
    ta.value = active.body;
    ta.rows = 16;
    ta.style.width = "100%";
    ta.style.fontFamily = "var(--font-monospace)";
    ta.addEventListener("change", async () => {
      active.body = ta.value;
      await this.plugin.saveSettings();
      new Notice("模板已保存");
    });
    const restore = containerEl.createEl("button", { text: "恢复默认模板内容" });
    restore.onclick = async () => {
      active.body = DEFAULT_TEMPLATE_BODY;
      await this.plugin.saveSettings();
      this.display();
      new Notice("已恢复默认内容");
    };
  }
}

/* 简易文本输入弹窗 */
function promptModal(app: App, label: string, def = ""): Promise<string | null> {
  return new Promise((resolve) => {
    const m = new Modal(app);
    m.contentEl.createEl("p", { text: label });
    const input = m.contentEl.createEl("input", { type: "text" });
    input.value = def; input.style.width = "100%";
    const row = m.contentEl.createDiv({ cls: "modal-button-container" });
    const ok = row.createEl("button", { text: "确定", cls: "mod-cta" });
    const cancel = row.createEl("button", { text: "取消" });
    ok.onclick = () => { resolve(input.value.trim() || null); m.close(); };
    cancel.onclick = () => { resolve(null); m.close(); };
    m.onClose = () => resolve(null);
    m.open();
    input.focus();
  });
}

declare global { interface Window { moment: any; } }
