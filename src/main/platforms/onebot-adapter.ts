import { join } from 'node:path';
import { ensureSection, readTomlFile, writeTomlFile } from '../utils/toml-file';

/**
 * 写入 MoFox 的 OneBot 适配器配置。
 *
 * 所有平台适配器都通过 `onebot_adapter` 插件连接 MoFox，端口必须与平台自身
 * WS 客户端端点一致，因此该逻辑由各平台在 `configure` 阶段复用。
 *
 * @param mofoxConfigDir - MoFox 的 config 目录绝对路径。
 * @param wsPort - 平台 WS 客户端要连接的 OneBot 服务端口。
 * @param botQQ - 机器人账号 QQ 号，写入 `[bot].qq_id`。
 * @param botNickname - 机器人账号昵称，写入 `[bot].qq_nickname`。
 */
export async function writeOnebotAdapterConfig(
  mofoxConfigDir: string,
  wsPort: number,
  botQQ: string,
  botNickname: string,
): Promise<void> {
  const path = join(mofoxConfigDir, 'plugins', 'onebot_adapter', 'config.toml');
  const data = await readTomlFile(path);
  const plugin = ensureSection(data, 'plugin');
  plugin.enabled = true;
  const server = ensureSection(data, 'onebot_server');
  server.mode = 'reverse';
  server.host = 'localhost';
  server.port = wsPort;
  const bot = ensureSection(data, 'bot');
  bot.qq_id = botQQ;
  bot.qq_nickname = botNickname.trim();
  await writeTomlFile(path, data);
}

/**
 * 停用 MoFox 的 OneBot 适配器。
 *
 * 插件直连 QQ 官方平台等不经 OneBot 协议端的接入不需要它；同时启用两套 QQ
 * 接入会让同一条消息被重复路由。增量写入只翻转 `plugin.enabled`，
 * 保留配置中的其他字段。
 *
 * @param mofoxConfigDir - MoFox 的 config 目录绝对路径。
 */
export async function disableOnebotAdapter(mofoxConfigDir: string): Promise<void> {
  const path = join(mofoxConfigDir, 'plugins', 'onebot_adapter', 'config.toml');
  const data = await readTomlFile(path);
  const plugin = ensureSection(data, 'plugin');
  plugin.enabled = false;
  await writeTomlFile(path, data);
}
