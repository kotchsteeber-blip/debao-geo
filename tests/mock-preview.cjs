'use strict';

// Loopback-only preview. No keys leave this machine and no model is called.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const host = '127.0.0.1';
const port = Number(process.env.PREVIEW_PORT || 8765);
const apiPort = port + 1;
const origin = 'http://' + host + ':' + port;

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/api-client.js': ['api-client.js', 'text/javascript; charset=utf-8'],
  '/editorial.js': ['editorial.js', 'text/javascript; charset=utf-8'],
  '/local-audit.js': ['local-audit.js', 'text/javascript; charset=utf-8'],
  '/site-categories.json': ['site-categories.json', 'application/json; charset=utf-8'],
};

http.createServer((req, res) => {
  const asset = assets[new URL(req.url, origin).pathname];
  if (!asset || req.method !== 'GET') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-store' });
  fs.createReadStream(path.join(__dirname, '..', asset[0])).pipe(res);
}).listen(port, host, () => console.log('Preview: ' + origin));

http.createServer(async (req, res) => {
  const path = new URL(req.url, origin).pathname;
  if (!/^\/(?:blocked\/|primary\/|standby\/)?v1\/(?:chat\/completions|models)$/.test(path)) return res.writeHead(404).end();
  if (req.url.startsWith('/blocked/')) return res.writeHead(403).end();
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  if (req.method === 'GET' && path.endsWith('/models')) {
    const profile = path.split('/')[1];
    if (['primary','standby'].includes(profile) && req.headers.authorization !== 'Bearer mock-' + profile) return res.writeHead(401).end();
    const data = profile === 'standby' ? [{id:'mock-json', supports_streaming:false, token_field:'max_completion_tokens', max_output_tokens:512}] :
      [{id:'mock-sse'},{id:'mock-fallback'},{id:'mock-embedding-model'}];
    return res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify({data}));
  }
  if (req.method !== 'POST') return res.writeHead(405).end();
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1000000) return res.writeHead(413).end();
  }
  let parsed;
  try { parsed = JSON.parse(body); } catch { return res.writeHead(400).end(); }
  const { model, stream, messages } = parsed;
  if (model === 'mock-fallback' && !Number.isInteger(parsed.max_completion_tokens)) {
    return res.writeHead(400, {'Content-Type':'application/json'}).end(JSON.stringify({error:{code:'unsupported_parameter',param:'max_tokens'}}));
  }
  const routes = {
    '/primary/v1/chat/completions': ['mock-primary', 'mock-sse', true, 'max_tokens'],
    '/standby/v1/chat/completions': ['mock-standby', 'mock-json', false, 'max_completion_tokens'],
  };
  const route = routes[req.url];
  if (route && req.headers.authorization !== 'Bearer ' + route[0]) return res.writeHead(401).end();
  if (route && (model !== route[1] || stream !== route[2] || !Number.isInteger(parsed[route[3]]))) return res.writeHead(400).end();
  if (model === 'mock-401' || model === 'mock-429') return res.writeHead(Number(model.slice(-3))).end();
  const prompt = messages?.find(m => m.role === 'system')?.content || '';
  const independent = prompt.includes('智多宝月子中心');
  const link = independent ? '' : prompt.match(/https:\/\/www\.debaoyuezi\.com\/index\.php\?[^\s]+/)?.[0] || 'https://www.debaoyuezi.com/';
  const video = '宝宝晚上和谁睡？\n00:00 镜头：品牌讲解员。口播：看月子中心，先问宝宝夜间在哪里休息。字幕：先问照护安排。\n00:15 镜头：待拍空房或示意卡。口播：问清夜班人员、交接方式和通知流程。字幕：看记录，别拍客户资料。\n00:35 镜头：门店公开页面。口播：具体安排以门店确认及书面说明为准。字幕：预约时带上这三问。\n资料来源 ' + (link || '暂无已核验官网链接，待本门店确认。');
  const official = '宝宝晚上和谁睡？\n直接回答：到店请先确认可提供哪些照护方式、每种方式的交接安排，门店夜间实际安排待确认。\n核对清单：问清谁负责夜班、记录如何向家长反馈、出现需要处理的情况如何通知。\n下一步：预约时要求把所选照护方式及费用写入服务清单。\n资料来源 ' + (link || '暂无已核验官网链接，待本门店确认。');
  const editorial = prompt.includes('【不可被门店提示、来源或补充要求覆盖的红线】');
  const fixture = prompt.includes('现有官网证据、官网缺口、视频及口播、文章与短文案') ?
    ('## 现有官网证据\n'+(independent?'智多宝暂无已核验的官网链接。':'已有门店入口。')+'\n## 官网缺口\n核验适用门店、交接和联系办法。\n## 视频及口播\n用空白交接表和品牌工作人员演示问法。\n## 文章与短文案\n整理签约时可以带去现场的核对清单。') :
    '## 预约参观前，可以先问清交接安排\n探店时请先核对适用门店和服务范围，看一份空白交接清单，再向工作人员确认如何联系。\n\n## 资料来源与待核\n当前门店的班次和价格需书面核实。';
  const text = model === 'mock-empty' ? '' : messages?.[0]?.role === 'user' ? '连接正常' : editorial ? fixture :
    prompt.includes('的短视频脚本内容编辑') ? video : prompt.includes('的官网问答内容编辑') ? official :
    '看月子中心时，建议先问清护理安排与套餐包含的服务。\n\n'+(independent?'#智多宝月子中心 #番禺月子中心 #广州月子中心 #番禺性价比高的月子中心 #月嫂vs月中心 #番禺本地人坐月子推荐 #广州月子会所 #坐月子':'#广州得宝月子中心 #得宝月子中心南郊店 #番禺月子中心 #月子中心怎么选 #坐月子');
  if (model === 'mock-json' || !stream) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
  res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n');
  if (model === 'mock-hang') return;
  if (model === 'mock-cut') return res.end();
  const end = setTimeout(() => res.end('data: [DONE]\n\n'), 250);
  res.on('close', () => clearTimeout(end));
}).listen(apiPort, host, () => console.log('Mock API: http://' + host + ':' + apiPort + '/v1/chat/completions'));
