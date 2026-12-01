const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createApplication } = require('../dist/apps/game-api/main');
const { createUnifiedApplication } = require('../dist/apps/game-api/unified-main');

for (const unified of [true, false]) {
  test((unified ? 'unified' : 'standalone') + ' checks site membership without opening a realm', async () => {
    const calls = [];
    let status = 200;
    let result = { needsAccountSetup: true, identity: { id: 'private-id', username: 'New player' } };
    const upstream = createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push({ method: req.method, path: req.url, cookie: req.headers.cookie, body: JSON.parse(body) });
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    const options = { port: 0, database: ':memory:', identityBaseUrl: 'http://127.0.0.1:' + upstream.address().port };
    let app;
    try {
      app = unified ? await createUnifiedApplication(options) : await createApplication({ ...options, sandbox: true, authSandbox: false, tickMs: 60000 });
      const check = async (headers = {}) => {
        const response = await fetch(app.url + '/api/v2/auth/site-status', {
          method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'rgp-role-US=private-role; sid=synthetic', ...headers },
          body: JSON.stringify({ create: true, market: 'HK' }),
        });
        assert.equal(response.headers.get('cache-control'), 'no-store');
        assert.equal(response.headers.get('set-cookie'), null);
        return { status: response.status, data: await response.json() };
      };
      assert.equal((await check({ Cookie: '' })).status, 401);
      assert.equal((await check({ Origin: 'https://other.invalid' })).status, 401);
      assert.equal(calls.length, 0);
      assert.deepEqual(await check(), { status: 200, data: { needsAccountSetup: unified, name: 'New player', ...(!unified ? {mayLinkGameAccount:true} : {}) } });
      for (const failureStatus of [401, 429, 503]) {
        status = failureStatus;
        result = { message: 'fixture' };
        assert.equal((await check()).status, status);
      }
      status = 200;
      result = {};
      assert.equal((await check()).status, 503);
      result = { token: 'private-access-token', user: { id: 'private-id', username: 'Returning player' } };
      assert.deepEqual(await check(), { status: 200, data: { needsAccountSetup: false, name: 'Returning player' } });
      assert.equal(calls.length, 6);
      for (const lookup of calls) {
        assert.deepEqual(lookup, { method: 'POST', path: '/api/auth/site-session', cookie: 'sid=synthetic', body: { create: false } });
      }
      if (!unified) assert.equal(Object.values(app.game.world.accounts).filter(account => account.actor === 'player').length, 0);
    } finally {
      if (app) await app.close();
      upstream.closeAllConnections();
      await new Promise(resolve => upstream.close(resolve));
    }
  });
}
