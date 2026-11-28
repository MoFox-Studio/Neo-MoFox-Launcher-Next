import { BrowserWindow, dialog } from 'electron';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  DirectoryPickerOptions,
  DirectoryPickerResult,
  FilePickerOptions,
  FilePickerResult,
} from '../../shared/domain/file-picker';
import type { PathInspection, PlatformPathInspection } from '../../shared/domain/manual-import';
import type { BotPlatform } from '../../shared/domain/bot-platform';
import { MofoxError } from '../../shared/domain/error';
import { inspectPath, requireDirectory, requireFile } from '../utils/path-inspection';

/**
 * 通用服务能力契约：文件/文件夹选择与目录校验。
 * 目录校验与手动导入共用同一套检查，供渲染端在提交前即时反馈；
 * 安装目录（main.py 与平台启动入口）的核验也在此收敛，供导入、实例管理与完整性检查复用。
 */
export interface CommonService {
  pickFile(
    getWindow: () => BrowserWindow | null,
    options: FilePickerOptions | undefined,
  ): Promise<FilePickerResult>;
  pickDirectory(
    getWindow: () => BrowserWindow | null,
    options: DirectoryPickerOptions | undefined,
  ): Promise<DirectoryPickerResult>;
  inspectImportPath(value: string): Promise<PathInspection>;
  inspectPlatformPath(platformId: string, value: string): Promise<PlatformPathInspection>;
}

/**
 * 调用 Electron `dialog` 选择文件，并将其归一化为 `FilePickerResult`。
 *
 * 窗口不存在或已销毁时返回 `null`，避免在启动或关闭阶段触发起无效的对话框。
 *
 * @param getWindow - 返回当前主窗口的回调；窗口不存在时返回 `null`。
 * @param options - 渲染端传入的文件选择器选项。
 * @returns 选中路径数组，或 `null` 表示用户取消/无可附着窗口。
 */
export async function pickFile(
  getWindow: () => BrowserWindow | null,
  options: FilePickerOptions | undefined,
): Promise<FilePickerResult> {
  const window = getWindow();
  if (!window || window.isDestroyed()) return null;
  const result = await dialog.showOpenDialog(window, {
    title: options?.title,
    defaultPath: options?.defaultPath,
    filters: options?.filters,
    properties: ['openFile', ...(options?.multiSelections ? (['multiSelections'] as const) : [])],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  console.info(`[common] 已选择文件：${result.filePaths.length} 个`);
  return result.filePaths;
}

/**
 * 调用 Electron `dialog` 选择文件夹，并将其归一化为 `DirectoryPickerResult`。
 *
 * 窗口不存在或已销毁时返回 `null`，避免在启动或关闭阶段触发起无效的对话框。
 *
 * @param getWindow - 返回当前主窗口的回调；窗口不存在时返回 `null`。
 * @param options - 渲染端传入的文件夹选择器选项。
 * @returns 选中路径，或 `null` 表示用户取消/无可附着窗口。
 */
export async function pickDirectory(
  getWindow: () => BrowserWindow | null,
  options: DirectoryPickerOptions | undefined,
): Promise<DirectoryPickerResult> {
  const window = getWindow();
  if (!window || window.isDestroyed()) return null;
  const result = await dialog.showOpenDialog(window, {
    title: options?.title,
    defaultPath: options?.defaultPath,
    properties: ['openDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  console.info(`[common] 已选择目录：${result.filePaths[0]}`);
  return result.filePaths[0];
}

/**
 * 用系统默认程序打开本地文件，供「打开源文件」等能力复用。
 *
 * 文件尚不存在时回退为打开指定目录（如启动器数据目录），避免系统对不存在的文件报错。
 *
 * @param openPath - 调用系统外壳打开路径的适配器；返回空字符串表示成功，否则为错误描述。
 * @param filePath - 目标文件的绝对路径。
 * @param fallbackDirectory - 文件不存在时回退打开的目录。
 * @throws {MofoxError} 系统外壳返回错误描述时抛出 `IO_ERROR`。
 */
export async function openFile(
  openPath: (path: string) => Promise<string>,
  filePath: string,
  fallbackDirectory?: string,
): Promise<void> {
  const target =
    fallbackDirectory !== undefined && !existsSync(filePath) ? fallbackDirectory : filePath;
  await openLocalPath(openPath, target);
}

/**
 * 用系统外壳打开本地路径，并把失败归一化为领域错误。
 *
 * `openFile` 的底层实现；实例管理「打开实例文件夹」等无回退逻辑的场景直接复用，
 * 避免在装配层各自内联 `shell.openPath` 的错误包装。
 *
 * @param openPath - 调用系统外壳打开路径的适配器；返回空字符串表示成功，否则为错误描述。
 * @param target - 待打开的本地路径。
 * @throws {MofoxError} 系统外壳返回错误描述时抛出 `IO_ERROR`。
 */
export async function openLocalPath(
  openPath: (path: string) => Promise<string>,
  target: string,
): Promise<void> {
  const error = await openPath(target);
  if (error) throw new MofoxError('IO_ERROR', error);
  console.info(`[common] 已打开路径：${target}`);
}

/**
 * 用系统默认浏览器打开外部链接，供「打开项目主页」「日志链接」等能力复用。
 *
 * 链接已在 IPC 边界完成 HTTPS 安全校验；这里将系统外壳的调用失败归一化为领域错误，
 * 避免向渲染端暴露 Electron 原始异常对象。
 *
 * @param openExternal - 调用系统外壳打开 URL 的适配器。
 * @param url - 已通过边界校验的外部链接地址。
 * @throws {MofoxError} 系统外壳打开失败时抛出 `IO_ERROR`。
 */
export async function openExternalUrl(
  openExternal: (url: string) => Promise<void>,
  url: string,
): Promise<void> {
  try {
    await openExternal(url);
  } catch (error) {
    throw new MofoxError('IO_ERROR', error instanceof Error ? error.message : String(error));
  }
  console.info(`[common] 已打开外部链接：${url}`);
}

/**
 * 探测 Neo-MoFox 目录的状态，供用户输入目录时立即反馈。
 *
 * @param value - 用户在输入框内填写的路径。
 * @returns 路径的绝对性、存在性、目录类型与 main.py 标志。
 */
export async function inspectImportPath(value: string): Promise<PathInspection> {
  return inspectPath(value);
}

/**
 * 探测平台安装目录是否有效，与 Neo-MoFox 探测相互独立。
 *
 * 平台 ID 由调用方先选定，这里按该平台的启动入口探测目录；
 * 只用于提交前校验，实际写入时仍会对平台目录做一次完整核验。
 *
 * @param platforms - 按 ID 解析平台实例的注册表。
 * @param platformId - 所选平台的 ID。
 * @param value - 用户在输入框内填写的平台目录路径。
 * @returns 路径的绝对性、存在性与该平台的启动入口是否可解析。
 */
export async function inspectPlatformPath(
  platforms: { get(platformId: string): BotPlatform },
  platformId: string,
  value: string,
): Promise<PlatformPathInspection> {
  const inspection = await inspectPath(value);
  if (!inspection.absolute || !inspection.exists || !inspection.isDirectory) {
    return { ...inspection, valid: false };
  }
  const valid = await isPlatformInstallDir(platforms, platformId, resolve(value));
  return { ...inspection, valid };
}

/**
 * 校验并规范化 Neo-MoFox 安装目录，要求目录存在且含 `main.py`。
 *
 * 手动导入与实例管理写入前共用此检查，与实例完整性检查保持同一判定语义，
 * 避免各服务重复拼装 `requireDirectory` + `requireFile`。
 *
 * @param value - 用户填写的安装目录路径。
 * @param label - 用于错误信息的字段名称。
 * @returns 规范化后的绝对目录路径。
 * @throws {MofoxError} 路径为空、非绝对路径、目录不存在或缺少 `main.py` 时抛出。
 */
export async function requireMofoxInstallDir(value: string, label: string): Promise<string> {
  const installDir = await requireDirectory(value, label);
  await requireFile(
    join(installDir, 'main.py'),
    '所选目录不是有效的 Neo-MoFox 安装目录（缺少 main.py）',
  );
  return installDir;
}

/**
 * 判断目录是否为有效的 Neo-MoFox 安装目录（存在且含 `main.py`）。
 *
 * 供实例完整性检查逐项收集缺失问题时使用；与 `requireMofoxInstallDir` 共用同一判定，
 * 但失败时返回 `false` 而非中断流程。
 *
 * @param directory - 待核验的目录绝对路径。
 * @returns 目录存在且 `main.py` 可访问时返回 `true`。
 */
export async function isValidMofoxInstallDir(directory: string): Promise<boolean> {
  try {
    await requireMofoxInstallDir(directory, '主程序目录');
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断平台安装目录能否被对应平台的启动入口探测解析。
 *
 * 供提交前即时反馈与实例完整性检查复用；只探测启动入口，不修改平台目录。
 *
 * @param platforms - 按 ID 解析平台实例的注册表。
 * @param platformId - 平台适配器 ID。
 * @param platformDir - 平台适配器安装目录绝对路径。
 * @returns 启动入口可解析时返回 `true`。
 */
export async function isPlatformInstallDir(
  platforms: { get(platformId: string): BotPlatform },
  platformId: string,
  platformDir: string,
): Promise<boolean> {
  try {
    await platforms.get(platformId).getStartCommand(platformDir);
    return true;
  } catch {
    return false;
  }
}

/**
 * 校验平台安装目录能被对应平台解析出启动入口，失败时抛出可读的领域错误。
 *
 * 手动导入与实例管理写入前共用此检查，确保登记的平台目录都能被运行时启动。
 *
 * @param platforms - 按 ID 解析平台实例的注册表。
 * @param platformId - 所选平台的 ID。
 * @param platformDir - 已通过存在性校验的平台安装目录。
 * @returns 原样返回平台目录路径，便于在调用链中内联使用。
 * @throws {MofoxError} 目录不能解析出启动入口时抛出 `INVALID_ARGUMENT`。
 */
export async function requirePlatformInstallDir(
  platforms: { get(platformId: string): BotPlatform },
  platformId: string,
  platformDir: string,
): Promise<string> {
  const platform = platforms.get(platformId);
  if (!(await isPlatformInstallDir(platforms, platformId, platformDir))) {
    throw new MofoxError('INVALID_ARGUMENT', `所选目录不是有效的 ${platform.name} 安装目录`);
  }
  return platformDir;
}
