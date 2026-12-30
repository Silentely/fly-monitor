import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

function resolveBuildMeta() {
  let version = process.env.APP_VERSION?.trim() || '';
  if (!version) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8')) as { version?: string };
      version = pkg.version ?? '1.0.0';
    } catch {
      version = '1.0.0';
    }
  }

  let gitCommit = process.env.GIT_COMMIT?.trim() || process.env.GITHUB_SHA?.trim()?.slice(0, 7) || '';
  if (!gitCommit) {
    try {
      gitCommit = execSync('git rev-parse --short HEAD', { cwd: resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim();
    } catch {
      gitCommit = 'local';
    }
  }

  const buildTime = process.env.BUILD_TIME?.trim() || new Date().toISOString();
  return { version, gitCommit, buildTime };
}

const buildMeta = resolveBuildMeta();

export default defineConfig({
  plugins: [react()],
  define: {
    __APP_VERSION__: JSON.stringify(buildMeta.version),
    __GIT_COMMIT__: JSON.stringify(buildMeta.gitCommit),
    __BUILD_TIME__: JSON.stringify(buildMeta.buildTime),
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8080',
      '/healthz': 'http://127.0.0.1:8080',
      '/readyz': 'http://127.0.0.1:8080',
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) {
            return 'react';
          }
          if (/[\\/]node_modules[\\/]lucide-react[\\/]/.test(id)) {
            return 'icons';
          }
          if (/[\\/]node_modules[\\/](motion|motion-dom|motion-utils|framer-motion)[\\/]/.test(id)) {
            return 'motion';
          }
          if (/[\\/]node_modules[\\/]@dnd-kit[\\/]/.test(id)) {
            return 'dnd';
          }
          if (/[\\/]node_modules[\\/](@number-flow|number-flow)[\\/]/.test(id)) {
            return 'number-flow';
          }
          if (/[\\/]src[\\/]lib[\\/]i18n\.ts$/.test(id)) {
            return 'i18n';
          }
          return undefined;
        },
      },
    },
  },
});
