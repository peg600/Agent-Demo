import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import vue from '@vitejs/plugin-vue';

const projectRoot = fileURLToPath(new URL('../..', import.meta.url));

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, projectRoot, ['API_HOST', 'API_PORT', 'WEB_PORT']);
  const host = env.API_HOST || '127.0.0.1';
  const authority = host.includes(':') ? '[' + host + ']' : host;
  const target = 'http://' + authority + ':' + (env.API_PORT || '3001');

  return {
    plugins: [vue()],
    // Keep the daily and integration optimizers independent.
    cacheDir: process.env.GARD_E2E_DATABASE_URL
      ? 'node_modules/.vite-e2e'
      : 'node_modules/.vite-' + (env.WEB_PORT || '5173'),
    envDir: projectRoot,
    server: {
      host: '127.0.0.1',
      port: Number(env.WEB_PORT || 5173),
      strictPort: true,
      fs: {
        strict: true,
        allow: ['apps/web', 'packages/contracts', 'node_modules'].map((dir) =>
          fileURLToPath(new URL('../../' + dir, import.meta.url)),
        ),
        deny: [
          '.env',
          '.env.*',
          '*.{crt,pem,env,key,dump}',
          '**/.git/**',
          '**/.local/**',
          '**/backups/**',
        ],
      },
      proxy: { '/api': { target }, '/health': { target } },
    },
    preview: { host: '127.0.0.1', port: 4173, strictPort: true },
  };
});
