import { execFile } from 'node:child_process';
import { AppError, type FlyctlAdapter } from '@fly-monitor/shared';

const MAX_OUTPUT_BYTES = 1024 * 1024; // 1 MiB cap

export class NodeFlyctlAdapter implements FlyctlAdapter {
  private cachedVersion: string | null | undefined = undefined;
  private activeCount = 0;
  private readonly maxConcurrency: number;
  private readonly binaryPath: string;

  constructor(options?: { binaryPath?: string; maxConcurrency?: number; enabled?: boolean }) {
    this.binaryPath = options?.binaryPath ?? 'flyctl';
    this.maxConcurrency = options?.enabled === false ? 0 : Math.max(1, options?.maxConcurrency ?? 1);
  }

  get available(): boolean {
    return this.maxConcurrency > 0 && Boolean(this.cachedVersion);
  }

  async getVersion(timeoutMs = 5_000): Promise<string | null> {
    if (this.maxConcurrency === 0) {
      this.cachedVersion = null;
      return null;
    }
    if (this.cachedVersion !== undefined) return this.cachedVersion;
    try {
      const out = await this.runRaw(['version', '--json'], {}, timeoutMs);
      const parsed = JSON.parse(out) as { Version?: string };
      this.cachedVersion = parsed.Version ?? out.trim().slice(0, 64);
      return this.cachedVersion;
    } catch {
      this.cachedVersion = null;
      return null;
    }
  }

  async execJson<T = unknown>(args: string[], token: string, timeoutMs = 20_000): Promise<T> {
    if (this.maxConcurrency === 0) {
      throw new AppError('UNSUPPORTED_CAPABILITY', 'flyctl CLI adapter is disabled in this environment', 400);
    }
    if (this.activeCount >= this.maxConcurrency) {
      throw new AppError('BUDGET_EXCEEDED', 'flyctl concurrency budget reached; try again shortly', 429);
    }
    // Validate args strictly (no shell invocation; execFile passes argv directly)
    const safeArgs = [...args, '--json'];
    this.activeCount++;
    try {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        FLY_API_TOKEN: token,
        FLY_NO_UPDATE_CHECK: '1',
        NO_COLOR: '1',
      };
      const stdout = await this.runRaw(safeArgs, env, timeoutMs);
      return JSON.parse(stdout) as T;
    } finally {
      this.activeCount = Math.max(0, this.activeCount - 1);
    }
  }

  private runRaw(args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        this.binaryPath,
        args,
        { env, timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true },
        (err, stdout, stderr) => {
          if (err) {
            reject(new AppError('UPSTREAM_ERROR', `flyctl failed: ${stderr.trim() || err.message}`, 502));
            return;
          }
          resolve(stdout);
        },
      );
    });
  }
}
