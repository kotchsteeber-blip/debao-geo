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
};

http.createServer((req, res) => {
  const asset = assets[new URL(req.url, origin).pathname];
  if (!asset || req.method !== 'GET') return res.writeHead(404).end();
  res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-store' });
  fs.createReadStream(path.join(__dirname, '..', asset[0])).pipe(res);
}).listen(port, host, () => console.log('Preview: ' + origin));

http.createServer(async (req, res) => {
  if (req.url !== '/v1/chat/completions' && req.url !== '/blocked/v1/chat/completions') return res.writeHead(404).end();
  if (req.url.startsWith('/blocked/')) return res.writeHead(403).end();
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  if (req.method !== 'POST') return res.writeHead(405).end();
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1000000) return res.writeHead(413).end();
  }
  let parsed;
  try { parsed = JSON.parse(body); } catch { return res.writeHead(400).end(); }
  const { model, stream } = parsed;
  if (model === 'mock-401' || model === 'mock-429') return res.writeHead(Number(model.slice(-3))).end();
  const text = model === 'mock-empty' ? '' : '看月子中心时，建议先问清护理安排与套餐包含的服务。\n\n#广州得宝月子中心 #得宝月子中心南郊店 #番禺月子中心 #月子中心怎么选 #坐月子';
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
