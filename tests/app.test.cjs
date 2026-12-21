'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const api = require('../api-client.js');

const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const app = html.match(/<script>([\s\S]+?)<\/script>/)[1];

function loadApp(fetchImpl, initialStorage = {}) {
  const elements = new Map();
  const storage = new Map(Object.entries(initialStorage));
  const thunks = new Map();
  let frame = 0;
  let download;
  function element(id = Symbol()) {
    if (elements.has(id)) return elements.get(id);
    const classes = new Set();
    const node = {
      value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, style: {},
      click() {}, listeners: {}, querySelector: element,
      addEventListener(type, listener) { this.listeners[type] = listener; },
      setAttribute(name, value) { this[name] = String(value); },
      classList: {
        add: c => classes.add(c), remove: c => classes.delete(c),
        toggle: (c, force) => force ? classes.add(c) : classes.delete(c),
        contains: c => classes.has(c),
      },
      replaceChildren(...children) { this.children = children; },
      append(...children) { this.children = [...(this.children || []), ...children]; },
    };
    elements.set(id, node);
    return node;
  }
  const context = vm.createContext({
    DebaoApi: { ...api, request: (config, options) => api.request(config, { ...options, fetchImpl }) },
    document: {
      getElementById: element, createElement: () => element(), querySelectorAll: () => [],
    },
    localStorage: {
      getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    setTimeout: () => 0, AbortController, Blob, confirm: () => true,
    URL: { createObjectURL(blob) { download = blob; return 'blob:test'; }, revokeObjectURL() {} },
    requestAnimationFrame(fn) { thunks.set(++frame, fn); return frame; },
    cancelAnimationFrame(id) { thunks.delete(id); },
  });
  const run = script => vm.runInContext(script, context);
  // Keep the real application initialization and configure a fictitious provider.
  run(app);
  element('apiEndpoint').value = 'https://example.test/v1';
  element('apiKey').value = 'fake-only';
  element('apiModel').value = 'mock-model';
  return { run, element, thunks, storage, download: () => download };
}

const article = text => Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }] });

test('cold start previews four roles, search retains the selected role and expansion reveals all', () => {
  const ui = loadApp();
  const list = ui.element('personaList');
  const count = () => (list.innerHTML.match(/data-persona-index=/g) || []).length;
  assert.equal(count(), 4);
  assert.deepEqual([...ui.storage.keys()], ['geoworkshop_data_version']);
  ui.run('togglePersonaList()');
  assert.equal(count(), ui.run('STORES.nanjiao.personas.length'));
  assert.equal(ui.element('personaMoreBtn')['aria-expanded'], 'true');
  ui.run('selectPersona(5); togglePersonaList()');
  assert.equal(count(), 4);
  assert.match(list.innerHTML, /data-persona-index="5" aria-pressed="true"/);
  const search = value => ui.element('personaSearch').listeners.input({ target: { value } });
  search(ui.run('STORES.nanjiao.personas[0].name'));
  assert.match(list.innerHTML, /data-persona-index="0"/);
  search('no-match-anywhere');
  assert.equal(count(), 1);
  assert.match(ui.element('personaCount').textContent, /0 \/ 0.*保留已选/);
});

test('startup defers advanced sections and inactive mode, and batch length drives the token budget', async () => {
  const budgets = [];
  const ui = loadApp(async (_, options) => {
    budgets.push(JSON.parse(options.body).max_tokens);
    return article('批量正文');
  });
  for (const id of ['competitorList', 'knowledgePickArea', 'batchStyleSelector', 'batchLengthChips']) {
    assert.equal(ui.element(id).innerHTML, '');
  }
  for (const id of ['competitorOptions', 'knowledgeOptions']) {
    const section = ui.element(id);
    section.open = true;
    section.listeners.toggle();
  }
  assert.ok(ui.element('competitorList').innerHTML);
  assert.ok(ui.element('knowledgePickArea').innerHTML);
  ui.run("setGenerationMode('batch'); selectLength('long')");
  assert.ok(ui.element('batchStyleSelector').innerHTML);
  assert.match(ui.element('batchLengthChips').innerHTML, /aria-pressed="true"/);
  assert.equal(ui.element('generateBtn').hidden, true);
  assert.equal(ui.element('batchGenerateBtn').hidden, false);
  assert.equal(ui.element('batchAction').textContent, '生成 5 篇文章');
  await ui.run('generateBatch()');
  assert.deepEqual(budgets, Array(5).fill(ui.run('TOKEN_BUDGET.long')));
  ui.run("setGenerationMode('single')");
  assert.equal(ui.element('lengthChips').innerHTML, ui.element('batchLengthChips').innerHTML);
  assert.match(ui.element('reviewContext').textContent, /批量/);
});

test('scene and platform updates leave roles and the completed article in place', async () => {
  const ui = loadApp(async () => article('保留正文'));
  await ui.run('selectPersona(0); selectSceneByIndex(0); generateArticle()');
  const before = ui.element('reviewContext').textContent;
  for (const [id, property] of [['personaList', 'innerHTML'], ['resultArea', 'textContent']]) {
    Object.defineProperty(ui.element(id), property, { writable: false });
  }
  ui.run('selectSceneByIndex(1); selectStyleByIndex(1)');
  assert.equal(ui.element('resultArea').textContent, '保留正文');
  assert.equal(ui.element('reviewContext').textContent, before);
  ui.run("setGenerationMode('batch')");
  assert.match(ui.element('reviewContext').textContent, /单篇/);
});

test('older custom roles survive migration without duplicating built-in roles', () => {
  const custom = { name: '手动添加', tagline: '已保存角色' };
  const ui = loadApp(undefined, { geoworkshop_personas: JSON.stringify({ nanjiao: [custom] }) });
  const roles = JSON.parse(ui.storage.get('geoworkshop_personas')).nanjiao;
  assert.deepEqual(roles[0], custom);
  assert.equal(roles.length, ui.run('buildDefaultStoreData().nanjiao.personas.length') + 1);
  const reopened = loadApp(undefined, Object.fromEntries(ui.storage));
  assert.equal(reopened.run('STORES.nanjiao.personas.length'), roles.length);
});

test('cancelled API changes are discarded and unrelated edits do not overwrite the saved endpoint', () => {
  const ui = loadApp();
  ui.run('saveApiSettings()');
  const endpoint = ui.element('apiEndpoint').value;
  ui.element('apiEndpoint').value = 'https://other.test/v1';
  ui.run('saveToStorage(); cancelApiSettings()');
  assert.equal(ui.element('apiEndpoint').value, endpoint);
  assert.equal(ui.element('apiState').textContent, 'API 已配置');
});

test('single generation renders article with original store and cleans up controls', async () => {
  const ui = loadApp(async () => article('## 标题\n南郊正文\n#广州得宝月子中心 #得宝月子中心南郊店 #番禺月子中心'));
  const pending = ui.run("selectedPersona=0;selectedScene='决策场景'; generateArticle()");
  assert.equal(ui.element('generateBtn').disabled, true);
  ui.run("currentStore='debao'; selectedLength='long'; renderAll()");
  await pending;
  assert.match(ui.element('resultArea').textContent, /南郊正文/);
  assert.equal(ui.element('generateBtn').disabled, false);
  assert.equal(ui.element('cancelBtn').hidden, true);
  assert.equal(ui.thunks.size, 0);
  assert.match(ui.element('generationStatus').textContent, /文章生成完成.*总耗时/);
  assert.match(ui.element('checkList').children[0].textContent, /南郊店/);
  assert.match(ui.element('checkList').children[2].textContent, /3 个/);
});

test('an empty result no longer reports success, and settings test gives a diagnosis', async () => {
  const ui = loadApp(async () => article(''));
  await ui.run("selectedPersona=0; selectedScene='决策场景'; generateArticle()");
  assert.match(ui.element('generationStatus').textContent, /生成未完成.*没有返回可用的正文/);
  assert.equal(ui.element('resultArea').textContent, '');
  assert.equal(ui.element('batchGenerateBtn').disabled, false);
  await ui.run('testApiConnection()');
  assert.match(ui.element('apiTestStatus').textContent, /连接未通过/);
  assert.equal(ui.element('apiTestBtn').disabled, false);
});

test('a failed retry without partial content preserves the previous draft', async () => {
  let calls = 0;
  const ui = loadApp(async () => article(calls++ ? '' : '保留此稿'));
  await ui.run("selectedPersona=0; selectedScene='决策场景'; generateArticle()");
  await ui.run('regenerate()');
  assert.match(ui.element('generationStatus').textContent, /生成未完成.*仍为上一次的结果/);
  assert.equal(ui.element('resultArea').textContent, '保留此稿');
});

test('batch bad credentials stop the rest with an honest failed count', async () => {
  let attempts = 0;
  const ui = loadApp(async () => { attempts++; return new Response('', { status: 401 }); });
  await ui.run('generateBatch()');
  assert.equal(attempts, 1);
  assert.match(ui.element('generationStatus').textContent, /收到 0\/5 篇，失败 1 篇，未完成或未发送 4 篇.*HTTP 401/);
  assert.equal(ui.element('batchGenerateBtn').disabled, false);
  assert.equal(ui.element('resultArea').textContent, '');
});

test('batch starts after a probe, limits concurrency to two and keeps original store and template', async () => {
  let count = 0;
  let active = 0;
  let peak = 0;
  const prompts = [];
  const ui = loadApp(async (url, { body }) => {
    prompts.push(JSON.parse(body).messages[0].content);
    const index = ++count;
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setTimeout(resolve, index % 2 ? 16 : 4));
    active--;
    return article('第 ' + index + ' 段正文');
  });
  const task = ui.run("STORES.nanjiao.promptTemplate='自定义模板'; generateBatch()");
  ui.run("currentStore='debao'; selectedLength='long'; selectedScene='新选择'; renderAll()");
  await task;
  assert.equal(count, 5);
  assert.equal(peak, 2);
  assert.ok(prompts.every(prompt => prompt.includes('得宝月子中心南郊店') && prompt.includes('自定义模板')));
  assert.equal(ui.run('selectedScene'), '新选择');
  assert.match(ui.element('generationStatus').textContent, /收到 5\/5 篇，失败 0 篇/);
  assert.match(ui.element('resultArea').textContent, /第 1 篇[\s\S]+第 5 篇/);
});

test('cancelling batch does not schedule new calls and recovers buttons', async () => {
  let count = 0;
  const ui = loadApp((url, { signal }) => {
    count++;
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  });
  const task = ui.run('generateBatch()');
  ui.run('cancelGeneration()');
  await task;
  assert.equal(count, 1);
  assert.match(ui.element('generationStatus').textContent, /已停止批量生成/);
  assert.equal(ui.element('retryBtn').disabled, false);
});

test('startup recovers from damaged saved JSON and exports without API key', async () => {
  const ui = loadApp(async () => article('正文'), {
    geoworkshop_competitors: '{bad',
    geoworkshop_knowledge: 'null',
    geoworkshop_data_version: '3',
  });
  ui.run('exportConfig()');
  const backup = JSON.parse(await ui.download().text());
  assert.equal(backup.api.key, undefined);
  assert.equal(backup.api.model, 'mock-model');
  assert.ok(Array.isArray(backup.stores.nanjiao.competitors));
});

test('batch entries retain their status, and retry sends only the chosen original prompt', async () => {
  const prompts = [];
  const ui = loadApp(async (url, { body }) => {
    prompts.push(JSON.parse(body).messages[0].content);
    return article(prompts.length === 2 ? '' : '正文 ' + prompts.length);
  });
  await ui.run('generateBatch()');
  assert.equal(prompts.length, 5);
  assert.equal(ui.run('lastBatchReview.tasks[1].status'), 'failed');
  assert.match(ui.element('batchReview').children[1].children[0].textContent, /第 2 篇.*失败/);
  ui.run("currentStore='debao'; selectedLength='long'");
  await ui.run('retryBatchArticle(1)');
  assert.equal(prompts.length, 6);
  assert.equal(prompts[5], prompts[1]);
  assert.equal(ui.run('lastBatchReview.tasks[1].status'), 'done');
  assert.match(ui.element('resultArea').textContent, /正文 1[\s\S]+正文 6[\s\S]+正文 5/);
});

test('local draft restores articles and statuses without credentials or prompts', async () => {
  const ui = loadApp(async () => article('可恢复的文章'));
  await ui.run('generateBatch()');
  ui.run('saveDraft()');
  const json = ui.storage.get('geoworkshop_article_draft');
  const draft = JSON.parse(json);
  assert.equal(draft.entries.length, 5);
  assert.doesNotMatch(json, /fake-only|mock-model|example\.test|"prompt":/);
  const reopened = loadApp(async () => article('never used'), { geoworkshop_article_draft: json });
  reopened.run('restoreDraft()');
  assert.match(reopened.element('resultArea').textContent, /可恢复的文章/);
  assert.equal(reopened.element('batchReview').children.length, 5);
  assert.equal(reopened.run('lastBatchReview.tasks[0].prompt'), undefined);
  reopened.run('deleteDraft()');
  assert.equal(reopened.storage.has('geoworkshop_article_draft'), false);
  assert.match(reopened.element('resultArea').textContent, /可恢复的文章/);
});
