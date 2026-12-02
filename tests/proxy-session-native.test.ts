import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import {
  createServer as createSocksServer,
  type Server as TcpServer,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  _electron,
  expect,
  test,
  type ElectronApplication,
} from '@playwright/test';

async function listen(server: Server | TcpServer) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  return address.port;
}

async function changeProxy(app: ElectronApplication, address: string) {
  const opening = app.waitForEvent('window', {
    predicate: (page) => !page.url().startsWith('devtools:'),
    timeout: 4000,
  });
  await app.evaluate(({ BrowserWindow, Menu }) => {
    const menu = Menu.getApplicationMenu();
    const find = (
      items: Electron.MenuItem[],
    ): Electron.MenuItem | undefined => {
      for (const item of items) {
        if (item.label === 'Set proxy') return item;
        const child = item.submenu && find(item.submenu.items);
        if (child) return child;
      }
    };
    const proxy = find(menu?.items ?? []);
    if (!proxy) throw new Error('Proxy menu item not found');
    void proxy.click(
      proxy,
      BrowserWindow.getAllWindows()[0],
      {} as Electron.Event,
    );
  });
  const prompt = await opening;
  await prompt.locator('#data').fill(address, { timeout: 4000 });
  const closing = prompt.waitForEvent('close', { timeout: 3000 });
  // Submitting closes the prompt synchronously. Let the evaluation return first.
  await prompt.locator('form').evaluate((form: HTMLFormElement) => {
    setTimeout(() => form.requestSubmit(), 0);
  });
  await closing;
}

function socksFixture(observer?: (credentials: string) => void) {
  return createSocksServer((socket) => {
    socket.on('error', () => {});
    const connect = () =>
      socket.once('data', (request) => {
        const hostname = request.subarray(5, 5 + request[4]).toString();
        if (request[3] !== 3 || hostname !== 'pear-proxy.test') {
          socket.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]));
          return;
        }
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        socket.once('data', () => {
          socket.end(
            'HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nProxy fixture',
          );
        });
      });
    socket.once('data', (greeting) => {
      const method = observer ? 2 : 0;
      if (greeting[0] !== 5 || !greeting.subarray(2).includes(method)) {
        socket.end(Buffer.from([5, 255]));
        return;
      }
      socket.write(Buffer.from([5, method]));
      if (!observer) {
        connect();
        return;
      }
      socket.once('data', (auth) => {
        const userEnd = 2 + auth[1];
        observer(
          auth.subarray(2, userEnd).toString() +
            ':' +
            auth.subarray(userEnd + 1).toString(),
        );
        socket.write(Buffer.from([1, 0]));
        connect();
      });
    });
  });
}

for (const mode of [
  'http-menu',
  'http-startup',
  'socks-menu',
  'socks-auth-menu',
]) {
  test(`routes the Electron window through a real proxy (${mode})`, async () => {
    const saved = mode === 'http-startup';
    const socks = mode.startsWith('socks-');
    const auth = mode === 'socks-auth-menu';
    const profile = await mkdtemp(join(tmpdir(), 'pear-proxy-test-'));
    const origin = createServer((_req, res) => res.end('Direct fixture'));
    const proxy = createServer((_req, res) => res.end('Proxy fixture'));
    const authAttempts: string[] = [];
    const upstream = socks
      ? socksFixture(auth ? (value) => authAttempts.push(value) : undefined)
      : null;
    let app: ElectronApplication | undefined;
    try {
      const originPort = await listen(origin);
      const proxyPort = await listen(proxy);
      const portReservation = createServer();
      const adapterPort = auth ? await listen(portReservation) : 0;
      if (auth)
        await new Promise<void>((resolve) =>
          portReservation.close(() => resolve()),
        );
      const proxyAddress = upstream
        ? `socks5://${auth ? 'test%2Duser:test%40pw@' : ''}127.0.0.1:${await listen(upstream)}`
        : `http://127.0.0.1:${proxyPort}`;
      await writeFile(
        join(profile, 'config.json'),
        JSON.stringify({
          url: `http://pear-proxy.test:${originPort}/music`,
          options: {
            autoUpdates: false,
            language: 'en',
            proxy: saved ? proxyAddress : '',
            restartOnConfigChanges: false,
          },
          plugins: {
            adblocker: { enabled: false },
            'auth-proxy-adapter': { enabled: auth, port: adapterPort },
          },
        }),
      );
      const executablePath = process.env.PEAR_PROXY_TEST_EXECUTABLE;
      app = await _electron.launch({
        executablePath,
        args: [
          ...(executablePath ? [] : ['.']),
          `--user-data-dir=${profile}`,
          '--host-resolver-rules=MAP pear-proxy.test 127.0.0.1',
        ],
        env: { ...process.env, NODE_ENV: 'test' },
      });
      const player = await app.firstWindow();
      if (saved) {
        await expect(player.locator('body')).toHaveText('Proxy fixture');
      } else {
        await expect(player.locator('body')).toHaveText('Direct fixture');
        await changeProxy(app, proxyAddress);
        await expect(player.locator('body')).toHaveText('Proxy fixture');
        if (auth) expect(authAttempts).toContain('test-user:test@pw');
        await changeProxy(app, '');
        await expect(player.locator('body')).toHaveText('Direct fixture');
      }
    } finally {
      await app?.close();
      origin.closeAllConnections();
      proxy.closeAllConnections();
      origin.close();
      proxy.close();
      upstream?.close();
      await rm(profile, { recursive: true, force: true });
    }
  });
}
