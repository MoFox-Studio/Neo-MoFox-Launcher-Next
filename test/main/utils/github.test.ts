import { describe, expect, it, vi, afterEach } from 'vitest';
import type { MirrorSource } from '../../../src/shared/domain/mirror';
import { fetchReleases, installGithubRelease } from '../../../src/main/utils/git/github';
import { describeGitError, describeNetworkError } from '../../../src/main/utils/network-error';
import type { InstallContext } from '../../../src/shared/domain/bot-platform';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadReleaseAsset, parseChecksum } from '../../../src/main/utils/git/github';
import { findReleaseAssets, githubRepoFromUrl } from '../../../src/main/utils/git/github';
import { downloadRange } from '../../../src/main/utils/range-downloader';
import { setUnverifiedDownloadConfirmation } from '../../../src/main/utils/git/download-consent';

vi.mock('../../../src/main/utils/zip-extractor', () => ({
  extractZipSecurely: vi.fn(async () => undefined),
}));

vi.mock('../../../src/main/utils/range-downloader', async () => {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  return {
    downloadRange: vi.fn(async (_url: string, destination: string) => {
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, Buffer.alloc(0));
    }),
  };
});

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

describe('download verification policy', () => {
  const directories: string[] = [];
  afterEach(async () => {
    setUnverifiedDownloadConfirmation(async () => false);
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    await Promise.all(
      directories.splice(0).map((path) => rm(path, { recursive: true, force: true })),
    );
  });
  async function run(digest?: string, signal?: AbortSignal) {
    const directory = await mkdtemp(join(tmpdir(), 'mofox-checksum-'));
    directories.push(directory);
    return downloadReleaseAsset({
      mirrors: MIRRORS,
      repository: 'SnowLuma/SnowLuma',
      destination: join(directory, 'app.zip'),
      selectAsset: () => ({
        name: 'app.zip',
        browser_download_url: 'https://github.com/SnowLuma/SnowLuma/releases/download/v1/app.zip',
        ...(digest ? { digest } : {}),
      }),
      ...(signal ? { signal } : {}),
    });
  }
  function metadata(checksum?: string, officialDigest?: string) {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/SHA256SUMS')) return new Response(checksum);
        return new Response(
          JSON.stringify({
            ...releasePayload('v1'),
            assets: [
              {
                name: 'app.zip',
                browser_download_url:
                  'https://github.com/SnowLuma/SnowLuma/releases/download/v1/app.zip',
                ...(officialDigest ? { digest: officialDigest } : {}),
              },
              ...(checksum === undefined
                ? []
                : [
                    {
                      name: 'SHA256SUMS',
                      browser_download_url:
                        'https://github.com/SnowLuma/SnowLuma/releases/download/v1/SHA256SUMS',
                    },
                  ]),
            ],
          }),
        );
      }),
    );
  }
  it('uses an existing digest without prompting', async () => {
    metadata();
    const confirm = vi.fn(async () => false);
    setUnverifiedDownloadConfirmation(confirm);
    await run(`sha256:${EMPTY_SHA256}`);
    expect(confirm).not.toHaveBeenCalled();
  });
  it('recovers a missing digest from official metadata', async () => {
    metadata(undefined, `sha256:${EMPTY_SHA256}`);
    await expect(run()).resolves.toMatchObject({ assetName: 'app.zip' });
  });
  it('uses the exact asset hash in the official checksum file', async () => {
    metadata(`${'0'.repeat(64)}  other.zip\n${EMPTY_SHA256} *app.zip`);
    await expect(run()).resolves.toMatchObject({ assetName: 'app.zip' });
  });
  it('refuses missing checksums by default before downloading', async () => {
    metadata();
    await expect(run()).rejects.toThrow('已停止下载');
    expect(downloadRange).not.toHaveBeenCalled();
  });
  it('only allows missing checksums after explicit per-download consent', async () => {
    metadata();
    const confirm = vi.fn(async () => true);
    setUnverifiedDownloadConfirmation(confirm);
    await run();
    await run();
    expect(confirm).toHaveBeenCalledTimes(2);
  });
  it('never offers a bypass for a checksum mismatch', async () => {
    metadata();
    const confirm = vi.fn(async () => true);
    setUnverifiedDownloadConfirmation(confirm);
    await expect(run(`sha256:${'0'.repeat(64)}`)).rejects.toThrow('校验失败');
    expect(confirm).not.toHaveBeenCalled();
  });
  it('does not download if cancellation occurs during confirmation', async () => {
    metadata();
    const controller = new AbortController();
    setUnverifiedDownloadConfirmation(async () => {
      controller.abort();
      return true;
    });
    await expect(run(undefined, controller.signal)).rejects.toThrow();
    expect(downloadRange).not.toHaveBeenCalled();
  });
  it('rejects conflicting hashes without asking to bypass', async () => {
    metadata(`${EMPTY_SHA256}  app.zip\n${'0'.repeat(64)}  app.zip`);
    const confirm = vi.fn(async () => true);
    setUnverifiedDownloadConfirmation(confirm);
    await expect(run()).rejects.toThrow('冲突');
    expect(confirm).not.toHaveBeenCalled();
  });
  it('parses BSD and sidecar checksums without matching other filenames', () => {
    expect(parseChecksum(`SHA256 (app.zip) = ${EMPTY_SHA256}`, 'app.zip', false)).toBe(
      EMPTY_SHA256,
    );
    expect(parseChecksum(EMPTY_SHA256, 'app.zip', true)).toBe(EMPTY_SHA256);
    expect(parseChecksum(EMPTY_SHA256, 'app.zip', false)).toBeUndefined();
    expect(parseChecksum(`${EMPTY_SHA256}  myapp.zip`, 'app.zip', false)).toBeUndefined();
  });
});

const MIRRORS: readonly MirrorSource[] = [
  { id: 'gh-direct', type: 'github', name: 'GitHub', baseUrl: 'https://github.com' },
  { id: 'gh-proxy', type: 'github', name: 'GitHub Proxy', baseUrl: 'https://ghproxy.net' },
];

function releasePayload(tag: string): Record<string, unknown> {
  return {
    tag_name: tag,
    name: tag,
    body: 'release body',
    published_at: '2026-08-01T00:00:00Z',
    prerelease: false,
    assets: [
      {
        name: `app-${tag}.zip`,
        browser_download_url: `https://example.com/${tag}.zip`,
        digest: `sha256:${EMPTY_SHA256}`,
      },
    ],
  };
}

function installContext(version = 'latest'): InstallContext {
  return {
    instanceId: 'ins-1',
    version,
    workDir: '/tmp/work',
    targetDir: '/tmp/target',
    mirrors: MIRRORS,
  };
}

describe('findReleaseAssets and githubRepoFromUrl', () => {
  it('matches platform release asset names by the declared pattern', () => {
    const napcatPattern = '^NapCat\\.Shell\\.Windows\\.Node\\.zip$';
    const assets = [
      {
        name: 'NapCat.Shell.zip',
        browser_download_url: 'https://github.com/a/b/releases/download/v1/NapCat.Shell.zip',
      },
      {
        name: 'NapCat.Shell.Windows.Node.zip',
        browser_download_url:
          'https://github.com/a/b/releases/download/v1/NapCat.Shell.Windows.Node.zip',
      },
    ];
    expect(findReleaseAssets(assets, napcatPattern).map((asset) => asset.name)).toEqual([
      'NapCat.Shell.Windows.Node.zip',
    ]);
  });

  it('excludes lite packages in the SnowLuma pattern and keeps multi-system suffixes', () => {
    const pattern = '^SnowLuma-(?!.*-lite).+-(win-x64|linux-x64|linux-arm64)\\.(zip|tar\\.gz)$';
    const assets = [
      {
        name: 'SnowLuma-v1.9.2-lite-linux-x64.tar.gz',
        browser_download_url: 'https://github.com/a/b/x',
      },
      {
        name: 'SnowLuma-v1.9.2-linux-x64.tar.gz',
        browser_download_url: 'https://github.com/a/b/x',
      },
      { name: 'SnowLuma-v1.9.2-win-x64.zip', browser_download_url: 'https://github.com/a/b/x' },
      { name: 'SnowLuma-v1.9.2-win-arm64.zip', browser_download_url: 'https://github.com/a/b/x' },
    ];
    expect(findReleaseAssets(assets, pattern).map((asset) => asset.name)).toEqual([
      'SnowLuma-v1.9.2-linux-x64.tar.gz',
      'SnowLuma-v1.9.2-win-x64.zip',
    ]);
  });

  it('parses owner/repo from GitHub URLs with tolerated suffixes', () => {
    expect(githubRepoFromUrl('https://github.com/NapNeko/NapCatQQ')).toBe('NapNeko/NapCatQQ');
    expect(githubRepoFromUrl('https://github.com/SnowLuma/SnowLuma/')).toBe('SnowLuma/SnowLuma');
    expect(githubRepoFromUrl('https://github.com/foo/bar.git')).toBe('foo/bar');
    expect(githubRepoFromUrl('https://github.com/foo/bar/releases')).toBe('foo/bar');
  });

  it('rejects non-GitHub or malformed repository URLs', () => {
    expect(() => githubRepoFromUrl('')).toThrow();
    expect(() => githubRepoFromUrl('https://example.com/a/b')).toThrow();
    expect(() => githubRepoFromUrl('http://github.com/a/b')).toThrow();
    expect(() => githubRepoFromUrl('https://user:pass@github.com/a/b')).toThrow();
    expect(() => githubRepoFromUrl('https://github.com/a')).toThrow();
  });
});

describe('describeNetworkError', () => {
  it('explains common HTTP status codes', () => {
    expect(describeNetworkError(403)).toContain('访问被拒绝');
    expect(describeNetworkError(404)).toContain('资源不存在');
    expect(describeNetworkError(429)).toContain('限流');
    expect(describeNetworkError(503)).toContain('服务暂时不可用');
  });

  it('explains TLS certificate verification failures by error code and message', () => {
    const byCode = Object.assign(new Error('unable to verify the first certificate'), {
      code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    });
    expect(describeNetworkError(byCode)).toContain('证书');
    expect(describeNetworkError(new Error('self-signed certificate'))).toContain('证书');
    expect(describeNetworkError(new Error('certificate has expired'))).toContain('过期');
  });

  it('unwraps the underlying cause for fetch network failures', () => {
    const wrapped = new TypeError('fetch failed', {
      cause: Object.assign(new Error('unable to verify the first certificate'), {
        code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
      }),
    });
    expect(describeNetworkError(wrapped)).toContain('证书');
  });

  it('explains DNS and connection failures', () => {
    const dns = Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), { code: 'ENOTFOUND' });
    expect(describeNetworkError(dns)).toContain('域名解析');
    const refused = Object.assign(new Error('connect ECONNREFUSED 1.2.3.4:443'), {
      code: 'ECONNREFUSED',
    });
    expect(describeNetworkError(refused)).toContain('连接被拒绝');
    const timeout = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    expect(describeNetworkError(timeout)).toContain('超时');
  });

  it('explains aborted requests', () => {
    expect(
      describeNetworkError(new DOMException('This operation was aborted', 'AbortError')),
    ).toContain('取消');
  });

  it('falls back for unknown inputs', () => {
    expect(describeNetworkError(599)).toBe('未知的 HTTP 状态码 599');
    expect(describeNetworkError(new Error('something unexpected'))).toBe(
      '未知的网络错误（something unexpected）',
    );
  });
});

describe('describeGitError', () => {
  it('explains certificate, auth and missing repository errors', () => {
    expect(
      describeGitError(
        "fatal: unable to access 'https://github.com/x.git/': SSL certificate problem: unable to get local issuer certificate",
      ),
    ).toContain('证书');
    expect(
      describeGitError("fatal: Authentication failed for 'https://github.com/x.git/'"),
    ).toContain('认证');
    expect(
      describeGitError("fatal: repository 'https://github.com/foo/bar.git/' not found"),
    ).toContain('仓库不存在');
  });

  it('explains network-level failures reported by git', () => {
    expect(
      describeGitError(
        "fatal: unable to access 'https://github.com/x.git/': Failed to connect to github.com port 443: Connection refused",
      ),
    ).toContain('连接被拒绝');
    expect(
      describeGitError(
        "fatal: unable to access 'https://github.com/x.git/': Could not resolve host: github.com",
      ),
    ).toContain('域名解析');
  });

  it('explains local repository problems', () => {
    expect(
      describeGitError('fatal: not a git repository (or any of the parent directories)'),
    ).toContain('Git 仓库');
    expect(
      describeGitError(
        "fatal: destination path '/x' already exists and is not an empty directory.",
      ),
    ).toContain('已存在');
  });

  it('falls back to the raw output when unrecognized', () => {
    expect(describeGitError(undefined)).toBe('未知的 Git 错误');
    expect(describeGitError('fatal: some weird error')).toBe('fatal: some weird error');
  });
});

describe('fetchReleases', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('rejects malformed release metadata instead of trusting the JSON cast', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => [{ ...releasePayload('v1'), assets: 'not-an-array' }],
      })),
    );
    await expect(fetchReleases(MIRRORS, 'SnowLuma/SnowLuma')).rejects.toThrow();
  });

  it('returns the parsed release list from the first successful mirror', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('https://ghproxy.net/')) {
        return {
          ok: true,
          status: 200,
          json: async () => [releasePayload('v1'), releasePayload('v2')],
        };
      }
      return { ok: false, status: 404, json: async () => null };
    });
    vi.stubGlobal('fetch', fetchMock);

    const releases = await fetchReleases(MIRRORS, 'SnowLuma/SnowLuma');
    expect(releases.map((r) => r.tag_name)).toEqual(['v1', 'v2']);
    expect(fetchMock.mock.calls.map((call) => call[0])).toContain(
      'https://ghproxy.net/https://api.github.com/repos/SnowLuma/SnowLuma/releases?per_page=20',
    );
  });

  it('throws when every mirror fails to fetch releases', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 503, json: async () => null })),
    );
    await expect(fetchReleases(MIRRORS, 'SnowLuma/SnowLuma')).rejects.toThrow(
      '所有镜像均无法获取 SnowLuma/SnowLuma 发行版列表',
    );
  });
});

describe('installGithubRelease', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('requests the latest release when version is "latest"', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url.includes('releases/latest')) {
          return { ok: true, status: 200, json: async () => releasePayload('v9') };
        }
        return { ok: false, status: 404, json: async () => null };
      }),
    );
    const result = await installGithubRelease(
      installContext('latest'),
      MIRRORS,
      'SnowLuma/SnowLuma',
      (release) => ({
        name: `${release.tag_name}.zip`,
        browser_download_url: 'https://example.com/x.zip',
        digest: `sha256:${EMPTY_SHA256}`,
      }),
      async () => true,
    );
    expect(result.version).toBe('v9');
    expect(urls.some((url) => url.includes('releases/latest'))).toBe(true);
  });

  it('requests the tagged release when a specific version is requested', async () => {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        urls.push(url);
        if (url.includes('releases/tags/v1.2.3')) {
          return { ok: true, status: 200, json: async () => releasePayload('v1.2.3') };
        }
        return { ok: false, status: 404, json: async () => null };
      }),
    );
    const result = await installGithubRelease(
      installContext('v1.2.3'),
      MIRRORS,
      'SnowLuma/SnowLuma',
      (release) => ({
        name: `${release.tag_name}.zip`,
        browser_download_url: 'https://example.com/x.zip',
        digest: `sha256:${EMPTY_SHA256}`,
      }),
      async () => true,
    );
    expect(result.version).toBe('v1.2.3');
    expect(urls.some((url) => url.includes('releases/tags/v1.2.3'))).toBe(true);
  });
});
