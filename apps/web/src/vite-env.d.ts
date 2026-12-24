/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_QORKBOT_GATEWAY_URL?: string;
  readonly VITE_QORKBOT_API_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

/** Injected by `define` in vite.config.ts so the Admin bridge can authenticate this bundle. */
declare const __QORKBOT_ADMIN_BRIDGE_TOKEN__: string;
