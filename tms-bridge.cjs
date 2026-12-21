'use strict';

const http = require('node:http');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const pagesOrigin = 'https://kotchsteeber-blip.github.io';

function matchesToken(value, token) {
  const given = Buffer.from(value || '');
  const expected = Buffer.from('Bearer ' + token);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 40000) throw new Error('size');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function createTmsServer({tms, bizType, token, origin = pagesOrigin}) {
  let active = false;
  return http.createServer(async (req,res)=>{
    const reply = (status, data) => res.writeHead(status, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}).end(JSON.stringify(data));
    if (req.url !== '/ai-text' || req.headers.origin !== origin) return reply(403,{error:'来源不在允许列表。'});
    res.setHeader('Access-Control-Allow-Origin',origin);
    res.setHeader('Access-Control-Allow-Methods','POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Private-Network','true');
    res.setHeader('Vary','Origin');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (req.method !== 'POST') return reply(405,{error:'仅支持 POST 请求。'});
    if (!matchesToken(req.headers.authorization,token)) return reply(401,{error:'本机检测配对码无效。'});
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')) return reply(415,{error:'请求格式无效。'});
    let data;
    try { data=await readJson(req); } catch { return reply(400,{error:'请求过大或格式无效。'}); }
    const text=typeof data?.text==='string'?data.text.trim():'';
    const size=Array.from(text).length;
    if (!size || size>2000) return reply(400,{error:'请提交 1–2,000 字符的正文。腾讯云建议 350–2,000 字。'});
    if (active) return reply(429,{error:'已有识别请求进行中，请稍后再试。'});
    active=true;
    try {
      const args={Type:'TEXT_AIGC',Content:Buffer.from(text,'utf8').toString('base64'),SourceLanguage:'zh',BizType:bizType};
      const result=await tms.TextModeration(args);
      if (!Number.isInteger(result?.Score)||result.Score<0||result.Score>100) return reply(502,{error:'腾讯云未返回可用的分数。请检查 AI 生成识别策略。'});
      const label=typeof result.Label==='string'?result.Label.slice(0,40):'';
      const requestId=typeof result.RequestId==='string'?result.RequestId.slice(0,80):'';
      return reply(200,{provider:'Tencent Cloud TMS',score:result.Score,label,requestId});
    } catch { return reply(502,{error:'腾讯云识别请求未成功。请核对服务开通、识别策略、地域或账号额度。'}); }
    finally {active=false;}
  });
}

if (require.main === module) {
  const env=process.env;
  const secretId=env.TENCENTCLOUD_SECRET_ID;
  const secretKey=env.TENCENTCLOUD_SECRET_KEY;
  const bizType=env.DEBAO_TMS_BIZ_TYPE;
  if (!secretId||!secretKey||!bizType) {
    console.error('需要配置腾讯云受限 SecretId、SecretKey 和 AI 生成识别 BizType。');
    process.exitCode=1;
  } else {
    try {
      const {Client}=require('tencentcloud-sdk-nodejs-tms').tms.v20201229;
      const tms=new Client({credential:{secretId,secretKey,token:env.TENCENTCLOUD_SESSION_TOKEN},
        region:env.DEBAO_TMS_REGION || 'ap-guangzhou',
        profile:{httpProfile:{endpoint:'tms.tencentcloudapi.com',reqTimeout:18}}});
      const token=randomBytes(18).toString('hex');
      createTmsServer({tms,bizType,token}).listen(8798,'127.0.0.1',()=>console.log('得宝腾讯云文本识别就绪。配对码 '+token));
    } catch {
      console.error('未能加载腾讯云 TMS SDK。请先按 README 安装对应版本。');
      process.exitCode=1;
    }
  }
}

module.exports={createTmsServer};
