/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_WC_PROJECT_ID?: string;
  readonly VITE_WC_DAPP_URL?: string;
  readonly VITE_APP_CONNECT_APP_ID?: string;
  readonly VITE_APP_CONNECT_GROUP_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
