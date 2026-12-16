async (page) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  page.setDefaultTimeout(6000);
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const appRow = (name) => ({
    id: name, account_id: 'account-' + name, org_slug: 'test', app_name: name,
    status: 'running', machine_count: 1, running_machine_count: 1,
    current_image: `docker-hub-mirror.fly.io/sample/${name}${name === 'beta' ? ':dev' : ''}@sha256:${'a'.repeat(64)}`, regions: [],
  });
  await page.addInitScript(() => {
    const fetchOriginal = window.fetch.bind(window);
    window.pendingAppsRequests = {};
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href);
      const match = url.pathname.match(/^\/api\/v1\/apps\/(alpha|beta)(\/deployments)?$/);
      if (!match) return fetchOriginal(input, init);
      const key = match[1] + (match[2] || '');
      const body = await new Promise(resolve => { window.pendingAppsRequests[key] = resolve; });
      return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
    };
  });
  let savedUpdateTag;
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/v1/apps/alpha/image-update-tag' && route.request().method() === 'PUT') {
      const body = route.request().postDataJSON();
      assert(body.accountId === 'account-alpha', 'The update tag must target the selected account');
      savedUpdateTag = body.tag;
      await route.fulfill({ json: { imageUpdateTag: body.tag } });
      return;
    }
    const bodies = {
      '/api/v1/auth/status': { initialized: true, authenticated: true, user: { username: 'test', role: 'admin' } },
      '/api/v1/apps': { items: [appRow('alpha'), appRow('beta')] },
      '/api/v1/accounts': { items: [] },
    };
    await route.fulfill({ json: bodies[path] ?? {} });
  });
  const waitFor = (key) => page.waitForFunction(key => Boolean(window.pendingAppsRequests[key]), key);
  const release = async (key, body) => {
    await waitFor(key);
    await page.evaluate(({ key, body }) => {
      window.pendingAppsRequests[key](body);
      delete window.pendingAppsRequests[key];
    }, { key, body });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  const detail = (name) => ({
    app: appRow(name),
    machines: [{ machine_id: `${name}-machine`, name, state: 'started', region: 'iad', health_status: 'passing' }],
    volumes: [], deployments: [],
  });
  const verifyPullDialog = async (imageLabel) => {
    await page.getByRole('button', { name: 'Pull Latest Image & Redeploy', exact: true }).first().click();
    const dialog = page.getByRole('dialog', { name: 'Pull Latest Image & Redeploy' });
    assert(!(await dialog.textContent()).includes('@sha256:'), 'Pull confirmation should omit the digest');
    assert(await dialog.getByText(imageLabel, { exact: true }).isVisible(), 'Pull confirmation should show the image tag');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  };
  const row = (name) => page.getByRole('row').filter({ hasText: name });
  const tab = () => page.getByRole('button', { name: /^(Deployments|部署记录)/ });
  const origin = 'http://127.0.0.1:45271';
  await page.route(origin + '/__apps-regression', route => route.fulfill({
    contentType: 'text/html',
    body: `<div id="root"></div><script type="module">
      import RefreshRuntime from '/@react-refresh';
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => type => type;
      window.__vite_plugin_react_preamble_installed__ = true;
      const [{default: React}, {default: ReactDOM}, {AppsPage}, {ConfirmProvider}] = await Promise.all([
        import('/node_modules/.vite/deps/react.js'),
        import('/node_modules/.vite/deps/react-dom_client.js'),
        import('/src/pages/AppsPage.tsx'),
        import('/src/components/ui/ConfirmDialog.tsx')
      ]);
      ReactDOM.createRoot(document.querySelector('#root')).render(React.createElement(ConfirmProvider, null, React.createElement(AppsPage, {locale: 'en'})));
    </script>`,
  }));
  await page.goto(origin + '/__apps-regression');
  await row('alpha').click();
  await waitFor('alpha');
  await row('beta').click();
  await release('beta', detail('beta'));
  await release('alpha', detail('alpha'));
  assert(await page.getByRole('heading', { name: 'beta', exact: true }).isVisible(), 'Late alpha detail replaced beta');
  assert((await page.locator('.drawer-subtitle').textContent()) === 'test · docker-hub-mirror.fly.io/sample/beta:dev', 'Tagged image subtitle should omit its digest');
  await verifyPullDialog('docker-hub-mirror.fly.io/sample/beta:dev');

  await row('alpha').click();
  await release('alpha', detail('alpha'));
  assert((await page.locator('.drawer-subtitle').textContent()) === 'test · docker-hub-mirror.fly.io/sample/alpha (no tag recorded)', 'Digest-only image subtitle should show that no tag is recorded');
  await verifyPullDialog('docker-hub-mirror.fly.io/sample/alpha (no tag recorded)');
  await tab().click();
  await waitFor('alpha/deployments');
  await page.getByLabel('Image update tag', { exact: true }).fill('latest');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Save', exact: true }).waitFor();
  assert(savedUpdateTag === 'latest', 'The tag should be saved through the settings API');
  await verifyPullDialog('docker-hub-mirror.fly.io/sample/alpha:latest');
  await row('beta').click();
  await release('beta', detail('beta'));
  await tab().click();
  await release('beta/deployments', {
    remote: [], remoteAvailable: true, remoteNote: null,
    local: [{ id: 'beta-deploy', previous_image_ref: 'beta:previous', status: 'succeeded' }],
  });
  await release('alpha/deployments', {
    remote: [], remoteAvailable: true, remoteNote: null,
    local: [{ id: 'alpha-deploy', previous_image_ref: 'alpha:previous', status: 'succeeded' }],
  });
  assert(await page.getByRole('button', { name: /beta:previous/ }).isVisible(), 'Beta rollback candidate disappeared');
  assert(await page.getByRole('button', { name: /alpha:previous/ }).count() === 0, 'Late alpha history leaked into beta');
  return 'Both out-of-order responses preserved beta selection and rollback';
}
