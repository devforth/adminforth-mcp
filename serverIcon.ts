import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { AdminForthConfigCustomization } from 'adminforth';
import type { Icon } from '@modelcontextprotocol/server';

const CUSTOM_FILE_PREFIX = '@@/';
const ICON_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

export function loadServerIcon(
  { customComponentsDir, favicon, brandLogo }: AdminForthConfigCustomization,
  icon?: string,
): Icon | undefined {
  const iconFile = [icon, favicon, brandLogo].find((value) => value?.startsWith(CUSTOM_FILE_PREFIX)
    && (value === icon || ICON_MIME_TYPES[extname(value).toLowerCase()]));
  if (!iconFile) return undefined;
  const mimeType = ICON_MIME_TYPES[extname(iconFile).toLowerCase()];
  if (!mimeType) {
    throw new Error(
      `AdminForthMcpPlugin: icon "${iconFile}" must be one of ${Object.keys(ICON_MIME_TYPES).join(', ')} files`,
    );
  }
  const content = readFileSync(resolve(customComponentsDir!, iconFile.slice(CUSTOM_FILE_PREFIX.length)));
  return { src: `data:${mimeType};base64,${content.toString('base64')}`, mimeType };
}
