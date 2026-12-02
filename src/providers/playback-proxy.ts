import { app, type ProxyConfig, type Session } from 'electron';

import * as config from '@/config';
import {
  defaultAuthProxyConfig,
  type AuthProxyConfig,
} from '@/plugins/auth-proxy-adapter/config';

const authAdapter = () => ({
  ...defaultAuthProxyConfig,
  ...config.plugins.getOptions<AuthProxyConfig>('auth-proxy-adapter'),
});

export function readProxyAddress(input: string) {
  const address = input.trim();
  if (!address) return '';

  const url = URL.parse(
    address.includes('://') ? address : `http://${address}`,
  );
  if (
    !url?.hostname ||
    /[=,;]/.test(url.hostname) ||
    !['http:', 'https:', 'socks4:', 'socks5:'].includes(url.protocol) ||
    (url.pathname && url.pathname !== '/') ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  if (
    (url.username || url.password) &&
    (url.protocol !== 'socks5:' || !authAdapter().enabled)
  ) {
    return null;
  }
  const credentials =
    url.username || url.password ? `${url.username}:${url.password}@` : '';
  return `${url.protocol}//${credentials}${url.host}`;
}

export function playbackProxyConfig(address: string): ProxyConfig {
  const adapter = authAdapter();
  let proxyRules = address.trim();
  if (adapter.enabled && /^socks[45]:\/\//i.test(proxyRules)) {
    const host =
      adapter.hostname.includes(':') && !adapter.hostname.startsWith('[')
        ? `[${adapter.hostname}]`
        : adapter.hostname;
    proxyRules = `socks5://${host}:${adapter.port}`;
  }
  return proxyRules
    ? { mode: 'fixed_servers', proxyRules }
    : { mode: 'system' };
}

export async function applyPlaybackProxy(session: Session, address: string) {
  const settings = playbackProxyConfig(address);
  await app.setProxy(settings);
  await session.setProxy(settings);
  await session.closeAllConnections();
}
