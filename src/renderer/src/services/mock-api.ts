/**
 * 浏览器内 MofoxApi 模拟桥接，仅供显式演示构建使用。
 * 以可控延迟、事件和内存状态复现渲染进程依赖的主进程交互。
 */
import type { MofoxApi, MofoxEventMap, Unsubscribe } from '@shared/ipc';
import type {
  Instance,
  InstanceIntegrityIssue,
  InstanceTerminalDirKind,
  UpdateInterruptedIssue,
} from '@shared/domain/instance';
import type { InstallTaskSnapshot, InstallStepId } from '@shared/domain/install';
const mockInstallTasks = new Map<string, InstallTaskSnapshot>();
import {
  DEFAULT_WALLPAPER_BLUR,
  DEFAULT_WALLPAPER_DIM,
  DEFAULT_WALLPAPER_OPACITY,
  type LauncherSettings,
} from '@shared/domain/settings';
import type {
  LegacyLauncherInfo,
  MigrationPreview,
  MigrationResult,
} from '@shared/domain/migration';
import type { OobeCompletionSummary, OobeDependencyStatus } from '@shared/domain/oobe';
import type {
  MofoxCommit,
  MofoxUpdateInfo,
  PlatformUpdateInfo,
  UpdateProgressEvent,
} from '@shared/domain/update';
import type { GithubRelease } from '@shared/domain/github';
import type {
  LauncherBuildInfo,
  LauncherReleaseNotes,
  LauncherUpdateInfo,
} from '@shared/domain/app-update';
import type { HomeDocContent, HomeDocEntry, Quote, QuoteProviderId } from '@shared/domain/home';
import { DEFAULT_HOME_SETTINGS, normalizeHomeSettings } from '@shared/domain/home';
import {
  DEFAULT_TERMINAL_SHORTCUTS,
  normalizeTerminalShortcutBindings,
} from '@shared/domain/terminal-shortcuts';
import type {
  VenvInfo,
  VenvPackage,
  VenvPackageInfo,
  VenvPackageResult,
  VenvPathInspection,
  VenvUpgrade,
} from '@shared/domain/venv';

type Listener<K extends keyof MofoxEventMap> = (payload: MofoxEventMap[K]) => void;

// 进程、安装与窗口状态均通过同一事件总线向渲染层推送。
const listeners = new Map<keyof MofoxEventMap, Set<Listener<never>>>();

function emit<K extends keyof MofoxEventMap>(event: K, payload: MofoxEventMap[K]): void {
  listeners.get(event)?.forEach((l) => (l as Listener<K>)(payload));
}

/**
 * 等待指定时长以模拟 IPC 或后台任务延迟。
 *
 * @param ms - 等待的毫秒数。
 * @returns 延迟结束后兑现的 Promise。
 */
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ── 实例终端（演示用假 shell）────────────────────────────────────────
// 每个实例同时最多一个演示会话；输入回显并在回车时输出占位提示，模拟最小交互循环。
const terminalSessions = new Map<string, { kind: InstanceTerminalDirKind; cwd: string }>();

function mockTerminalCwd(id: string, kind: InstanceTerminalDirKind): string {
  const ins = instances.find((i) => i.id === id);
  if (!ins) throw new Error(`unknown instance ${id}`);
  if (kind === 'venv') return ins.venvDir || ins.mofoxInstallDir;
  if (kind === 'platform') return ins.platform.installDir ?? ins.mofoxInstallDir;
  return ins.mofoxInstallDir;
}

// 演示数据保持在内存中，API 对外返回副本以模拟 IPC 序列化边界。
// `demoReady=1` 仅供浏览器视觉验收直接进入主界面，不影响 Electron 正式运行。
const demoStartsReady =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('demoReady') === '1';

const instances: Instance[] = [
  {
    id: 'ins-aurora',
    name: '墨狐 · 主号',
    mofoxInstallDir: 'D:\\MoFox\\aurora',
    venvDir: 'D:\\MoFox\\aurora\\.venv',
    platform: {
      id: 'napcat',
      installDir: 'D:\\MoFox\\aurora\\napcat',
      version: '4.2.19',
      metadata: null,
    },
    status: 'running',
    health: 'healthy',
    createdAt: Date.now() - 86_400_000 * 42,
    lastStartedAt: Date.now() - 3_600_000 * 5,
    autoStart: true,
    extra: { isLike: true },
  },
  {
    id: 'ins-dev',
    name: '开发测试机',
    mofoxInstallDir: 'D:\\MoFox\\dev',
    venvDir: 'D:\\MoFox\\dev\\.venv',
    platform: {
      id: 'snowluma',
      installDir: 'D:\\MoFox\\dev\\snowluma',
      version: '1.3.0',
      metadata: null,
    },
    status: 'stopped',
    health: 'healthy',
    createdAt: Date.now() - 86_400_000 * 9,
    lastStartedAt: null,
    autoStart: false,
    extra: { isLike: false },
  },
  {
    id: 'ins-guard',
    name: '群管理助手',
    mofoxInstallDir: 'E:\\Bots\\guard',
    venvDir: 'E:\\Bots\\guard\\.venv',
    platform: {
      id: 'napcat',
      installDir: 'E:\\Bots\\guard\\napcat',
      version: '4.2.0',
      metadata: null,
    },
    status: 'error',
    health: 'healthy',
    createdAt: Date.now() - 86_400_000 * 120,
    lastStartedAt: Date.now() - 86_400_000 * 2,
    autoStart: false,
    extra: { isLike: false },
  },
  {
    // 演示用更新中断实例：启动时会被启动检查弹窗识别为可恢复原版本。
    id: 'ins-update-interrupted',
    name: '更新中断 · 待恢复',
    mofoxInstallDir: 'F:\\MoFox\\interrupted',
    venvDir: 'F:\\MoFox\\interrupted\\.venv',
    platform: {
      id: 'napcat',
      installDir: 'F:\\MoFox\\interrupted\\napcat',
      version: '4.2.17',
      metadata: null,
    },
    status: 'stopped',
    health: 'updating',
    createdAt: Date.now() - 86_400_000 * 2,
    lastStartedAt: null,
    autoStart: false,
    extra: { isLike: false },
  },
];

let settings: LauncherSettings = {
  themeMode: 'system',
  themeColorSource: 'manual',
  seedColor: '#367BF0',
  wallpaperSeedColor: '',
  paletteStyle: 'tonal-spot',
  themeContrast: 'standard',
  appearanceDensity: 'comfortable',
  motionPreference: 'system',
  systemBackdrop: true,
  navigationPosition: 'side',
  navigationStyle: 'standard',
  language: 'zh-CN',
  defaultInstallDir: 'D:\\MoFox',
  closeToTray: true,
  trayNotifications: true,
  autoCheckUpdates: true,
  hardwareAcceleration: true,
  maxLogFileSizeMb: 16,
  maxLogArchiveDays: 14,
  compressLogArchive: true,
  wallpaperType: 'none',
  wallpaperFileName: '',
  wallpaperBlur: DEFAULT_WALLPAPER_BLUR,
  wallpaperDim: DEFAULT_WALLPAPER_DIM,
  wallpaperOpacity: DEFAULT_WALLPAPER_OPACITY,
  oobeCompleted: demoStartsReady,
  home: normalizeHomeSettings(DEFAULT_HOME_SETTINGS),
  terminalShortcuts: normalizeTerminalShortcutBindings(DEFAULT_TERMINAL_SHORTCUTS),
};

let maximized = false;

type MockSource = 'mofox' | 'platform';
const MOCK_SOURCES: MockSource[] = ['mofox', 'platform'];

// 主页部件演示数据：示例文档、一言与诗词句子池。
const DEMO_DOC_MARKDOWN = [
  '# Neo-MoFox 启动器演示文档',
  '',
  '这是**演示模式**下的示例文档正文，用于预览主页文档部件的阅读体验。',
  '',
  '## 快速上手',
  '',
  '1. 在主导航点击「添加实例」',
  '2. 跟随安装向导完成部署',
  '3. 回到主页查看实例状态',
  '',
  '> 提示：正式使用时可在「设置 → 主页」添加本地或远程文档。',
].join('\n');

const DEMO_HITOKOTO: Array<{ text: string; author: string; source: string; category: string }> = [
  {
    text: '哪里会有人喜欢孤独，不过是不喜欢失望罢了。',
    author: '村上春树',
    source: '挪威的森林',
    category: 'c',
  },
  { text: '我们仍未知道那天所看见的花的名字。', author: '', source: '未闻花名', category: 'a' },
  { text: '适合自己的才是最好的。', author: '', source: '网络', category: 'e' },
  {
    text: '纸上得来终觉浅，绝知此事要躬行。',
    author: '陆游',
    source: '冬夜读书示子聿',
    category: 'h',
  },
  { text: '人是一根能思想的苇草。', author: '帕斯卡', source: '思想录', category: 'j' },
];

const DEMO_POEMS: Array<{ text: string; author: string; source: string }> = [
  { text: '海上生明月，天涯共此时。', author: '张九龄', source: '望月怀远' },
  { text: '春风又绿江南岸，明月何时照我还。', author: '王安石', source: '泊船瓜洲' },
  { text: '落霞与孤鹜齐飞，秋水共长天一色。', author: '王勃', source: '滕王阁序' },
  { text: '小荷才露尖尖角，早有蜻蜓立上头。', author: '杨万里', source: '小池' },
];

// 更新演示数据：模拟主程序分支/提交信息与平台 Release 列表。
const mockCommits: MofoxCommit[] = [
  {
    hash: 'a1b2c3d',
    fullHash: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
    message: 'feat: 新增记忆插件上下文压缩',
    date: '2026-08-20 14:30:00 +0800',
    isCurrent: true,
  },
  {
    hash: 'b2c3d4e',
    fullHash: 'b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c',
    message: 'fix: 修复 WebSocket 重连抖动',
    date: '2026-08-19 09:12:00 +0800',
    isCurrent: false,
  },
  {
    hash: 'c3d4e5f',
    fullHash: 'c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1',
    message: 'feat: 支持 OpenAI 兼容接口',
    date: '2026-08-18 22:05:00 +0800',
    isCurrent: false,
  },
];

const mockReleases: GithubRelease[] = [
  {
    tag_name: 'v2.1.0',
    name: 'v2.1.0',
    body: '新增命令面板与多标签页支持',
    published_at: '2026-08-20T08:00:00Z',
    prerelease: false,
    assets: [
      { name: 'SnowLuma-v2.1.0-linux-x64.tar.gz', browser_download_url: 'https://example.com/x' },
    ],
  },
  {
    tag_name: 'v2.0.3',
    name: 'v2.0.3',
    body: '修复若干稳定性问题',
    published_at: '2026-08-10T08:00:00Z',
    prerelease: false,
    assets: [
      { name: 'SnowLuma-v2.0.3-linux-x64.tar.gz', browser_download_url: 'https://example.com/x' },
    ],
  },
  {
    tag_name: 'v2.1.0-beta.1',
    name: 'v2.1.0-beta.1',
    body: '预览版，包含命令面板',
    published_at: '2026-08-01T08:00:00Z',
    prerelease: true,
    assets: [
      {
        name: 'SnowLuma-v2.1.0-beta.1-linux-x64.tar.gz',
        browser_download_url: 'https://example.com/x',
      },
    ],
  },
];

function emitUpdateProgress(
  payload: Omit<UpdateProgressEvent, 'instanceId'> & { instanceId: string },
): void {
  emit('update-progress', payload);
}

// 实时日志缓存、定时器、运行键及启动时间共同支撑日志与进程统计演示。
const logBuffers = new Map<string, string>();
const logTimers = new Map<string, ReturnType<typeof setInterval>>();
const runningKeys = new Set<string>();
const startTimes = new Map<string, number>();

function appendMockLog(id: string, source: MockSource, data: string): void {
  const key = `${id}:${source}`;
  const output = `${logBuffers.get(key) ?? ''}${data}`;
  logBuffers.set(key, output.length > 200_000 ? output.slice(-200_000) : output);
  emit('instance-pty-data', { instanceId: id, source, data });
}

const MOCK_MESSAGES: Record<MockSource, string[]> = {
  mofox: [
    '\x1b[32m[INFO]\x1b[0m 心跳正常，模型连接稳定',
    '\x1b[32m[INFO]\x1b[0m 收到消息事件 group_message',
    '\x1b[33m[WARN]\x1b[0m LLM 响应耗时 812ms，超过阈值',
    '\x1b[32m[INFO]\x1b[0m 插件 auto-reply 触发',
    '\x1b[90m[DEBUG]\x1b[0m memory store flushed',
  ],
  platform: [
    '\x1b[32m[INFO]\x1b[0m OneBot 11 连接正常',
    '\x1b[90m[DEBUG]\x1b[0m ws frame received: 128 bytes',
    '\x1b[32m[INFO]\x1b[0m 消息上报 group 114514',
    '\x1b[33m[WARN]\x1b[0m 心跳延迟 233ms',
  ],
};

function startMockLogStream(id: string, source: MockSource): void {
  // 每个来源独立追加历史日志并按固定节奏推送终端输出；已在运行时不重复启动。
  const key = `${id}:${source}`;
  if (runningKeys.has(key)) return;
  runningKeys.add(key);
  startTimes.set(key, Date.now());
  appendMockLog(
    id,
    source,
    `\x1b[36m[Launcher]\x1b[0m ${source === 'mofox' ? 'MoFox' : '平台'}进程已启动 (mock)\r\n`,
  );
  logTimers.set(
    key,
    setInterval(
      () => {
        const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        const pool = MOCK_MESSAGES[source];
        const message = pool[Math.floor(Math.random() * pool.length)];
        appendMockLog(id, source, `\x1b[90m${time}\x1b[0m ${message}\r\n`);
      },
      source === 'mofox' ? 1500 : 1000,
    ),
  );
}

function stopMockLogStream(id: string, source: MockSource): void {
  const key = `${id}:${source}`;
  const timer = logTimers.get(key);
  if (timer) clearInterval(timer);
  logTimers.delete(key);
  runningKeys.delete(key);
  startTimes.delete(key);
}

function isMockRunning(id: string, source: MockSource): boolean {
  return runningKeys.has(`${id}:${source}`);
}

// 虚拟环境演示数据：模拟已安装包、可升级依赖与可用的安装版本。
const mockVenvPackages: { name: string; version: string; latest: string }[] = [
  { name: 'napcat', version: '4.2.19', latest: '4.2.19' },
  { name: 'pydantic-core', version: '2.23.4', latest: '2.27.1' },
  { name: 'numpy', version: '1.26.4', latest: '2.1.2' },
  { name: 'httpx', version: '0.27.2', latest: '0.27.2' },
  { name: 'aiohttp', version: '3.10.5', latest: '3.11.0' },
];

const mockPackageVersions: string[] = ['4.2.19', '4.2.18', '4.2.17', '4.2.16', '4.2.15', '4.2.14'];

export const mockApi: MofoxApi = {
  async windowMinimize() {},
  async windowToggleMaximize() {
    maximized = !maximized;
    emit('window-maximize-changed', maximized);
  },
  async windowClose() {},
  async windowIsMaximized() {
    return maximized;
  },

  async listInstances() {
    await delay(120);
    return instances.map((i) => ({ ...i }));
  },
  async startInstance(id) {
    // 模拟启动态到运行态的异步事件序列，并在完成后开始全部日志流。
    const ins = instances.find((i) => i.id === id);
    if (!ins) throw new Error(`unknown instance ${id}`);
    if (ins.health !== 'healthy') throw new Error('实例状态异常，无法启动');
    ins.status = 'starting';
    emit('instance-status-changed', { instanceId: id, status: 'starting' });
    await delay(900);
    ins.status = 'running';
    ins.lastStartedAt = Date.now();
    emit('instance-status-changed', { instanceId: id, status: 'running' });
    for (const source of MOCK_SOURCES) startMockLogStream(id, source);
  },
  async stopInstance(id) {
    // 先广播停止中，再终止全部日志流并提交最终停止状态。
    const ins = instances.find((i) => i.id === id);
    if (!ins) throw new Error(`unknown instance ${id}`);
    ins.status = 'stopping';
    emit('instance-status-changed', { instanceId: id, status: 'stopping' });
    await delay(700);
    for (const source of MOCK_SOURCES) {
      stopMockLogStream(id, source);
      appendMockLog(id, source, `\x1b[36m[Launcher]\x1b[0m 进程已停止 (mock)\r\n`);
    }
    ins.status = 'stopped';
    emit('instance-status-changed', { instanceId: id, status: 'stopped' });
  },
  async restartInstance(id) {
    await mockApi.stopInstance(id);
    await mockApi.startInstance(id);
  },
  async startInstanceProcess(id, source) {
    // 仅启动单个来源；实例整体状态随任一来源运行而收敛为 running。
    const ins = instances.find((i) => i.id === id);
    if (!ins) throw new Error(`unknown instance ${id}`);
    if (isMockRunning(id, source)) return;
    if (ins.status !== 'running' && ins.status !== 'starting') {
      ins.status = 'starting';
      emit('instance-status-changed', { instanceId: id, status: 'starting' });
    }
    startMockLogStream(id, source);
    ins.status = 'running';
    ins.lastStartedAt = Date.now();
    emit('instance-status-changed', { instanceId: id, status: 'running' });
  },
  async stopInstanceProcess(id, source) {
    const ins = instances.find((i) => i.id === id);
    if (!ins) throw new Error(`unknown instance ${id}`);
    if (!isMockRunning(id, source)) {
      if (!MOCK_SOURCES.some((s) => isMockRunning(id, s))) ins.status = 'stopped';
      return;
    }
    ins.status = 'stopping';
    emit('instance-status-changed', { instanceId: id, status: 'stopping' });
    await delay(500);
    stopMockLogStream(id, source);
    appendMockLog(id, source, `\x1b[36m[Launcher]\x1b[0m 进程已停止 (mock)\r\n`);
    ins.status = MOCK_SOURCES.some((s) => isMockRunning(id, s)) ? 'running' : 'stopped';
    emit('instance-status-changed', { instanceId: id, status: ins.status });
  },
  async restartInstanceProcess(id, source) {
    await mockApi.stopInstanceProcess(id, source);
    await mockApi.startInstanceProcess(id, source);
  },
  async removeInstance(id, _mode) {
    for (const source of MOCK_SOURCES) stopMockLogStream(id, source);
    for (const source of MOCK_SOURCES) logBuffers.delete(`${id}:${source}`);
    const idx = instances.findIndex((i) => i.id === id);
    if (idx >= 0) instances.splice(idx, 1);
  },
  async openInstanceFolder(_instanceId, _kind) {},
  async updateInstance(id, patch) {
    await delay(80);
    const ins = instances.find((i) => i.id === id);
    if (!ins) throw new Error(`unknown instance ${id}`);
    if (patch.name !== undefined) ins.name = patch.name;
    if (patch.mofoxInstallDir !== undefined) ins.mofoxInstallDir = patch.mofoxInstallDir;
    if (patch.venvDir !== undefined) ins.venvDir = patch.venvDir;
    if (patch.platform !== undefined) {
      ins.platform =
        patch.platform === null
          ? { id: null, installDir: null, version: null, metadata: null }
          : {
              id: patch.platform.id ?? null,
              installDir: patch.platform.installDir ?? null,
              version: patch.platform.version ?? null,
              metadata: patch.platform.metadata ?? null,
            };
    }
    if (patch.autoStart !== undefined) ins.autoStart = patch.autoStart;
    if (patch.extra !== undefined) ins.extra = { ...ins.extra, ...patch.extra };
    return { ...ins };
  },
  async getInstanceLogBuffer(id, source) {
    return logBuffers.get(`${id}:${source}`) ?? '';
  },
  async clearInstanceLogBuffer(id, source) {
    logBuffers.delete(`${id}:${source}`);
  },
  async writeInstancePty(id, source, data) {
    // 按终端回显规则写回输入内容。
    appendMockLog(id, source, data.replace(/\r/g, '\r\n'));
  },
  async resizeInstancePty() {},
  async openInstanceTerminal(id, kind, options) {
    await delay(60);
    const cwd = mockTerminalCwd(id, kind);
    terminalSessions.set(id, { kind, cwd });
    const shell = options?.shellId ?? '系统默认';
    emit('instance-terminal-data', {
      instanceId: id,
      data: `\x1b[90m[Mock] 演示终端已就绪 · ${shell}（虚拟环境始终激活）\x1b[0m\r\ncwd: ${cwd}\r\n> `,
    });
    return { cwd };
  },
  async listInstanceTerminalShells() {
    return [
      {
        id: 'powershell',
        label: 'PowerShell',
        command: 'powershell.exe',
        args: ['-NoLogo'],
        isDefault: true,
      },
      { id: 'cmd', label: 'CMD', command: 'cmd.exe', args: [], isDefault: false },
      { id: 'gitbash', label: 'Git Bash', command: 'bash.exe', args: [], isDefault: false },
    ];
  },
  async writeInstanceTerminal(id, data) {
    if (!terminalSessions.has(id)) return;
    // 回显输入并在回车时输出占位响应，让演示终端保持可交互的观感。
    emit('instance-terminal-data', { instanceId: id, data: data.replace(/\r/g, '\r\n') });
    if (data.includes('\r')) {
      await delay(40);
      emit('instance-terminal-data', {
        instanceId: id,
        data: 'mock: 命令仅在真实环境执行\r\n> ',
      });
    }
  },
  async resizeInstanceTerminal() {},
  async closeInstanceTerminal(id) {
    terminalSessions.delete(id);
  },
  async getInstanceStats(id) {
    /**
     * 根据进程源的运行标记生成指定进程的模拟运行统计。
     *
     * @param source - 进程源。
     * @param pid - 该进程的固定模拟 PID。
     * @returns 进程运行状态、运行时长和 PID。
     */
    const stats = (source: MockSource, pid: number) => {
      const startedAt = startTimes.get(`${id}:${source}`);
      return startedAt === undefined
        ? { running: false, uptimeMs: null, pid: null }
        : { running: true, uptimeMs: Date.now() - startedAt, pid };
    };
    return { mofox: stats('mofox', 41000), platform: stats('platform', 42000) };
  },
  async exportInstanceLogs(id, source) {
    if (!logBuffers.get(`${id}:${source}`)?.trim()) throw new Error('当前没有可导出的日志');
    return `D:\\MoFox\\exports\\${id}_${source}_${Date.now()}.log`;
  },
  async checkInstancesIntegrity() {
    const broken: InstanceIntegrityIssue[] = instances
      .filter((instance) => instance.health === 'broken')
      .map((instance) => ({
        instanceId: instance.id,
        name: instance.name,
        problems: ['platform'],
      }));
    const interrupted: UpdateInterruptedIssue[] = instances
      .filter((instance) => instance.health === 'updating')
      .map((instance) => ({
        instanceId: instance.id,
        name: instance.name,
        recoverable: true,
      }));
    return { broken, interrupted };
  },
  async recoverInstanceUpdate(instanceId) {
    const ins = instances.find((i) => i.id === instanceId);
    if (!ins) throw new Error(`unknown instance ${instanceId}`);
    ins.health = 'healthy';
    emit('instance-health-changed', { instanceId, health: 'healthy' });
    return { ...ins };
  },
  async dismissInstanceUpdate(instanceId) {
    const ins = instances.find((i) => i.id === instanceId);
    if (!ins) throw new Error(`unknown instance ${instanceId}`);
    // 演示「不恢复」：原平台目录缺失且放弃恢复，按完整性语义标记为损坏。
    ins.health = 'broken';
    emit('instance-health-changed', { instanceId, health: 'broken' });
    return { ...ins };
  },

  async startInstall(request) {
    // 后台异步逐步派发进度；调用方立即获得任务 ID 以保持非阻塞。
    const taskId = `task-${Date.now()}`;
    const steps: InstallStepId[] = [
      'install-mofox',
      ...(request.platformId ? ['install-platform' as const] : []),
      ...(request.installWebui ? ['install-webui' as const] : []),
      'configure',
      'finalize',
    ];
    const { apiKey, webuiApiKey, ...publicRequest } = request;
    void apiKey;
    void webuiApiKey;
    mockInstallTasks.set(taskId, {
      request: publicRequest,
      progress: {
        taskId,
        instanceName: request.instanceName,
        step: 'install-mofox',
        stepIndex: 0,
        stepCount: steps.length,
        status: 'running',
        progress: 0,
        message: '演示安装已开始',
      },
    });
    void (async () => {
      for (let s = 0; s < steps.length; s += 1) {
        for (let p = 0; p <= 10; p += 1) {
          await delay(steps[s] === 'install-mofox' ? 260 : 90);
          emit('install-progress', {
            taskId,
            instanceName: request.instanceName,
            step: steps[s],
            stepIndex: s,
            stepCount: steps.length,
            status: 'running',
            progress: p / 10,
            message: `${steps[s]} ${p * 10}%`,
          });
        }
      }
      emit('install-progress', {
        taskId,
        instanceName: request.instanceName,
        step: 'finalize',
        stepIndex: steps.length - 1,
        stepCount: steps.length,
        status: 'done',
        progress: 1,
        message: '安装完成',
      });
      const instanceId = `ins-${Date.now()}`;
      const installDir = `${request.targetDir}/${instanceId}/mofox`;
      instances.push({
        id: instanceId,
        name: request.instanceName,
        mofoxInstallDir: installDir,
        venvDir: `${installDir}/.venv`,
        platform: request.platformId
          ? {
              id: request.platformId,
              installDir: `${request.targetDir}/${instanceId}/platform`,
              version: null,
              metadata: null,
            }
          : { id: null, installDir: null, version: null, metadata: null },
        status: 'stopped',
        health: 'healthy',
        createdAt: Date.now(),
        lastStartedAt: null,
        autoStart: false,
        extra: { isLike: false },
      });
    })();
    return taskId;
  },
  async retryInstall() {},
  async listInstallTasks() {
    return [];
  },
  async getInstallTask(taskId) {
    const task = mockInstallTasks.get(taskId);
    if (!task) throw new Error('No demo task');
    return task;
  },
  async cancelInstall() {},
  async fetchLicense() {
    await delay(200);
    return {
      eula: {
        source: 'GitHub',
        content:
          '# Neo-MoFox 最终用户许可协议（EULA）\n\n这是演示构建返回的模拟许可协议文本。\n\n请仔细阅读后勾选同意。',
      },
      privacy: {
        source: 'GitHub',
        content:
          '# Neo-MoFox 隐私政策\n\n这是演示构建返回的模拟隐私政策文本。\n\n我们尊重并保护你的数据。',
      },
    };
  },
  async inspectInstallTarget(path) {
    await delay(120);
    const absolute = /^[a-zA-Z]:[\\/]|\//.test(path);
    return {
      absolute,
      exists: absolute,
      isDirectory: absolute,
      writable: absolute,
      freeSpaceBytes: absolute ? 8_589_934_592 : null,
      totalSpaceBytes: absolute ? 274_877_906_944 : null,
    };
  },
  async openExternal() {},
  async manualImportInstance(request) {
    await delay(160);
    const instanceId = `ins-${Date.now()}`;
    instances.push({
      id: instanceId,
      name: request.instanceName,
      mofoxInstallDir: request.mofoxInstallDir,
      venvDir: request.venvDir || `${request.mofoxInstallDir}/.venv`,
      platform:
        request.platformId && request.platformDir
          ? {
              id: request.platformId,
              installDir: request.platformDir,
              version: null,
              metadata: null,
            }
          : { id: null, installDir: null, version: null, metadata: null },
      status: 'stopped',
      health: 'healthy',
      createdAt: Date.now(),
      lastStartedAt: null,
      autoStart: false,
      extra: { isLike: false },
    });
    return { instanceId };
  },

  async inspectImportPath(path) {
    await delay(120);
    const absolute = /^[a-zA-Z]:[\\/]|\//.test(path);
    return {
      absolute,
      exists: absolute,
      isDirectory: absolute,
      mainPyExists: absolute,
    };
  },

  async inspectPlatformImportPath(_platformId, path) {
    await delay(120);
    const absolute = /^[a-zA-Z]:[\\/]|\//.test(path);
    return {
      absolute,
      exists: absolute,
      isDirectory: absolute,
      valid: absolute,
    };
  },

  async detectSystemEnv() {
    await delay(350);
    return {
      arch: 'x64',
      osType: 'Windows_NT',
      osRelease: '10.0.26100',
      hostname: 'DESKTOP-MOFOX',
      homedir: 'C:\\Users\\mofox',
      tmpdir: 'C:\\Users\\mofox\\AppData\\Local\\Temp',
      shell: 'powershell.exe',
      pythonVersion: '3.12.7',
      uvVersion: '0.5.11',
      gitVersion: '2.47.1',
    };
  },
  async listBotPlatforms() {
    await delay(150);
    return [
      {
        id: 'napcat',
        name: 'NapCat',
        description: '基于 NapCatQQ 的 OneBot 11 接入，仅支持 Windows，不推荐使用。',
        supportedPlatforms: ['win32'],
        supportedArch: ['x64'],
        latestVersion: '4.2.19',
        installParams: [
          { kind: 'text', key: 'botQQ', label: 'Bot QQ 号', required: true, format: 'qq-number' },
          {
            kind: 'number',
            key: 'wsPort',
            label: 'WebSocket 端口',
            required: true,
            defaultValue: '8095',
            min: 1024,
            max: 65535,
            conflictsWith: [
              { key: 'webuiHttpPort', label: 'WebUI HTTP 端口', when: 'installWebui' },
            ],
          },
        ],
        defaultMetadata: {
          github: 'https://github.com/NapNeko/NapCatQQ',
          assetPattern: '^NapCat\\.Shell\\.Windows\\.Node\\.zip$',
          platformName: 'NapCat',
        },
      },
      {
        id: 'snowluma',
        name: 'SnowLuma',
        description: '基于 SnowLuma 的 OneBot 11 接入，跨平台轻量，推荐使用。',
        supportedPlatforms: ['win32', 'linux', 'darwin'],
        supportedArch: ['x64', 'arm64'],
        latestVersion: '1.9.2',
        installParams: [
          { kind: 'text', key: 'botQQ', label: 'Bot QQ 号', required: true, format: 'qq-number' },
          {
            kind: 'number',
            key: 'wsPort',
            label: 'WebSocket 端口',
            required: true,
            defaultValue: '8095',
            min: 1024,
            max: 65535,
            conflictsWith: [
              { key: 'webuiHttpPort', label: 'WebUI HTTP 端口', when: 'installWebui' },
            ],
          },
        ],
        defaultMetadata: {
          github: 'https://github.com/SnowLuma/SnowLuma',
          assetPattern: '^SnowLuma-(?!.*-lite).+-(win-x64|linux-x64|linux-arm64)\\.(zip|tar\\.gz)$',
          platformName: 'SnowLuma',
        },
      },
      {
        id: 'qqbot-adapter',
        name: 'QQ Bot 适配器',
        description:
          'QQ 官方机器人接入的社区插件 qqbot_adapter，随 MoFox 本体加载，无需协议端，跨平台。',
        supportedPlatforms: ['win32', 'linux', 'darwin'],
        supportedArch: ['x64', 'arm64'],
        latestVersion: '1.7.1',
        installParams: [
          {
            kind: 'hint',
            level: 'info',
            text: 'qqbot_adapter 直连 QQ 官方机器人开放平台，需要在 q.qq.com 创建机器人并取得 AppID 与 AppSecret（两者必须属于同一个机器人应用）。',
          },
          { kind: 'text', key: 'app_id', label: 'AppID', required: true },
          { kind: 'text', key: 'app_secret', label: 'AppSecret', required: true },
        ],
        defaultMetadata: {
          github: 'https://github.com/qingfeng66640/qqbot_adapter',
          assetPattern: '^qqbot_adapter-.+\\.mfp$',
          platformName: 'QQ Bot 适配器',
        },
      },
    ];
  },

  async getSettings() {
    await delay(60);
    return { ...settings };
  },
  async updateSettings(patch) {
    settings = { ...settings, ...patch };
    return { ...settings };
  },
  async getSystemAccentColor() {
    return '#0078D4';
  },
  async openDataFile() {},
  async openLauncherLogDirectory() {},

  // 旧启动器迁移：演示构建中模拟一次成功的导入，便于在浏览器中预览界面。
  async detectLegacyLauncher(): Promise<LegacyLauncherInfo | null> {
    await delay(180);
    return {
      dataDirectory: 'C:\\Users\\mofox\\AppData\\Roaming\\Neo-MoFox-Launcher',
      instanceCount: instances.length,
      modifiedAt: Date.now() - 86_400_000,
    };
  },
  async previewLegacyMigration(): Promise<MigrationPreview> {
    await delay(260);
    return {
      legacy: {
        dataDirectory: 'C:\\Users\\mofox\\AppData\\Roaming\\Neo-MoFox-Launcher',
        instanceCount: instances.length,
        modifiedAt: Date.now() - 86_400_000,
      },
      previews: instances.map((instance) => ({
        instance: { ...instance },
        conflict: null,
        nameSource: 'name' as const,
      })),
    };
  },
  async importLegacyMigration(): Promise<MigrationResult> {
    await delay(420);
    return { imported: instances.length, skipped: 0, total: instances.length };
  },

  // OOBE 演示：模拟 sudo 验证、依赖安装与完成流程，便于在浏览器中预览界面。
  async oobeVerifySudo(password: string): Promise<boolean> {
    await delay(120);
    return password.length > 0;
  },
  async oobeInspectDependencies(): Promise<OobeDependencyStatus[]> {
    await delay(180);
    return [
      {
        id: 'git',
        displayName: 'Git',
        status: 'skipped',
        version: '2.47.1',
        message: '已安装 2.47.1',
      },
      { id: 'python', displayName: 'Python', status: 'pending', message: '未安装' },
      { id: 'uv', displayName: 'uv', status: 'pending', message: '未安装' },
    ];
  },
  async oobeInstallDependencies(): Promise<OobeDependencyStatus[]> {
    const statuses: OobeDependencyStatus[] = [
      { id: 'git', displayName: 'Git', status: 'pending' },
      { id: 'python', displayName: 'Python', status: 'pending' },
      { id: 'uv', displayName: 'uv', status: 'pending' },
    ];
    for (const status of statuses) {
      status.status = 'installing';
      emit('oobe-progress', {
        phase: 'installing',
        dependencyId: status.id,
        message: `正在安装 ${status.displayName}...`,
        progress: -1,
        dependencies: statuses.map((s) => ({ ...s })),
      });
      await delay(360);
      status.status = 'installed';
      status.version = '1.2.3';
      emit('oobe-progress', {
        phase: 'installing',
        dependencyId: status.id,
        message: `${status.displayName} 安装完成`,
        progress: 1,
        dependencies: statuses.map((s) => ({ ...s })),
      });
    }
    return statuses;
  },
  async oobeCancelInstall(): Promise<void> {},
  async oobeComplete(): Promise<OobeCompletionSummary> {
    await delay(180);
    settings = { ...settings, oobeCompleted: true };
    return {
      completed: true,
      dependencies: [
        { id: 'git', displayName: 'Git', status: 'installed', version: '2.47.1' },
        { id: 'python', displayName: 'Python', status: 'installed', version: '3.12.8' },
        { id: 'uv', displayName: 'uv', status: 'installed', version: '0.5.11' },
      ],
      legacy: null,
    };
  },

  // 通用对话框：演示构建中无法访问原生 dialog，统一返回 null 表示用户取消。
  async pickFile() {
    await delay(60);
    return null;
  },
  async pickDirectory() {
    await delay(60);
    return null;
  },
  async selectWallpaper() {
    await delay(60);
    return null;
  },
  async commitWallpaper() {
    return { ...settings };
  },
  async discardWallpaper() {},
  async removeWallpaper() {
    settings = {
      ...settings,
      wallpaperType: 'none',
      wallpaperFileName: '',
      wallpaperSeedColor: '',
      ...(settings.themeColorSource === 'wallpaper' ? { themeColorSource: 'manual' } : {}),
      wallpaperBlur: DEFAULT_WALLPAPER_BLUR,
      wallpaperDim: DEFAULT_WALLPAPER_DIM,
      wallpaperOpacity: DEFAULT_WALLPAPER_OPACITY,
    };
    return { ...settings };
  },

  async getMofoxUpdateInfo(instanceId): Promise<MofoxUpdateInfo> {
    await delay(150);
    const ins = instances.find((i) => i.id === instanceId);
    if (!ins) throw new Error(`unknown instance ${instanceId}`);
    return {
      isRepository: true,
      branch: 'main',
      currentCommit: {
        hash: 'a1b2c3d',
        message: mockCommits[0].message,
        date: mockCommits[0].date,
      },
      branches: ['main', 'dev'],
      commits: mockCommits.map((c) => ({ ...c })),
      hasUpdate: true,
      behindCount: 2,
      aheadCount: 0,
    };
  },

  async switchMofoxBranch(instanceId, branch): Promise<MofoxUpdateInfo> {
    emitUpdateProgress({
      instanceId,
      phase: 'switch-branch',
      percent: 0,
      message: '开始切换分支...',
    });
    await delay(400);
    emitUpdateProgress({
      instanceId,
      phase: 'switch-branch',
      percent: 1,
      message: `已切换到 ${branch}`,
    });
    return this.getMofoxUpdateInfo(instanceId);
  },

  async checkoutMofoxCommit(instanceId, commitHash): Promise<MofoxUpdateInfo> {
    emitUpdateProgress({
      instanceId,
      phase: 'checkout-commit',
      percent: 0,
      message: `正在回退到 ${commitHash}...`,
    });
    await delay(400);
    emitUpdateProgress({ instanceId, phase: 'checkout-commit', percent: 1, message: '回退完成' });
    return this.getMofoxUpdateInfo(instanceId);
  },

  async updateMofox(instanceId): Promise<MofoxUpdateInfo> {
    emitUpdateProgress({
      instanceId,
      phase: 'update-mofox',
      percent: 0,
      message: '开始更新主程序...',
    });
    for (let p = 10; p <= 90; p += 20) {
      await delay(220);
      emitUpdateProgress({
        instanceId,
        phase: 'update-mofox',
        percent: p / 100,
        message: `更新进度 ${p}%`,
      });
    }
    emitUpdateProgress({
      instanceId,
      phase: 'update-mofox',
      percent: 1,
      message: '主程序已更新到最新提交',
    });
    return this.getMofoxUpdateInfo(instanceId);
  },

  async getPlatformUpdateInfo(instanceId): Promise<PlatformUpdateInfo> {
    await delay(150);
    const ins = instances.find((i) => i.id === instanceId);
    return {
      installed: ins?.platform?.id !== undefined && ins?.platform?.id !== null,
      currentVersion: ins?.platform?.version ?? null,
      releases: mockReleases.map((r) => ({ ...r, assets: r.assets.map((a) => ({ ...a })) })),
    };
  },

  async updatePlatform(instanceId, version): Promise<PlatformUpdateInfo> {
    const target = version || '最新版本';
    emitUpdateProgress({
      instanceId,
      phase: 'update-platform',
      percent: 0,
      message: `开始更新平台到 ${target}...`,
    });
    for (let p = 10; p <= 90; p += 20) {
      await delay(220);
      emitUpdateProgress({
        instanceId,
        phase: 'update-platform',
        percent: p / 100,
        message: `平台更新进度 ${p}%`,
      });
    }
    emitUpdateProgress({
      instanceId,
      phase: 'update-platform',
      percent: 1,
      message: '平台更新完成',
    });
    const ins = instances.find((i) => i.id === instanceId);
    if (ins?.platform) ins.platform = { ...ins.platform, version: version || 'v2.1.0' };
    return this.getPlatformUpdateInfo(instanceId);
  },

  async inspectVenvPath(path): Promise<VenvPathInspection> {
    await delay(120);
    const absolute = /^[a-zA-Z]:[\\/]|\//.test(path);
    return {
      absolute,
      exists: absolute,
      isDirectory: absolute,
      valid: absolute,
      pythonExists: absolute,
    };
  },

  async getVenvInfo(_instanceId): Promise<VenvInfo> {
    await delay(150);
    const packages: VenvPackage[] = mockVenvPackages.map((p) => ({ ...p }));
    const upgrades: VenvUpgrade[] = mockVenvPackages
      .filter((p) => p.version < p.latest)
      .map((p) => ({ name: p.name, current: p.version, latest: p.latest }));
    return {
      valid: true,
      pythonExists: true,
      packages,
      hasUpgrades: upgrades.length > 0,
      upgrades,
    };
  },

  async installVenvPackage(_instanceId, name, version?): Promise<VenvPackageResult> {
    await delay(400);
    const spec = version ? `${name}==${version}` : name;
    return {
      name,
      version,
      installed: true,
      ok: true,
      ...(version ? {} : { message: `已安装最新版 ${spec}` }),
    };
  },

  async uninstallVenvPackage(_instanceId, name): Promise<VenvPackageResult> {
    await delay(300);
    return { name, removed: true, ok: true };
  },

  async updateVenvPackage(instanceId, name?): Promise<VenvPackageResult> {
    const target = name ?? '*';
    const phase = name ? 'upgrade' : 'upgrade-all';
    emit('venv-progress', {
      instanceId,
      phase,
      percent: 0.3,
      message: target === '*' ? '正在升级全部可升级依赖...' : `正在升级 ${target}...`,
    });
    await delay(400);
    emit('venv-progress', {
      instanceId,
      phase,
      percent: 1,
      message: target === '*' ? '全部依赖升级完成' : `已升级 ${target}`,
    });
    return { name: target, upgraded: true, ok: true };
  },

  async queryVenvPackageVersions(_instanceId, _name): Promise<string[]> {
    await delay(200);
    return mockPackageVersions;
  },

  async getVenvPackageInfo(_instanceId, name): Promise<VenvPackageInfo> {
    await delay(200);
    const normalized = name
      .trim()
      .toLowerCase()
      .replace(/[-_.]+/g, '-');
    return {
      name: normalized,
      version: mockPackageVersions[0] ?? '4.2.19',
      summary: `${name} 是当前虚拟环境中已安装的依赖包（演示数据）。`,
      description:
        '这是一个用于演示的包信息。\n\n长描述：该包提供了完整的消息收发与事件处理能力，' +
        '支持插件系统、上下文压缩与多端同步，并内置自动回复与记忆存储。',
      author: 'Neo-MoFox Studio',
      requiresPython: '>=3.9',
      homePage: 'https://example.com',
      projectUrls: {
        Documentation: 'https://example.com/docs',
        Repository: 'https://example.com/repo',
      },
      pypiUrl: `https://pypi.org/project/${normalized}/`,
    };
  },

  /** 启动器自身更新：演示构建返回固定的构建信息与一份模拟的可用更新。 */
  async getLauncherBuildInfo(): Promise<LauncherBuildInfo> {
    await delay(80);
    return {
      version: '20260926',
      channel: 'nightly',
      buildDate: '20260926',
      tag: 'nightly-20260926',
      commit: '3d68ddc',
    };
  },

  async checkLauncherUpdate(): Promise<LauncherUpdateInfo> {
    await delay(500);
    const current = await this.getLauncherBuildInfo();
    return {
      updateAvailable: true,
      current,
      latestVersion: '🌙 每夜构建 20260927',
      latestTag: 'nightly-20260927',
      latestBuildDate: '20260927',
      releaseUrl:
        'https://github.com/MoFox-Studio/Neo-MoFox-Launcher-Next/releases/tag/nightly-20260927',
      releaseNotes: [
        '## 🌙 每夜构建版本 - 20260927',
        '',
        '### 📝 最近提交',
        '- feat: 新增启动器更新检查与版本号展示',
        '- fix: 修复实例终端在窗口缩放时的渲染抖动',
        '',
        '> ⚠️ 这是自动化每夜构建版本，可能存在不稳定因素，仅供测试使用。',
      ].join('\n'),
      publishedAt: '2026-09-26T16:05:00Z',
    };
  },

  /** 主页文档部件：演示模式返回两篇虚构文档条目。 */
  async pickHomeDocs(): Promise<HomeDocEntry[]> {
    await delay(300);
    return [
      {
        id: crypto.randomUUID(),
        kind: 'local',
        name: '机器人配置说明.md',
        path: 'D:\\Docs\\配置说明.md',
      },
      {
        id: crypto.randomUUID(),
        kind: 'local',
        name: '常见问题.txt',
        path: 'D:\\Docs\\常见问题.txt',
      },
    ];
  },

  async readHomeDoc(path: string): Promise<HomeDocContent> {
    await delay(200);
    return { name: path.split(/[\\/]/).pop() ?? '文档', content: DEMO_DOC_MARKDOWN };
  },

  /** 主页文档部件：演示模式仅接受 HTTPS 链接并返回示例正文。 */
  async fetchHomeRemoteDoc(url: string): Promise<HomeDocContent> {
    await delay(500);
    if (!url.startsWith('https://')) {
      throw Object.assign(new Error('远程文档链接必须使用无凭据的 HTTPS 地址'), {
        code: 'INVALID_ARGUMENT',
      });
    }
    const name = url.split('/').filter(Boolean).pop() ?? '远程文档';
    return { name, content: DEMO_DOC_MARKDOWN };
  },

  /** 主页名言部件：按来源返回示例句子。 */
  async fetchQuote(provider: QuoteProviderId, categories?: readonly string[]): Promise<Quote> {
    await delay(400);
    if (provider === 'jinrishici') {
      const poem = DEMO_POEMS[Math.floor(Math.random() * DEMO_POEMS.length)]!;
      return { text: poem.text, author: poem.author, source: poem.source };
    }
    const pool =
      categories && categories.length > 0
        ? DEMO_HITOKOTO.filter((quote) => categories.includes(quote.category))
        : DEMO_HITOKOTO;
    const candidates = pool.length > 0 ? pool : DEMO_HITOKOTO;
    const quote = candidates[Math.floor(Math.random() * candidates.length)]!;
    return { text: quote.text, author: quote.author, source: quote.source };
  },

  /** 启动器更新日志：演示构建返回当前标签对应的示例发行说明。 */
  async getLauncherReleaseNotes(): Promise<LauncherReleaseNotes> {
    await delay(400);
    const current = await this.getLauncherBuildInfo();
    if (!current.tag) {
      return { found: false, tag: '', name: '', notes: '', publishedAt: '', url: '' };
    }
    return {
      found: true,
      tag: current.tag,
      name: `🌙 每夜构建 ${current.buildDate}`,
      notes: [
        `## 🌙 每夜构建版本 - ${current.buildDate}`,
        '',
        '### ✨ 新功能',
        '- 主页支持小部件自定义：名言、文档、更新日志与快捷操作',
        '- 新增时钟与日期部件，可配置 12/24 小时制',
        '',
        '> ⚠️ 这是演示模式的示例更新日志。',
      ].join('\n'),
      publishedAt: `${current.buildDate.slice(0, 4)}-${current.buildDate.slice(4, 6)}-${current.buildDate.slice(6, 8)}T16:05:00Z`,
      url: `https://github.com/MoFox-Studio/Neo-MoFox-Launcher-Next/releases/tag/${current.tag}`,
    };
  },

  on(event, listener) {
    // 返回取消函数，使仓库和组件可在作用域销毁时解除订阅。
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(listener as Listener<never>);
    const unsubscribe: Unsubscribe = () => {
      set?.delete(listener as Listener<never>);
    };
    return unsubscribe;
  },
};
