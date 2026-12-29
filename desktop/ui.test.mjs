import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const renderer = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');

async function openClient(hash, responses = {}) {
  const elements = new Map();
  const nav = [...html.matchAll(/data-route="([^"]+)"/g)].map((match) => ({
    dataset: { route: match[1] },
    classList: { toggle() {} },
    setAttribute() {},
    removeAttribute() {},
  }));
  const location = { hash };
  const requests = [];
  const fixtures = {
    '/api/bootstrap': { workspace: 'team', csrfToken: 'test-token' },
    '/api/workspaces': { items: [] },
    '/api/overview': { team: { name: '研发团队' }, counts: { skills: 3, scorers: 2, benchmarks: 1 } },
    '/api/skills': { team: [] },
    '/api/tags': { configured: true, items: [] },
    '/api/hooks': { teamHooks: [] },
    '/api/mcp': { servers: [] },
    '/api/models': { items: [] },
    '/api/doctor': { ok: true, checks: [{ name: 'CLI 可用', ok: true }] },
    ...responses,
  };
  const context = createContext({
    document: {
      addEventListener() {},
      querySelector(id) {
        if (!elements.has(id)) elements.set(id, {
          classList: { add() {}, remove() {}, toggle() {} },
          setAttribute() {},
          appendChild() {},
        });
        return elements.get(id);
      },
      querySelectorAll: () => nav,
      createElement: () => ({}),
    },
    window: { addEventListener() {} },
    location,
    history: { replaceState: (_state, _title, next) => { location.hash = next; } },
    async fetch(url) {
      requests.push(url);
      const payload = fixtures[url];
      assert.ok(payload, `没有为 ${url} 提供响应`);
      return { ok: !payload.code, json: async () => payload };
    },
    setTimeout() {},
  });
  await runInContext(renderer, context);
  return { elements, location, nav, requests };
}

test('用户工作台打开旧评分或评测地址时回到下发总览', async () => {
  for (const hash of ['#/scorers', '#/benchmarks']) {
    const client = await openClient(hash);
    assert.equal(client.location.hash, '#/overview');
    assert.deepEqual(client.nav.map((link) => link.dataset.route), ['overview', 'owned', 'discover', 'tags', 'more', 'team']);
    const view = client.elements.get('#view').innerHTML;
    assert.match(view, /下发总览/);
    assert.match(view, /标签订阅/);
    assert.match(view, /#\/owned\/hooks/);
    assert.doesNotMatch(view, /评分器|评测|scorers|benchmarks/);
    assert.ok(!client.requests.some((url) => /doctor|score|benchmark|jobs/.test(url)));
  }
});

test('原诊断和模型链接在相应页面打开并按需读取', async () => {
  const diagnostics = await openClient('#/doctor');
  assert.equal(diagnostics.location.hash, '#/team/diagnostics');
  assert.match(diagnostics.elements.get('#view').innerHTML, /CLI 可用/);
  assert.ok(diagnostics.requests.includes('/api/doctor'));

  const models = await openClient('#/models');
  assert.equal(models.location.hash, '#/more/models');
  assert.match(models.elements.get('#view').innerHTML, /没有模型配置/);
  assert.ok(models.requests.includes('/api/models'));
});

test('未初始化的作用域显示连接指引并禁用同步', async () => {
  const client = await openClient('#/tags', {
    '/api/overview': { code: 'NOT_INITIALIZED', message: '团队尚未初始化' },
  });
  assert.match(client.elements.get('#view').innerHTML, /尚未连接团队/);
  assert.match(client.elements.get('#view').innerHTML, /teamai init/);
  assert.equal(client.elements.get('#btn-sync').disabled, true);
});
