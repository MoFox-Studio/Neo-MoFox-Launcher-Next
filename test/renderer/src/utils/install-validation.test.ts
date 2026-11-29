import { describe, expect, it } from 'vitest';
import { validatePlatformParamValue } from '@/utils/install-validation';

/**
 * 覆盖平台自定义安装参数的都校验规则：新增的 `qq-number` 文本格式与
 * 数字参数的整数约束（Bot QQ 号 / WS 端口已从全局字段迁入平台参数）。
 */
describe('validatePlatformParamValue', () => {
  it('接受 5-12 位纯数字的 QQ 号参数', () => {
    const def = {
      kind: 'text' as const,
      key: 'botQQ',
      label: 'Bot QQ 号',
      required: true,
      format: 'qq-number' as const,
    };
    expect(validatePlatformParamValue(def, '12345678901')).toBe('');
    expect(validatePlatformParamValue(def, '12345')).toBe('');
    expect(validatePlatformParamValue(def, '')).toBe('Bot QQ 号不能为空');
    expect(validatePlatformParamValue(def, 'abc123')).toContain('5-12 位纯数字');
    expect(validatePlatformParamValue(def, '1234567890123')).toContain('5-12 位纯数字');
  });

  it('数字端口参数要求整数并遵守范围', () => {
    const def = {
      kind: 'number' as const,
      key: 'wsPort',
      label: 'WebSocket 端口',
      required: true,
      min: 1024,
      max: 65535,
    };
    expect(validatePlatformParamValue(def, '8095')).toBe('');
    expect(validatePlatformParamValue(def, '8095.5')).toContain('整数');
    expect(validatePlatformParamValue(def, '80')).toContain('不能小于 1024');
    expect(validatePlatformParamValue(def, '70000')).toContain('不能大于 65535');
    expect(validatePlatformParamValue(def, '')).toBe('WebSocket 端口不能为空');
  });
});
