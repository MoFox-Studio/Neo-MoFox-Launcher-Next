import { join } from 'node:path';
import type { InstallRequest } from '../../../shared/domain/install';
import { MofoxError } from '../../../shared/domain/error';
import { ensureSection, readTomlFile, writeTomlFile } from '../../utils/toml-file';
import type { InstallTaskContext } from './types';

/**
 * 配置任务：把用户在向导中填写的选项写入 MoFox 配置，并把平台与适配器配置
 * 委托给所选平台自身的 `configure` 实现。
 *
 * 依次处理 core.toml（主人/HTTP 路由）与 model.toml（API Key）；
 * 若选择了平台，则把端口、QQ 号、MoFox config 目录与用户填写的平台安装参数
 * 交给平台完成 WS 端点、适配器或插件配置的写入。
 *
 * @param ctx - 安装任务上下文；`platform` 由主服务按请求解析并注入。
 * @throws {MofoxError} 配置读写失败或缺少平台实例时抛出。
 */
export async function configureInstance(ctx: InstallTaskContext): Promise<void> {
  const mofoxConfigDir = join(ctx.stageDir, 'mofox', 'config');
  ctx.progress('正在写入 core.toml...', 0.2);
  await configureCoreToml(join(mofoxConfigDir, 'core.toml'), ctx.request);
  ctx.progress('正在写入 model.toml...', 0.4);
  await configureModelToml(join(mofoxConfigDir, 'model.toml'), ctx.request);
  if (ctx.request.platformId) {
    if (!ctx.platform) throw new MofoxError('NOT_FOUND', `未知平台: ${ctx.request.platformId}`);
    ctx.progress('正在配置平台适配器...', 0.7);
    // Bot QQ 号与 WS 端口可由平台声明为自定义安装参数；参数优先，请求字段作为回退。
    const params = ctx.request.platformParams;
    const wsPort = Number.parseInt(params['wsPort'] ?? '', 10);
    await ctx.platform.configure(ctx.request.instanceName, join(ctx.stageDir, 'platform'), {
      wsPort: Number.isFinite(wsPort) ? wsPort : ctx.request.wsPort,
      botQQ: params['botQQ']?.trim() || ctx.request.botQQ,
      botNickname: ctx.request.botNickname,
      mofoxConfigDir,
      params: { ...params },
    });
  }
  ctx.progress('配置完成', 1);
}

/** 在 `core.toml` 中写入主人列表，并在安装 WebUI 时启用 HTTP 路由、监听端口与访问密钥。 */
async function configureCoreToml(path: string, request: InstallRequest): Promise<void> {
  const data = await readTomlFile(path);
  const permissions = ensureSection(data, 'permissions');
  permissions.owner_list = [`qq:${request.ownerQQ}`];
  if (request.installWebui) {
    const httpRouter = ensureSection(data, 'http_router');
    httpRouter.enable_http_router = true;
    httpRouter.http_router_host = '127.0.0.1';
    httpRouter.http_router_port = request.webuiHttpPort;
    httpRouter.api_keys = [request.webuiApiKey];
  }
  await writeTomlFile(path, data);
}

/** 在 `model.toml` 中把第一个模型提供商的 API 密钥替换为用户输入的密钥。 */
async function configureModelToml(path: string, request: InstallRequest): Promise<void> {
  const data = await readTomlFile(path);
  if (Array.isArray(data.api_providers) && data.api_providers.length > 0) {
    data.api_providers[0].api_key = request.apiKey;
  } else {
    data.api_providers = [
      {
        name: 'SiliconFlow',
        base_url: 'https://api.siliconflow.cn/v1',
        api_key: request.apiKey,
        client_type: 'openai',
        max_retry: 2,
        timeout: 30,
        retry_interval: 10,
      },
    ];
  }
  await writeTomlFile(path, data);
}
