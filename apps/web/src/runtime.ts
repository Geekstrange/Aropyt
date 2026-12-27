/**
 * 运行时 —— 应用外壳的装配点。
 *
 * 这里做的事只有四件，而且一件都不该出现在插件里：
 *   1. 探测平台能力
 *   2. 创建编辑器实例、命令注册表、配置存储
 *   3. 装插件（含内置插件）
 *   4. 维护"崩溃恢复日志"和"保存"这两条数据安全链路
 *
 * 反过来，凡是能被插件 API 表达的，一律不放这里。
 * 比如"打开文件夹"看起来像外壳动作，但它最终就是
 * `window.pickWorkspaceFolder()` + 文件操作，所以放在 aropyt.file 插件里。
 */

import { Compartment } from '@codemirror/state';
import { t } from './i18n';
import { createSyncBackend } from './sync/host';
import { createRemoteDav, joinBaseUrl, type DavAuth } from './sync/dav';
import { runSync, summarize } from '@aropyt/core';

import {
  describeLimitations,
  detectCapabilities,
  importImageNative,

  pickMarkdownFileNative,
  pickSavePathNative,
  preferredProvider,
  regrantLastWorkspace,
  restoreWorkspace,
  type CapabilityReport,
  type Workspace,
} from '@aropyt/capabilities';

import {
  BUDGETS,
  CommandRegistry,
  ConfigurationStore,
  EditorAdapter,
  FrameBudgetMonitor,
  MementoStore,
  PluginHost,
  STORE,
  createEditor,
  createInputLatencyProbe,
  debounce,
  idbDelete,
  idbEntries,
  idbGet,
  idbSet,
  requestPersistentStorage,
  type LoadablePlugin,
  type PluginRecord,
  type BudgetViolation,
  getVersion,
  listVersions,
  recordVersion,
  applyBackup,
  assembleBackup,
  detectLanguage,
  languageLabelOf,
  onIdle,
} from '@aropyt/core';

import type { DocumentRef, ImportedFile, Memento, PluginManifest } from '@aropyt/plugin-api';

import { LanguagesService, WindowService } from './services.js';
import { createThemeService, type ResolvedTheme, type ThemePreference, type ThemeService } from './theme.js';
import { trace } from './debug/timeline';
import { setDebugContext } from './debug/debug-log';
import { builtinPlugins } from './builtin/index.js';
/** 配置补丁：允许只给嵌套对象的一部分。 */
export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? Partial<T[K]> : T[K] };

import {
  browserSettingsIo,
  DEFAULT_SETTINGS,
  loadSettings,
  saveSettings,
  type AppSettings,
  type SettingsIo,
} from './config/settings.js';
import { createTauriSettingsIo, hasTauri, invokeNative } from './config/tauri-io.js';

/** 全工作区搜索的一条结果（与 Rust 侧 `SearchHit` 一一对应）。 */
export interface SearchHit {
  /** 相对工作区根的路径。 */
  readonly path: string;
  /** 1 起算，与编辑器行号一致。 */
  readonly line: number;
  /** 该行内容，已截断到 200 字符。 */
  readonly text: string;
}

export interface ToolbarItem {
  readonly command: string;
  readonly pluginId: string | null;
  readonly group: string;
  readonly order: number;
  /** 滚轮可切换的候选命令（从低到高）。见 `MenuItemContribution.wheel`。 */
  readonly wheel?: readonly string[];
}

/**
 * 编辑器里的一个标签页。
 *
 * `preview` 就是 VSCode 的"预览标签"：在文件树里**单击**打开的是它，
 * 标签文字显示为斜体，而且**会被下一次单击替换**，而不是越点越多。
 * 双击打开、或者对预览标签动了内容，它就"转正"（斜体消失）。
 *
 * 有了这一层，"随手翻几个文件看看"不会把标签栏塞满，
 * 而"我正在改的那个文件"也不会被下一次单击顶掉 ——
 * 这两个诉求本来是矛盾的，用两个状态区分开才是正解。
 */
export interface EditorTab {
  /**
   * 所属工作区的 id。null = 不属于任何工作区（未命名文档、外部打开的文件）。
   *
   * 标签的唯一身份是 `(workspaceId, path)` 而不是 `path`：
   * 两个工作区里都有 `notes.md` 是完全正常的情况，只按 path 比较会让
   * 它们互相顶替 —— 点 A 的文件，切到的是 B 的内容。
   */
  readonly workspaceId: string | null;
  readonly path: string;
  /** 与 `activeLanguage` 同义：未知语言时是 null。 */
  readonly language: string | null;
  readonly preview: boolean;
  /**
   * 缓冲区内容。
   *
   * 必须跟着标签走：整个应用只有**一个** EditorView 实例，切换标签时
   * 编辑器里的文档会被整篇换掉。如果不把内容存回标签，切走再切回来
   * 就会读到磁盘版本 —— 而中间那些没保存的修改**直接消失**。
   * 这不是"体验问题"，是数据丢失。
   */
  readonly text: string;
  readonly dirty: boolean;
}

/** 已打开工作区的轻量视图（不含 provider 句柄）。 */
export interface WorkspaceInfo {
  readonly id: string;
  readonly name: string;
}

export interface RuntimeState {
  readonly capabilities: CapabilityReport;
  readonly limitations: readonly string[];
  /** 当前激活的工作区（标签所属、文件树显示的那个）。 */
  readonly workspace: Workspace | null;
  /** 本次会话已打开的全部工作区。打开新工作区是追加，不顶替。 */
  readonly workspaces: readonly WorkspaceInfo[];
  readonly activeWorkspaceId: string | null;
  readonly activePath: string | null;
  readonly dirty: boolean;
  /** 打开着的标签页，按打开顺序。 */
  readonly tabs: readonly EditorTab[];
  /** vim 模式是否开启。 */
  readonly vimMode: boolean;
  /** vim 子模式（NORMAL/INSERT/VISUAL…），未开 vim 时 null。 */
  readonly vimSubMode: string | null;
  /** 编辑历史：每文件保留的版本数。 */
  readonly historyLimit: number;
  /** 编辑历史：是否自动保存版本。 */
  readonly historyAutoSave: boolean;
  /** 编辑历史：自动保存间隔（秒）。 */
  readonly historyInterval: number;
  /** 侧栏是否展开（真源：settings.sidebar.open）。 */
  readonly sidebarOpen: boolean;
  /**
   * 工具栏是否显示（真源：settings.toolbar.open）。
   *
   * 不要和下面的 `toolbar`（命令项列表）混淆：那个是"工具栏里放哪些按钮"，
   * 这个是"工具栏这块区域显不显示"。
   */
  readonly toolbarOpen: boolean;
  /**
   * 导出能力：pandoc 是否可用。
   *
   * 启动时探测一次。不可用时导出按钮禁用并给出安装引导 —— 比让用户点下
   * 按钮、再看一串英文报错要好。
   */
  readonly pandoc: { readonly available: boolean; readonly version: string | null };
  /**
   * PDF 排版引擎（typst）是否可用。
   *
   * 与 pandoc 分开：两者装不装互不相关（只写 docx 的人不需要 typst）。
   * 缺 typst 时只有 PDF 这一个格式不可用，其它照常。
   */
  readonly typst: { readonly available: boolean; readonly version: string | null };
  /**
   * 同步状态。状态栏图标读它：
   * 图标恒定 `sync`；`running` 时状态点变蓝，`conflict` / `error`
   * 的原因写在 `title` 里。
   */
  /**
   * 同步状态。
   *
   * 只有"有没有在跑"和"有没有需要人看的东西"，**没有方向**：那一轮
   * 在拉还是在推，用户在自动同步的语境下既看不到也用不上，而一个带
   * 箭头的云很容易被读成"点它上传/下载"。方向交给状态点（蓝 = 正在
   * 工作）和 title。
   */
  readonly sync: {
    readonly status: 'idle' | 'running' | 'clean' | 'conflict' | 'error';
    readonly message: string | null;
    /** 上一次跑完的时间戳；从未跑过为 `null`。 */
    readonly lastAt: number | null;
  };
  /**
   * 同步的**配置**（地址 / 账号 / 远端目录）。
   *
   * 与 `sync`（运行状态）分开：设置页要回填输入框，状态栏只关心方向。
   * 密码不在这里 —— 它只存在钥匙串里，读出来仅用于发请求。
   */
  readonly syncConfig: {
    readonly enabled: boolean;
    readonly url: string;
    readonly username: string;
    readonly remotePath: string;
  };
  /** 恢复自草稿/崩溃日志的文件路径；null = 本次会话没有恢复过。状态栏黄点用它，且只在**当前激活**文件是它时才亮。 */
  readonly recoveredPath: string | null;
  /** 恢复来源所在的工作区 —— 与 recoveredPath 一起判断黄点（同名文件跨工作区不能互相点亮）。 */
  readonly recoveredWorkspaceId: string | null;
  readonly plugins: readonly PluginRecord[];
  readonly toolbar: readonly ToolbarItem[];
  /** 源码模式开启中：显示原始标记，关闭内联渲染。 */
  readonly sourceMode: boolean;
  /** 用户自己选定的源码模式（不含预览面板的强制）。持久化偏好要用这个。 */
  readonly preferredSourceMode: boolean;
  /** 预览面板是否打开。 */
  /** 用户偏好（light / dark / auto）。 */
  readonly themePreference: ThemePreference;
  /** 界面语言偏好（'auto' 跟随系统）。 */
  readonly locale: 'auto' | 'zh' | 'en' | 'de' | 'fr' | 'ja' | 'ko' | 'it' | 'ru';
  /** 实际生效的主题。auto 已被解析成具体值。 */
  readonly theme: ResolvedTheme;
  readonly lastInputLatencyMs: number;
  readonly budgetViolations: number;
  /** 最近若干次超预算明细（最多 20 条，新的在前）。 */
  readonly budgetDetails: readonly BudgetViolation[];
  /** 安全模式（?safe）：全部插件禁用，对应 VS Code 的 --disable-extensions。 */
  readonly safeMode: boolean;
  /** 当前文档的语言 id（markdown / latex / fountain / text…）。 */
  readonly activeLanguage: string | null;
  /** 语言显示名（Markdown / LaTeX / Fountain）—— 状态栏与标签用它。 */
  readonly activeLanguageLabel: string | null;
  /** 当前语言是否有渲染态。false 时编辑器恒为源码视图（fountain/tex/txt）。 */
  readonly renderable: boolean;
}

export interface AropytRuntime {
  readonly commands: CommandRegistry;
  readonly theme: ThemeService;
  readonly configuration: ConfigurationStore;
  readonly host: PluginHost;
  readonly editor: EditorAdapter;
  readonly windowService: WindowService;
  readonly languages: LanguagesService;

  subscribe(listener: () => void): () => void;
  getState(): RuntimeState;

  pickWorkspace(): Promise<Workspace | null>;
  regrantWorkspace(): Promise<boolean>;
  /**
   * 切换到另一个已打开的工作区。
   *
   * 三件事一起发生：激活工作区、文件树换根、编辑器打开该项目最近用的标签
   * （没有标签就清空）。少了任何一件，用户都会看到"切了但没完全切"。
   */
  activateWorkspace(workspaceId: string): void;
  /**
   * 关闭一个工作区（缺省为当前激活那个）：解绑目录，**不动磁盘上的任何文件**。
   *
   * 做三件事：清空该项目的文件树与标签、把它从 `workspace.roots` 里移除
   * （不移除的话下次启动又会自动恢复回来 —— 用户明确关掉的东西不该自己回来）。
   * 标签里有未保存改动时先问一次，返回 false 表示用户取消。
   */
  closeWorkspace(workspaceId?: string): Promise<boolean>;
  /**
   * 打开文件。
   *
   * `preview` 对应"文件树里单击"：开在预览标签里（斜体），
   * 而且会替换掉已有的预览标签。默认 false（双击 / 命令打开）——
   * 那是用户的明确选择，不该被下一次单击顶掉。
   */
  openFile(path: string, options?: { readonly preview?: boolean }): Promise<void>;
  /**
   * 激活一个已打开的标签。
   *
   * 多工作区并存后同一个相对路径可能出现两次 —— 传 workspaceId 才能选到
   * 正确那个；省略时按当前激活工作区查找。
   */
  /**
   * 激活一个标签。
   *
   * `workspaceId` **必填**：见 `closeTab` 的说明 —— 外部文件的归属是
   * `null`，省略参数就会按当前工作区去找，永远找不到。
   */
  activateTab(path: string, workspaceId: string | null): void;
  /**
   * 关闭一个标签；关的是当前标签时自动激活相邻的那个。
   *
   * `workspaceId` **必填**：省略时按当前激活工作区查，会把归属为 `null`
   * 的外部文件漏掉（表现为"点 × 没反应，只能用中键"）。
   */
  closeTab(path: string, workspaceId: string | null): void;
  /**
   * 某个标签是否为当前激活标签。
   *
   * 渲染层必须用它，而不是自己比较 `path + workspaceId`：单独打开的
   * 文件 `workspaceId` 是 `null`，而 `activeWorkspaceId` 这时仍指向某个
   * 项目（文件树要显示它），严格比较会让那个标签永远不高亮。
   */
  isTabActive(tab: EditorTab): boolean;
  /** 新建一个空白未命名标签；若未命名标签已存在则直接激活它。 */
  createUntitledTab(): void;
  /** 按打开顺序循环切换标签（Ctrl+Tab / Ctrl+Shift+Tab）。 */
  activateRelativeTab(delta: number): void;
  /** 用系统默认程序打开 settings.jsonc（浏览器模式下提示路径不存在）。 */
  openSettingsFile(): void;
  /** 配置文件路径（浏览器模式为 null）。 */
  readonly settingsPath: string | null;
  /** 当前生效的配置（settings.jsonc 的真源快照）。 */
  getSettings(): AppSettings;
  /** 合并写入配置：应用到运行时并落盘（失败会提示，不会静默丢）。 */
  updateSettings(patch: DeepPartial<AppSettings>): void;
  /** 打开工作区之外的文件（文件关联 / 命令行传入）。 */
  openExternalPath(path: string): Promise<void>;
  /** 某个文件的编辑历史（新→旧）。 */
  listHistory(path: string): Promise<import('@aropyt/core').HistorySummary[]>;
  /** 把某个历史版本恢复进编辑器（当前内容会先存为新版本，不丢）。 */
  restoreHistory(id: string): Promise<void>;
  /** 读某个历史版本的全文（Diff 用）。 */
  readHistory(id: string): Promise<string | null>;
  /** 把当前内容存成一个**命名版本**（里程碑）。 */
  snapshotHistory(label: string): Promise<void>;
  /** 导出草稿与编辑历史为 JSON（用户选保存位置）。 */
  exportBackup(): Promise<void>;
  /** 从 JSON 导入（覆盖现有草稿与历史，导入后需重启）。 */
  importBackup(): Promise<void>;
  /** vim 模式开关（normal/insert/visual 操作方式）。持久化在 localStorage。 */
  toggleVimMode(): void;
  /**
   * 工具栏显隐（真源：settings.toolbar.open）。
   *
   * 隐藏后工具栏上所有按钮都没了 —— 回得来的入口只有快捷键
   * （Ctrl+Shift+H）与设置页开关，别再删掉这两个中的一个。
   */
  toggleToolbar(): void;
  /**
   * 跑一次同步（手动触发）。
   *
   * 缺配置、缺密码、缺工作区都会先提示再返回 —— 不会发出注定失败的请求。
   */
  /**
   * 跑一次同步。
   *
   * `silent: true` 用于自动触发（保存后 / 启动后）：缺配置、缺密码时
   * **不弹提示**，否则每次保存都会跳一次"同步尚未配置"。失败与冲突
   * 仍然会提示 —— 那两种需要人处理。
   */
  syncNow(options?: { silent?: boolean }): Promise<void>;
  /** 保存同步配置：地址 / 账号 / 远端目录进 settings，密码进钥匙串。 */
  saveSyncSettings(patch: {
    enabled?: boolean;
    url?: string;
    username?: string;
    remotePath?: string;
    password?: string;
  }): Promise<void>;
  /** 测试连接。结果由调用方就地展示，不弹窗。 */
  testSyncTarget(): Promise<{ ok: boolean; detail: string }>;
  /**
   * 导出当前文档。`format` 取 pandoc 的目标格式（docx / html / epub / rtf）。
   *
   * 内部会先探测 pandoc、再让用户选保存位置；任何一步失败都会提示真实的
   * 原因（pandoc 的 stderr 原样带回），不会静默。
   */
  exportDocument(format?: string): Promise<void>;
  /** 全工作区搜索：大小写不敏感的逐行匹配。 */
  searchAcross(query: string): Promise<SearchHit[]>;
  /** 打开文件并跳到指定行（1 起算）。 */
  openAt(path: string, line: number): Promise<void>;
  /** 删除工作区里的一个文件或空目录。 */
  deleteEntry(path: string): Promise<void>;
  /**
   * 重命名工作区里的一个文件或目录。
   *
   * 只改名、不移动 —— 新名字里带路径分隔符会被拒绝。要移动请走"新建 + 删除"。
   */
  renameEntry(path: string, newName: string): Promise<void>;
  /** 选择外部工具（pandoc / typst）的可执行文件并写进配置。 */
  pickToolPath(kind: 'pandoc' | 'typst'): Promise<void>;
  /**
   * 插件启用/禁用。
   * 禁用**立即生效**（撤销该插件的命令/视图声明）并写入 localStorage；
   * 启用只记偏好 —— 插件的贡献声明要重新走一遍加载流程，重启后生效。
   */
  setPluginEnabled(pluginId: string, enabled: boolean): void;
  /** 选择本地 .js 插件文件导入（存 IndexedDB，重启后加载生效）。 */
  importExternalPlugin(): void;
  deleteExternalPlugin(pluginId: string): Promise<void>;
  pluginConfigSchemas(): readonly { readonly key: string; readonly schema: { readonly type?: string; readonly default?: unknown; readonly description?: string }; readonly ownerLabel: string }[];
  getPluginConfig<T>(key: string, fallback: T): T;
  setPluginConfig(key: string, value: unknown): void;
  /** 内置插件的 id 集合 —— 插件管理面板只展示外部导入的插件。 */
  readonly builtinPluginIds: ReadonlySet<string>;
  /** 源码模式（原始标记可见）。webdev 与排障时需要。 */
  toggleSourceMode(): void;
  /**
   * 开合预览面板。
   *
   * 走运行时而不是留在 React 里，是因为"打开面板要把编辑区逼成源码模式"
   * 这件事必须由**编辑器状态**负责 —— React 只知道面板开没开，
   * 它不知道编辑器当前是哪种模式，也就不可能自己算出生效模式。
   * 两处各算一次必然会漂（按钮亮着但编辑区是渲染态）。
   */
  saveActiveFile(): Promise<void>;
  markSaved(): void;
  dispose(): void;
}

export interface RuntimeOptions {
  readonly editorHost: HTMLElement;
  readonly safeMode?: boolean;
  readonly plugins?: readonly LoadablePlugin[];
}

interface DraftRecord {
  readonly text: string;
  readonly at: number;
}

const API_VERSION = '^0.1.0';
const DRAFT_KEY = '__untitled__';

/**
 * 是不是绝对路径（Windows 盘符 / UNC / POSIX 根）。
 *
 * 用来区分"工作区内的相对路径"与"工作区外的绝对路径" —— 两者的打开通道
 * 完全不同：前者走 `workspace.read`（由 Rust 侧再做一次路径穿越检查），
 * 后者走 `read_external_file`。混用的结果是 `不接受绝对路径：E:\…`。
 */
function isAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\') || path.startsWith('/');
}
/**
 * "上次是正常退出"的标记键（localStorage，同步）。
 *
 * ── 为什么必须有它 ──────────────────────────────────────────
 * 崩溃恢复的草稿**跨会话**留在 IndexedDB 里。重开之后，只凭
 * "草稿比文件新"这一条判据分不清两种完全不同的来历：
 *
 *   1. 上次是真崩了（进程被杀、断电）—— 草稿是崩溃现场唯一的副本
 *   2. 上次是用户正常关掉的，但当时有没保存的修改
 *
 * 两种情况都该恢复内容，**但措辞必须不同**：用户明明是正常关掉应用，
 * 重开却被告知"已从崩溃恢复日志中还原"，他会以为文件坏了。
 *
 * 机制：`dispose()` 时写下标记，启动时**读走并立即删掉**（消费掉）。
 * 被强杀时 `dispose` 不会执行，标记自然不存在 → 判定为崩溃。
 * 用 localStorage 而不是 IndexedDB，是因为启动时要**同步**拿到它 ——
 * 异步读的话第一次 `openFile` 可能赶在它前面。
 */
const CLEAN_EXIT_KEY = 'aropyt.cleanExit';

function consumeCleanExitFlag(): boolean {
  try {
    const value = localStorage.getItem(CLEAN_EXIT_KEY);
    localStorage.removeItem(CLEAN_EXIT_KEY);
    return value !== null;
  } catch {
    // 读不到就按"崩溃"处理：措辞保守一点没有代价，
    // 反过来（漏报崩溃）会让用户以为内容不该恢复。
    return false;
  }
}

export function createRuntime(options: RuntimeOptions): AropytRuntime {
  const capabilities = detectCapabilities();
  const limitations = describeLimitations(capabilities);

  const commands = new CommandRegistry();
  const configuration = new ConfigurationStore(new MementoStore('config'));
  const windowService = new WindowService();
  const theme = createThemeService();
  const languages = new LanguagesService();

  const mementos = new Map<string, MementoStore>();
  const mementoFor = (id: string): Memento => {
    let store = mementos.get(id);
    if (!store) {
      store = new MementoStore(`plugin:${id}`);
      void store.load();
    }
    return store;
  };

  const state: {
    /** 已打开的工作区（多工作区并存）。 */
    workspaces: Workspace[];
    activeWorkspaceId: string | null;
    /** 激活工作区的投影，等于 workspaces 里 id 匹配的那一项。 */
    workspace: Workspace | null;
    activePath: string | null;
    dirty: boolean;
    /** 打开着的标签页（可以分属不同工作区）。 */
    tabs: EditorTab[];
    /** vim 模式是否开启。 */
    vimMode: boolean;
    recoveredPath: string | null;
    recoveredWorkspaceId: string | null;
    lastInputLatencyMs: number;
    budgetViolations: number;
    /** 最近若干次超预算的明细，供状态栏说明来源。 */
    budgetDetails: BudgetViolation[];
  } = {
    workspaces: [],
    activeWorkspaceId: null,
    workspace: null,
    activePath: null,
    dirty: false,
    tabs: [],
    vimMode: localStorage.getItem('aropyt.vimMode') === 'on',
    recoveredPath: null,
    recoveredWorkspaceId: null,
    lastInputLatencyMs: 0,
    budgetViolations: 0,
    budgetDetails: [],
  };

  const listeners = new Set<() => void>();
  let revision = 0;
  let cached: { rev: number; value: RuntimeState } | null = null;

  // 快照必须按 revision 缓存：React 的 useSyncExternalStore 要求
  // getSnapshot 在两次通知之间返回同一个引用，否则会无限重渲染。
  const buildState = (): RuntimeState => ({
    capabilities,
    limitations,
    workspace: state.workspace,
    workspaces: state.workspaces.map((workspace) => ({ id: workspace.id, name: workspace.name })),
    activeWorkspaceId: state.activeWorkspaceId,
    activePath: state.activePath,
    dirty: state.dirty,
    tabs: state.tabs,
    vimMode: state.vimMode,
    vimSubMode: lastVimSubMode,
    historyLimit: currentSettings.history.limit,
    historyAutoSave: currentSettings.history.autoSave,
    historyInterval: currentSettings.history.autoSaveInterval,
    sidebarOpen: currentSettings.sidebar.open,
    toolbarOpen: currentSettings.toolbar.open,
    pandoc: pandocState,
    typst: typstState,
    sync: syncState,
    syncConfig: currentSettings.sync,
    recoveredPath: state.recoveredPath,
    recoveredWorkspaceId: state.recoveredWorkspaceId,
    plugins: host.records,
    sourceMode: editor.sourceMode,
    preferredSourceMode: editor.preferredSourceMode,
    activeLanguage: editor.activeLanguage,
    activeLanguageLabel: languageLabelOf(editor.activeLanguage, host.contributions.languages),
    renderable: editor.renderable,
    themePreference: theme.preference,
    /*
     * 必须读 currentSettings —— 不能读 configuration。
     * updateSettings 写的是 currentSettings（applySettings 里赋值），
     * 与 configuration 是两套存储；从 configuration 读会永远拿到默认值，
     * 表现为「选哪个语言都只有默认图标高亮」。
     */
    locale: currentSettings.locale,
    theme: theme.resolved,
    toolbar: (host.contributions.menus['toolbar'] ?? []).map((item) => ({
      command: item.command,
      pluginId: item.pluginId,
      group: item.group ?? '0',
      order: item.order ?? 0,
      /* 只在真的给了候选时才带上这个键 —— 空数组会让按钮变成"滚不动" */
      ...(item.wheel && item.wheel.length > 1 ? { wheel: item.wheel } : {}),
    })),
    lastInputLatencyMs: state.lastInputLatencyMs,
    budgetViolations: state.budgetViolations,
    // 倒序快照：状态栏按"最近 → 最早"展示，直接切片即可。
    // 拷贝一份：把内部数组直接暴露出去，调用方一 sort 就把运行时状态改了。
    budgetDetails: [...state.budgetDetails].reverse(),
    safeMode: options.safeMode ?? false,
  });

  const notify = () => {
    revision += 1;
    /*
     * 把"此刻的现场"投影给日志模块 —— 错误在 push 时会把这份上下文
     * 一起记下。用户看到报错之后通常会切文件/关标签，等生成报告时
     * 再读状态已经不是现场了。
     *
     * 纯字符串模板，O(1)，每次 notify 一次赋值；值没变时就是同一个字符串。
     */
    setDebugContext(
      `${state.activePath ?? '(untitled)'} · dirty=${String(state.dirty)} · vim=${String(state.vimMode)} · tabs=${String(state.tabs.length)}`,
    );
    for (const listener of listeners) listener();
  };

  /*
   * ── 多工作区的身份与键 ─────────────────────────────────────
   *
   * 三个东西必须同时成立，否则会静默写错项目：
   *   1. 标签身份 = (workspaceId, path)，不是 path
   *   2. 激活工作区跟随激活标签
   *   3. 草稿/历史的存储键带工作区前缀
   */
  function setActiveWorkspace(id: string | null): void {
    state.activeWorkspaceId = id;
    state.workspace = id ? (state.workspaces.find((item) => item.id === id) ?? null) : null;
  }

  /**
   * 按 (workspaceId, path) 定位标签。
   *
   * `workspaceId` 不给默认值：默认成"当前激活工作区"看起来方便，实际
   * 会把"归属为 null 的外部文件"静默漏掉 —— 这类漏传没有任何报错，
   * 只表现为"点了没反应"。
   */
  function findTab(path: string, workspaceId: string | null): EditorTab | undefined {
    return state.tabs.find((tab) => tab.path === path && tab.workspaceId === workspaceId);
  }

  function isActiveTab(tab: EditorTab): boolean {
    if (tab.path !== state.activePath) return false;
    /*
     * 外部文件（单独打开 / 文件关联）不属于任何工作区。
     *
     * 它的 path 是绝对路径、天然唯一，不需要再用 workspaceId 消歧 ——
     * 而 `state.activeWorkspaceId` 这时仍然指向某个项目（文件树要显示它），
     * 严格比较会让这个标签永远不算"激活"：不高亮、关闭时也找不到它。
     */
    if (tab.workspaceId === null) return true;
    return tab.workspaceId === state.activeWorkspaceId;
  }

  /** 草稿与编辑历史的存储键。同一相对路径在不同工作区是两份独立记录。 */
  function storageKey(workspaceId: string | null, path: string): string {
    return workspaceId ? `${workspaceId}\u0000${path}` : path;
  }

  /**
   * 草稿键：未命名文档一律落在 `DRAFT_KEY`，不跟工作区或标签序号走。
   *
   * `onDocChange` 曾经直接拿 `state.activePath` 当键 —— 未命名标签的 path
   * 是 `__untitled__-1` 这种临时序号，而 `saveActiveFile` 清的是
   * `DRAFT_KEY`，两边对不上：保存完旧草稿永远留在库里，重开还被当成
   * "未保存修改"提示。未命名文档没有磁盘身份，草稿只留一份就够。
   */
  function draftStorageKey(workspaceId: string | null, path: string | null): string {
    if (!path || path.startsWith('__untitled__')) return DRAFT_KEY;
    return storageKey(workspaceId, path);
  }

  /**
   * 把"本次会话打开了哪些工作区"写进配置，供下次启动逐个恢复。
   *
   * 存 id 而不是 name：id 就是规范化后的根路径，恢复时直接交给
   * `set_workspace` 即可；name 只是目录名，同名目录在不同位置很常见。
   *
   * 写失败只影响下次启动的恢复范围，不该影响本次使用，所以只警告。
   */
  function persistWorkspaceRoots(): void {
    void configuration
      .update(
        'workspace.roots',
        state.workspaces.map((workspace) => workspace.id),
      )
      /*
       * 同时记住"上次激活的是哪个"。只存列表的话，重启后激活项会退回
       * 列表末尾 —— 用户切到 A、退出、再打开却停在 B，会觉得切换没生效。
       */
      .then(() => configuration.update('workspace.active', state.activeWorkspaceId))
      .catch((error: unknown) => {
        console.warn('[aropyt] 记录工作区列表失败', error);
      });
  }
  const workspaceListeners = new Set<(payload: { rootPath: string | null }) => void>();
  const emitWorkspaceChange = () => {
    for (const listener of workspaceListeners) {
      try {
        listener({ rootPath: state.workspace?.name ?? null });
      } catch {
        /* 插件监听器出错不影响工作区切换 */
      }
    }
  };

  const completionSlot = new Compartment();

  /*
   * 图片资源缓存。
   *
   * 渲染层每次重算装饰都会来问一次同一个地址，而每问一次就要
   * 读一遍磁盘、再做一遍 base64 —— 那是把"移动一下光标"变成磁盘 IO。
   * 键是文档里写的原始地址（可能是未解码的），值是可以直接塞进 src 的 URL。
   *
   * 何时失效：换工作区时整体清空。刻意不做"文件被外部修改就重新读"——
   * 那要么引入文件监视（内核里没有这个东西），要么每次重算都去 stat，
   * 两者都比"换工作区时失效"贵得多，而收益只是"外部改了图立刻看到"。
   */
  const assetCache = new Map<string, string>();

  const MIME_BY_EXT: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    bmp: 'image/bmp',
    avif: 'image/avif',
    ico: 'image/x-icon',
  };

  async function resolveAsset(url: string): Promise<string | null> {
    const cached = assetCache.get(url);
    if (cached) return cached;

    const workspace = state.workspace;
    if (!workspace) return null;

    // 文档里写的可能是 %20 这类编码，也可能带 ./ 前缀，先归一化。
    let relative: string;
    try {
      relative = decodeURIComponent(url).replace(/^\.\//, '');
    } catch {
      relative = url.replace(/^\.\//, '');
    }

    try {
      const bytes = await workspace.readBytes(relative);
      const ext = relative.slice(relative.lastIndexOf('.') + 1).toLowerCase();
      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream';
      /*
       * 用 data URL 而不是 blob URL。
       *
       * blob URL 要自己管生命周期（revokeObjectURL），而图片一旦
       * 被 CM6 复用就会脱离我们的引用范围 —— 提前 revoke 会让图片
       * 突然变成裂图，不 revoke 就是内存泄漏。data URL 没有这个问题，
       * 代价只是 base64 膨胀 33%，而文档里的配图通常不大。
       */
      const dataUrl = `data:${mime};base64,${bytesToBase64(bytes)}`;
      assetCache.set(url, dataUrl);
      return dataUrl;
    } catch (error) {
      console.warn('[aropyt] 读取图片失败（渲染态会显示占位）', relative, error);
      return null;
    }
  }

  /** 换工作区时图片缓存必须整体失效 —— 否则同名的相对路径会显示上一个工作区的图。 */
  const resetAssetCache = (): void => {
    assetCache.clear();
  };

  const documentRef: DocumentRef = {
    get path() {
      return state.activePath;
    },
    get isDirty() {
      return state.dirty;
    },
    getText: () => editor.getText(),
    save: () => saveActiveFile(),
  };

  /*
   * 正在装载文档的标记。
   *
   * `openFile` 里的 `replaceDocument` 本质是一次**整篇替换**，CM6 会把它
   * 当成普通的文档变更，于是 `onDocChange` 被触发 —— 结果"打开文件"
   * 这个动作被记成了一次编辑：既把文档标脏，又往崩溃恢复日志里写一份
   * 与磁盘完全相同的内容。
   *
   * 那份草稿的 `at` 比文件 mtime 新，看起来就像"上次退出前有未落盘的修改"，
   * 于是每次打开都会提示"已从崩溃恢复日志中还原未保存的内容" ——
   * 用户从没崩溃过，却被告知恢复了东西。
   *
   * 装载不是编辑，这里把两者分开。
   */
  let loadingDocument = false;
  /**
   * 启动时自动建的那个空白 `Untitled.md` 标签的 path。
   *
   * 冷启动若带着文件关联参数 / Finder 双击打开真实文件，这个空白标签
   * 不该留在标签栏里占位 —— 真实文件打开时把它收掉（仅当它还没被动过）。
   */
  let startupUntitledPath: string | null = null;

  /*
   * 这次会话开始时，把"上次是否正常退出"消费掉（读走即删）。
   *
   * 放在创建 runtime 的最开头：`openFile` 可能在任意时刻被调用，
   * 而它要用这个标记决定提示措辞。用 localStorage 就是为了能同步读到。
   */
  /*
   * 关键动作同时写两处：
   *   - 操作轨迹（独立缓冲，报告里单独成段，不会被日志挤掉）
   *   - console.info（DevTools 里肉眼可见，排查时能直接看到时间线）
   */
  function timeline(action: string, detail: string, extra?: { readonly failed?: boolean }): void {
    trace(action, detail, extra);
    console.info(`[timeline] ${action}`, detail);
  }

  /*
   * 命令执行轨迹。挂在唯一的执行咽喉上 —— 工具栏、命令面板、快捷键、
   * vim、插件内部 execute 五条路径都会经过这里，不会漏。
   */
  commands.setObserver((record) => {
    const failed = record.outcome === 'error';
    trace(failed ? 'command-fail' : 'command', failed ? `${record.id} · ${record.error ?? ''}` : record.id, {
      failed,
      ms: record.durationMs,
    });
  });

  const lastExitWasClean = consumeCleanExitFlag();
  /*
   * 上次是否正常退出，是判断"崩溃类 issue"的第一条证据：
   * 报告里同时出现"上次会话的错误"与"非正常退出"，基本就锁定了
   * 崩溃现场。首次启动也会落在这里，所以措辞要包含这种可能。
   */
  trace('startup', lastExitWasClean ? '上次正常退出' : '上次非正常退出（或首次启动）');

  /*
   * 落下"正常退出"标记。
   *
   * ⚠️ 光靠 `dispose()` 是不够的。`dispose` 只在 **React 卸载组件**时执行，
   * 而**关窗口 / 重载页面**时浏览器直接销毁整个 JS 环境，React 根本没有
   * 机会跑 cleanup —— 那样每次正常关闭都会被误判成崩溃
   * （实测：重载页面后打开文件，提示仍然是"已从崩溃恢复日志中还原"）。
   *
   * `pagehide` 是浏览器**保证**在卸载前派发的，把它当作"正常离开"的信号。
   * 崩溃（进程被杀、断电、崩溃退出）不会派发它，所以判定依然成立 ——
   * 这正是"能不能区分崩溃"的关键：不是看我们有没有清理，
   * 而是看**离开前那个钩子有没有机会执行**。
   */
  const markCleanExit = (): void => {
    try {
      localStorage.setItem(CLEAN_EXIT_KEY, String(Date.now()));
    } catch {
      /* 写不进去只影响下次的措辞，不该打断退出流程 */
    }
  };
  window.addEventListener('pagehide', markCleanExit);

  const editor = createEditor({
    vimMode: state.vimMode,
    /*
     * 插件键位通过这里执行命令。编辑器不认识 CommandRegistry，
     * 由宿主注入回调（内核与命令系统解耦）。
     */
    runCommand: (commandId: string) => {
      void commands.execute(commandId).catch(() => undefined);
    },
    parent: options.editorHost,
    platform: capabilities.platform,
    capabilities: capabilities.snapshot,
    onModeChange: () => notify(),
    onDocChange: (text) => {
      if (loadingDocument) return;
      /*
       * 没有标签时也允许直接输入（像 VSCode 的空编辑区）：第一次敲字
       * 自动挂上一个 Untitled 标签承载内容。
       *
       * 不建标签的话，文本只存在于编辑器 DOM 里，没有 `activePath`、
       * 保存/切标签/草稿都找不到归属 —— 用户看到的就是"没有标签时
       * 根本没法输入"。
       */
      if (!state.tabs.some((tab) => isActiveTab(tab))) {
        const path = nextUntitledPath();
        const tab: EditorTab = {
          workspaceId: null,
          path,
          language: 'markdown',
          preview: false,
          text,
          dirty: true,
        };
        state.tabs = [...state.tabs, tab];
        state.activePath = path;
        editor.setActiveFile(path, 'markdown');
        timeline('new-tab', 'auto');
      }
      state.dirty = true;
      /*
       * 这里**不要**在每次输入时同步 `tab.dirty`。
       *
       * 在 `tabs.map` 里同步 `tab.dirty` 会打坏崩溃恢复链路（未保存的修改
       * 不再被恢复）。未保存确认走全局 `state.dirty` 兜底即可，不需要维护
       * 每个标签的实时脏标记。
       */
      /*
       * **编辑使预览标签转正**（斜体消失）。
       *
       * 这是整条规则里最要紧的一条：预览标签会被"下一次单击"替换掉，
       * 而用户一旦开始改东西，它就绝不能再被顶走 ——
       * 否则"点开看看、顺手改了两个字、又点了另一个文件"就会静默丢内容。
       * VSCode 也是这么做的，理由相同。
       */
      if (state.tabs.some((tab) => isActiveTab(tab) && tab.preview)) {
        state.tabs = state.tabs.map((tab) => (isActiveTab(tab) ? { ...tab, preview: false } : tab));
      }
      /*
       * 草稿键带工作区前缀：两个项目的 notes.md 是两份内容，
       * 用裸路径当键会让崩溃恢复把 A 的草稿塞进 B 的文件 —— 那是数据损坏。
       */
      persistDraft(draftStorageKey(state.activeWorkspaceId, state.activePath), text);
      notify();
    },
    // 返回 Promise —— vim 的 :wq 要等保存落盘后再关闭
    onSaveRequest: () =>
      commands
        .execute('aropyt.file.save')
        .then(() => undefined)
        .catch((error: unknown) => {
          void windowService.showMessage(t('rt.saveFailed'), { level: 'error' });
          console.error(error);
        }),
    // vim 的 :q / :wq —— 关闭当前标签（closeTab 自带未保存确认）
    onCloseRequest: () => {
      /* 按激活标签自己的 workspaceId 关：外部文件的归属是 null */
      const tab = state.tabs.find((item) => isActiveTab(item));
      if (tab) closeTab(tab.path, tab.workspaceId);
    },
    // 渲染态要把 `![](相对路径)` 画成真图，而相对路径在 WebView 里取不到，
    // 只能由宿主把字节读出来转成 data URL。内核不知道工作区在哪。
    resolveAsset: (url) => resolveAsset(url),
    extraExtensions: [completionSlot.of([])],
  });
  editor.bindDocument(documentRef);
  editor.bindOpener((path, options) => openFile(path, options));

  /*
   * 分栏预览面板已**整体移除**（视图注册 + Ctrl+Shift+V 入口）。
   *
   * 用户的判断是对的：Typora 式编辑里"编辑区本身就是预览"，再挂一栏
   * iframe 渲染是**第二套渲染管线** —— 两边各显示一半（原地渲染没覆盖的
   * 只有那一栏有），既重复又不一致。
   *
   * `languages.renderMarkdown` 保留：它是 plugin-api 承诺给插件的能力，
   * markdown-it 仍然是懒加载、不进首屏。
   */

  // 崩溃恢复日志。
  // 防抖 300ms 是取舍：再短会把 IndexedDB 写满，再长崩溃时丢的内容太多。
  // maxWait 2s 保证连续输入的用户不会一直不落盘。
  const persistDraft = debounce(
    (path: string, text: string) => {
      const record: DraftRecord = { text, at: Date.now() };
      void idbSet(STORE.drafts, path, record).catch(() => undefined);
    },
    BUDGETS.walDebounceMs,
    { maxWaitMs: 2000 },
  );

  const monitor = new FrameBudgetMonitor({
    onViolation: (violation) => {
      state.budgetViolations += 1;
      /*
       * 留最近 20 条明细。消费者是 DEBUG 报告而不是状态栏 —— 用户跑了
       * 半小时才来报"越来越卡"，5 条早被后面的记录顶掉了。
       */
      state.budgetDetails.push(violation);
      if (state.budgetDetails.length > 20) state.budgetDetails.shift();
      console.warn(
        `[预算超支] ${violation.label} 实际 ${violation.actualMs}ms > 预算 ${violation.budgetMs}ms`,
      );
      notify();
    },
  });
  monitor.observe();

  const latencyProbe = createInputLatencyProbe((ms) => {
    state.lastInputLatencyMs = ms;
  });

  const host = new PluginHost({
    platform: capabilities.platform,
    shell: capabilities.shell,
    capabilities: capabilities.snapshot,
    apiVersion: API_VERSION,
    commands,
    configuration,
    window: windowService,
    languages,
    editor,
    getWorkspace: () => state.workspace,
    renameWorkspaceFile: (workspace, path, newName) =>
      renameWorkspaceEntry(workspace, path, newName),
    onDidChangeWorkspace: (listener) => {
      workspaceListeners.add(listener);
      return {
        dispose: () => {
          workspaceListeners.delete(listener);
        },
      };
    },
    mementoFor,
    onStateChange: () => notify(),
    safeMode: options.safeMode ?? false,
  });

  /*
   * `onLanguage:` 激活事件的派发点。
   *
   * 插件的 activationEvents 里一直写着 onLanguage，但从来没有人派发过 ——
   * 于是"打开 .fountain 时激活剧本插件"这条约定只是一纸空文：插件只能
   * 等用户手动点开侧栏（onView）才启动，渲染类扩展自然挂不上。
   *
   * 挂在 activeFile 事件上而不是 openFile 里：切标签、另存为、崩溃恢复
   * 都会走到这里，漏一处就会出现"这个文件没有装饰"的诡异现象。
   */
  editor.onDidChangeActiveFile(({ language }) => {
    if (language) void host.activateFor(`onLanguage:${language}`);
  });

  /*
   * 清单登记必须**同步**完成，不能塞进下面的异步启动块。
   *
   * load() 只读清单、不执行插件代码（真正昂贵的是 activate，那个仍然是异步的），
   * 所以它没有异步的必要。放进异步块会导致：React 首帧渲染时
   * host.contributions 还是空的 → 布局读不到任何插件视图 → 侧栏整个不出现。
   * 而后续也没有任何通知触发重渲染，于是它就一直是空的。
   *
   * 表现为"面板有、侧栏没有"，很容易误以为是插件没加载 —— 实际加载了，
   * 只是登记得比第一帧晚。
   */
  host.load(options.plugins ?? builtinPlugins);

  /*
   * 插件清单的规模是"侧栏为什么一直显示正在激活"的第一手证据：
   * views=0 说明贡献汇总失败（侧栏根本没有槽位），views>0 而插件停在
   * declared 说明 onView 没有派发到。两种故障表现相似，根因完全不同。
   */
  trace(
    'plugins',
    `plugins=${String(host.records.length)} views=${String(host.contributions.views.length)} commands=${String(host.contributions.commands.length)}`,
  );

  /*
   * 语言识别：内置表 + 插件贡献（插件优先，可接管某个扩展名）。
   *
   * 未命名文档与识别不出的扩展名一律按 markdown —— 那是产品默认形态
   * （Typora 式编辑），不能因为"认不出"就让新文档退化成无高亮纯文本。
   * 反过来，.fountain / .tex / .txt 现在会拿到自己的 language id，
   * 编辑器据此换解析器、面板与状态栏据此显示类型。
   */
  const guessLanguage = (path: string | null): string => {
    if (!path || path.startsWith('__untitled__')) return 'markdown';
    return detectLanguage(path, host.contributions.languages)?.id ?? 'markdown';
  };


  // 主题变化要触发一次状态通知，否则工具栏按钮的图标不会更新
  // （data-theme 已经改了，界面配色会跟着变，但按钮显示的还是旧状态）。
  theme.onDidChange(() => notify());

  notify();

  // 宿主注入的窗口能力：插件调用 window.pickWorkspaceFolder() 时走到这里。
  windowService.bindHost({
    pickWorkspaceFolder: async () => (await pickWorkspace()) !== null,
    regrantLastWorkspaceFolder: () => regrantWorkspace(),
    closeWorkspace: () => closeWorkspace(),
    importImage: (targetDir) => importImage(targetDir),
    openMarkdownFile: () => openMarkdownFile(),
  });

  // 补全扩展在插件激活后需要重配 —— 用 Compartment 才能不重建编辑器。
  languages.subscribe(() => {
    const extension = languages.completionExtension();
    editor.view.dispatch({ effects: completionSlot.reconfigure(extension) });
  });

  const runtime: AropytRuntime = {
    commands,
    configuration,
    host,
    editor,
    windowService,
    languages,
    theme,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getState() {
      if (cached && cached.rev === revision) return cached.value;
      const value = buildState();
      cached = { rev: revision, value };
      return value;
    },

    pickWorkspace,
    regrantWorkspace,
    activateWorkspace,
    closeWorkspace,
    openFile,
    activateTab,
    closeTab,
    /* 内部叫 isActiveTab，对外用更明确的名字 */
    isTabActive: (tab) => isActiveTab(tab),
    createUntitledTab,
    toggleVimMode,
    toggleToolbar,
    exportDocument,
    searchAcross,
    openAt,
    deleteEntry,
    renameEntry,
    syncNow,
    saveSyncSettings,
    testSyncTarget,
    pickToolPath,
    activateRelativeTab,
    openSettingsFile,
    getSettings() {
      return currentSettings;
    },
    updateSettings,
    openExternalPath,
    listHistory,
    restoreHistory,
    readHistory: async (id: string) => (await getVersion(id).catch(() => null))?.text ?? null,
    snapshotHistory,
    exportBackup,
    importBackup,
    get settingsPath() {
      return settingsPathValue;
    },
    setPluginEnabled,
    importExternalPlugin,
    deleteExternalPlugin,
    pluginConfigSchemas: () =>
      configuration.listSchemas().filter((item) => item.ownerLabel !== t('rt.untitledPlugin')),
    getPluginConfig: <T>(key: string, fallback: T) => configuration.get<T>(key, fallback),
    setPluginConfig: (key: string, value: unknown) => {
      void configuration.update(key, value).catch(() => undefined);
      notify();
    },
    builtinPluginIds: new Set(builtinPlugins.map((plugin) => plugin.manifest.id)),
    saveActiveFile,
    markSaved() {
      state.dirty = false;
      notify();
    },

    toggleSourceMode() {
      /*
       * 取反 **实际生效** 的 sourceMode，不是 preferredSourceMode。
       * vim 强制源码期间 preferred 一直停在 false（用户没主动切过），
       * 用它取反永远是"设成 true" —— 已经是源码态时点了没反应，
       */
      editor.setSourceMode(!editor.sourceMode);
      notify();
    },

    dispose() {
      /*
       * React 卸载路径上也补一次（`pagehide` 覆盖的是浏览器卸载路径），
       * 两条路都落下标记，才不会因为"走了哪条退出路径"而判错。
       */
      window.removeEventListener('pagehide', markCleanExit);
      markCleanExit();
      /*
       * 让插件收到 `deactivate`（文档承诺"退出或禁用时调用"）。
       * 同步路径上用 `void`：卸载时不能等异步，但要尽力发出。
       */
      for (const record of host.records) {
        if (record.state === 'active') void host.deactivate(record.manifest.id);
      }
      latencyProbe.dispose();
      monitor.dispose();
      persistDraft.cancel();
      editor.destroy();
    },
  };

  // ── 工作区 ──

  async function pickWorkspace(): Promise<Workspace | null> {
    /*
     * 必须走 `preferredProvider()`，**不要在这里判断可用性**。
     *
     * 优先级列表（tauri → fsa → opfs）定义在能力层，绕过它意味着 Tauri 版
     * 会去调浏览器的 `showDirectoryPicker`——不报错，只在真机上表现为一个
     * 莫名其妙的 API 异常。
     */
    const provider = preferredProvider();
    if (!provider) {
      await windowService.showMessage(
        t('rt.envNoFs'),
        { level: 'error' },
      );
      return null;
    }

    const workspace = await provider.pick();
    if (!workspace) return null;

    /*
     * **追加，不顶替**：旧工作区的标签留在标签栏里，点它就能切回去。
     * 覆盖 `state.workspace` 会让旧标签变成"没有根的孤儿"——再保存时
     * 写进的是新项目。
     */
    syncActiveTabBuffer();
    state.workspaces = [...state.workspaces.filter((item) => item.id !== workspace.id), workspace];
    setActiveWorkspace(workspace.id);
    resetAssetCache();
    state.activePath = null;
    loadingDocument = true;
    try {
      editor.setActiveFile(null, null);
      editor.replaceDocument('');
    } finally {
      loadingDocument = false;
    }
    state.dirty = false;

    /*
     * 先宣布状态变化，再落配置 —— **顺序不能反**。
     *
     * 配置写入只是记账（记住上次工作区，供下次启动恢复），而"工作区变了"
     * 是用户立刻要看到的结果。让记账挡在结果前面，配置一旦变慢或卡住
     * （IndexedDB 在某些 WebView 里并不可靠），文件树就永远不刷新，且
     * 不报错——用户看到的是"选了文件夹，左边一片空白"。
     */
    emitWorkspaceChange();
    notify();

    persistWorkspaceRoots();
    void configuration
      .update('workspace.lastName', workspace.name)
      // 完整的 id 也要记 —— 原生侧恢复需要根路径，而根路径只存在于
      // Rust 的 managed state 里，进程一退就没了。只存 name（目录名）
      // 不够：同名目录在不同位置很常见。roots 是新契约，lastId 保留
      // 是为了降级到旧版本时仍能恢复一个。
      .then(() => configuration.update('workspace.lastId', workspace.id))
      .catch((error: unknown) => {
        // 记不住只是下次启动不自动恢复，不该影响本次会话
        console.warn('[aropyt] 记录上次工作区失败', error);
      });

    return workspace;
  }

  /**
   * 选一个 Markdown 文件并打开。
   *
   * **不注册工作区**：打开一个文件只是"读这个文件"，不该顺手把它的父目录
   * 变成项目 —— 那样文件树会突然多出一堆用户没要求打开的兄弟文件，
   * 这个目录还会被写进 `workspace.roots`，下次启动自动恢复。
   *
   * 文件以**外部文件**身份打开（`workspaceId: null`），保存走
   * `write_external_file`，与"文件关联 / 命令行传入"是同一条路径。
   * 想让某个目录成为工作区，用「打开文件夹」。
   *
   * 保留这条命令而不只有「打开文件夹」的理由：Windows 的文件夹选择器
   * 只列子目录，一个只装着 `.md` 的目录在它眼里是空的，用户会以为
   * "没有匹配项"然后取消。
   */
  async function openMarkdownFile(): Promise<boolean> {
    const picked = await pickMarkdownFileNative();
    if (!picked) return false;
    await openExternalPath(picked);
    return true;
  }

  /**
   * 把工作区之外的一张图片导入进来。
   *
   * 三件事只有宿主能做，所以它不在插件里：
   *   1. 弹系统文件选择器；
   *   2. 读工作区之外的字节（插件拿不到那个路径，也不该拿到）；
   *   3. 写进工作区的 assets/ 目录（走的是同一套路径穿越防护）。
   * 插件最终只拿到一个工作区内的相对路径。
   */
  async function importImage(targetDir: string): Promise<ImportedFile | null> {
    if (!state.workspace) {
      await windowService.showMessage(t('rt.noWorkspace'), { level: 'warning' });
      return null;
    }

    const imported = await importImageNative(targetDir, state.workspace.id);
    if (!imported) return null;

    // 图片落盘后必须让文件树刷新 —— 否则新出现的 assets/ 目录不会显示，
    // 用户会以为导入失败（而文件其实已经写进去了）。
    emitWorkspaceChange();
    notify();
    return imported;
  }

  /**
   * 全工作区搜索。
   *
   * 走原生命令而不是在 `readLocal` 之上自己遍历：一个几百文件的项目
   * 会走几百次 IPC，每次都要把整个文件序列化一遍；Rust 侧一次遍历就够。
   *
   * 失败时返回空数组而不是抛错 —— 搜索是"顺带看一眼"，让它把整个界面
   * 变成错误弹窗不值得。失败记一条日志即可。
   */
  async function searchAcross(query: string): Promise<SearchHit[]> {
    const workspace = state.workspace;
    if (!workspace || query.trim().length === 0) return [];
    try {
      return await invokeNative<SearchHit[]>('search_workspace', {
        args: { rootId: workspace.id, query },
      });
    } catch (error) {
      console.error('[aropyt] 搜索失败', error);
      return [];
    }
  }

  /**
   * 删除文件或空目录。
   *
   * 删完要发 `emitWorkspaceChange`：文件树持有目录快照，不会自己发现少了
   * 一个条目。占着它的标签也要关掉 —— 一个指向已删除文件的标签，下一次
   * 保存会在原地把它重建出来。
   */
  async function deleteEntry(path: string): Promise<void> {
    const workspace = state.workspace;
    if (!workspace) return;

    await workspace.remove(path);

    const doomed = state.tabs.filter(
      (tab) =>
        tab.workspaceId === workspace.id &&
        (tab.path === path || tab.path.startsWith(`${path}/`)),
    );
    for (const tab of doomed) {
      await closeTab(tab.path, tab.workspaceId);
    }

    emitWorkspaceChange();
    notify();
  }

  /**
   * 改名落盘 + 同步宿主状态。
   *
   * 插件（文件树右键菜单）走 `context.workspace.rename`，运行时的
   * `renameEntry` 也走这里 —— 两条入口必须落到同一个函数，否则一条
   * 只改磁盘、另一条才同步标签，界面表现取决于你从哪触发。
   *
   * 落盘交给 provider（Tauri 下是 `fs::rename`）：原子改名、不丢 mtime。
   */
  async function renameWorkspaceEntry(
    workspace: Workspace,
    path: string,
    newName: string,
  ): Promise<void> {
    const trimmed = newName.trim();
    if (!trimmed) throw new Error('新名字不能为空');
    const impl = workspace.rename;
    if (!impl) throw new Error('当前环境不支持重命名');

    await impl.call(workspace, path, trimmed);
    applyRenameToTabs(workspace.id, path, trimmed);
  }

  /**
   * 把磁盘改名同步到标签、活动路径与恢复标记。
   *
   * 不做的后果：标签仍指着旧路径，显示名不变、保存往旧文件写（或报
   * 不存在），而被改名的目录下打开的标签全部失联。
   */
  function applyRenameToTabs(workspaceId: string, path: string, newName: string): void {
    const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    const next = parent ? `${parent}/${newName}` : newName;

    const movedPath = (candidate: string): string => {
      if (candidate === path) return next;
      if (candidate.startsWith(`${path}/`)) return `${next}${candidate.slice(path.length)}`;
      return candidate;
    };

    state.tabs = state.tabs.map((tab) => {
      if (tab.workspaceId !== workspaceId) return tab;
      const moved = movedPath(tab.path);
      if (moved === tab.path) return tab;
      return { ...tab, path: moved, language: guessLanguage(moved) };
    });

    if (state.recoveredPath && state.recoveredWorkspaceId === workspaceId) {
      state.recoveredPath = movedPath(state.recoveredPath);
    }

    if (state.activePath) {
      const moved = movedPath(state.activePath);
      if (moved !== state.activePath) {
        state.activePath = moved;
        editor.setActiveFile(moved, guessLanguage(moved));
      }
    }

    emitWorkspaceChange();
    notify();
  }

  /**
   * 重命名文件或目录。
   *
   * 与文件树右键重命名共用 `renameWorkspaceEntry`（见上），行为一致。
   */
  async function renameEntry(path: string, newName: string): Promise<void> {
    const workspace = state.workspace;
    if (!workspace) return;
    await renameWorkspaceEntry(workspace, path, newName);
  }

  /**
   * 打开文件并跳到指定行（1 起算）。
   *
   * 两个动作合成一个入口，因为调用方（搜索、大纲、Fountain 场景列表）
   * 永远是一起做的：只打开不跳转 = 用户还得自己找。
   */
  async function openAt(path: string, line: number): Promise<void> {
    await openFile(path);
    editor.revealLine(line);
  }

  async function openFile(
    path: string,
    options?: { readonly preview?: boolean },
  ): Promise<void> {
    timeline('open', String(path ?? ''));

    /*
     * 绝对路径 = 工作区之外的文件。
     *
     * 三条路会走到这里：编辑器里点了指向本地文件的链接、崩溃恢复提示里的
     * 「打开最近草稿」（草稿键对外部文件就是绝对路径）、以及宿主代码直接
     * 调 `openFile`。工作区文件 API 的契约是**相对根目录**，把绝对路径交给
     * 它只会被 `WorkspaceRoot::resolve` 拒绝 —— 日志里留下一条
     * `不接受绝对路径：E:\…`，文件打不开。
     *
     * 外部文件本来就有自己的通道，转过去即可。
     */
    if (isAbsolutePath(path)) {
      await openExternalPath(path);
      return;
    }

    const workspace = state.workspace;
    if (!workspace) {
      await windowService.showMessage(t('rt.noWorkspace'), { level: 'warning' });
      return;
    }

    const preview = options?.preview ?? false;

    /*
     * 已经在标签里 → 只切换激活，不重新读盘。
     *
     * 重读会把用户在这个标签里未保存的修改冲掉，那是数据丢失。
     * （VSCode 也是这个行为：切回一个已打开的标签不会重新加载。）
     */
    const already = findTab(path, workspace.id);
    if (already) {
      /*
       * 用"固定"的方式打开一个预览标签时，顺手把它转正 ——
       * 用户双击了它，意图很明确：这个我要留着。
       */
      if (!preview && already.preview) {
        state.tabs = state.tabs.map((tab) =>
          tab.path === path && tab.workspaceId === workspace.id
            ? { ...tab, preview: false }
            : tab,
        );
        /*
         * ⚠️ 转正之后必须 notify。
         *
         * 下面的 activateTab 会因为"这个标签已经是激活状态"而**提前返回**
         * （短路是它该有的行为，省掉无意义的重载），于是转正只发生在
         * 数据里 —— 如果不在这里通知，UI 上的斜体就永远不会消失。
         * 实测正是如此：双击后内容没变、标签也没重绘，静得像什么都没发生。
         */
        notify();
      }
      activateTab(path, workspace.id);
      return;
    }

    /*
     * 开新标签之前，先把当前标签的缓冲区存回去。
     *
     * 少这一步的后果是：在 A 里改了字没保存 → 点开 B → 再点回 A，
     * A 的修改就没了（编辑器是同一个实例，内容会被 B 顶掉）。
     */
    syncActiveTabBuffer();

    let content: string;
    try {
      content = await workspace.read(path);
    } catch (error) {
      await windowService.showMessage(t('rt.readFailed', { path }), { level: 'error' });
      console.error(error);
      return;
    }

    /*
     * 崩溃恢复：只有草稿**确实比磁盘上的文件新**才用它。
     *
     * `at` 与 `stat.mtime` 都是毫秒（Rust 侧用 `as_millis()`），可直接比。
     *
     * stat 失败时**不恢复**：宁可少救一份草稿，也不能拿一份来历不明的
     * 文本去覆盖磁盘——前者是可恢复的遗憾，后者是数据损坏。
     */
    const draftKey = storageKey(state.activeWorkspaceId, path);
    let draft = await idbGet<DraftRecord>(STORE.drafts, draftKey).catch(() => undefined);
    if (!draft && state.activeWorkspaceId) {
      /*
       * 兼容旧版本：草稿曾经以裸路径为键。升级后第一次崩溃恢复不该失效，
       * 所以读一次旧键并**迁移**到复合键（写新、删旧），之后就只有一份。
       */
      const legacy = await idbGet<DraftRecord>(STORE.drafts, path).catch(() => undefined);
      if (legacy) {
        draft = legacy;
        void idbSet(STORE.drafts, draftKey, legacy)
          .then(() => idbDelete(STORE.drafts, path))
          .catch(() => undefined);
      }
    }
    if (draft && draft.text !== content) {
      const stat = await workspace.stat(path).catch(() => undefined);
      if (stat && draft.at > stat.mtime) {
        const when = new Date(draft.at).toLocaleString();
        content = draft.text;
        /*
         * 措辞按"上次是怎么结束的"分流。
         *
         * 内容该恢复就恢复（它确实是用户的心血），但**不能对正常关闭的
         * 而实际上只是上次关掉时没保存。
         *
         * 带上**这份草稿是什么时候写的**，用户一看就知道它是不是
         * 自己想要的那一份；再给一个「丢弃」的出口 ——
         * 此前这份内容只能靠"保存"来覆盖，而用户恰恰不想要它。
         */
        /*
         * 状态栏黄点绑定**恢复的这份文件**（`recoveredPath`），不是全局布尔：
         * 只在"当前激活的文件就是恢复来源"时亮，打开别的文件自然不亮，
         * 切回来仍亮（内容仍未保存），保存成功后清掉。
         */
        state.recoveredPath = path;
        state.recoveredWorkspaceId = state.activeWorkspaceId;
        notify();
        void windowService.showMessage(
          lastExitWasClean
            ? t('rt.recoveredEdit', { when })
            : t('rt.restoredCrash', { when }),
          {
            level: 'warning',
            actions: [
              {
                label: t('rt.discardDisk'),
                run: () => {
                  void (async () => {
                    /*
                     * ⚠️ 提示条会一直留在界面上，而用户完全可能已经打开了
                     * 另一个文件。此时直接 `replaceDocument` 会把 A 的磁盘
                     * 内容写进 B 的编辑区 —— 用户看着是 B，保存一次就把
                     * B 的内容换成了 A 的（实测报障，且不可撤销）。
                     *
                     * 先切回那个文件：用户的意图明确指向 A，动作就该作用
                     * 在 A 上，而不是"屏幕上正在显示的那个"。
                     */
                    if (state.activePath !== path) {
                      await openFile(path);
                    }

                    /*
                     * 丢弃 = 回到磁盘内容 + 删掉草稿。
                     *
                     * 必须把 `loadingDocument` 打开 —— 否则这次"换回磁盘
                     * 版本"会被当作用户编辑，又写出一份一模一样的草稿，
                     * 下次打开继续提示（死循环）。
                     */
                    const workspaceNow = state.workspace;
                    if (!workspaceNow) return;
                    try {
                      const diskText = await workspaceNow.read(path);
                      loadingDocument = true;
                      try {
                        editor.replaceDocument(diskText);
                      } finally {
                        loadingDocument = false;
                      }
                      persistDraft.cancel();
                      await idbDelete(
                        STORE.drafts,
                        storageKey(state.activeWorkspaceId, path),
                      ).catch(() => undefined);
                      state.dirty = false;
                      notify();
                      await windowService.showMessage(t('rt.useDisk'), { level: 'info' });
                    } catch (error: unknown) {
                      console.error(error);
                      void windowService.showMessage(t('rt.readDiskFailed'), { level: 'error' });
                    }
                  })();
                },
              },
            ],
          },
        );
      }
    }

    /*
     * 真实文件要打开了：先把启动时那个没动过的空白 Untitled 收掉，
     * 否则每次启动后点开一个文件都会多出一张空标签。
     */
    dropPristineStartupUntitled();

    /*
     * 顺序很关键：**先把 activePath 指到新文件，再换文档**。
     *
     * `replaceDocument` 会触发 `onDocChange`（现在被 `loadingDocument`
     * 挡住了，但顺序仍是唯一正确的写法）：反过来的话，草稿会挂在旧路径下，
     * 下次打开那个文件就拿新内容覆盖它。
     */
    state.activePath = path;
    editor.setActiveFile(path, guessLanguage(path));
    loadingDocument = true;
    try {
      editor.replaceDocument(content);
    } finally {
      loadingDocument = false;
    }
    state.dirty = false;

    /*
     * 落标签。
     *
     * 预览标签的规则是"**至多一个**，且新的顶掉旧的"——
     * 这正是"在文件树里连着点几个文件看看"时想要的行为：
     * 标签栏不会越点越长，只有最后看的那个留在那儿。
     *
     * 固定标签一律追加，因为它代表用户的明确选择，不能悄悄顶掉别人。
     */
    const language = guessLanguage(path);
    const tab: EditorTab = {
      workspaceId: state.activeWorkspaceId,
      path,
      language,
      preview,
      text: content,
      dirty: false,
    };
    if (preview) {
      /* 预览标签的"顶掉"只发生在同一个工作区内 —— 别的项目不该被顶。 */
      const previewIndex = state.tabs.findIndex(
        (item) => item.preview && item.workspaceId === state.activeWorkspaceId,
      );
      state.tabs =
        previewIndex >= 0
          ? state.tabs.map((item, index) => (index === previewIndex ? tab : item))
          : [...state.tabs, tab];
    } else {
      state.tabs = [...state.tabs, tab];
    }

    notify();
  }

  /**
   * 把编辑器里的当前内容存回它所属的标签。
   *
   * 只在切换 / 关闭标签时调用，而不是每次敲键都同步 ——
   * 后者会让每次输入都复制一遍整篇文本，长文档下这是白白的开销。
   * 切换点是唯一的"内容会离开编辑器"的时刻，守住它就够了。
   */
  function syncActiveTabBuffer(): void {
    if (!state.activePath) return;
    const text = editor.getText();
    const dirty = state.dirty;
    state.tabs = state.tabs.map((tab) => (isActiveTab(tab) ? { ...tab, text, dirty } : tab));
  }

  /**
   * 激活标签。
   *
   * **从标签的缓冲区取内容，不重新读盘** —— 重读会把未保存的修改冲掉，
   * 也会让"切回来"这个动作凭空多一次磁盘 IO。
   */
  /**
   * 激活一个标签。
   *
   * `workspaceId` **必填**：多工作区下同一个相对路径可能出现在两个项目里，
   * 只给 path 会激活错的那个；而"单独打开的文件"归属是 `null` ——
   * 省略参数时按当前工作区去找，必然落空（`×` 关不掉、标签不高亮都是
   * 这个漏传引起的）。改成必填后由编译器盯着。
   */
  function activateTab(path: string, workspaceId: string | null): void {
    const tab = findTab(path, workspaceId);
    if (!tab || isActiveTab(tab)) return;

    syncActiveTabBuffer();
    /*
     * 激活别的项目里的标签 = 切换激活工作区。
     * 文件树、保存路由、插件看到的 `context.workspace` 都跟着它走 ——
     * 少了这一步，点 A 项目的标签、保存却写进 B 项目。
     */
    if (tab.workspaceId && tab.workspaceId !== state.activeWorkspaceId) {
      setActiveWorkspace(tab.workspaceId);
      emitWorkspaceChange();
    }
    state.activePath = path;
    editor.setActiveFile(path, tab.language);
    loadingDocument = true;
    try {
      editor.replaceDocument(tab.text);
    } finally {
      loadingDocument = false;
    }
    state.dirty = tab.dirty;
    notify();
  }

  /**
   * 切换激活工作区。
   *
   * 编辑器要跟着换：目标工作区里有标签就打开它最近的那个，没有就清空 ——
   * 停在另一个项目的文档上而文件树已经换根，是最容易误保存的状态。
   */
  function activateWorkspace(workspaceId: string): void {
    if (workspaceId === state.activeWorkspaceId) return;
    const target = state.workspaces.find((item) => item.id === workspaceId);
    if (!target) return;

    syncActiveTabBuffer();
    setActiveWorkspace(workspaceId);
    resetAssetCache();

    const tab = state.tabs.find((item) => item.workspaceId === workspaceId) ?? null;
    state.activePath = null;
    persistWorkspaceRoots();

    if (tab) {
      /*
       * activateTab 内部只在"标签所属工作区 ≠ 激活工作区"时才派发事件，
       * 而这里已经切完了 —— 所以文件树的刷新要自己发一次。
       */
      activateTab(tab.path, tab.workspaceId);
      emitWorkspaceChange();
      return;
    }

    loadingDocument = true;
    try {
      editor.setActiveFile(null, null);
      editor.replaceDocument('');
    } finally {
      loadingDocument = false;
    }
    state.dirty = false;
    emitWorkspaceChange();
    notify();
  }

  /**
   * 关闭标签。
   *
   * 关掉当前标签时必须**挑一个邻居激活**，不能让编辑器停在"无文档但
   * 标签栏还有别的标签"的状态 —— 那种状态下用户点任何东西都像没反应。
   * 挑邻居而不是跳到第一个：靠得近的通常就是他接下来想看的那个。
   */
  async function closeTab(path: string, workspaceId: string | null): Promise<void> {
    timeline('close', String(path ?? ''));
    /*
     * 先把激活标签的缓冲区（文本 + dirty）写回 tab —— tab.dirty 平时
     * 不会随编辑实时更新（那会打坏崩溃恢复链路，实测过），只在切走/
     * 关闭前同步一次。不调这一步，"关闭非激活但改过的标签"检测不到脏，
     * 会静默丢内容（闸门用例实测暴露）。
     */
    syncActiveTabBuffer();
    /* 同名文件可能同时开在两个工作区里 —— 只按 path 找会关错那个。 */
    let index = state.tabs.findIndex(
      (item) => item.path === path && item.workspaceId === workspaceId,
    );
    if (index < 0) {
      /*
       * 运行期兜底：路径在标签里**唯一**时还是关掉它。
       *
       * `workspaceId` 现在是必填参数，编译期不会再漏传；这条只处理
       * "传进来的归属与标签实际归属对不上"（标签在别处被重建过之类）。
       * 有同名文件开在两个项目里时不猜 —— 猜错会关掉用户的另一个文档。
       */
      const matches = state.tabs
        .map((item, at) => ({ item, at }))
        .filter((entry) => entry.item.path === path);
      if (matches.length !== 1) return;
      index = matches[0]!.at;
    }

    /*
     * 未保存确认：标签带脏标记时先问，防误关丢改动。
     * showMessage 的返回值是被点击 action 的 label；undefined = 用户
     * 直接关掉提示 = 取消。
     */
    const closing = state.tabs[index];
    if (closing.dirty) {
      const name = path.startsWith('__untitled__') ? t('rt.untitledDoc') : (path.split(/[\\/]/).pop() ?? path);
      const actions = [
        {
          label: t('rt.closeWithoutSave'),
          run: () => {
            /* 直接关；未命名文档的草稿已自动保存，不会真丢 */
          },
        },
      ];
      /* 走 `isActiveTab`：它已经为外部文件（`workspaceId === null`）开了例外 */
      const isCurrent = isActiveTab(closing);
      if (isCurrent && !path.startsWith('__untitled__')) {
        actions.push({ label: t('rt.saveAndClose'), run: () => {} });
      }
      const choice = await windowService.showMessage(t('rt.unsavedChanges', { name }), {
        level: 'warning',
        actions,
      });
      if (choice === undefined) return;
      if (choice === t('rt.saveAndClose')) await saveActiveFile();
    }

    /*
     * 是否关的是**当前激活**的标签 —— 必须走 `isActiveTab`。
     *
     * 自己写 `activePath === path && activeWorkspaceId === workspaceId`
     * 会漏掉外部文件：它的 `workspaceId` 是 `null`，而 `activeWorkspaceId`
     * 仍指向某个项目（文件树要显示它），严格比较永远为假。
     */
    const closingActive = isActiveTab(closing);
    // 关掉当前标签之前先把它缓冲区的修改存回来 ——
    // 虽然它马上要走了，但用户在它里面的修改不该凭空消失
    // （万一他反悔，草稿与缓冲区仍然是可用的证据）。
    if (closingActive) syncActiveTabBuffer();

    const next = state.tabs.filter(
      (item) => !(item.path === path && item.workspaceId === workspaceId),
    );
    state.tabs = next;
    if (path === startupUntitledPath) startupUntitledPath = null;

    if (!closingActive) {
      notify();
      return;
    }

    const neighbour = next[index] ?? next[index - 1] ?? null;
    if (!neighbour) {
      /*
       * 一个标签都不剩。此时编辑器留一份空白未命名文档，
       * 而不是把最后的内容也清掉 —— 那会让"关标签"看起来像"删了东西"。
       */
      state.activePath = null;
      loadingDocument = true;
      try {
        editor.replaceDocument('');
      } finally {
        loadingDocument = false;
      }
      state.dirty = false;
      notify();
      return;
    }

    /*
     * 先把 activePath 清掉，再交给 activateTab。
     *
     * activateTab 开头有"路径相同就直接返回"的短路 —— 而此刻
     * activePath 还指着刚被关掉的那个路径，不清的话它会认为
     * "已经在这个标签上了"，于是什么都不做，编辑器停在已关闭文档的内容上。
     */
    state.activePath = null;
    activateTab(neighbour.path, neighbour.workspaceId);
  }

  /** 下一个可用的未命名标签路径：`__untitled__-N` 递增，避免与已有标签撞键。 */
  function nextUntitledPath(): string {
    let maxN = 0;
    for (const item of state.tabs) {
      const match = /^__untitled__-(\d+)$/.exec(item.path);
      if (match) maxN = Math.max(maxN, Number(match[1]));
    }
    return `__untitled__-${maxN + 1}`;
  }

  /**
   * 新建未命名标签（Tab 栏的「+」按钮 / 启动默认 / 崩溃恢复）。
   *
   * **每次点击都开一个新的** —— 与浏览器 / VSCode 一致：连开三个草稿
   * 是真实诉求（"这段先放一边，开个新的记另一件事"），把第二次点击
   *
   * 路径用 `__untitled__-N` 递增序号（tabs 按 path 索引，重复会互相顶替）；
   * 显示名在 TabBar 里特判（Untitled.md / Untitled 2.md / …）。
   */
  function createUntitledTab(initialText = ''): void {
    timeline('new-tab', '');
    syncActiveTabBuffer();
    /* 只要又建了新标签，启动那张"可回收的空白页"就不再特指某个路径。 */
    startupUntitledPath = null;
    const path = nextUntitledPath();
    const tab: EditorTab = {
      /* 未命名文档不属于任何工作区：它没有磁盘身份，也不该被算进某个项目。 */
      workspaceId: null,
      path,
      language: 'markdown',
      preview: false,
      text: initialText,
      dirty: initialText.length > 0,
    };
    state.tabs = [...state.tabs, tab];
    state.activePath = path;
    editor.setActiveFile(path, 'markdown');
    loadingDocument = true;
    try {
      editor.replaceDocument(initialText);
    } finally {
      loadingDocument = false;
    }
    state.dirty = initialText.length > 0;
    notify();
    editor.focus();
  }

  /**
   * 把崩溃前未命名文档的草稿还原进标签。
   *
   * 启动时已经有一个空白 Untitled 标签的话直接填进去，避免多出一张
   * 一模一样的空标签；否则新建一个带着草稿内容的未命名标签。
   */
  function restoreUntitledDraft(text: string): void {
    const pristine =
      startupUntitledPath && state.tabs.length === 1
        ? findTab(startupUntitledPath, null)
        : undefined;
    if (pristine && pristine.text === '' && !pristine.dirty) {
      syncActiveTabBuffer();
      state.tabs = state.tabs.map((tab) =>
        tab === pristine ? { ...tab, text, dirty: true } : tab,
      );
      state.activePath = pristine.path;
      editor.setActiveFile(pristine.path, 'markdown');
      loadingDocument = true;
      try {
        editor.replaceDocument(text);
      } finally {
        loadingDocument = false;
      }
      state.dirty = true;
      notify();
      editor.focus();
      return;
    }
    createUntitledTab(text);
  }

  /**
   * 真实文件打开时，收掉启动时自动建的那个"还没动过"的空白 Untitled 标签。
   *
   * 用户敲过字或切换/编辑过（`dirty` / 文本非空）就绝不能收 —— 那会丢内容。
   */
  function dropPristineStartupUntitled(): void {
    if (!startupUntitledPath) return;
    const path = startupUntitledPath;
    const only = state.tabs.length === 1 ? state.tabs[0] : null;
    if (
      !only ||
      only.path !== path ||
      only.workspaceId !== null ||
      only.text !== '' ||
      only.dirty ||
      state.dirty ||
      editor.getText() !== ''
    ) {
      return;
    }
    state.tabs = [];
    if (state.activePath === path) state.activePath = null;
    startupUntitledPath = null;
  }

  /** 被用户手动禁用的插件 id 集合（localStorage 持久化）。 */
  /** 插件禁用集合的真源是配置（settings.jsonc 的 plugins.disabled）。 */
  function loadDisabledPlugins(): string[] {
    return currentSettings.plugins.disabled;
  }

  function saveDisabledPlugins(ids: string[]): void {
    updateSettings({ plugins: { disabled: ids } });
  }

  function setPluginEnabled(pluginId: string, enabled: boolean): void {
    const current = new Set(loadDisabledPlugins());
    if (enabled) {
      current.delete(pluginId);
      saveDisabledPlugins([...current]);
      void windowService.showMessage(
        t('rt.pluginEnabled', { id: pluginId }),
        { level: 'info' },
      );
      return;
    }
    current.add(pluginId);
    saveDisabledPlugins([...current]);
    // 立即生效：撤销该插件的命令/视图，并把状态标成 disabled
    host.disable(pluginId, '用户手动禁用');
    void windowService.showMessage(t('rt.pluginDisabled', { id: pluginId }), { level: 'info' });
  }

  /*
   * ── 外部插件（用户导入）────────────────────────────────────
   *
   * 存储：IndexedDB 的 kv store，单键 `aropyt.externalPlugins` 存数组
   *（插件数量很少，没必要单开一个 object store 与版本升级）。
   * 执行：Blob URL 动态 import —— 插件代码在渲染进程里以完整权限运行，
   * 与 VS Code 插件同级别信任模型（不是沙箱）。CSP 已放开 `blob:`。
   */
  /*
 * 外部插件存储键（模块作用域）。
 *
 * **必须放在模块作用域**，不能是 `createRuntime` 函数体内的 `const`：
 * 启动 IIFE 在函数同步体早期就被调用，而 `const` 初始化在函数体后段，
 * 闭包一访问就是 TDZ ReferenceError；再叠加启动早期 `showMessage` 不可用，
 * 错误彻底隐身。
 */
const EXTERNAL_PLUGINS_KEY = 'aropyt.externalPlugins';

interface StoredExternalPlugin {
    manifest: PluginManifest;
    code: string;
  }

  async function readExternalPlugins(): Promise<StoredExternalPlugin[]> {
    try {
      return (await idbGet<StoredExternalPlugin[]>(STORE.kv, EXTERNAL_PLUGINS_KEY)) ?? [];
    } catch (error) {
      /* 读不到要能看见 —— `catch(() => undefined)` 会把错误静默变成"没有插件" */
      console.error('[plugins] 读取外部插件存储失败', error);
      return [];
    }
  }

  async function loadExternalPlugins(): Promise<void> {
    const rows = await readExternalPlugins();
    const externals: LoadablePlugin[] = [];

    for (const row of rows) {
      try {
        const url = URL.createObjectURL(new Blob([row.code], { type: 'text/javascript' }));
        try {
          const mod = (await import(/* @vite-ignore */ url)) as {
            activate?: (context: unknown) => void | Promise<void>;
            deactivate?: () => void | Promise<void>;
          };
          if (typeof mod.activate !== 'function') continue;
          /*
           * ⚠️ 必须是**平铺字段**（manifest / activate / deactivate）——
           * `LoadablePlugin` 就是这么定义的。嵌套成
           * `{ manifest, module: { activate } }` 会让 `host.load()` 读到
           * `undefined`，走"假激活"分支：面板显示已启用，但一条命令都没注册。
           */
          externals.push({
            manifest: row.manifest,
            activate: mod.activate as never,
            deactivate: mod.deactivate,
          });
        } finally {
          URL.revokeObjectURL(url);
        }
      } catch (error) {
        /*
         * 单个外部插件加载失败只影响它自己 —— 但**不能跳过记录**：
         * 用户需要在插件面板里看到"这个插件坏了"以及原因，
         * 否则只能靠猜。
         */
        console.error('[plugins] 外部插件加载失败', row.manifest?.id, error);
      }
    }

    if (externals.length > 0) {
      /*
       * ⚠️ 必须与内置插件**合并后一次性 load**。
       *
       * `host.load()` 每次都会 `#rebuildContributions(accepted)`，用传入的
       * 这组插件**重建**整个贡献集 —— 分开 load 时，最后一个外部插件的贡献
       * 会把内置插件（explorer / outline / file / formatting）全部覆盖掉：
       * 工具栏清空、侧栏打不开、文件操作只剩保存，且重启必复发。
       */
      host.load([...(options.plugins ?? builtinPlugins), ...externals]);

      /*
       * 应用用户的禁用名单（settings.jsonc 的 `plugins.disabled`）。
       *
       * 必须在 load 之后、activateFor 之前主动 disable 那些插件 ——
       * 只写配置不读，面板点"禁用"、重启后照样启用。
       */
      const disabledIds = new Set(currentSettings.plugins.disabled);
      for (const plugin of externals) {
        if (disabledIds.has(plugin.manifest.id)) {
          host.disable(plugin.manifest.id, '已在插件面板中禁用');
        }
      }
    }
  }


/**
 * 校验插件清单的贡献声明（导入前）。
 *
 * 只做结构检查 —— 不执行插件代码、不 import 模块。目的是把"注定会让
 * 宿主启动失败"的清单挡在存储之外：结构合法之后，即使插件的
 * activate 抛错，也只会影响它自己（plugin-host 已逐插件隔离）。
 */
function validateContributions(manifest: PluginManifest): void {
  const contributes = manifest.contributes as Record<string, unknown> | undefined;
  if (contributes === undefined) return;
  if (contributes === null || typeof contributes !== 'object') {
    throw new Error('manifest.contributes 必须是对象');
  }

  /*
   * 结构分两类，别混（第一版把它们全当数组，导致正规插件被拒）：
   *   数组：commands / keybindings / views
   *   对象：menus（值必须是数组）/ configuration（值必须是对象）
   */
  for (const key of ['commands', 'keybindings', 'views']) {
    const value = contributes[key];
    if (value !== undefined && !Array.isArray(value)) {
      throw new Error(`contributes.${key} 必须是数组`);
    }
  }

  const menus = contributes.menus as Record<string, unknown> | undefined;
  if (menus !== undefined) {
    if (menus === null || typeof menus !== 'object' || Array.isArray(menus)) {
      throw new Error('contributes.menus 必须是对象（键是菜单位置，值是数组）');
    }
    for (const [location, items] of Object.entries(menus)) {
      if (!Array.isArray(items)) {
        throw new Error(`contributes.menus.${location} 必须是数组`);
      }
    }
  }

  const configuration = contributes.configuration as
    | { properties?: Record<string, unknown> }
    | undefined;
  if (configuration !== undefined) {
    if (
      configuration === null ||
      typeof configuration !== 'object' ||
      Array.isArray(configuration)
    ) {
      throw new Error('contributes.configuration 必须是对象');
    }
    /*
     * 必须是 `{ properties: { ... } }` —— 扁平写法会在注册时
     * Object.entries(undefined) 抛 "Cannot convert undefined or null
     * to object"，把整个插件的贡献声明打掉（实测）。
     */
    const properties = configuration.properties;
    if (properties === null || typeof properties !== 'object' || Array.isArray(properties)) {
      throw new Error('contributes.configuration 需要一个 properties 对象');
    }
  }

  for (const command of (contributes.commands as unknown[] | undefined) ?? []) {
    const item = command as { id?: unknown; title?: unknown };
    if (typeof item?.id !== 'string' || typeof item?.title !== 'string') {
      throw new Error('commands 每一项都需要 id 与 title（字符串）');
    }
  }

  const VIEW_LOCATIONS = ['sidebar', 'main', 'right'];
  for (const view of (contributes.views as unknown[] | undefined) ?? []) {
    const item = view as { id?: unknown; title?: unknown; location?: unknown };
    if (typeof item?.id !== 'string' || typeof item?.title !== 'string') {
      throw new Error('views 每一项都需要 id 与 title（字符串）');
    }
    if (typeof item?.location !== 'string' || !VIEW_LOCATIONS.includes(item.location)) {
      throw new Error(`views 的 location 必须是 ${VIEW_LOCATIONS.join(' / ')} 之一`);
    }
  }
}


  /**
   * 删除外部插件（v0.1.0）。
   *
   * 安全模式存在的意义就是"坏了能自救" —— 所以删除必须能从 UI 完成，
   * 不能依赖改文件或重装。删除后立即记入禁用名单（本次运行不再激活），
   * 重启时它已不在存储里，贡献彻底消失。
   */
  async function deleteExternalPlugin(pluginId: string): Promise<void> {
    const rows = await readExternalPlugins();
    const next = rows.filter((row) => row.manifest?.id !== pluginId);
    await idbSet(STORE.kv, EXTERNAL_PLUGINS_KEY, next);

    const disabled = new Set(currentSettings.plugins.disabled);
    disabled.add(pluginId);
    updateSettings({ plugins: { disabled: [...disabled] } });

    void windowService.showMessage(t('rt.pluginDeleted', { id: pluginId }), {
      level: 'info',
    });
  }

  function importExternalPlugin(): void {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.js,.mjs';
    input.onchange = () => {
      void (async () => {
        const file = input.files?.[0];
        if (!file) return;
        const code = await file.text();
        const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
        try {
          const mod = (await import(/* @vite-ignore */ url)) as {
            manifest?: PluginManifest;
            activate?: unknown;
          };
          const manifest = mod.manifest;
          if (!manifest?.id || !manifest?.name) {
            throw new Error('插件缺少 manifest（需要 id 与 name）');
          }
          if (typeof mod.activate !== 'function') {
            throw new Error('插件缺少 activate 导出');
          }
          /*
           * 贡献声明预校验（v0.1.0）。
           *
           * 坏插件在入库前就要拦住 —— 写进存储后再崩，用户只能清数据
           * （这是 v0.0.9 那个"导入插件后工具栏全空"事故的教训）。
           * 这里只校验结构，不执行任何插件代码。
           */
          validateContributions(manifest);
          const rows = await readExternalPlugins();
          const next = [
            ...rows.filter((row) => row.manifest.id !== manifest.id),
            { manifest, code },
          ];
          await idbSet(STORE.kv, EXTERNAL_PLUGINS_KEY, next);
          void windowService.showMessage(
            t('rt.pluginImported', { name: manifest.name }),
            { level: 'info' },
          );
        } catch (error) {
          void windowService.showMessage(
            `导入失败：${error instanceof Error ? error.message : '未知错误'}`,
            { level: 'error' },
          );
        } finally {
          URL.revokeObjectURL(url);
        }
      })();
    };
    input.click();
  }

  /**
   * vim 模式开关。开关状态落 localStorage（同步，下一帧就生效，
   * 也在下次启动时先于编辑器创建被读到）。
   */
  /** vim 子模式：从编辑器读，轮询比较（库没有模式变更回调可用）。 */
  function readVimSubMode(): string | null {
    return editor.getVimSubMode();
  }

  let lastVimSubMode: string | null = null;
  setInterval(() => {
    const next = readVimSubMode();
    if (next !== lastVimSubMode) {
      lastVimSubMode = next;
      notify();
    }
  }, 250);

  /*
   * ── 用户配置（settings.jsonc）────────────────────────────
   * 桌面壳读写 appConfigDir/settings.jsonc；浏览器开发模式回落 IndexedDB。
   * 第一版只在启动时读取/生成，UI 里的修改下一轮接入。
   */
  let settingsIo: SettingsIo = browserSettingsIo;
  let settingsPathValue: string | null = null;
  /** 配置的真相：运行时状态由它派生（theme / vim / sidebar）。 */
  let currentSettings: AppSettings = structuredClone(DEFAULT_SETTINGS);

  /**
   * pandoc 探测结果。放在这里（而不是靠近 `exportDocument`）是因为
   * `getState()` 在初始化阶段就会被调用，晚声明会命中 TDZ。
   */
  let pandocState: { available: boolean; version: string | null } = {
    available: false,
    version: null,
  };
  /** PDF 排版引擎。与 pandoc 独立探测，缺它只影响 PDF 一个格式。 */
  let typstState: { available: boolean; version: string | null } = {
    available: false,
    version: null,
  };

  /**
   * 同步状态。状态栏的三态图标直接读它。
   *
   * `running` 与 `error` 不是"方向"，而是过程状态 —— 混进 `SyncSummary`
   * 会让"点一下重试"的语义变得含糊（失败到底是没同步，还是同步了一半）。
   */
  let syncState: {
    /**
     * 只有四种：
     *  · `idle`     已配置、还没跑过
     *  · `running`  正在跑（状态点变蓝）
     *  · `clean`    上一轮结束且没有需要留意的事
     *  · `conflict` / `error`
     *
     * 也**没有方向**：这一轮在拉还是在推，自动同步的语境下用户既看不到
     * 也用不上 —— 同步常常几十毫秒就结束，而一个带箭头的云更容易被读成
     * "点它上传/下载"。
     */
    status: 'idle' | 'running' | 'clean' | 'conflict' | 'error';
    /**
     * 这一轮是往上还是往下。只在 `running` 时有意义 —— 决策做完才知道，

     */

    message: string | null;
    /** 上一次跑完的时间戳；从未跑过为 `null`。 */
    lastAt: number | null;
  } = { status: 'idle', message: null, lastAt: null };

  /** 把配置应用到运行时（启动与每次修改都走这里，保证单一入口）。 */
  function applySettings(next: AppSettings): void {
    currentSettings = next;
    theme.set(next.theme);
    if (state.vimMode !== next.vim.enabled) {
      state.vimMode = next.vim.enabled;
      editor.setVimMode(next.vim.enabled);
    }
    restartHistoryTimer();
  }

  /*
   * 编辑历史的**自动保存**：每 interval 秒把当前内容记一个版本。
   * 内容没变不会产生新版本（recordVersion 有哈希去重），成本几乎为零。
   * interval 改变（配置更新）时要重启定时器 —— 统一走
   * applySettings → restartHistoryTimer，保证单一入口。
   */
  let historyTimer: ReturnType<typeof setInterval> | null = null;

  function restartHistoryTimer(): void {
    if (historyTimer) {
      clearInterval(historyTimer);
      historyTimer = null;
    }
    if (!currentSettings.history.autoSave) return;
    const ms = Math.max(10, currentSettings.history.autoSaveInterval) * 1000;
    historyTimer = setInterval(() => void recordCurrentVersion(), ms);
  }

  function mergeSettings(patch: DeepPartial<AppSettings>): AppSettings {
    return {
      ...currentSettings,
      ...patch,
      editor: { ...currentSettings.editor, ...(patch.editor ?? {}) },
      vim: { ...currentSettings.vim, ...(patch.vim ?? {}) },
      sidebar: { ...currentSettings.sidebar, ...(patch.sidebar ?? {}) },
      toolbar: { ...currentSettings.toolbar, ...(patch.toolbar ?? {}) },
      export: { ...currentSettings.export, ...(patch.export ?? {}) },
      sync: { ...currentSettings.sync, ...(patch.sync ?? {}) },
      plugins: { ...currentSettings.plugins, ...(patch.plugins ?? {}) },
      history: { ...currentSettings.history, ...(patch.history ?? {}) },
    };
  }

  function updateSettings(patch: DeepPartial<AppSettings>): void {
    const next = mergeSettings(patch);
    applySettings(next);
    notify();
    /*
     * 导出工具路径变了就重探 —— 用户改路径的动机就是"我装在这儿，你去看看"，
     * 让他还要重启一次才生效是没道理的。
     */
    if (patch.export) void probeTools();
    // 落盘失败必须可见：这是"界面改了但下次启动又回去了"的唯一原因
    void saveSettings(settingsIo, next).catch((error: unknown) => {
      const detail =
        error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
      void windowService.showMessage(t('rt.configSaveFailed', { detail }), { level: 'error' });
    });
  }
  /** 配置文件初始化失败的原因（桌面壳下失败必须如实报出来，不能伪装成"浏览器模式"）。 */
  let settingsInitError: string | null = null;

  function openSettingsFile(): void {
    if (!settingsPathValue) {
      void windowService.showMessage(
        hasTauri()
          ? `配置文件不可用：${settingsInitError ?? '未知原因'}`
          : t('rt.configBrowserNoFile'),
        { level: hasTauri() ? 'error' : 'info' },
      );
      return;
    }
    void settingsIo.openExternal().catch((error: unknown) => {
      /*
       * Tauri 的 IPC 错误经常是**字符串**而不是 Error（权限拒绝就是
       * 于是全都显示成"未知错误"，把排查引向错误方向。
       */
      const detail =
        error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
      void windowService.showMessage(t('rt.configOpenFailed', { detail, path: settingsPathValue ?? '' }), {
        level: 'error',
      });
    });
  }

  /*
   * ── 编辑历史（v0.0.7）────────────────────────────────────
   * 保存即版本；恢复前先把当前内容存成新版本，所以任何操作都不丢内容。
   * 未命名文档没有稳定标识，不记录历史（__untitled__ 每次序号都不同）。
   */
  /**
   * 编辑历史的键。
   *
   * 工作区文件用复合键；外部文件（绝对路径）不属于任何工作区，保持原键。
   * 不隔离的后果：两个项目里都叫 notes.md 的文件会看到对方的历史版本，
   * 而"恢复"按钮会把对方的内容写进当前文件。
   */
  function historyStorageKey(path: string): string {
    if (/^[a-zA-Z]:[\\/]|^\//.test(path)) return path;
    return storageKey(state.activeWorkspaceId, path);
  }

  function historyKey(): string | null {
    const path = state.activePath;
    if (!path || path.startsWith('__untitled__')) return null;
    return historyStorageKey(path);
  }

  async function recordCurrentVersion(label?: string): Promise<void> {
    const key = historyKey();
    if (!key) return;
    // 外部文件用绝对路径作为键（与工作区相对路径天然区分）
    await recordVersion(key, editor.getText(), currentSettings.history.limit, label).catch(() => undefined);
  }

  async function listHistory(path: string) {
    return listVersions(historyStorageKey(path)).catch(() => []);
  }

  async function restoreHistory(id: string): Promise<void> {
    const version = await getVersion(id).catch(() => null);
    if (!version) {
      void windowService.showMessage(t('rt.historyGone'), { level: 'warning' });
      return;
    }
    /*
     * 恢复前先给**当前内容**留一个版本 —— 否则"恢复到旧版"这个动作本身
     * 就把最新的编辑抹掉了，这是编辑历史最不可接受的失败方式。
     */
    await recordCurrentVersion(t('rt.snapshotBeforeRestore', { time: new Date().toLocaleTimeString() }));
    loadingDocument = true;
    try {
      editor.replaceDocument(version.text);
    } finally {
      loadingDocument = false;
    }
    state.dirty = true;
    notify();
  }

  async function snapshotHistory(label: string): Promise<void> {
    await recordCurrentVersion(label.trim() || t('rt.manualVersion'));
    notify();
  }

  async function exportBackup(): Promise<void> {
    /*
     * 整个函数包一层统一错误处理：
     * assembleBackup（读 IndexedDB）、对话框、写文件，任何一步抛错
     * 都必须显示出来 —— onClick 那边是 `void` 调用，不接 Promise，
     * 这里不兜住就成了 unhandled rejection，表现是"点了没反应"（实测）。
     */
    try {
      const data = await assembleBackup();
      const date = new Date().toISOString().slice(0, 10);
      const picked = await invokeNative<string | null>('plugin:dialog|save', {
        options: {
          defaultPath: `aropyt-backup-${date}.json`,
          filters: [{ name: 'JSON', extensions: ['json'] }],
        },
      });
      if (!picked) return;
      await invokeNative('backup_write', { path: picked, text: JSON.stringify(data, null, 2) });
      void windowService.showMessage(t('rt.exported', { path: picked }), { level: 'info' });
    } catch (error: unknown) {
      const detail =
        error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
      void windowService.showMessage(t('rt.exportFailed', { detail }), { level: 'error' });
    }
  }

  async function importBackup(): Promise<void> {
    try {
      await importBackupInner();
    } catch (error: unknown) {
      const detail =
        error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
      void windowService.showMessage(t('rt.importFailed', { detail }), { level: 'error' });
    }
  }

  async function importBackupInner(): Promise<void> {
    const picked = await invokeNative<string | null>('plugin:dialog|open', {
      options: { multiple: false, filters: [{ name: 'JSON', extensions: ['json'] }] },
    }).catch((error: unknown) => {
      throw new Error(
        error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error),
      );
    });
    if (!picked) return;
    const text = await invokeNative<string>('backup_read', { path: picked }).catch((error: unknown) => {
      throw new Error(
        error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error),
      );
    });
    let data: import('@aropyt/core').BackupFile;
    try {
      data = JSON.parse(text) as import('@aropyt/core').BackupFile;
    } catch {
      throw new Error(t('rt.badBackup'));
    }
    const counts = t('rt.backupSummary', { drafts: Object.keys(data.drafts ?? {}).length, history: (data.history ?? []).length });
    const ok = await invokeNative<boolean>('plugin:dialog|ask', {
      options: {
        title: t('rt.importTitle'),
        message: t('rt.importConfirm', { counts }),
        kind: 'warning',
        okButtonLabel: t('rt.importAction'),
        cancelButtonLabel: t('rt.cancel'),
      },
    }).catch(() => false);
    if (!ok) return;
    const result = await applyBackup(data);
    void windowService.showMessage(
      t('rt.importDone', { drafts: result.drafts, history: result.history }),
      { level: 'info' },
    );
  }

  /**
   * 打开工作区之外的文件。
   *
   * 文件关联（双击 .md）与命令行传入都走这里：读文件 → 建标签 → 激活。
   * 标签的 path 就是**绝对路径**，与工作区文件的相对路径天然区分开
   * （保存逻辑据此走 write_external_file）。
   */
  async function openExternalPath(path: string): Promise<void> {
    try {
      const text = await invokeNative<string>('read_external_file', { path });
      dropPristineStartupUntitled();
      if (!state.tabs.some((tab) => tab.path === path)) {
        state.tabs.push({
          /* 文件关联打开的文件在工作区之外，不属于任何项目。 */
          workspaceId: null,
          path,
          language: guessLanguage(path),
          preview: false,
          text,
          dirty: false,
        });
      }
      /*
       * 显式传 `null`：这个标签不属于任何工作区。
       * 省略第二个参数会按"当前激活工作区"查找 —— 用户先开了文件夹再打开
       * 单个文件时，就找不到刚加进去的那个标签（它的 workspaceId 是 null）。
       */
      activateTab(path, null);
    } catch (error: unknown) {
      const detail =
        error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
      void windowService.showMessage(t('rt.openFailed', { detail }), { level: 'error' });
    }
  }

  function activateRelativeTab(delta: number): void {
    if (state.tabs.length < 2) return;
    const index = state.tabs.findIndex((tab) => isActiveTab(tab));
    if (index < 0) return;
    const next = state.tabs[(index + delta + state.tabs.length) % state.tabs.length];
    if (next) activateTab(next.path, next.workspaceId);
  }

  function toggleVimMode(): void {
    // 走配置系统：settings.jsonc 才是真源（不再单独写 localStorage）
    updateSettings({ vim: { enabled: !state.vimMode } });
  }

  /**
   * 工具栏显隐。
   *
   * 状态存在配置里而不是组件 state：工具栏本身就承载着"切主题、切源码模式"
   * 这些入口，隐藏后如果只是会话内生效，重启又冒出来会让人以为没记住。
   */
  function toggleToolbar(): void {
    updateSettings({ toolbar: { open: !currentSettings.toolbar.open } });
  }

  /* ── 导出 ─────────────────────────────────────────── */

  /**
   * 探测单个外部工具。
   *
   * 失败只记 `info` 级日志：没装是完全正常的状态（很多人只写 markdown），
   * 启动就把错误刷到控制台会制造噪声。真正需要引导的时机是用户点下导出。
   */
  async function probeOne(
    label: string,
    configured: string,
    command: string,
  ): Promise<{ available: boolean; version: string | null }> {
    try {
      const info = await invokeNative<{ path: string; version: string }>(command, {
        overridePath: configured.trim() || null,
      });
      return { available: true, version: info.version };
    } catch (error) {
      console.info(`[aropyt] ${label} 不可用`, error);
      return { available: false, version: null };
    }
  }

  /**
   * 探测导出用的外部工具。
   *
   * 两个**并行**探：串起来会让启动多等一次子进程（每次几十到几百毫秒）。
   * 启动一次；改过 `export.pandocPath` / `export.typstPath` 后再探一次。
   */
  async function probeTools(): Promise<void> {
    const [pandoc, typst] = await Promise.all([
      probeOne('pandoc', currentSettings.export.pandocPath, 'pandoc_probe'),
      probeOne('typst', currentSettings.export.typstPath, 'typst_probe'),
    ]);
    pandocState = pandoc;
    typstState = typst;
    notify();
  }

  /**
   * 选一个可执行文件并写进配置（设置页的「浏览…」按钮）。
   *
   * 选完立刻重探（`updateSettings` 里触发），用户不需要重启。
   */
  async function pickToolPath(kind: 'pandoc' | 'typst'): Promise<void> {
    const title = kind === 'pandoc' ? '选择 pandoc 可执行文件' : '选择 typst 可执行文件';
    let picked: string | null = null;
    try {
      picked = await invokeNative<string | null>('pick_binary', { title });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      await windowService.showMessage(t('rt.exportFailed', { detail }), { level: 'error' });
      return;
    }
    if (!picked) return; // 用户取消
    updateSettings(
      kind === 'pandoc' ? { export: { pandocPath: picked } } : { export: { typstPath: picked } },
    );
  }

  /**
   * 导出时的**读入**格式（pandoc `--from`）。
   *
   * 必须跟着文档走：`.tex` 用 `markdown` 读入时，pandoc 会把
   * `\documentclass` / `\section` / `\begin{}` 当成普通字符吞掉 ——
   * 实测 `test/basic-test.tex`（66 行）导出成 PDF 只剩一行
   * `% basic-test.tex`。换成 `latex` 读入后正文完整。
   */
  function exportSourceFormat(path: string | null): string {
    const ext = path?.split('.').pop()?.toLowerCase() ?? '';
    return ext === 'tex' || ext === 'latex' || ext === 'ltx' ? 'latex' : 'markdown';
  }

  /* ── 同步 ─────────────────────────────────────────── */

  /**
   * 组装同步目标：配置里的地址与账号 + 钥匙串里的密码。
   *
   * 密码不读 `settings.jsonc`（那是纯文本）。读不到就提示去设置页补，
   * 而不是带着空密码发一次必然 401 的请求。
   */
  /**
   * 某个工作区在远端的根目录。
   *
   * **每个工作区必须有自己的一棵子树。** 所有工作区共用一个远端目录时，
   * A 的文件会出现在 B 的远端列表里，B 同步时把它们下载到本地 —— 两个
   * 同步到了同一个工作区）。
   *
   * 名字取目录 basename + 路径哈希后缀（`notes-a3f9c1`）：
   *  · 只用 basename，两个都叫 `notes` 的项目会撞在一起；
   *  · 只用哈希，网盘里就是一堆看不懂的字母。
   *
   * 哈希的是工作区的**绝对路径**而不是名字 —— 只有路径能唯一确定一个
   * 项目，而名字可以重复。
   */
  function syncRemoteRoot(workspaceId: string): string {
    const base = currentSettings.sync.remotePath.trim();
    const segments = workspaceId.split(/[\\/]/).filter(Boolean);
    const raw = segments[segments.length - 1] ?? 'workspace';
    const name = raw.replace(/[^\w\u4e00-\u9fff.-]+/g, '-').slice(0, 40) || 'workspace';
    /*
     * **只用工区名，不拼哈希。**
     *
     * 绝对路径在两台机器上必然不同，拿它做后缀会把同一个项目分到两个
     * 远端目录——互相看不见，同步永远不可能成功，而且不报错。
     *
     * 撞名的代价是两个同名项目混进同一个远端目录：能看见、能手动分开。
     * 跨机器不一致的代价是同步根本不工作。两害相权取前者。
     */
    return [base, name].filter(Boolean).join('/');
  }

  async function resolveSyncTarget(
    workspaceId: string,
    silent = false,
  ): Promise<DavAuth | null> {
    const config = currentSettings.sync;
    if (!config.url.trim() || !config.username.trim()) {
      if (!silent) {
        await windowService.showMessage(t('rt.syncNotConfigured'), { level: 'warning' });
      }
      return null;
    }

    let password: string | null = null;
    try {
      password = await invokeNative<string | null>('secret_get', { key: 'webdav' });
    } catch (error) {
      /* 钥匙串不可用（Linux 没跑 secret-service）时不能静默失败，否则用户
         只会看到一次没有原因的 401 */
      console.info('[aropyt] 读取同步凭据失败', error);
    }
    if (!password) {
      if (!silent) {
        await windowService.showMessage(t('rt.syncNoPassword'), { level: 'warning' });
      }
      return null;
    }

    return {
      url: joinBaseUrl(config.url, syncRemoteRoot(workspaceId)),
      username: config.username.trim(),
      password,
    };
  }

  /**
   * 保存同步配置。
   *
   * 密码单独走钥匙串，其余进 settings —— 落盘路径不同，所以不放在一次
   * `updateSettings` 里。
   */
  async function saveSyncSettings(patch: {
    enabled?: boolean;
    url?: string;
    username?: string;
    remotePath?: string;
    password?: string;
  }): Promise<void> {
    if (patch.password !== undefined) {
      try {
        await invokeNative('secret_set', { key: 'webdav', value: patch.password });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        await windowService.showMessage(t('rt.syncTestFailed', { detail }), { level: 'error' });
        return;
      }
    }

    /*
     * 只把**有值的**字段交给 updateSettings：展开 `undefined` 会把已有
     * 配置清空（用户在设置页只改密码时，地址和账号会一起消失）。
     */
    const next: {
      enabled?: boolean;
      url?: string;
      username?: string;
      remotePath?: string;
    } = {};
    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    if (patch.url !== undefined) next.url = patch.url;
    if (patch.username !== undefined) next.username = patch.username;
    if (patch.remotePath !== undefined) next.remotePath = patch.remotePath;
    if (Object.keys(next).length > 0) updateSettings({ sync: next });
  }

  /**
   * 测试连接。**不弹 toast** —— 设置页就地显示结果，弹窗会把输入框挡住。
   *
   * 三种失败各自的措辞不同：没配、没密码、服务端拒绝。混成一句"测试失败"
   * 等于把排查的起点又推回给用户。
   */
  async function testSyncTarget(): Promise<{ ok: boolean; detail: string }> {
    const config = currentSettings.sync;
    if (!config.url.trim() || !config.username.trim()) {
      return { ok: false, detail: t('rt.syncNotConfigured') };
    }

    let password: string | null = null;
    try {
      password = await invokeNative<string | null>('secret_get', { key: 'webdav' });
    } catch {
      /* 钥匙串不可用：下面按"没有密码"处理，用户会看到明确的提示 */
    }
    if (!password) {
      return { ok: false, detail: t('rt.syncNoPassword') };
    }

    try {
      /*
       * 测的是用户填的**根**，不是某个工作区的子树（`syncRemoteRoot`）。
       *
       * 子树要到第一次同步时才由 `writeRemote` 的 `ensureDir` 建出来，
       * 配置阶段去 PROPFIND 它必然 404 —— 那会让人以为"地址填错了"，
       * 而实际上只是还没同步过。
       */
      const auth: DavAuth = {
        url: joinBaseUrl(config.url, config.remotePath),
        username: config.username.trim(),
        password,
      };
      const result = await invokeNative<string>('dav_test', { auth });
      return { ok: true, detail: t('rt.syncTestOk', { detail: result }) };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, detail: t('rt.syncTestFailed', { detail }) };
    }
  }

  /**
   * 跑一次同步。
   *
   * 组装顺序有意义：先确认目标（缺配置 / 缺密码就地返回），再建后端。
   * 反过来会先创建一堆闭包，然后才在第一次请求上撞 401。
   */
  /* ── 自动同步的调度状态 ───────────────────────────── */

  /** 已有一轮在跑。同步不能并发：两轮同时写 base 会互相覆盖。 */
  let syncInFlight = false;
  /** 跑的过程中又被触发了 —— 结束后补一轮，否则这次改动要等下次触发。 */
  let syncPending = false;
  let autoSyncTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 排一次"稍后自动同步"。
   *
   * 防抖 3 秒：连按 Ctrl+S 只跑一轮，且给"保存完立刻又要改一处"留出合并
   * 窗口。同步是**静默**的 —— 成功不弹任何提示，"无感"的前提就是不打断；
   * 失败与冲突仍然会提示，那两种状态需要人处理。
   */
  function scheduleAutoSync(delayMs = 3000): void {
    /*
     * **必须显式开启**。手动点云图标不受这条限制 —— 那是用户的明确动作，
     * 而自动同步会在用户还没弄清地址填对没有的时候，就往网盘里写东西。
     * 同步目前是 beta，这道闸门是它默认安全的唯一保证。
     */
    if (!currentSettings.sync.enabled) return;
    /* 没配置就别安排：免得每次保存都去读一次钥匙串、再撞一次空地址 */
    if (!currentSettings.sync.url.trim() || !currentSettings.sync.username.trim()) return;

    /*
     * 只同步**工作区里**的文件。
     *
     * 外部文件（另存为到项目之外、文件关联打开）的 `activePath` 是绝对
     * 路径，它不在 `readLocal` 的遍历范围里 —— 本来就不会被上传。这条
     * 检查是第二道闸：排一轮什么都不做的同步白费一次往返，而"存到桌面
     * 的草稿被传上去"是绝对不能发生的事，宁可在两个地方各拦一次。
     */
    if (state.activePath && isAbsolutePath(state.activePath)) return;
    if (autoSyncTimer) clearTimeout(autoSyncTimer);
    autoSyncTimer = setTimeout(() => {
      autoSyncTimer = null;
      void syncNow({ silent: true });
    }, delayMs);
  }

  async function syncNow(options?: { silent?: boolean }): Promise<void> {
    /*
     * 互斥 + 排队。并发会让两轮各自读写 base 快照，后写的覆盖先写的，
     * 留下一份对不上磁盘的"已同步"记录。
     */
    if (syncInFlight) {
      syncPending = true;
      return;
    }

    const workspace = state.workspace;
    if (!workspace) {
      if (!options?.silent) {
        await windowService.showMessage(t('rt.noWorkspace'), { level: 'warning' });
      }
      return;
    }

    const auth = await resolveSyncTarget(workspace.id, options?.silent === true);
    if (!auth) return;

    syncInFlight = true;
    syncState = { status: 'running', message: null, lastAt: syncState.lastAt };
    notify();

    const detailOf = (error: unknown): string =>
      error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);

    try {
      const backend = createSyncBackend({
        local: {
          list: (dir) => workspace.list(dir),
          /* 一律走字节：图片和文本走同一条链路，避免二进制被 UTF-8 解码损坏 */
          readBytes: (path) => workspace.readBytes(path),
          writeBytes: (path, data) => workspace.writeBytes(path, data),
          delete: (path) => workspace.remove(path),
        },
        remote: createRemoteDav(invokeNative, auth),
        /* 快照按工作区分开：A 的哈希不能拿去判 B */
        rootKey: workspace.id,
      });

      const result = await runSync(backend);
      const failed = result.steps.filter((step) => !step.ok);
      const summary = summarize(result.steps.map((step) => step.action));
      const conflicts = result.steps.filter((step) => step.action.kind === 'conflict');

      timeline(
        'sync',
        `${String(result.steps.length)} 个动作 · ${summary}${failed.length > 0 ? ` · ${String(failed.length)} 失败` : ''}`,
        { failed: failed.length > 0 },
      );

      if (failed.length > 0) {
        syncState = { status: 'error', message: failed[0].error ?? null, lastAt: Date.now() };
        await windowService.showMessage(
          t('rt.syncFailed', { detail: failed[0].error ?? '' }),
          { level: 'error' },
        );
      } else if (conflicts.length > 0) {
        syncState = { status: 'conflict', message: null, lastAt: Date.now() };
        await windowService.showMessage(
          t('rt.syncConflicts', { count: String(conflicts.length) }),
          { level: 'warning' },
        );
      } else {
        /*
         * 跑完一律回到 `clean`（图标 `sync`），**不管这一轮是上传还是
         * 下载**：箭头是"正在进行"的记号，结束后还挂着会让人以为没跑完。
         *
         * 成功**不弹提示**：自动同步每隔一会儿就静默跑一次，每次都跳一个
         * "同步完成"的横幅，正常状态反而成了噪音。反馈交给图标与状态点。
         */
        syncState = { status: 'clean', message: null, lastAt: Date.now() };

        /*
         * 有文件落到或离开本地时，界面必须跟着变两处：
         *
         *  1. **文件树**持有目录快照，不会自己发现新文件 —— 少这一步，
         *     用户看到的是"同步说完成了，但树还是空的"，只能重启。
         *  2. **已打开的标签**：`tab.text` 是内存副本，磁盘被覆盖后它仍是
         *     旧内容，保存一次就把远端更新覆盖回去，比树空白更隐蔽。
         */
        const downloaded = result.steps.filter(
          (step) => step.ok && step.action.kind === 'download',
        );
        const removedLocally = result.steps.some(
          (step) => step.ok && step.action.kind === 'deleteLocal',
        );
        if (downloaded.length > 0 || removedLocally) {
          emitWorkspaceChange();
        }

        for (const step of downloaded) {
          const path = step.action.path;
          const tab = state.tabs.find(
            (item) => item.path === path && item.workspaceId === workspace.id,
          );
          /*
           * 走到这里的标签按定义都没有未保存修改 —— `planSync` 只在
           * "远端变了、本地没变"时发下载动作，本地改过的一律记为冲突、
           * 不会出现在 `downloaded` 里。
           *
           * 这条判断是**防御**：如果将来同步策略变了（比如允许"远端
           * 优先"），它能让用户的编辑不至于被无声覆盖。
           */
          if (!tab || tab.dirty) continue;

          let text: string;
          try {
            text = await workspace.read(path);
          } catch {
            continue;
          }
          if (text === tab.text) continue;

          state.tabs = state.tabs.map((item) =>
            item === tab ? { ...item, text, dirty: false } : item,
          );
          if (isActiveTab(tab)) {
            loadingDocument = true;
            try {
              editor.replaceDocument(text);
            } finally {
              loadingDocument = false;
            }
            state.dirty = false;
          }
        }
      }
    } catch (error) {
      syncState = { status: 'error', message: detailOf(error), lastAt: Date.now() };
      timeline('sync-fail', detailOf(error), { failed: true });
      await windowService.showMessage(t('rt.syncFailed', { detail: detailOf(error) }), {
        level: 'error',
      });
    } finally {
      syncInFlight = false;
      notify();
      /* 跑的过程中又被触发过 —— 补一轮 */
      if (syncPending) {
        syncPending = false;
        void syncNow({ silent: true });
      }
    }
  }

  /** 导出用的默认文件名：当前文档名换扩展名。 */
  function exportFileName(format: string): string {
    const active = state.activePath;
    const name = active ? (active.split(/[\\/]/).pop() ?? 'document') : 'document';
    return `${name.replace(/\.[^.]+$/, '') || 'document'}.${format}`;
  }

  /**
   * 导出当前文档。
   *
   * 流程：探测 → 选目标路径 → 原生侧跑 pandoc（内容走 stdin）。
   * 失败必须把 **pandoc 的原始 stderr** 带出来 —— 那里面才有真正的
   * 原因（缺图、fenced div 未闭合、filter 报错），一句"导出失败"
   * 什么也定位不了。
   */
  /*
   * 导出格式清单。
   *
   * 顺序按"用户有多大可能点它"排：docx / pdf 是绝大多数人的目标，
   * html 是"给同事看个网页"，odt / epub / rtf 是特定工具链的需要。
   *
   * 不含 MediaWiki / reST / OPML：它们是下游系统的交换格式，
   * 不是给人读的文档，而且 wiki 大多直接吃 markdown。
   */
  const EXPORT_CHOICES: readonly { readonly label: string; readonly format: string }[] = [
    { label: 'Word (.docx)', format: 'docx' },
    { label: 'PDF (.pdf)', format: 'pdf' },
    { label: 'HTML (.html)', format: 'html' },
    { label: 'OpenDocument (.odt)', format: 'odt' },
    { label: 'EPUB (.epub)', format: 'epub' },
    { label: 'RTF (.rtf)', format: 'rtf' },
  ];

  /*
   * 导出的**实现**在宿主，命令在宿主注册。
   *
   * `aropyt.file` 插件只负责把这个命令接到工具栏按钮上（同组紧随保存）——
   * 它拿不到 runtime，也就没法直接调原生 pandoc。宿主这里才是唯一
   * 有原生通道的一层。
   */
  commands.register('aropyt.export.run', () => {
    void exportDocument();
  });

  async function exportDocument(format?: string): Promise<void> {
    if (!pandocState.available) {
      await windowService.showMessage(t('rt.pandocMissing'), { level: 'warning' });
      return;
    }

    /*
     * 没指定格式时先问一句。用 showMessage 的选择项而不是新造一个下拉：
     * 导出是低频动作，为一个四级选择引入一套弹层不值当，而且这条路径
     * 在命令面板里也能用（`exportDocument()` 无参即弹选择）。
     */
    let resolved = format;
    if (!resolved) {
      const choice = await windowService.showMessage(t('rt.exportChooseFormat'), {
        level: 'info',
        actions: EXPORT_CHOICES.map((item) => ({ label: item.label, run: () => {} })),
      });
      resolved = EXPORT_CHOICES.find((item) => item.label === choice)?.format;
      if (!resolved) return; // 用户取消
    }
    const formatName = resolved;

    /*
     * PDF 需要 typst。缺它时**在选路径之前**就拦下 —— 否则用户已经
     * 选好保存位置、等了几秒，才被告知"缺引擎"，那个文件还会留在磁盘上。
     */
    if (formatName === 'pdf' && !typstState.available) {
      await windowService.showMessage(t('rt.typstMissing'), { level: 'warning' });
      return;
    }

    const text = editor.getText();
    if (text.trim().length === 0) {
      await windowService.showMessage(t('rt.exportEmpty'), { level: 'warning' });
      return;
    }

    const detailOf = (error: unknown): string =>
      error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);

    let target: string | null = null;
    try {
      target = await invokeNative<string | null>('pick_export_path', {
        suggested: exportFileName(formatName),
        extension: formatName,
      });
    } catch (error) {
      await windowService.showMessage(t('rt.docExportFailed', { detail: detailOf(error) }), {
        level: 'error',
      });
      return;
    }
    if (!target) return; // 用户取消：不是错误，不留痕迹

    try {
      const report = await invokeNative<{ target: string; bytes: number }>('export_document', {
        content: text,
        format: formatName,
        source: exportSourceFormat(state.activePath),
        target,
        /*
         * 工作区 id 就是规范化后的根路径（`set_workspace` 的契约），
         * 外部文件没有工作区 → null，pandoc 就按相对路径原样找图。
         */
        baseDir: state.activeWorkspaceId,
        pandocPath: currentSettings.export.pandocPath.trim() || null,
        typstPath: currentSettings.export.typstPath.trim() || null,
      });
      timeline('export', `${formatName} · ${report.target}`);
      await windowService.showMessage(t('rt.docExported', { path: report.target }), { level: 'info' });
    } catch (error) {
      timeline('export-fail', `${formatName} · ${detailOf(error)}`, { failed: true });
      await windowService.showMessage(t('rt.docExportFailed', { detail: detailOf(error) }), {
        level: 'error',
      });
    }
  }

  /**
   * 给"另存为"对话框猜一个默认文件名。
   *
   * 从文档第一个标题取名字比一律叫"Untitled.md"友好得多 ——
   * 用户通常就是照着标题命名的，改两个字比从空白框开始想快。
   *
   * 必须把 Windows 文件名里非法的字符剔除（`\ / : * ? " < > |`），
   * 否则标题里带个问号就会让保存对话框弹出失败。
   */
  function suggestedFileName(): string {
    const firstLine = (editor.getText().split('\n')[0] ?? '').trim();
    const heading = /^#{1,6}\s+(.+)$/.exec(firstLine)?.[1];
    const base = (heading ?? '')
      .replace(/[\\/:*?"<>|]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40);
    return base ? `${base}.md` : 'Untitled.md';
  }

  async function saveActiveFile(): Promise<void> {
    /*
     * 保存即版本：把**当前内容**记一条历史（去重逻辑在 recordVersion 里，
     * 内容没变不会产生新版本）。放在最前面是因为"要保存的内容"就是
     * 此刻编辑器里的文本 —— 与后续走哪条分支（工作区/外部/另存为）无关。
     */
    void recordCurrentVersion();
    timeline('save', String(state.activePath ?? '(untitled)'));
    let workspace = state.workspace;
    let path = state.activePath;

    /*
     * 外部文件（文件关联打开的）走独立通道：
     * 它的 path 是**绝对路径**，而工作区 API 只接受相对路径（Rust 侧
     * 拒绝绝对路径是防路径穿越的设计）。直接调 write_external_file
     * 写回原位置 —— 这正是"双击 .md 编辑后 Ctrl+S"该有的行为。
     */
    if (path && /^[a-zA-Z]:[\\/]|^\//.test(path)) {
      const text = editor.getText();
      try {
        await invokeNative('write_external_file', { path, text });
        // EditorTab 是只读结构：替换对象而不是就地改字段
        state.tabs = state.tabs.map((item) =>
          item.path === path ? { ...item, text, dirty: false } : item,
        );
        state.dirty = false;
        /*
         * 外部文件保存同样要有反馈。
         *
         * 这条分支此前只处理失败提示，成功时静默返回 —— 而"打开单个文件"
         * 现在固定走这条路（不再把父目录变成工作区），于是每次 Ctrl+S
         * 都变成"点了没反应"，用户分不清存没存进去。
         */
        await windowService.showMessage(t('rt.saved', { path }), { level: 'info' });
      } catch (error: unknown) {
        const detail =
          error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
        timeline('save-fail', `${path} · ${detail}`, { failed: true });
        await windowService.showMessage(t('rt.saveFailedDetail', { detail }), { level: 'error' });
      }
      notify();
      return;
    }
    /*
     * 未命名标签（`__untitled__-N`）没有磁盘身份，必须强制走"另存为"——
     * 它的 path 非空，不判前缀就会把 `__untitled__-2` 当文件名写进工作区。
     */
    if (path && path.startsWith('__untitled__')) path = null;

    /*
     * 记下"保存前草稿挂在哪个键上"。
     *
     * 未命名文档的草稿键是 `__untitled__`，而另存为之后 `activePath`
     * 变成了新文件名 —— 保存成功时若只删新键的草稿，那份 `__untitled__`
     * 就永远留在库里，下次启动会被当成"上次未保存的内容"再恢复一遍。
     * 落盘之后它的使命就结束了，两个键都得清。
     */
    const draftKeyBeforeSave = draftStorageKey(state.activeWorkspaceId, path);

    /*
     * 没有关联路径 = 未命名文档（刚启动的应用就是这个状态）。
     *
     * 保存它只缺一个"存到哪"，这就是另存为。此前这条分支只弹一句
     * "请先在左侧文件树里点一个 markdown 文件再保存"—— 那等于
     * **把系统的限制说成用户的错**：用户只是想把正在写的东西存下来，
     * 而"存到哪"本来就该由保存这个动作问出来。
     *
     * 拿到路径后要**重建工作区**：工作区 API 的契约是只接受相对根目录的
     * 路径（Rust 侧 `resolve` 直接拒绝绝对路径，那是防路径穿越的设计）。
     * 所以把目标文件所在目录作为新的根、文件名作为相对路径 ——
     * 与"打开文件"走的是同一套做法，行为一致。
     */
    if (!path) {
      const picked = await pickSavePathNative(suggestedFileName());
      if (!picked) {
        // 用户取消：不是一个错误，但要留痕 —— "点了保存没反应"常是这一步
        timeline('save-cancel', '用户在保存对话框取消');
        return;
      }

      /*
       * 直接写那个绝对路径，**不把目标目录变成工作区**。
       *
       * 保存一个新文档不该改变用户的项目列表 —— 她只是想把正在写的东西
       * 存到某个地方。"打开单个文件"也是这个决策，两条路径保持一致。
       *
       * 写完把 `activePath` 设成绝对路径，后续 Ctrl+S 走上面那条
       * `write_external_file` 分支，行为与"文件关联打开"完全一致。
       */
      const text = editor.getText();
      try {
        await invokeNative('write_external_file', { path: picked, text });
      } catch (error: unknown) {
        const detail =
          error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
        timeline('save-fail', `${picked} · ${detail}`, { failed: true });
        await windowService.showMessage(t('rt.saveFailedDetail', { detail }), { level: 'error' });
        return;
      }

      /* 替换旧身份之前先记下来：下面就要改写 activePath 了 */
      const previousPath = state.activePath;

      state.activePath = picked;
      editor.setActiveFile(picked, guessLanguage(picked));
      /*
       * 替换那个未命名标签，而不是追加。
       *
       * 追加会让旧标签留在原地、新的排在后面，用户看到的是"多了一个
       * 空白标签"，而那个空白正是已经失去内容的旧未命名标签。
       *
       * `workspaceId: null` 是关键：这个文件不属于任何工作区，标签栏
       * 靠它区分"项目里的文件"与"单独打开的文件"（后者在关闭与激活
       * 判定上走另一套规则）。
       */
      state.tabs = [
        ...state.tabs.filter((tab) => tab.path !== previousPath),
        {
          workspaceId: null,
          path: picked,
          language: guessLanguage(picked),
          preview: false,
          text,
          dirty: false,
        },
      ];
      state.dirty = false;
      await windowService.showMessage(t('rt.saved', { path: picked }), { level: 'info' });
      notify();
      return;
    }

    if (!workspace) {
      await windowService.showMessage(t('rt.noWorkspace'), { level: 'warning' });
      return;
    }

    try {
      // createWritable 内部是"写临时文件 → close 时提交"，等价于原子替换。
      // 这是 Web 侧唯一能拿到的原子性保证，且是浏览器给的，不是我实现的。
      await workspace.write(path, editor.getText());
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      timeline('save-fail', `${path} · ${detail}`, { failed: true });
      await windowService.showMessage(t('rt.saveFailedPath', { path }), { level: 'error' });
      console.error(error);
      return;
    }

    /*
     * ⚠️ 必须**先取消待执行的草稿写入，再删草稿**。
     *
     * `persistDraft` 是 300ms 防抖的。保存几乎总是紧跟在输入之后，
     * 所以此刻大概率有一个还没触发的写入挂在那里 —— 顺序反过来的话，
     * 它会在这之后把刚删掉的草稿**又写回去**，而且 `at` 是更新后的时刻。
     *
     * 那份草稿的内容与磁盘相同（所以下次打开不会误恢复），但它带着
     * 一个"比文件新"的时间戳；一旦文件之后在别处被改动，
     * 这份草稿就会被判定成"未保存的修改"而覆盖磁盘。
     */
    persistDraft.cancel();
    const savedDraftKey = storageKey(state.activeWorkspaceId, path);
    await idbDelete(STORE.drafts, savedDraftKey).catch(() => undefined);
    if (draftKeyBeforeSave !== savedDraftKey) {
      // 另存为：把"未命名"那个槽也清掉（见上面 draftKeyBeforeSave 的说明）
      await idbDelete(STORE.drafts, draftKeyBeforeSave).catch(() => undefined);
    }
    editor.notifySaved(path);
    state.dirty = false;
    // 缓冲区跟着更新：`dirty` 归零这件事也得落回标签，
    // 否则切走再切回来时它还以为这份是脏的。
    syncActiveTabBuffer();
    notify();
    timeline('saved', path);

    /*
     * 保存成功 → 排一次自动同步。
     *
     * 挂在"保存成功"而不是"内容变化"：打字过程中每一秒都会变，
     * 在那里触发等于持续同步；而保存是用户明确表达的"这一版就这样了"。
     */
    scheduleAutoSync();

    /*
     * 保存成功也必须有反馈。
     *
     * 状态栏那个"脏点"消失太安静了：点击保存后如果什么都不动，
     * 用户无法区分"保存成功"与"保存根本没发生" —— 而这个项目里
     * 后者恰恰是最常见的静默故障。宁可多一条 5 秒自动消失的提示。
     */
    await windowService.showMessage(t('rt.saved', { path }), { level: 'info' });
  }

  /**
   * 关闭工作区。
   *
   * 注意"关闭"只解除绑定：文件、目录、编辑历史、草稿全都留在原处。
   * 唯一需要主动清除的是配置里的 `workspace.lastId` —— 那是"上次用哪个
   * 工作区"的记账，留着就等于下次启动又替用户打开一个他已经关掉的东西。
   *
   * 标签必须一起清空。工作区没了，标签上的相对路径就失去了参照
   * （保存、图片解析、历史全要拼绝对路径），留着它们只会让后续操作
   * 报一串"文件不存在"。
   */
  async function closeWorkspace(workspaceId?: string): Promise<boolean> {
    const workspace = workspaceId
      ? (state.workspaces.find((item) => item.id === workspaceId) ?? null)
      : state.workspace;
    if (!workspace) return false;

    /* 先同步激活标签的脏状态，再统计 —— tab.dirty 平时不随编辑实时更新。 */
    syncActiveTabBuffer();
    const dirtyCount = state.tabs.filter(
      (tab) => tab.workspaceId === workspace.id && tab.dirty,
    ).length;
    if (dirtyCount > 0) {
      const choice = await windowService.showMessage(
        t('rt.closeWorkspaceDirty', { n: String(dirtyCount) }),
        {
          level: 'warning',
          actions: [{ label: t('rt.closeAnyway'), run: () => undefined }],
        },
      );
      // undefined = 用户直接关掉了提示 = 取消
      if (choice === undefined) return false;
    }

    /*
     * 只关这一个工作区：它的标签一起关，别的项目原样留着。
     * 关掉激活工作区时优先激活同项目里的邻居，其次任意一个剩余标签，
     * 都没有就清空编辑器 —— 停在已关闭项目的内容上是最容易误保存的状态。
     */
    const closingActive = state.activeWorkspaceId === workspace.id;
    const remainingTabs = state.tabs.filter((tab) => tab.workspaceId !== workspace.id);
    state.tabs = remainingTabs;
    state.workspaces = state.workspaces.filter((item) => item.id !== workspace.id);
    resetAssetCache();

    if (closingActive) {
      const fallback = state.workspaces[state.workspaces.length - 1] ?? null;
      setActiveWorkspace(fallback?.id ?? null);
      const neighbour =
        remainingTabs.find((tab) => tab.workspaceId === fallback?.id) ?? remainingTabs[0] ?? null;
      state.activePath = null;
      if (neighbour) {
        activateTab(neighbour.path, neighbour.workspaceId);
      } else {
        loadingDocument = true;
        try {
          editor.setActiveFile(null, null);
          editor.replaceDocument('');
        } finally {
          loadingDocument = false;
        }
        state.dirty = false;
      }
    }

    emitWorkspaceChange();
    notify();

    persistWorkspaceRoots();
    const active = state.activeWorkspaceId;
    void configuration
      .update('workspace.lastId', active)
      .then(() => configuration.update('workspace.lastName', state.workspace?.name))
      .catch((error: unknown) => {
        // 抹不掉只是下次启动自动恢复，不该把"关闭"这个动作也弄失败
        console.warn('[aropyt] 清除上次工作区失败', error);
      });

    return true;
  }

  async function regrantWorkspace(): Promise<boolean> {
    /*
     * 先走完整的恢复流程，再退回 FSA 的重新授权。
     *
     * FSA 的"重新授权"依赖 IndexedDB 里的目录句柄，而原生侧没有句柄——
     * 它只需要路径。直接调 `regrantLastWorkspace()` 在 Tauri 下必然
     * 返回 null，用户会看到"没有可恢复的文件夹"，尽管它明明还在。
     */
    const lastId = configuration.get<string | null>('workspace.lastId', null);
    const restored = await restoreWorkspace(lastId);
    const workspace =
      restored.status === 'restored' ? restored.workspace : await regrantLastWorkspace();

    if (!workspace) {
      await windowService.showMessage(t('rt.noRestorable'), { level: 'warning' });
      return false;
    }
    state.workspaces = [...state.workspaces.filter((item) => item.id !== workspace.id), workspace];
    setActiveWorkspace(workspace.id);
    resetAssetCache();
    persistWorkspaceRoots();
    state.activePath = null;
    emitWorkspaceChange();
    notify();
    return true;
  }

  // ── 启动 ──

  /**
   * 排空原生侧的待打开文件队列。
   *
   * 一次事件可能带来多个文件（Finder 里多选双击），所以循环取到空为止。
   * 浏览器开发模式下 `invokeNative` 直接报错，`.catch` 之后当作空队列。
   */
  async function drainPendingOpens(): Promise<void> {
    for (;;) {
      const path = await invokeNative<string | null>('take_launch_file').catch(() => null);
      if (!path) return;
      await openExternalPath(path);
    }
  }

  /*
   * 启动默认文档：打开软件就有一张 `Untitled.md`，编辑器直接可输入。
   *
   * 没有这张标签时，启动后焦点不在编辑器，用户敲字毫无反应 —— 看起来
   * 就是"没打开标签时无法输入文本"。
   *
   * 冷启动带真实文件（文件关联 / 命令行）时，这个空白标签还一动没动，
   * 会在文件真正打开时被收掉（`dropPristineStartupUntitled`）。
   */
  createUntitledTab();
  startupUntitledPath = state.activePath;

  void (async () => {
    void requestPersistentStorage();
    /*
     * ⚠️ 配置必须先加载完，再加载插件。
     *
     * `plugins.disabled` 就在配置里；在 `configuration.load()` 之前读到的
     * 是默认空名单，"禁用插件、重启后照样启用"。
     */
    await configuration.load();


    /*
     * 必须把上次工作区的位置传进去：FSA 能自己从 IndexedDB 找回句柄，
     * 但原生侧只有路径，无参恢复必然返回 none（表现为每次启动都"未打开
     * 工作区"）。
     *
     * 逐个恢复上次会话打开的工作区。旧版本只存单个 `workspace.lastId`，
     * roots 为空时退回它——升级后不该突然"什么都没恢复"。
     */
    const savedRoots = configuration.get<string[]>('workspace.roots', []);
    const legacyId = configuration.get<string | null>('workspace.lastId', null);
    const roots = savedRoots.length > 0 ? savedRoots : legacyId ? [legacyId] : [];

    let needsRegrant = false;
    for (const rootId of roots) {
      if (typeof rootId !== 'string' || rootId.length === 0) continue;
      const restored = await restoreWorkspace(rootId);
      if (restored.status === 'restored') {
        state.workspaces = [
          ...state.workspaces.filter((item) => item.id !== restored.workspace.id),
          restored.workspace,
        ];
      } else if (restored.status === 'needs-regrant') {
        needsRegrant = true;
      }
    }

    /*
     * 激活项优先用上次记住的那个；它没恢复成功时退回最后恢复的一个
     * （至少有一个工作区是活的，而不是停在"未打开工作区"）。
     */
    const savedActive = configuration.get<string | null>('workspace.active', null);
    const preferred = savedActive
      ? (state.workspaces.find((item) => item.id === savedActive) ?? null)
      : null;
    const restoredActive = preferred ?? state.workspaces[state.workspaces.length - 1] ?? null;
    if (restoredActive) {
      setActiveWorkspace(restoredActive.id);
      resetAssetCache();
      emitWorkspaceChange();
    } else if (needsRegrant) {
      // 不静默弹权限框。等用户点击"恢复上次工作区"。
      notify();
    }

    // 只有真正需要视图或工具栏的插件在启动时激活；
    // 纯命令类插件等 onCommand 触发，启动开销为零。
    /*
     * 恢复用户的手动禁用：localStorage 里记的插件 id 在加载后立刻禁用，
     * 否则"禁用"只在本次会话有效、重启又全回来了。
     */
    for (const pluginId of loadDisabledPlugins()) {
      host.disable(pluginId, '用户手动禁用');
    }
    /*
     * 用户配置：桌面壳读写 appConfigDir/settings.jsonc，浏览器回落 IndexedDB。
     * 首次启动会把旧的 localStorage 值迁移进配置文件（只做一次）。
     */
    if (hasTauri()) {
      try {
        const io = await createTauriSettingsIo();
        settingsIo = io;
        settingsPathValue = io.path;
      } catch (error) {
        settingsPathValue = null;
        settingsInitError = error instanceof Error ? error.message : String(error);
      }
    }
    const loaded = await loadSettings(settingsIo).catch(() => null);
    if (loaded) {
      applySettings(loaded.settings);
      if (loaded.problems.unknownKeys.length > 0 || loaded.problems.invalidValues.length > 0) {
        void windowService.showMessage(
          t('rt.configProblemsHandled', { n: loaded.problems.unknownKeys.length + loaded.problems.invalidValues.length }),
          { level: 'warning' },
        );
      }
    }
    /*
     * 插件加载与激活 —— **必须排在 loadSettings + applySettings 之后**。
     *
     * 禁用名单写在 settings.jsonc 里，而 `currentSettings` 只有经过
     * `applySettings` 才带真实值；早一步读到的 `disabled` 恒为空，
     * 禁用永远不生效。
     */
    try {
      await loadExternalPlugins();
    } catch (error) {
      console.error('[plugins] 外部插件加载失败', error);
      void windowService.showMessage(
        t('rt.pluginLoadFailed', { msg: error instanceof Error ? error.message : String(error) }),
        { level: 'warning' },
      );
    }
    await host.activateFor('onStartupFinished');

    /*
     * 插件键位：贡献集就绪后注入编辑器（Compartment 重配）。
     * `contributes.keybindings` 如果只收集不消费，声明了也不会生效。
     */
    editor.setPluginKeybindings(host.contributions.keybindings);

    /*
     * 崩溃恢复提示（v0.1.1）。
     *
     * 进程被强杀（任务管理器结束任务）时 pagehide 不会派发，
     * consumeCleanExitFlag() 读到 false。此前只有"碰巧打开那个文件"
     * 才会在 openFile 里弹出恢复提示 —— 重启后用户停在空编辑器，
     * 看起来像"恢复功能没了"（实测反馈）。
     *
     * 现在启动时就主动检查：有未保存草稿 → 提示 + 一键打开最近那份。
     */
    if (!lastExitWasClean) {
      const entries = await idbEntries<DraftRecord>(STORE.drafts).catch(() => []);
      const drafts = entries
        .filter(([, record]) => record && typeof record.text === 'string' && record.text.length > 0)
        .sort((a, b) => b[1].at - a[1].at);
      if (drafts.length > 0) {
        const [rawKey, record] = drafts[0];
        const key = String(rawKey);
        /*
         * 草稿键可能带工作区前缀（`workspaceId\0path`）。
         * 不拆开的话，提示里会显示一长串内部键，而且"打开"会拿它当路径 ——
         * 直接把恢复入口变成坏的。
         */
        const separator = key.indexOf('\u0000');
        const workspaceId = separator >= 0 ? key.slice(0, separator) : null;
        const path = separator >= 0 ? key.slice(separator + 1) : key;
        const name = path.split(/[\\/]/).pop() ?? path;
        const when = new Date(record.at).toLocaleString();
        void windowService.showMessage(
          t('rt.crashed', { n: drafts.length, name, when }),
          {
            level: 'warning',
            actions: [
              {
                label: t('rt.openRecent'),
                run: () => {
                  /*
                   * 未命名草稿（`__untitled__` 或旧版 `__untitled__-N`）没有
                   * 磁盘路径，不能交给 `openFile` 当相对文件去读 —— 那样只会
                   * 弹出"读取失败"。直接还原进未命名标签。
                   */
                  if (path.startsWith('__untitled__')) {
                    restoreUntitledDraft(record.text);
                    return;
                  }
                  const owner = workspaceId
                    ? state.workspaces.find((item) => item.id === workspaceId)
                    : undefined;
                  if (owner && workspaceId) {
                    setActiveWorkspace(workspaceId);
                    emitWorkspaceChange();
                    void openFile(path);
                    return;
                  }
                  void openFile(path);
                },
              },
            ],
          },
        );
      }
    }

    /*
     * 空闲预热重渲染依赖（katex / mermaid）。
     *
     * 两者都是动态 import，首次插入公式或图表时才下载 —— 那意味着用户
     * 敲完 `$$…$$` 要空等一次网络。这里趁空闲先拉下来。
     * 用 onIdle 而不是启动即加载：它们合计几百 KB，和"打开第一个文件"
     * 抢带宽的代价是首屏变慢，而那才是用户真正在等的东西。
     */
    onIdle(() => {
      void import('katex').catch(() => undefined);
      void import('mermaid').catch(() => undefined);
    });

    /*
     * 外部工具探测放最后，且**不 await**：它依赖配置里的 `export.*Path`
     * （配置是异步加载的，所以要排在这之后），但两次子进程调用不该拖慢
     * "打开启动文件"。探测完自己 notify。
     */
    void probeTools();

    /*
     * 启动后拉一次远端。
     *
     * 延迟 5 秒：让首屏、配置加载、外部工具探测先跑完 —— 启动瞬间就抢
     * 网络会让"打开应用"变慢，而这个同步本来也不急。
     */
    scheduleAutoSync(5000);

    /*
     * 文件关联（双击 .md）有两条通道，最终都落到原生侧的待打开队列：
     *   · 冷启动：Windows/Linux 走 argv，macOS 走启动时的 Apple Event；
     *   · 应用已在运行：macOS 把文件交给现有实例，原生侧入队后 emit 通知。
     *
     * 顺序是**先订阅、后排空**。反过来会留下一个窗口期：事件正好在
     * 订阅之前到达，前端既收不到通知，队列也要等下次启动才被处理 ——
     * 那正是这个 bug 在"应用已运行"时的样子。
     */
    if (hasTauri()) {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        await listen('aropyt:open-external-files', () => {
          void drainPendingOpens();
        });
      } catch {
        /* 浏览器开发模式没有事件 API：启动时那次排空仍然有效 */
      }
    }
    await drainPendingOpens();
    notify();
  })();

  return runtime;
}

/**
 * Uint8Array → base64。
 *
 * 不能写成 `btoa(String.fromCharCode(...bytes))`：参数展开在数组长度
 * 超过约 6 万时会栈溢出（`Maximum call stack size exceeded`），
 * 而一张稍大的截图就有几十万字节 —— 那个报错看起来完全不像"图太大"。
 * 分块后再拼，块大小取 8KB：远低于上限，又不会产生太多中间字符串。
 */
function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}
