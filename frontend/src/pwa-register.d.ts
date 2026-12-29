declare module 'virtual:pwa-register' {
  import type { RegisterSWOptions } from 'vite-plugin-pwa/types';
  export type { RegisterSWOptions };
  export function registerSW(_options?: RegisterSWOptions): (_reloadPage?: boolean) => Promise<void>;
}

declare const __BASE_PATH__: string;
/** Set by the build (frontend/vite.config.js). */
declare var VOLODYSLAV_BUILD: { browserOnly: boolean, version: string, base?: string } | undefined;
