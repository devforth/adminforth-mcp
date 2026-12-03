import type { IAdminForth } from 'adminforth';
import type { McpAuthSecretStore } from '../authSecretStore.js';
import type { ServerReadOnly } from '../serverReadOnly.js';
import { CONSENT_PAGE_PATH, type McpUrls } from '../urls.js';
import { McpOAuth } from './authorizationServer.js';
import { isLoopbackUrl } from './redirectUris.js';

export function setupOAuth(
  adminforth: IAdminForth,
  authSecretStore: McpAuthSecretStore,
  urls: McpUrls,
  consentPageFile: string,
  serverReadOnly: ServerReadOnly,
): McpOAuth {
  // OAuth sends codes and tokens through these endpoints, so they must be served over TLS (RFC 6749 §3.1);
  // plain http is left for a local admin panel.
  const origin = new URL(urls.adminPanelUrl);
  if (origin.protocol !== 'https:' && !isLoopbackUrl(origin)) {
    throw new Error(
      `AdminForthMcpPlugin: adminPanelOrigin must use https with OAuth sign-in, got "${origin.origin}"; `
      + 'http is allowed only for localhost and 127.0.0.1',
    );
  }

  adminforth.config.customization.customPages.push({
    path: CONSENT_PAGE_PATH,
    component: {
      file: consentPageFile,
      meta: { sidebarAndHeader: 'none', hideFromSearchEngines: true },
    },
  });

  return new McpOAuth(adminforth, authSecretStore, urls, serverReadOnly);
}
