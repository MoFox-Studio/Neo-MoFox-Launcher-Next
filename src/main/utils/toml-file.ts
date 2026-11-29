import { dirname } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

// 配置文件 TOML 读改写的公共帮助函数：安装任务与各平台配置器共用，
// 统一处理 CRLF 规范化与"只改目标字段、不动其他字段"的增量写入语义。

/**
 * 读取 TOML 文件；文件不存在时返回空对象以便写入默认配置。
 *
 * @param path - TOML 文件绝对路径。
 * @returns 解析后的配置对象；文件缺失时为空对象。
 * @throws 读取或解析失败（非文件缺失）时原样抛出。
 */
export async function readTomlFile(path: string): Promise<Record<string, unknown>> {
  try {
    // Windows 上主程序以文本模式落盘的配置是 CRLF：直接交给 smol-toml 解析会把
    // 多行字符串内的换行读成 `\r\n`，再序列化时变成 `\r\n` 转义序列，主程序重读
    // 会生成 `\r\r\n` 并因非法 `\r` 崩溃。读入前先统一成 LF 消除这个隐患。
    const text = await readFile(path, 'utf8');
    return parseToml(normalizeLf(text)) as Record<string, unknown>;
  } catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return {};
    throw error;
  }
}

/** 把 CRLF / 裸 CR 统一规范化为 LF。 */
function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * 以 TOML 格式写入文件，自动创建父目录。
 *
 * @param path - TOML 文件绝对路径。
 * @param data - 待序列化的配置对象。
 */
export async function writeTomlFile(path: string, data: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, stringifyToml(data), 'utf8');
}

/**
 * 读取或创建配置节，避免覆盖已有节内其他字段。
 *
 * @param data - 配置根对象。
 * @param key - 配置节名称。
 * @returns 已存在的节对象或新建的空节。
 */
export function ensureSection(
  data: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const existing = data[key];
  if (typeof existing === 'object' && existing !== null && !Array.isArray(existing)) {
    return existing as Record<string, unknown>;
  }
  const section: Record<string, unknown> = {};
  data[key] = section;
  return section;
}

/** 判断值是否为普通对象（非数组、非 null）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
