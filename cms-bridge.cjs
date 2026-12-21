'use strict';

const http=require('node:http');
const {randomBytes,timingSafeEqual}=require('node:crypto');

const SITE='https://www.debaoyuezi.com';
const ENDPOINT=SITE+'/index.php?m=api&c=EyouMcpApi&a=mcp';
const ORIGINS=new Set(['https://kotchsteeber-blip.github.io']);
const PAGES=new Set(['/', '/index.php?m=plugins&c=Ask&a=index', ...[16,17,18,19,20,7].map(id=>'/index.php?m=home&c=Lists&a=index&tid='+id)]);

const htmlEscape=value=>String(value).replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[ch]);
const plain=(value,maximum)=>typeof value==='string'?value.trim().slice(0,maximum):'';

async function publicMaterial(value,fetcher=fetch) {
  let url;
  try{url=new URL(value);}catch{throw new Error('请输入完整的美篇公开文章链接。');}
  if(url.origin!=='https://www.meipian.cn'||url.username||url.password||!/^\/[a-z\d]{6,20}\/?$/i.test(url.pathname))
    throw new Error('当前读取助手只支持 www.meipian.cn 的公开文章。');
  url=new URL(url.pathname.replace(/\/$/,''),url.origin);
  const res=await fetcher(url.href,{redirect:'error',signal:AbortSignal.timeout(8500),headers:{Accept:'text/html'}});
  if(!res.ok)throw new Error('美篇返回 HTTP '+res.status+'，请确认文章公开且链接正确。');
  if(!/^text\/html\b/i.test(res.headers.get('Content-Type')||''))throw new Error('美篇没有返回网页正文。');
  const chunks=[];let size=0;
  for await(const chunk of res.body){
    size+=chunk.byteLength;
    if(size>900000)throw new Error('文章网页超过读取上限，请复制所需段落。');
    chunks.push(chunk);
  }
  const html=Buffer.concat(chunks).toString('utf8');
  const article=html.match(/<article\b[^>]*>[\s\S]*?<\/article\s*>/i)?.[0];
  if(!article)throw new Error('未找到公开正文。请打开原文确认文章可读，或粘贴正文。');
  return {url:url.href,html:article};
}

function articleCategories(records) {
  const rows=Array.isArray(records)?records:records?.data||records?.list||records?.arctypes;
  if(!Array.isArray(rows) || (records.total!=null && Number(records.total)!==rows.length))throw new Error('官网未返回完整栏目列表。');
  const nodes=new Map();
  for(const row of rows){
    const id=Number(row?.id);
    if(!Number.isSafeInteger(id)||id<=0||nodes.has(id))throw new Error('官网栏目编号无效。');
    nodes.set(id,row);
  }
  const parents=new Set(rows.map(row=>Number(row.parent_id)));
  const result=[];
  for(const [id,row] of nodes){
    if(Number(row.current_channel)!==1 || parents.has(id) || Number(row.is_part||0)!==0)continue;
    const path=[], seen=new Set();
    let node=row;
    while(node){
      const current=Number(node.id), name=plain(node.typename,100), parent=Number(node.parent_id);
      if(seen.has(current)||!name||String(node.is_hidden)!=='0'||Number(node.is_del||0)!==0||Number(node.is_part||0)===2)break;
      seen.add(current);path.unshift(name);
      if(parent===0){result.push({id,name:path.join(' / ')});break;}
      node=nodes.get(parent);
    }
  }
  return result;
}

function safeDraft(input) {
  if(!input||typeof input!=='object')throw new Error('稿件无效。');
  const id=plain(input.id,120),title=plain(input.title,120),body=plain(input.text,48000);
  const typeid=Number(input.typeid);
  if(!/^[a-z0-9-]{10,120}$/i.test(id)||!title||body.length<30||!Number.isSafeInteger(typeid)||typeid<=0||
    input.approved!==true || input.site!==SITE)throw new Error('请选择可写栏目，填写完整稿件并确认已审核。');
  if(/保证(?:恢复|效果|治愈)|百分百|包治|永久根治|绝对安全/.test(body))throw new Error('稿件含保证性表述，请复核。');
  // Escape every line before adding server-owned markup. No HTML, images or external links are loaded by the CMS.
  const lines=body.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  if(lines[0]?.replace(/^#+\s*/,'')===title)lines.shift();
  const content=lines.map(line=>{
    const heading=line.match(/^#{1,6}\s+(.+)$/);
    return heading?'<h2>'+htmlEscape(heading[1])+'</h2>':'<p>'+htmlEscape(line)+'</p>';
  }).join('\n');
  return {id,typeid,args:{title,typeid,content,arcrank:-1,remote_img_local:false,img_clear_link:true,origin:'得宝月子中心'}};
}

async function parseBody(req,max=90000) {
  const buffers=[];let total=0;
  try {
    for await(const part of req) {
      total+=part.length;
      if(total>max)throw new Error('提交内容超过上限。');
      buffers.push(part);
    }
    return JSON.parse(Buffer.concat(buffers).toString('utf8')||'{}');
  }catch(e){if(total>max)throw e;throw new Error('提交内容格式无效。');}
}

function safeKey(a,b) {
  if(typeof a!=='string')return false;
  const xa=Buffer.from(a), xb=Buffer.from(b);
  return xa.length===xb.length && timingSafeEqual(xa,xb);
}

function createCmsClient(key,fetcher=fetch) {
  let seq=0;
  return async function call(name,args={}) {
    const response=await fetcher(ENDPOINT,{
      method:'POST',headers:{'X-Api-Key':key,Accept:'application/json','Content-Type':'application/json'},
      redirect:'error',signal:AbortSignal.timeout(18000),
      body:JSON.stringify({jsonrpc:'2.0',id:++seq,method:'tools/call',params:{name,arguments:args}}),
    });
    if(!response.ok)throw new Error('官网 MCP 返回 HTTP '+response.status+'。');
    const rpc=await response.json();
    if(rpc.error||rpc.result?.isError===true)throw new Error('官网拒绝了请求，请核对权限、栏目和内容。');
    const value=rpc.result?.content?.find(c=>c.type==='text')?.text;
    if(typeof value!=='string')throw new Error('官网返回格式不明。');
    let data;
    try{data=JSON.parse(value);}catch{throw new Error('官网返回格式不明。');}
    if(data?.ok===false||data?.success===false||data?.error)throw new Error('官网未确认操作，不能重复提交。');
    return data;
  };
}

function createBridge({token,call,readCatalog=call,fetcher=fetch,origins=ORIGINS}) {
  const receipts=new Map();
  let materialReads=0;
  let readingCatalog;
  async function getCatalog() {
    if(!readCatalog)throw new Error('本机助手未开启官网栏目读取。');
    if(!readingCatalog)readingCatalog=(async()=>{
      const site=await readCatalog('cms_site_info');
      if(site.web_basehost?.replace(/\/$/,'')!==SITE)throw new Error('官网站点身份不匹配。');
      const records=await readCatalog('cms_arctype_list');
      return {site:SITE,name:site.web_name,categories:articleCategories(records),time:Date.now()};
    })().finally(()=>{readingCatalog=null;});
    return readingCatalog;
  }
  async function inspect(value) {
    const url=new URL(value||SITE+'/');
    if(url.origin!==SITE||url.username||url.password||url.hash||!PAGES.has(url.pathname+url.search))throw new Error('只能巡检已列入题库的得宝官网公开页面。');
    const response=await fetcher(url.href,{redirect:'error',signal:AbortSignal.timeout(9500)});
    if(!response.ok||!String(response.headers.get('Content-Type')).includes('text/html'))throw new Error('官网正文不可读。');
    const chunks=[];let size=0;
    for await(const chunk of response.body) {
      size+=chunk.byteLength;
      if(size>350000)throw new Error('官网页面超出巡检采样范围。');
      chunks.push(chunk);
    }
    return {url:url.href,html:Buffer.concat(chunks).toString('utf8'),readAt:new Date().toISOString()};
  }
  async function createDraft(payload) {
    const record=safeDraft(payload);
    if(receipts.has(record.id)){
      const prior=receipts.get(record.id);
      if(prior.aid)return prior;
      throw new Error('这份稿件已尝试送审，结果未核实。请到官网后台查询，避免重复创建。');
    }
    if(receipts.size>=1000)throw new Error('本次连接的送审记录已满。请检查官网后台后重启连接。');
    receipts.set(record.id,{pending:true});
    let category;
    try {
      const live=await getCatalog();
      category=live.categories.find(x=>x.id===record.typeid);
      if(!category)throw new Error('目标栏目当前不可写，请刷新栏目后重新选择。');
      if(payload.category!=null&&payload.category!==category.name)throw new Error('目标栏目的名称或层级已变更，请刷新栏目后重新确认。');
    }catch(error){receipts.delete(record.id);throw error;}
    const result=await call('cms_archives_create',record.args);
    const aid=Number(result.aid || result.data?.aid);
    if(!Number.isSafeInteger(aid)||aid<=0)throw new Error('官网未返回文稿 ID，请在后台确认是否已经写入。');
    const response=await call('cms_archives_get',{aid});
    const draft=response.data?.archive||response.data||response.archive||response;
    if(Number(draft.arcrank)!==-1||Number(draft.typeid)!==record.typeid||
      (draft.aid!=null&&Number(draft.aid)!==aid))throw new Error('已获文稿 ID '+aid+'，但未能确认官网待审核状态。请先查后台。');
    const receipt={aid,site:SITE,typeid:record.typeid,category:category.name,status:'review'};
    receipts.set(record.id,receipt);
    return receipt;
  }

  return http.createServer(async(req,res)=>{
    const origin=req.headers.origin;
    const send=(status,body)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(body));};
    if(origin && !origins.has(origin))return send(403,{error:'来源不允许。'});
    // Only the site UI and authorized local tooling can use the pairing token. Origin is an extra check.
    if(origin){
      res.setHeader('Access-Control-Allow-Origin',origin);
      res.setHeader('Vary','Origin');res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization');
      if(req.headers['access-control-request-private-network']==='true')res.setHeader('Access-Control-Allow-Private-Network','true');
    }
    if(req.method==='OPTIONS'){res.writeHead(origin?204:403);return res.end();}
    if(req.method==='GET'&&req.url==='/public-catalog'){
      if(!origin)return send(403,{error:'请从得宝工坊读取官网栏目。'});
      if(!readCatalog)return send(503,{error:'本机助手未开启官网栏目读取。'});
      try{
        const {site,categories,time}=await getCatalog();
        return send(200,{site,categories,time});
      }catch{return send(502,{error:'未能读取官网最新栏目。'});}
    }
    if(req.method==='POST'&&req.url==='/material'){
      if(!origin || !/^application\/json\b/i.test(req.headers['content-type']||''))return send(403,{error:'请从得宝工坊读取公开素材。'});
      if(materialReads>=4)return send(429,{error:'素材读取任务较多，请稍后重试。'});
      materialReads++;
      try{return send(200,await publicMaterial((await parseBody(req,2048)).url,fetcher));}
      catch(error){return send(422,{error:['TypeError','TimeoutError','AbortError'].includes(error?.name)?'暂时无法访问美篇，请确认链接可公开访问后重试。':error.message});}
      finally{materialReads--;}
    }
    if(req.method!=='POST'||!call||!token||!safeKey(req.headers.authorization,'Bearer '+token))return send(401,{error:'配对码无效或本机服务未授权。'});
    try {
      if(req.url==='/catalog')return send(200,await getCatalog());
      if(req.url==='/inspect')return send(200,await inspect((await parseBody(req,2048)).url));
      if(req.url==='/draft')return send(200,await createDraft(await parseBody(req)));
      return send(404,{error:'未知连接操作。'});
    }catch(error){return send(422,{error:error?.name==='TypeError'?'本机到得宝官网连接失败。':error.message || '操作未完成。'});}
  });
}

if(require.main===module){
  const key=process.env.DEBAO_CMS_KEY;
  const materialOnly=process.argv.includes('--material-only');
  const catalogOnly=process.argv.includes('--catalog-only');
  if(!key&&!materialOnly){console.error('读取素材可运行 node cms-bridge.cjs --material-only。读取官网栏目或送审时请在当前进程提供 DEBAO_CMS_KEY。');process.exitCode=1;}
  else {
    const readOnly=materialOnly||catalogOnly;
    const token=readOnly?'':process.env.DEBAO_BRIDGE_TOKEN||randomBytes(18).toString('base64url');
    const port=Number(process.env.DEBAO_BRIDGE_PORT||8794);
    const origins=new Set(ORIGINS);
    if(process.env.DEBAO_PREVIEW_ORIGIN && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.DEBAO_PREVIEW_ORIGIN))origins.add(process.env.DEBAO_PREVIEW_ORIGIN);
    const client=materialOnly?null:createCmsClient(key);
    const server=createBridge({token,call:readOnly?null:client,readCatalog:client,origins});
    server.listen(port,'127.0.0.1',()=>console.log(materialOnly?'得宝素材读取助手已启动。\n地址：http://127.0.0.1:'+port:
      catalogOnly?'得宝栏目和素材读取助手已启动。\n地址：http://127.0.0.1:'+port:
      '得宝官网连接及素材读取已开启。配对码：'+token+'\n地址：http://127.0.0.1:'+port));
  }
}
module.exports={SITE,createCmsClient,createBridge,safeDraft,articleCategories,publicMaterial};
