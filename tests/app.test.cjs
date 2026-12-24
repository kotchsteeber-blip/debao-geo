'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const crypto = require('node:crypto');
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
    DebaoApi: { ...api, request: (config, options) => api.request(config, { ...options, fetchImpl }),
      listModels: (config, options) => api.listModels(config, { ...options, fetchImpl }) },
    document: {
      getElementById: element, createElement: () => element(), querySelectorAll: () => [],
    },
    localStorage: {
      getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    setTimeout: () => 0, AbortController, Blob, crypto, confirm: () => true,
    URL: { createObjectURL(blob) { download = blob; return 'blob:test'; }, revokeObjectURL() {} },
    requestAnimationFrame(fn) { thunks.set(++frame, fn); return frame; },
    cancelAnimationFrame(id) { thunks.delete(id); },
  });
  const run = script => vm.runInContext(script, context);
  run(app);
  const profile = (name = '测试默认', endpoint = 'https://example.test/v1', key = 'fake-only', model = 'mock-model', mode = 'stream', token = 'max_tokens') => {
    run('editApiProfile("")');
    Object.entries({apiProfileName:name, apiEndpoint:endpoint, apiKey:key, apiModel:model, apiResponseMode:mode, apiTokenField:token})
      .forEach(([id, value]) => { element(id).value = value; });
    run('saveApiSettings()');
    return run('activeApiId');
  };
  if (fetchImpl && !run('activeApiId')) profile();
  return { run, element, profile, thunks, storage, download: () => download,
    enablePlanner:()=>{context.DebaoEditorial={planPersona:require('../editorial.js').planPersona};} };
}

const article = (text, finish_reason='stop') => Response.json({ choices: [{ message: { content: text }, finish_reason }] });
const complete = (text='参考正文', size=540) => '标题\n'+text+'。'+'核对门店公示服务清单再预约。'.repeat(100).replace(/[。]/g,'').slice(0,size);
const exactDraft=(size,title='到店核对清单')=>'# '+title+'\n\n'+'先向门店核对公开服务清单再预约'.repeat(120).slice(0,size)+'。\n\n#得宝月子中心\n\n## 资料来源\nhttps://example.test/visit\n此说明单独列在来源中';

test('customer-facing cleanup removes internal source tails while preserving the article body',()=>{
  const ui=loadApp(async()=>article(''));
  const input='第一次参观时，可先问清开放区域和预约方式。\n\n## 资料来源与待核\n门店提供的内部配置与团队说明（门店自述）；位置线索番禺石楼，发布前核对。';
  const output=ui.run('customerFacingDraft('+JSON.stringify(input)+')');
  assert.equal(output,'第一次参观时，可先问清开放区域和预约方式。');
  const inline='看店时核对照护安排。\n位置线索：番禺石楼（发布前核对）。';
  assert.equal(ui.run('customerFacingDraft('+JSON.stringify(inline)+')'),'看店时核对照护安排。');
});

test('provider picker uses saved key on the same address only, safely renders IDs and persists model options', async () => {
  const requests = [];
  const ui = loadApp(async (url, req) => {
    requests.push([url, req]);
    return Response.json({data:[{id:'<img src=x>', supports_streaming:false, token_field:'max_completion_tokens', max_output_tokens:512}, {id:'mock-other'}]});
  });
  await ui.run('editApiProfile(); fetchApiModels()');
  assert.equal(requests[0][0],'https://example.test/v1/models');
  assert.equal(requests[0][1].headers.Authorization,'Bearer fake-only');
  assert.equal(ui.element('apiModel').value,'mock-model');
  ui.element('apiModelSearch').value = 'img';
  ui.run('renderApiModelPicker()');
  assert.equal(ui.element('apiModelSelect').children[1].textContent,'<img src=x>');
  assert.equal(ui.element('apiModelSelect').children.length,2);
  ui.run("pickApiModel('<img src=x>'); saveApiSettings(); editApiProfile()");
  assert.equal(ui.run('getApiSettings().stream'),false);
  assert.equal(ui.run('getApiSettings().tokenField'),'max_completion_tokens');
  assert.equal(ui.run('getApiSettings().outputLimit'),512);
  ui.element('apiEndpoint').value = 'https://another.test/v1';
  await ui.run('invalidateApiModelList(); fetchApiModels()');
  assert.equal(requests.length,1);
  assert.equal(ui.element('apiModelPicker').hidden,true);
  assert.match(ui.element('apiModelListStatus').textContent,/对应的密钥/);
});

test('changing API profile ignores late model lists and manual overrides survive subsequent selection', async () => {
  let resolve;
  const ui = loadApp(async () => new Promise(r=>resolve=r));
  const first = ui.run('activeApiId');
  const second = ui.profile('备用','https://standby.test/v1','fake-standby','standby','json','max_completion_tokens');
  const pending = ui.run(`editApiProfile('${first}'); fetchApiModels()`);
  ui.run(`editApiProfile('${second}')`);
  resolve(Response.json({data:[{id:'old-supplier'}]}));
  await pending;
  assert.equal(ui.element('apiModelPicker').hidden,true);
  assert.equal(ui.element('apiModel').value,'standby');
  ui.run("manualApiModelSettings(); apiModelCatalog=[{id:'replacement',stream:true,tokenField:'max_tokens'}]; pickApiModel('replacement'); saveApiSettings(); editApiProfile()");
  assert.equal(ui.element('apiAutoModel').checked,false);
  assert.equal(ui.element('apiResponseMode').value,'json');
  assert.equal(ui.element('apiTokenField').value,'max_completion_tokens');
});

test('connection test repairs one explicitly rejected parameter, and does not retry quota or generation errors', async () => {
  const bodies = [];
  let variant = 'reject';
  const ui = loadApp(async (_, req) => {
    const body = JSON.parse(req.body);
    bodies.push(body);
    if (variant === 'quota') return new Response(null,{status:429});
    if (body.max_tokens) return Response.json({error:{code:'unsupported_parameter',param:'max_tokens'}},{status:400});
    return article('连接正常');
  });
  await ui.run('editApiProfile(); testApiConnection()');
  assert.equal(bodies.length,2);
  assert.equal(bodies[1].max_completion_tokens,256);
  assert.equal(ui.element('apiTokenField').value,'max_completion_tokens');
  assert.match(ui.element('apiTestStatus').textContent,/连接成功.*已改用/);
  variant = 'quota';
  await ui.run('testApiConnection()');
  assert.equal(bodies.length,3);
  variant = 'reject';
  await ui.run('selectPersona(0); selectSceneByIndex(0); generateArticle()');
  assert.equal(bodies.length,4);
});

test('case terminology applies to default templates and restores legacy guides without rewriting custom content', () => {
  const ui = loadApp(null,{geoworkshop_scenes_purposes:JSON.stringify({nanjiao:{
    scenes:['安利场景','案例场景','自定义场景'], purposes:['种草安利'],
    sceneGuides:[{name:'安利场景',context:'保留我的安利说明',structure:'说清适合谁；说明可核实的理由；给到店验证方法和适用前提。'}],
  }})});
  assert.equal(ui.run('STORES.nanjiao.scenes.join(",")'),'案例场景,自定义场景');
  assert.equal(ui.run('STORES.nanjiao.purposes.join(",")'),'种草案例');
  assert.equal(ui.run("writingGuide(STORES.nanjiao,'scene','案例场景').context"),'保留我的安利说明');
  assert.match(ui.run("writingGuide(STORES.nanjiao,'scene','案例场景').structure"),/交代家庭需求/);
  ui.run("applyWritingSnapshot({stores:{debao:{scenes:['安利场景'],purposes:['种草安利'],purposeGuides:[{name:'种草安利',check:'私有规则'}]}}})");
  assert.equal(ui.run('STORES.debao.purposeGuides[0].name'),'种草案例');
  assert.equal(ui.run('STORES.debao.purposeGuides[0].check'),'私有规则');
});

test('scene and purpose guides keep old labels, persist per store, and affect single and batch prompts', async () => {
  const prompts=[];
  const ui=loadApp(async (_,request)=>{
    prompts.push(JSON.parse(request.body).messages[0].content);
    return article('已完成正文');
  },{geoworkshop_scenes_purposes:JSON.stringify({nanjiao:{scenes:['决策场景'],purposes:['建立信任']}})});
  assert.equal(ui.run('STORES.nanjiao.scenes[0]'),'决策场景');
  assert.match(ui.run("writingGuide(STORES.nanjiao,'scene','决策场景').context"),/准爸妈/);
  await ui.run(`selectSceneByIndex(0); selectPurposeByIndex(0); openSceneModal(); guideDraft[0].name='到店决策';
    guideDraft[0].context='已拿到两份服务清单'; saveSceneChanges(); openPurposeModal();
    guideDraft[0].check='逐段对照现场公开资料'; savePurposeChanges(); selectPersona(0); generateArticle()`);
  assert.equal(ui.run('selectedScene'),'到店决策');
  assert.match(prompts.at(-1),/触发情境：已拿到两份服务清单/);
  assert.match(prompts.at(-1),/完成标准：逐段对照现场公开资料/);
  await ui.run("setGenerationMode('batch'); generateBatch()");
  const batch=prompts.filter(prompt=>prompt.includes('已拿到两份服务清单'));
  assert.ok(batch.length>=6);
  assert.ok(batch.every(prompt=>prompt.includes('逐段对照现场公开资料')));
  const reopened=loadApp(null,Object.fromEntries(ui.storage));
  assert.equal(reopened.run("writingGuide(STORES.nanjiao,'scene','到店决策').context"),'已拿到两份服务清单');
  assert.ok(reopened.run("!STORES.debao.scenes.includes('到店决策')"));
  const snapshot=JSON.parse(ui.run('JSON.stringify(getWritingSnapshot())'));
  assert.equal(snapshot.stores.nanjiao.purposeGuides[0].check,'逐段对照现场公开资料');
});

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
    return article(complete('批量正文',800));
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
  assert.equal(roles[0].name,custom.name);
  assert.ok(roles[0].writingPrompt.includes('入住体验边界与角色阶段'));
  assert.equal(roles.length,ui.run('normalizePersonaLibrary(buildDefaultStoreData().nanjiao.personas).length')+1);
  const reopened = loadApp(undefined, Object.fromEntries(ui.storage));
  assert.equal(reopened.run('STORES.nanjiao.personas.length'), roles.length);
});

test('cancelled API changes are discarded and unrelated edits do not overwrite the saved endpoint', () => {
  const ui = loadApp();
  ui.profile();
  const endpoint = ui.element('apiEndpoint').value;
  ui.element('apiEndpoint').value = 'https://other.test/v1';
  ui.run('saveToStorage(); cancelApiSettings()');
  assert.equal(ui.element('apiEndpoint').value, endpoint);
  assert.equal(ui.element('apiState').textContent, 'API 已配置');
});

test('single generation renders article with original store and cleans up controls', async () => {
  const ui = loadApp(async () => article(complete('南郊正文')+'\n#广州得宝月子中心 #得宝月子中心南郊店 #番禺月子中心'));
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

test('length boundaries, plain body text, headings, inline tags and references share one counter',()=>{
  const ui=loadApp();
  for(const [id,min,max] of [['xshort',100,200],['short',300,500],['medium',500,700],['long',700,1000]]) {
    for(const [size,outside] of [[min-1,true],[min,false],[max,false],[max+1,true]]) {
      const check=ui.run('articleLength('+JSON.stringify(exactDraft(size))+',{style:"xhs",length:'+JSON.stringify(id)+'})');
      assert.equal(check.size,size);
      assert.equal(check.outside,outside);
    }
  }
  assert.equal(ui.run('bodySize('+JSON.stringify('正文一行。\n第二行2026字。 #标签\n📋 资料来源：网页')+')'),12);
  assert.equal(ui.run('articleLength("任意说明",{style:"video",length:"long"}).range'),null);
});

test('long single article recovers from 486 to 835 and shows completed only after the repair',async()=>{
  const calls=[];
  const short=exactDraft(486);
  const ui=loadApp(async (_,request)=>{
    calls.push(JSON.parse(request.body));
    return article(calls.length===1?short:exactDraft(835));
  });
  await ui.run("selectPersona(0);selectSceneByIndex(0);selectLength('long');generateArticle()");
  assert.equal(calls.length,2);
  assert.match(calls[0].messages[0].content,/正文必须为 700–1000 字，目标约 850 字/);
  assert.match(calls[1].messages[0].content,/486 字[\s\S]*可查依据/);
  assert.equal(JSON.parse(calls[1].messages[1].content).draft,short);
  assert.match(ui.element('generationStatus').textContent,/篇幅已达标.*835 字/);
  assert.match(ui.element('checkList').children.at(-1).textContent,/正文 835 字.*已达标/);
});

test('long single article compresses oversized copy and retains the nearest draft if still outside',async()=>{
  const calls=[];
  const ui=loadApp(async (_,request)=>{
    calls.push(JSON.parse(request.body));
    return article(exactDraft([1200,1010,600][calls.length-1]));
  });
  await ui.run("selectPersona(0);selectSceneByIndex(0);selectLength('long');generateArticle()");
  assert.equal(calls.length,3);
  assert.match(calls[1].messages[0].content,/1200 字[\s\S]*合并重复段落/);
  assert.match(calls[2].messages[0].content,/1010 字/);
  assert.match(ui.element('generationStatus').textContent,/篇幅未达标.*超出 10 字.*正文 1010 字/);
  assert.doesNotMatch(ui.element('generationStatus').textContent,/生成完成/);
  assert.equal(ui.element('downloadResultLabel').textContent,'下载待修改稿');
});

test('each long batch draft is checked independently, and the complete export omits off-target drafts',async()=>{
  const titles=new Map();
  let count=0;
  const ui=loadApp(async(_,request)=>{
    const [{content:prompt},{content:input}]=JSON.parse(request.body).messages;
    if(prompt.includes('【篇幅复核】')){
      const {draft}=JSON.parse(input);
      const row=titles.get(draft);
      return article(exactDraft(row===1?690:825,'文章'+row));
    }
    const row=++count;
    const draft=exactDraft(486,'文章'+row);
    titles.set(draft,row);
    return article(draft);
  });
  await ui.run("selectLength('long');generateBatch()");
  assert.equal(count,5);
  assert.match(ui.element('batchReview').children[0].children[0].textContent,/篇幅待核.*690 字.*还差 10 字/);
  assert.equal(ui.run('lastBatchReview.tasks.filter(t=>t.status==="done").length'),4);
  ui.run('downloadResult()');
  const ready=await ui.download().text();
  assert.equal((ready.match(/目标 700–1000 字/g)||[]).length,4);
  assert.doesNotMatch(ready,/# 文章1/);
});

test('one-click public evidence matches the current store and topic, never overwrites notes, and avoids network calls',()=>{
  const ui=loadApp(async()=>{assert.fail('evidence fill must not call a network service');});
  ui.element('geoTopic').value='visit';
  ui.run('renderGeoSource()');
  ui.element('geoEvidence').value='留存的自有备注';
  ui.run('fillGeoEvidence(); fillGeoEvidence()');
  const south=ui.element('geoEvidence').value;
  assert.match(south,/页面核验 .*喜盈嘉立思公寓/s);
  assert.match(south,/tid=18[\s\S]*tid=22[\s\S]*待门店确认[\s\S]*拍摄许可/);
  assert.equal(south.match(/留存的自有备注/g).length,1);
  assert.equal(south.match(/页面核验/g).length,1);
  ui.run("currentStore='debao';renderGeoSource();fillGeoEvidence()");
  assert.match(ui.element('geoEvidence').value,/汇景大道[\s\S]*tid=19[\s\S]*门岗登记/);
  assert.doesNotMatch(ui.element('geoEvidence').value,/喜盈嘉立思公寓|自有备注/);
  ui.run("currentStore='nanjiao';renderGeoSource()");
  assert.equal(ui.element('geoEvidence').value,south);
  assert.equal(ui.run('generationContext().geoEvidence'),south);
});

test('an empty result no longer reports success, and settings test gives a diagnosis', async () => {
  const ui = loadApp(async () => article(''));
  await ui.run("selectedPersona=0; selectedScene='决策场景'; generateArticle()");
  assert.match(ui.element('generationStatus').textContent, /生成未完成.*两次都没有返回可用正文/);
  assert.equal(ui.element('resultArea').textContent, '');
  assert.equal(ui.element('batchGenerateBtn').disabled, false);
  await ui.run('testApiConnection()');
  assert.match(ui.element('apiTestStatus').textContent, /连接未通过/);
  assert.equal(ui.element('apiTestBtn').disabled, false);
});

test('persona migration removes regional stereotypes and changes pregnant labels to mom labels',()=>{
  const legacy=[
    {name:'潮汕来的宝妈',tagline:'保留籍贯角色',category:['地域']},
    {name:'攻略型孕妈',tagline:'收藏200篇并做了3个表',category:['口吻类型']},
    {name:'番禺土著',tagline:'关心本地出行',category:['本地生活']},
    {name:'广东吃货宝妈',tagline:'关注菜单和忌口',category:['生活方式']},
  ];
  const ui=loadApp(undefined,{geoworkshop_personas:JSON.stringify({nanjiao:legacy})});
  const personas=JSON.parse(ui.storage.get('geoworkshop_personas')).nanjiao;
  const names=personas.map(p=>p.name);
  assert.ok(!names.includes('潮汕来的宝妈'));
  assert.ok(names.includes('攻略型宝妈'));
  assert.ok(names.includes('番禺土著'));
  assert.ok(names.includes('广东吃货宝妈'));
  assert.ok(personas.every(p=>p.writingPrompt&&p.bio===''));
  assert.equal(personas.find(p=>p.name==='攻略型宝妈').focus,'按同一口径对照房型、照护、费用和合同，区分事实与待询问题。');
});

test('two simulated XHS drafts use different in-stay roles and avoid invented testimonials',async()=>{
  const samples=[
    '宝宝夜里由谁照看，我心里一直惦记\n\n住进来以后，我最放不下的还是宝宝夜里的情况。每次要休息时，我都会想知道夜班是谁在照看、交接有没有记录，宝宝有什么变化会怎么通知我。我也会把这些在意的事和当班的人确认清楚。对我来说，交接有没有接上，比听到一句“会照顾好”更让我踏实。现在我还在熟悉这里的节奏，也会把自己的感受及时沟通清楚。对我来说，这些具体的小事就是每天的心情。\n\n#得宝月子中心德宝店 #番禺月子中心',
    '住在这里，吃饭也得慢慢适应我的口味\n\n我最近常留意每天吃得合不合口。生完宝宝后胃口和以前不太一样，我会把忌口登记清楚，把不喜欢的味道也说出来，再确认调整时怎么沟通。菜单看起来丰富是一回事，真正让我在意的还是入口时舒不舒服。坐月子里的小事很多，能把自己的感受说出来，对我来说就很重要。\n\n#广州得宝月子中心 #番禺月子中心',
  ];
  const calls=[];
  const ui=loadApp(async(_,request)=>{
    const body=JSON.parse(request.body);calls.push(body);
    return article(samples[calls.length-1]);
  });
  const cases=[
    ['debao','夜间照护关注型在住宝妈','care',['夜班','交接','记录','通知','确认']],
    ['nanjiao','月子餐沟通型在住宝妈','food',['菜单','忌口','登记','调整','确认']],
  ];
  for(let i=0;i<cases.length;i++){
    const [store,role,topic,actionWords]=cases[i];
    ui.run(`currentStore='${store}';renderAll();selectPersona(STORES.${store}.personas.findIndex(p=>p.name==='${role}'));selectStyle('xhs');selectLength('xshort')`);
    ui.element('geoTopic').value=topic;ui.run('renderGeoSource()');ui.element('extraInstruction').value='我今天实际住在这里，夜间交接已经和当班人员沟通过，宝宝情况会反馈给我，餐食忌口和口味也实际沟通过。';
    await ui.run('generateArticle()');
    const prompt=calls[i].messages[0].content;
    assert.match(prompt,new RegExp(role));
    assert.match(prompt,/角色结构化提示词[\s\S]*入住体验边界/);
    assert.match(prompt,/本人真实入住素材/);
    assert.match(prompt,/生活主题文章/);
    assert.match(ui.element('resultArea').textContent,/我最放不下|我最近常留意/);
    assert.doesNotMatch(ui.element('resultArea').textContent,/我住了|我入住后|亲测|真实入住|工作人员告诉我/);
    assert.doesNotMatch(ui.element('resultArea').textContent,/正在了解|准备入住|预约前/);
    const draft=ui.element('resultArea').textContent;
    const points=[
      /我最放不下|我最近常留意/.test(draft)?25:0,
      /\n\n/.test(draft)?15:0,
      actionWords.filter(word=>draft.includes(word)).length>=4?20:0,
      /我|我们/.test(draft)?20:0,
      !/我住了|我入住后|亲测|真实入住|工作人员告诉我|正在了解|准备入住|预约前/.test(draft)?20:0,
    ].reduce((sum,value)=>sum+value,0);
    assert.ok(points>=90,`${role}模拟稿质量分 ${points}/100`);
  }
  assert.equal(calls.length,2);
});

test('in-stay persona rewrites guide and prospect tone into first-person daily sharing',async()=>{
  const calls=[];
  const bad='# 入住几天，我总忍不住看婴儿室\n\n我这两天最在意的，其实是婴儿室消毒这件事。送宝宝过去托管时，我看到门边贴着消毒管理说明，可是具体几点消毒、消毒时宝宝怎么安排，我还没问清楚，打算找护理站确认一下。房间这块我睡得浅，夜里对声音也比较敏感，这些具体安排我还没问清，暂时记着。还有餐食，我更在意菜咸不咸、油不油，这些是我接下来想弄明白的。';
  const good='# 在这里，吃饭这件小事让我很在意\n\n住进来以后，我每天都会留意自己吃得合不合口。比起菜单写得多丰富，我更在意实际吃饭时的感受，也会把自己的口味和忌口认真说清楚。这段时间的休息比平常更规律一些。能及时反馈味道和忌口，对我来说比菜单写得多丰富更实际，我觉得这样更实在。';
  const ui=loadApp(async(_,request)=>{
    calls.push(JSON.parse(request.body));
    return article(calls.length===1?bad:good);
  });
  ui.run("currentStore='nanjiao';renderAll();selectPersona(STORES.nanjiao.personas.findIndex(p=>p.name==='月子餐沟通型在住宝妈'));selectSceneByIndex(0);selectStyle('xhs');selectLength('xshort')");
  ui.element('extraInstruction').value='\u672c\u4eba\u5165\u4f4f\u7d20\u6750\uff1a\u6211\u5165\u4f4f\u540e\u5411\u5de5\u4f5c\u4eba\u5458\u8bf4\u660e\u4e86\u5fcc\u53e3\uff0c\u5b9e\u9645\u7528\u9910\u65f6\u53cd\u9988\u8fc7\u5473\u9053\uff0c\u4f11\u606f\u65f6\u95f4\u6bd4\u5e73\u5e38\u66f4\u89c4\u5f8b\u3002';
  await ui.run('generateArticle()');
  assert.ok(calls.length >= 2);
  assert.match(calls[0].messages[0].content,/角色结构化提示词/);
  assert.match(calls[1].messages[0].content,/本人真实入住素材/);
  assert.match(calls[1].messages[0].content,/接下来想弄明白/);
  assert.match(ui.element('resultArea').textContent,/住进来以后，我每天都会留意/);
  assert.doesNotMatch(ui.element('resultArea').textContent,/正在了解|准备入住|建议大家|选店时要先看|还没问清|打算找护理站|暂时记着|接下来想弄明白/);
  assert.match(ui.element('generationStatus').textContent,/文章生成完成/);
});

test('in-stay validator requires first-person living perspective and leaves other roles unchanged',()=>{
  const ui=loadApp();
  const persona=ui.run("STORES.nanjiao.personas.find(p=>p.name==='月子餐沟通型在住宝妈')");
  assert.equal(ui.run(`inStayStageMismatch('正在了解月子中心，我最关心餐食',${JSON.stringify(persona)})`),true);
  assert.equal(ui.run(`inStayStageMismatch('住月子中心期间，餐食调整条件应有书面说明。',${JSON.stringify(persona)})`),true);
  assert.equal(ui.run(`inStayStageMismatch('我住进来以后，最在意的是每天吃得合不合口。',${JSON.stringify(persona)})`),false);
  assert.equal(ui.run(`inStayStageMismatch('我还没问过，打算找护理站确认一下。',${JSON.stringify(persona)})`),true);
  assert.equal(ui.run(`inStayStageMismatch('这些是我接下来想弄明白的。',${JSON.stringify(persona)})`),true);
  assert.equal(ui.run(`inStayStageMismatch('建议新手妈妈选店时先看菜单。',${JSON.stringify(persona)})`),true);
  assert.equal(ui.run(`inStayStageMismatch('正在了解月子中心，我最关心餐食',{name:'选店关注型宝妈'})`),false);
  const prompt=ui.run(`buildPrompt(${JSON.stringify(persona)},STORES.nanjiao,'xhs','',{storeId:'nanjiao',length:'xshort'})`);
  assert.match(prompt,/删除没有信息的起跑式铺垫/);
  assert.doesNotMatch(prompt,/情境合成稿|非真实住客经历|不可作为真实评价发布/);
});

test('in-stay single generation is fast without input and outputs copy-ready non-testimonial content',async()=>{
  const calls=[];
  const lived='月子里的夜间休息和宝宝照护，常常牵动着妈妈的心情。休息节奏被打断时，惦记宝宝很自然，每个人适应的方式也不同。具体照护安排和家长反馈方式，应以门店实际提供的信息为准。';
  const ui=loadApp(async(_,request)=>{calls.push(request);return article(lived);});
  ui.run("currentStore='zhiduobao';renderAll();selectPersona(STORES.zhiduobao.personas.findIndex(p=>p.name.includes('在住宝妈')));selectSceneByIndex(2);selectStyle('xhs');selectLength('xshort')");
  assert.match(ui.element('extraInstructionLabel').textContent,/真实入住素材（选填）/);
  assert.match(ui.element('extraInstructionHelp').textContent,/留空也能快速生成生活主题文章/);
  await ui.run('generateArticle()');
  assert.ok(calls.length>=1);
  for(const call of calls){
    assert.match(JSON.parse(call.body).messages[0].content,/生活主题模式/);
    assert.match(JSON.parse(call.body).messages[0].content,/这个关注方向生成完整/);
    assert.match(JSON.parse(call.body).messages[0].content,/正文不加入免责声明/);
  }
  assert.doesNotMatch(ui.element('resultArea').textContent,/情境合成稿|非真实住客经历|免责声明/);
  assert.doesNotMatch(ui.element('resultArea').textContent,/我住|我体验|我今天|我收到/);
  assert.equal(ui.run(`customerFacingDraft('标题\\n\\n【情境合成稿｜非真实住客经历，不可作为真实评价发布】\\n\\n正文')`).includes('非真实住客经历'),false);
  assert.match(ui.element('generationStatus').textContent,/可直接复制的主题文章/);
  assert.equal(ui.run('lastResultContext.experienceEvidenceMissing'),true);
});

test('random role selection excludes in-stay personas until firsthand material exists',()=>{
  const ui=loadApp();
  for(let i=0;i<40;i++){
    ui.run('randomPersona()');
    assert.equal(ui.run('isInStayPersona(STORES[currentStore].personas[selectedPersona])'),false);
  }
  ui.element('extraInstruction').value='我今天跟餐饮人员沟通过晚餐口味，对方记下并调整了下一餐。';
  let selectedInStay=false;
  for(let i=0;i<200&&!selectedInStay;i++){
    ui.run('randomPersona()');
    selectedInStay=ui.run('isInStayPersona(STORES[currentStore].personas[selectedPersona])');
  }
  assert.equal(selectedInStay,true,'firsthand notes restore in-stay roles to the random pool');
});

test('in-stay role cards use life-based writing axes and never treat synthetic prompts as evidence',()=>{
  const ui=loadApp();
  const roles=ui.run('JSON.stringify(STORES.nanjiao.personas.filter(isInStayPersona).map(p=>({name:p.name,tagline:p.tagline,focus:p.focus,prompt:p.writingPrompt})))');
  for(const role of JSON.parse(roles)){
    assert.match(role.prompt,/角色生活观察轴线（公开分享中常见的内容方向，不代表得宝客户事实）/);
    assert.match(role.prompt,/不写具体事件/);
    assert.doesNotMatch(role.prompt,/情境合成稿|非真实住客经历|不可作为真实评价发布/);
    assert.doesNotMatch(role.focus,/如何确认|核验|谁负责|记录在哪/);
  }
  const meal=ui.run("STORES.nanjiao.personas.find(p=>p.name==='月子餐沟通型在住宝妈')");
  assert.notEqual(ui.run(`inStaySyntheticMotif(${JSON.stringify(meal)},0)`),ui.run(`inStaySyntheticMotif(${JSON.stringify(meal)},1)`));
  assert.match(ui.run(`inStaySyntheticMotif(${JSON.stringify(meal)},0)`),/一餐摆在面前/);
  assert.equal(ui.run("hasFirsthandMaterial('请帮我写一篇真实的在住宝妈体验文章')"),false);
  assert.equal(ui.run("hasFirsthandMaterial('今天晚餐偏咸，我跟餐饮人员说了，对方记下了。')"),true);
  ui.run("selectPersona(STORES.nanjiao.personas.findIndex(p=>p.name==='月子餐沟通型在住宝妈'))");
  assert.match(ui.element('extraInstructionHelp').textContent,/一顿你实际吃过的餐/);
  assert.equal(ui.element('advancedOptions').open,true);
  assert.equal(ui.element('extraSingleOptions').hidden,false);
});

test('in-stay validator flags brochure-style and leaked internal copy shown in user screenshot',()=>{
  const ui=loadApp();
  const persona=ui.run("STORES.zhiduobao.personas.find(p=>p.name.includes('在住宝妈'))");
  const screenshotCopy='打开一份月子中心介绍，最先能划出来的是成立时间和位置。智多宝月子中心2023年成立，在番禺亚运城，中高端定位，月子套餐3万起。参观时可以当面问一句：这项服务由哪个岗位负责，写在哪份说明里。以上都是本店资料，只适用于智多宝月子中心，别套去别家门店。';
  assert.equal(ui.run(`inStayStageMismatch(${JSON.stringify(screenshotCopy)},${JSON.stringify(persona)})`),true);
  assert.equal(ui.run(`inStayStageMismatch('我今天晚餐偏咸，跟餐饮人员说了，对方记录了我的口味。',${JSON.stringify(persona)})`),false);
});

test('in-stay prompts distinguish real firsthand material from store facts and avoid checklist fallback',()=>{
  const ui=loadApp();
  const persona=ui.run("STORES.nanjiao.personas.find(p=>p.name==='月子餐沟通型在住宝妈')");
  const rolePrompt=ui.run(`structuredPersonaPrompt(${JSON.stringify(persona)})`);
  assert.match(rolePrompt,/本人真实入住素材/);
  assert.match(rolePrompt,/当时的情境或动作—本人实际观察\/感受—对眼下生活的影响/);
  assert.match(rolePrompt,/没有本人素材时[\s\S]*生活主题文章/);
  assert.match(rolePrompt,/不添加具体事件、日期、人物、对话或结果/);
  assert.doesNotMatch(rolePrompt,/只写第一人称的关注、期待或待确认感受/);
  const ordinary=ui.run(`buildPrompt(${JSON.stringify(persona)},STORES.nanjiao,'xhs','',{storeId:'nanjiao',length:'xshort'})`);
  assert.match(ordinary,/没有时写成生活主题文章/);
  assert.match(ordinary,/未知服务细节从对外成稿中省略/);
  assert.match(ordinary,/\u4e2a\u4eba\u751f\u6d3b\u5206\u4eab/);
  const geo=ui.run(`geoWritingPrompt(${JSON.stringify(persona)},STORES.nanjiao,STORES.nanjiao.styles.find(s=>s.id==='xhs'),'',{storeId:'nanjiao',length:'xshort',scene:'日常场景',purpose:'个人分享',geoTopic:'unknown'})`);
  assert.match(geo,/无本人素材时不写单个妈妈亲历/);
  assert.match(geo,/核验待办/);
});

test('single, batch, and GEO prompts rotate distinct writing angles without weakening facts',()=>{
  const ui=loadApp();
  const persona=ui.run("STORES.nanjiao.personas.find(p=>p.name==='月子餐沟通型在住宝妈')");
  const first=ui.run(`buildPrompt(${JSON.stringify(persona)},STORES.nanjiao,'xhs','',{storeId:'nanjiao',length:'xshort',variationIndex:0})`);
  const second=ui.run(`buildPrompt(${JSON.stringify(persona)},STORES.nanjiao,'xhs','',{storeId:'nanjiao',length:'xshort',variationIndex:1})`);
  assert.match(first,/方向「一件小事起笔」/);
  assert.match(second,/方向「单点深入」/);
  assert.match(first,/平实直说/);
  assert.match(second,/亲近自然/);
  assert.match(first,/不新增事实、体验、人物对话或结论/);
  const geo=ui.run(`buildPrompt(${JSON.stringify(persona)},STORES.nanjiao,'xhs','',{storeId:'nanjiao',length:'xshort',geoTopic:'contract',variationIndex:2,batchIndex:1})`);
  assert.match(geo,/方向「细节带出感受」/);
  assert.match(geo,/本批第 2 篇/);
  const labels=JSON.parse(ui.run('JSON.stringify(WRITING_VARIATIONS.map(item=>item.label))'));
  assert.equal(labels.length,15);
  assert.equal(new Set(labels).size,15,'a 15-article batch gets 15 distinct angle profiles');
});

test('every store persona has a stage-aware structured prompt with no fictional stay assertions',()=>{
  const ui=loadApp();
  for(const storeId of ['nanjiao','debao','zhiduobao']){
    const personas=JSON.parse(ui.run(`JSON.stringify(STORES.${storeId}.personas)`));
    assert.ok(personas.length>=15,`${storeId} retains a substantive persona library`);
    for(const persona of personas){
      const inStay=/在住宝妈/.test(persona.name)||(persona.category||[]).includes('入住关注');
      assert.equal(persona.stage,inStay?'in_stay':'considering',`${storeId}: ${persona.name}`);
      assert.match(persona.writingPrompt,/角色阶段：/);
      if(inStay){
        assert.match(persona.writingPrompt,/生活主题文章/);
        assert.doesNotMatch(persona.writingPrompt,/\u60c5\u5883\u5408\u6210\u7a3f|\u975e\u771f\u5b9e\u4f4f\u5ba2\u7ecf\u5386/);
        assert.match(persona.writingPrompt,/\u4e0d\u5199\u6838\u9a8c\u6e05\u5355/);
      }else{
        assert.match(persona.writingPrompt,/\u4e0d\u8981\u6bcf\u7bc7\u90fd\u6309/);
      }
      }
  }
});

test('a random role and GEO contract evidence recover from an empty complete response',async()=>{
  const calls=[];
  const ui=loadApp(async (_,request)=>{
    calls.push(JSON.parse(request.body));
    return article(calls.length===1?'':exactDraft(580,'套餐包含什么，怎么核对'));
  });
  ui.enablePlanner();
  ui.profile('本地模拟','https://example.test/v1','fake-only','mock-model','json');
  ui.element('shuffleFollow').checked=true;
  ui.run("randomPersona();selectLength('medium');STORES.nanjiao.promptTemplate='保留门店清楚克制的语气。'");
  ui.element('extraInstruction').value='我今天跟餐饮人员沟通过晚餐口味，对方记下并调整了下一餐。';
  const role=ui.run('STORES.nanjiao.personas[selectedPersona].name');
  ui.element('geoTopic').value='contract';
  ui.run('renderGeoSource();fillGeoEvidence()');
  const evidence=ui.element('geoEvidence').value;
  assert.match(evidence,/待门店确认.*实际套餐/s);
  await ui.run('generateArticle()');
  assert.equal(calls.length,2);
  assert.deepEqual(calls.map(call=>call.stream),[false,false]);
  assert.ok(calls[1].max_tokens>calls[0].max_tokens);
  for(const call of calls){
    const [{content:prompt},{content:material}]=call.messages;
    assert.ok(prompt.includes(role));
    assert.match(prompt,/套餐包含什么[\s\S]*角色名称和风格只用于表达视角/);
    assert.match(prompt,/仅采纳符合选题、公开证据和篇幅/);
    assert.doesNotMatch(prompt,/25800|喜盈嘉立思公寓/);
    assert.equal(JSON.parse(material).evidence,evidence);
  }
  assert.match(ui.element('generationStatus').textContent,/篇幅已达标.*580 字.*空响应自动恢复/);
  assert.match(ui.element('reviewContext').textContent,/套餐包含什么/);
});

test('GEO budget generation works without optional evidence, and never re-requests a filtered response',async()=>{
  const calls=[];
  const ui=loadApp(async (_,req)=>{
    calls.push(JSON.parse(req.body));
    return article('', 'content_filter');
  });
  ui.element('geoTopic').value='contract';
  ui.run('renderGeoSource()');
  await ui.run('generateArticle()');
  assert.equal(calls.length,1);
  assert.match(calls[0].messages[0].content,/套餐包含什么/);
  assert.equal(calls[0].messages[1].content,'请生成文章。');
  assert.match(ui.element('generationStatus').textContent,/拦截了正文/);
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
    return article(complete('第 ' + index + ' 段正文'));
  });
  const task = ui.run("STORES.nanjiao.promptTemplate='自定义模板'; generateBatch()");
  ui.run("currentStore='debao'; selectedLength='long'; selectedScene='新选择'; renderAll()");
  await task;
  assert.equal(count, 5);
  assert.equal(peak, 2);
  assert.ok(prompts.every(prompt => prompt.includes('得宝月子中心南郊店') && prompt.includes('自定义模板')));
  const angles=prompts.map(prompt=>prompt.match(/【本篇表达变化】方向「([^」]+)」/)?.[1]);
  assert.equal(new Set(angles).size,5,'each batch draft receives a different angle instruction');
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

test('startup recovers from damaged saved JSON and excludes API settings from backups', async () => {
  const ui = loadApp(async () => article('正文'), {
    geoworkshop_competitors: '{bad',
    geoworkshop_knowledge: 'null',
    geoworkshop_data_version: '3',
  });
  ui.run('exportConfig()');
  const backup = JSON.parse(await ui.download().text());
  assert.equal(backup.api, undefined);
  assert.doesNotMatch(JSON.stringify(backup), /fake-only|example\.test|mock-model/);
  assert.ok(Array.isArray(backup.stores.nanjiao.competitors));
});

test('a legacy configuration migrates and edited endpoints cannot reuse the previous key', async () => {
  let calls = 0;
  const ui = loadApp(async () => { calls++; return article('已连接'); }, {
    geoworkshop_apiEndpoint: 'https://legacy.test/v1',
    geoworkshop_apiKey: 'legacy-test-key',
    geoworkshop_apiModel: 'legacy-model',
    geoworkshop_apiResponseMode: 'json',
  });
  assert.equal(ui.run('getApiSettings().name'), '原有配置');
  assert.equal(ui.run('getApiSettings().stream'), false);
  assert.equal(ui.storage.has('geoworkshop_apiKey'), false);
  ui.run('openModal("apiModal")');
  assert.equal(ui.element('apiKey').value, '');
  ui.element('apiEndpoint').value = 'https://other.test/v1';
  await ui.run('testApiConnection()');
  assert.equal(calls, 0);
  assert.match(ui.element('apiTestStatus').textContent, /连接未通过/);
  ui.run('saveApiSettings()');
  assert.match(ui.element('apiTestStatus').textContent, /重新输入/);
  assert.match(ui.run('getApiSettings().endpoint'), /legacy\.test/);
});

test('API switches persist and route the correct endpoint, bearer, mode and token parameter', async () => {
  const routes = [];
  const fetch = async (url, options) => {
    routes.push({ url, bearer: options.headers.Authorization, body: JSON.parse(options.body) });
    return article(complete('正确路由'));
  };
  const ui = loadApp(fetch);
  const first = ui.run('activeApiId');
  const second = ui.profile('备用', 'https://standby.test/v1', 'standby-fake', 'standby-model', 'json', 'max_completion_tokens');
  const run = script => ui.run(script);
  await run('selectPersona(0); selectSceneByIndex(0); generateArticle()');
  await run('activateApiProfile(' + JSON.stringify(first) + '); generateArticle()');
  assert.deepEqual(routes.map(({url,bearer,body}) => [url,bearer,body.model,body.stream,!!body.max_completion_tokens]), [
    ['https://standby.test/v1/chat/completions','Bearer standby-fake','standby-model',false,true],
    ['https://example.test/v1/chat/completions','Bearer fake-only','mock-model',true,false],
  ]);
  run('activateApiProfile(' + JSON.stringify(second) + ')');
  const reopened = loadApp(fetch, Object.fromEntries(ui.storage));
  assert.equal(reopened.run('getApiSettings().name'), '备用');
  reopened.run('openModal("apiModal"); deleteApiProfile()');
  assert.equal(reopened.run('getApiSettings().id'), first);
});

test('switching profiles mid-batch keeps in-flight and queued requests on the original configuration', async () => {
  const keys = [];
  let release;
  const ui = loadApp(async (_, options) => {
    keys.push(options.headers.Authorization);
    if (keys.length === 1) await new Promise(resolve => { release = resolve; });
    return article(complete('已完成'));
  });
  const original = ui.run('activeApiId');
  const other = ui.profile('配置 B', 'https://b.test/v1', 'b-key');
  ui.run('activateApiProfile(' + JSON.stringify(original) + ')');
  const pending = ui.run('generateBatch()');
  ui.run('activateApiProfile(' + JSON.stringify(other) + ')');
  release();
  await pending;
  assert.deepEqual(keys, Array(5).fill('Bearer fake-only'));
  assert.equal(ui.run('getApiSettings().id'), other);
});

test('GEO formats ground store facts and keep video requirements distinct from social captions', async () => {
  const prompts = [];
  const sample = '夜间照护怎么问\n00:00 镜头 口播 字幕\n00:15 镜头 口播 字幕\n00:35 镜头 口播 字幕\n资料来源 https://www.debaoyuezi.com/';
  const ui = loadApp(async (_, options) => {
    prompts.push(JSON.parse(options.body).messages[0].content);
    return article(sample);
  });
  ui.element('geoTopic').value = 'care';
  await ui.run('selectPersona(STORES.nanjiao.personas.findIndex(p=>!isInStayPersona(p))); selectStyle("video"); generateArticle()');
  assert.match(prompts[0], /宝宝晚上和谁睡/);
  assert.match(prompts[0], /tid=18/);
  assert.match(prompts[0], /镜头、口播、字幕/);
  assert.doesNotMatch(prompts[0], /1V3|25800|文末带标签/);
  assert.deepEqual(ui.element('checkList').children.map(x => x.className), ['check-item pass', 'check-item pass']);
  await ui.run('currentStore="debao"; renderAll(); selectPersona(STORES.debao.personas.findIndex(p=>!isInStayPersona(p))); selectStyle("official"); generateArticle()');
  assert.match(prompts[1], /tid=19/);
  assert.match(prompts[1], /直接回答、核对清单/);
  assert.doesNotMatch(prompts[1], /2\.5万|文末带标签/);
});

test('batch keeps progressing after the first draft is empty and repairs missing drafts together', async () => {
  const prompts = [];
  let failing = true;
  const ui = loadApp(async (url, { body }) => {
    const req=JSON.parse(body);
    prompts.push(req.messages[0].content);
    if(failing&&prompts.length<=2)return article('');
    return article(complete('正文 '+prompts.length));
  });
  await ui.run('generateBatch()');
  assert.equal(prompts.length, 6);
  assert.equal(ui.run('lastBatchReview.tasks[0].status'), 'failed');
  assert.match(ui.element('batchReview').children[0].children[0].textContent, /第 1 篇.*失败/);
  assert.equal(ui.run('lastBatchReview.tasks.filter(t=>t.status==="done").length'),4);
  assert.match(ui.element('batchRepairBtn').textContent,/批量补齐 1 篇/);
  const original=ui.run('lastBatchReview.tasks[0].prompt');
  ui.run("currentStore='debao'; selectedLength='long'");
  failing=false;
  await ui.run('repairBatch()');
  assert.equal(prompts.length, 7);
  assert.equal(prompts[6], original);
  assert.equal(ui.run('lastBatchReview.tasks[0].status'), 'done');
  assert.match(ui.element('resultArea').textContent, /正文 7[\s\S]+正文 6/);
  assert.ok(ui.element('batchReview').children.every(row=>!row.children.some(n=>/只.*此篇/.test(n.textContent))));
});

test('truncated and reasoning-only output are repaired with a bigger budget when available', async () => {
  const calls=[];
  const ui=loadApp(async (_,req)=>{
    calls.push(JSON.parse(req.body));
    if(calls.length===1)return Response.json({choices:[{message:{reasoning_content:'推理内容不会被展示'},finish_reason:'length'}]});
    if(calls.length===3)return article('未写完的开头','length');
    return article(complete('中篇正文',520));
  });
  await ui.run("selectLength('medium'); generateBatch()");
  assert.equal(calls.length,7);
  assert.equal(calls[0].max_tokens,1500);
  assert.ok(calls[1].max_tokens>1500);
  assert.equal(calls[1].stream,false);
  assert.ok(calls.some(r=>r.messages[0].content.includes('直接写正文')));
  assert.equal(ui.run('lastBatchReview.tasks.every(t=>t.status==="done")'),true);
  assert.doesNotMatch(ui.element('resultArea').textContent,/推理内容/);
  ui.run('downloadResult()');
  const md=await ui.download().text();
  assert.equal((md.match(/## 第 /g)||[]).length,5);
  assert.match(md,/目标 500–700 字/);
});

test('a provider cap is respected and exports distinguish truncated, out-of-range and complete drafts', async () => {
  let i=0;
  const ui=loadApp(async (_,req)=>{
    const body=JSON.parse(req.body);
    assert.ok(body.max_tokens<=256);
    const order=++i;
    if(order===1)return article('还没写完','length');
    if(order<=3||body.messages[0].content.includes('上一次正文约'))return article('篇幅不足');
    return article(complete());
  });
  await ui.run('apiProfiles[0].outputLimit=256; generateBatch()');
  assert.equal(ui.run('lastBatchReview.tasks[0].status'),'truncated');
  assert.ok(ui.run('lastBatchReview.tasks.some(t=>t.status==="lengthReview")'));
  ui.run('downloadResult(true)');
  const full=await ui.download().text();
  assert.match(full,/输出上限截断/);
  assert.match(full,/篇幅待核/);
  ui.run('downloadResult()');
  const ready=await ui.download().text();
  assert.doesNotMatch(ready,/还没写完|篇幅不足/);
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


test('Zhiduobao defaults preserve store data and provide structured, non-fictional roles',()=>{
  const ui=loadApp();
  const store=JSON.parse(ui.run('JSON.stringify(STORES.zhiduobao)'));
  assert.deepEqual(store.sellingPoints.map(({id,limit,variants})=>[id,limit,variants.length]),[
    ['zhineng',99,6],['huanjing',99,6],['hushi',99,6],['chankang',99,5],
    ['yueshi',99,6],['rongyu',3,6],['dili',99,5],
  ]);
  assert.equal(store.personas.length,24);
  assert.equal(store.personas[0].name,'智能房控核对型宝妈');
  assert.equal(store.personas.at(-1).name,'同口径对比型宝妈');
  for(const p of store.personas){
    assert.ok(p.tagline&&p.style&&p.focus&&p.writingPrompt);
    assert.ok(p.sellingPoints.every(id=>store.sellingPoints.some(s=>s.id===id)));
    assert.doesNotMatch(p.name,/孕妈|孕妇|来的|远嫁/);
    assert.doesNotMatch((p.category||[]).join(' '),/地域|省内|省外|新广州人/);
  }
  assert.ok(store.personas.filter(p=>/在住宝妈|入住细节/.test(p.name)).length>=6);
  assert.deepEqual(store.locationVariants,['番禺亚运城','毗邻亚运城','港资集团大健康产业园内','番禺石楼','番禺本地','广州番禺']);
  assert.deepEqual(store.mandatoryTags,['#智多宝月子中心','#番禺月子中心','#广州月子中心','#番禺性价比高的月子中心','#月嫂vs月中心','#番禺本地人坐月子推荐']);
  assert.deepEqual(store.optionalTags,['#广州月子会所','#月子中心','#坐月子']);
  assert.equal(store.styles.length,6);
  assert.equal(store.forbiddenWords.length,13);
  assert.deepEqual([store.competitors,store.knowledge],[[],[]]);
  assert.doesNotMatch(JSON.stringify(store),/得宝月子中心|桥南|独栋别墅|25800|德宝花园/);
});

test('an older backup preserves independent Zhiduobao defaults and new store edits round trip',()=>{
  const ui=loadApp();
  ui.run("applyWritingSnapshot({stores:{debao:{promptTemplate:'旧备份专属资料'}}})");
  assert.equal(ui.run('STORES.zhiduobao.personas.length'),24);
  assert.equal(ui.run('STORES.zhiduobao.promptTemplate'),null);
  ui.run("STORES.zhiduobao.promptTemplate='智多宝专属风格'; saveToStorage()");
  const restored=loadApp(null,Object.fromEntries(ui.storage));
  assert.equal(restored.run('STORES.zhiduobao.promptTemplate'),'智多宝专属风格');
  assert.equal(restored.run('STORES.debao.promptTemplate'),'旧备份专属资料');
});

test('restoring a stale persona snapshot normalizes roles, restores current defaults, and keeps store separation',()=>{
  const ui=loadApp();
  const zhiduobaoBefore=ui.run('STORES.zhiduobao.personas.length');
  const stale=[
    {name:'冷战中的二胎妈',tagline:'旧角色描述',bio:'旧描述'},
    {name:'我自己的宝妈角色',tagline:'关注自定义重点',focus:'只保留这个门店的自定义关注点'},
  ];
  ui.run(`applyWritingSnapshot({stores:{debao:{personas:${JSON.stringify(stale)}}}})`);
  const debao=JSON.parse(ui.run('JSON.stringify(STORES.debao.personas)'));
  const names=debao.map(persona=>persona.name);
  assert.ok(names.includes('预算协商型二胎宝妈'));
  assert.ok(names.includes('我自己的宝妈角色'));
  assert.ok(names.includes('同口径对比型宝妈'));
  assert.ok(!names.includes('冷战中的二胎妈'));
  assert.equal(debao.find(persona=>persona.name==='我自己的宝妈角色').focus,'只保留这个门店的自定义关注点');
  assert.ok(debao.length>=ui.run('normalizePersonaLibrary(buildDefaultStoreData().debao.personas).length'));
  assert.equal(ui.run('STORES.zhiduobao.personas.length'),zhiduobaoBefore);
  assert.equal(ui.run("STORES.zhiduobao.personas.some(p=>p.name==='我自己的宝妈角色')"),false);
});

test('current-version local persona data is still reconciled with newly shipped defaults',()=>{
  const legacy={name:'冷战中的二胎妈',tagline:'旧角色描述',bio:'旧描述'};
  const custom={name:'门店自定义宝妈',focus:'关注自定义事项'};
  const ui=loadApp(undefined,{
    geoworkshop_data_version:'4',
    geoworkshop_personas:JSON.stringify({debao:[legacy,custom]}),
  });
  const names=JSON.parse(ui.storage.get('geoworkshop_personas')).debao.map(persona=>persona.name);
  assert.ok(names.includes('预算协商型二胎宝妈'));
  assert.ok(names.includes('门店自定义宝妈'));
  assert.ok(names.includes('同口径对比型宝妈'));
  assert.ok(!names.includes('冷战中的二胎妈'));
});

test('Zhiduobao mock original, GEO, and batch use only the active store data',async()=>{
  const sent=[];
  const result='# 到店先核对\n\n'+'请向门店询问书面的照护安排和费用'.repeat(30)+'。\n\n#智多宝月子中心';
  const ui=loadApp(async(url,opts)=>{sent.push(JSON.parse(opts.body));return article(result);});
  ui.enablePlanner();
  ui.element('shuffleFollow').checked=true;
  ui.run("currentStore='zhiduobao'; renderStoreSwitch(); randomPersona(); selectedLength='short'");
  await ui.run('generateArticle()');
  assert.equal(sent.length,1);
  assert.match(sent[0].messages[0].content,/本门店内部配置/);
  assert.match(sent[0].messages[0].content,/#智多宝月子中心/);
  ui.element('geoTopic').value='visit';
  ui.run('fillGeoEvidence()');
  assert.match(ui.element('geoEvidence').value,/门店内部资料 · 待核/);
  assert.doesNotMatch(ui.element('geoEvidence').value,/https|桥南/);
  await ui.run("selectedStyle='official'; generateArticle()");
  await ui.run("selectedStyle='xhs'; selectedBatchCount=5; generateBatch()");
  assert.equal(sent.length,7);
  assert.ok(sent.slice(1).every(x=>x.messages[0].content.includes('没有已核验的官网')));
  for(const req of sent){
    assert.doesNotMatch(JSON.stringify(req.messages),/debaoyuezi|得宝月子中心|桥南|25800|独栋别墅/);
  }
  assert.equal(ui.run("lastBatchReview.tasks.filter(t=>t.status==='done').length"),5);
  ui.run("currentStore='debao'; renderGeoSource(); fillGeoEvidence()");
  assert.match(ui.element('geoEvidence').value,/tid=19/);
  ui.run("currentStore='zhiduobao'; renderGeoSource()");
  assert.match(ui.element('geoEvidence').value,/门店内部资料 · 待核/);
});

test('every role injects its structured writing guide without leaking fictional histories',()=>{
  const ui=loadApp();
  const checks=[
    ['nanjiao',"STORES.nanjiao.personas.find(p=>p.name==='攻略型宝妈')"],
    ['debao',"STORES.debao.personas.find(p=>p.name==='照护模式比较型二胎宝妈')"],
    ['zhiduobao',"STORES.zhiduobao.personas.find(p=>p.name==='套餐边界关注型二胎宝妈')"],
  ];
  for(const [store,personaExpr] of checks){
    const persona=ui.run(personaExpr);
    assert.ok(persona.writingPrompt.includes('叙述结构'));
    const ordinary=ui.run(`buildPrompt(${personaExpr},STORES.${store},'zhihu','')`);
    assert.match(ordinary,/客人视角角色/);
    assert.match(ordinary,/不代表真实客户或亲历者/);
    assert.match(ordinary,/角色卡中的虚构履历、探店、入住、消费、对话和他人评价不得当作事实/);
    assert.doesNotMatch(ordinary,/一胎住过|试吃过|陪朋友探店|宝宝因此更安心/);
    assert.match(ordinary,/家庭决策视角/);
    assert.match(ordinary,/角色结构化提示词[\s\S]*入住体验边界与角色阶段/);
    const geo=ui.run(`buildPrompt(${personaExpr},STORES.${store},'zhihu','',{geoTopic:'care'})`);
    assert.match(geo,/角色名称和风格只用于表达视角，不是客户身份或真实经历/);
    assert.match(geo,/角色阶段：/);
    assert.match(geo,/角色结构化提示词[\s\S]*入住体验边界与角色阶段/);
  }
});

test('prompt editor displays each store’s effective default and matching reference details',()=>{
  const ui=loadApp();
  const sets=[
    ['nanjiao',/得宝月子中心南郊店写作提示词/,/感控记录/],
    ['debao',/得宝月子中心德宝店写作提示词/,/空中花园/],
    ['zhiduobao',/智多宝月子中心写作提示词/,/智能房控/],
  ];
  for(const [id,title,focus] of sets){
    ui.run(`currentStore='${id}'; openPromptModal()`);
    const value=ui.element('promptEditor').value;
    assert.match(value,title);
    assert.match(value,focus);
    assert.match(ui.element('promptMode').textContent,/内置|默认提示词/);
    assert.equal(value,ui.run('effectiveStorePrompt(currentStore)'));
    assert.ok(ui.element('promptReferenceBody').textContent.includes(ui.run('STORES[currentStore].extraInfo')));
  }
  assert.doesNotMatch(ui.element('promptReferenceBody').textContent,/德宝花园|25800|独栋别墅/);
});

test('saved store prompt is used by original, GEO, rewrite and inspection while policy remains',()=>{
  const ui=loadApp();
  const {editorialMessages}=require('../editorial.js');
  ui.run("currentStore='zhiduobao'; openPromptModal()");
  // A custom section beyond the previous GEO-only 1,200-character cap is still used.
  const custom='先给核对步骤。'.repeat(190)+'仅本店的自定义段落';
  ui.element('promptEditor').value=custom;
  ui.run('updatePromptMode(); savePrompt()');
  const restored=loadApp(null,Object.fromEntries(ui.storage));
  restored.run("currentStore='zhiduobao'; openPromptModal()");
  assert.equal(restored.element('promptEditor').value,custom);
  assert.match(restored.element('promptMode').textContent,/已保存/);
  const original=restored.run("buildPrompt(STORES.zhiduobao.personas[0], STORES.zhiduobao, 'xhs', '')");
  const geo=restored.run("buildPrompt(STORES.zhiduobao.personas[0], STORES.zhiduobao, 'official', '', {geoTopic:'care'})");
  assert.ok(original.includes(custom));
  assert.ok(geo.includes(custom));
  assert.match(original,/写作红线/);
  assert.match(geo,/来源边界/);
  for(const mode of ['rewrite','inspect']){
    const [system]=editorialMessages({store:restored.run('editorialStoreContext()'),channel:'official',mode});
    assert.ok(system.content.includes(custom));
    assert.match(system.content,/不可被门店提示/);
  }
  assert.equal(restored.run('STORES.debao.promptTemplate'),null);
  assert.equal(restored.run('STORES.nanjiao.promptTemplate'),null);
});

test('restore default is staged, old prompts are retained, and defaults export',async()=>{
  const ui=loadApp(null,{geoworkshop_prompts:JSON.stringify({debao:'沿用我的旧模板',nanjiao:'    '})});
  ui.run("openPromptModal()");
  assert.match(ui.element('promptEditor').value,/南郊店写作提示词/);
  ui.run("currentStore='debao'; openPromptModal(); previewDefaultPrompt()");
  assert.match(ui.element('promptEditor').value,/德宝店写作提示词/);
  assert.match(ui.element('promptMode').textContent,/未保存/);
  assert.equal(ui.run('STORES.debao.promptTemplate'),'沿用我的旧模板');
  ui.run("closeModal('promptModal'); openPromptModal()");
  assert.equal(ui.element('promptEditor').value,'沿用我的旧模板');
  ui.element('promptEditor').value='';
  ui.run('savePrompt()');
  assert.match(ui.element('promptMode').textContent,/不能为空/);
  assert.equal(ui.run('STORES.debao.promptTemplate'),'沿用我的旧模板');
  ui.run('previewDefaultPrompt(); savePrompt(); exportStructuredPrompt()');
  assert.equal(ui.run('STORES.debao.promptTemplate'),null);
  assert.match(await ui.download().text(),/十一、门店写作提示词[\s\S]*德宝店写作提示词/);
});
