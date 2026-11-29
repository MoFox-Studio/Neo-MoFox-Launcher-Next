import { describe, expect, it } from 'vitest';
import type { PlatformInstallParam } from '../../src/shared/domain/bot-platform';
import { findPlatformParamConflicts } from '../../src/shared/install-param-conflicts';

/**
 * 覆盖参数冲突声明的通用解析：参数与请求字段（如 WebUI HTTP 端口）取值相等时
 * 命中冲突；`when` 为假的非活动目标不参与比较；空值不算冲突。
 */
describe('findPlatformParamConflicts', () => {
  const defs: readonly PlatformInstallParam[] = [
    {
      kind: 'number',
      key: 'wsPort',
      label: 'WebSocket 端口',
      conflictsWith: [{ key: 'webuiHttpPort', label: 'WebUI HTTP 端口', when: 'installWebui' }],
    },
  ];

  it('命中与请求字段相同的端口', () => {
    expect(
      findPlatformParamConflicts(
        defs,
        { wsPort: '8000' },
        { webuiHttpPort: 8000, installWebui: true },
      ),
    ).toEqual([
      {
        key: 'wsPort',
        label: 'WebSocket 端口',
        target: { key: 'webuiHttpPort', label: 'WebUI HTTP 端口', when: 'installWebui' },
      },
    ]);
  });

  it('数值字符串与数字按数值比较', () => {
    const hits = findPlatformParamConflicts(
      defs,
      { wsPort: '08000' },
      { webuiHttpPort: 8000, installWebui: true },
    );
    expect(hits).toHaveLength(1);
  });

  it('when 条件不满足时跳过冲突检查', () => {
    expect(
      findPlatformParamConflicts(
        defs,
        { wsPort: '8000' },
        { webuiHttpPort: 8000, installWebui: false },
      ),
    ).toEqual([]);
  });

  it('空值或不同值不视为冲突', () => {
    expect(findPlatformParamConflicts(defs, { wsPort: '' }, { webuiHttpPort: 8000 })).toEqual([]);
    expect(
      findPlatformParamConflicts(
        defs,
        { wsPort: '9000' },
        { webuiHttpPort: 8000, installWebui: true },
      ),
    ).toEqual([]);
  });

  it('冲突目标也可以是另一个安装参数', () => {
    const pair: readonly PlatformInstallParam[] = [
      {
        kind: 'text',
        key: 'a',
        label: 'A',
        conflictsWith: [{ key: 'b', label: 'B' }],
      },
      { kind: 'text', key: 'b', label: 'B' },
    ];
    expect(findPlatformParamConflicts(pair, { a: 'same', b: 'same' }, {})).toHaveLength(1);
  });
});
