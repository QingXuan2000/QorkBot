import { randomUUID } from 'node:crypto';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { qorkbotAdminBridge } from './vite-admin-bridge.ts';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const gatewayUrl = env.QORKBOT_GATEWAY_URL?.trim() || 'http://127.0.0.1:4317';
  const port = Number(env.QORKBOT_WEB_PORT || 4319);
  const previewPort = Number(env.QORKBOT_WEB_PREVIEW_PORT || 4320);
  // One token per server start: the bridge rejects any request that does not carry it.
  const adminBridgeToken = env.QORKBOT_ADMIN_BRIDGE_TOKEN?.trim() || randomUUID();

  return {
    plugins: [
      react(),
      qorkbotAdminBridge({
        preview: env.QORKBOT_ADMIN_BRIDGE === '1',
        env: { ...env, QORKBOT_ADMIN_BRIDGE_TOKEN: adminBridgeToken },
      }),
    ],
    define: {
      __QORKBOT_ADMIN_BRIDGE_TOKEN__: JSON.stringify(adminBridgeToken),
    },
    server: {
      host: '127.0.0.1',
      port,
      strictPort: true,
      watch: {
        usePolling: process.cwd().startsWith('/mnt/'),
        interval: 300,
      },
      proxy: {
        '/api': {
          target: gatewayUrl,
          changeOrigin: false,
          ws: true,
        },
      },
    },
    preview: {
      host: '127.0.0.1',
      port: previewPort,
      strictPort: true,
    },
    build: {
      target: 'es2022',
      rolldownOptions: {
        output: {
          codeSplitting: {
            groups: [
              { name: 'react-runtime', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            ],
          },
        },
      },
    },
  };
});
