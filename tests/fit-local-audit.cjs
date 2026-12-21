'use strict';

// Reproduce the browser classifier weights using the pinned public HC3-Chinese dataset.
// No customer drafts and no network calls. Usage: node tests/fit-local-audit.cjs <all.jsonl>
const {readFileSync}=require('node:fs');
const {createHash}=require('node:crypto');
const {clean,vector}=require('../local-audit.js');
const data=readFileSync(process.argv[2]);
const sha=createHash('sha256').update(data).digest('hex');
if(sha!=='425e7071bbd5dd88efd85d51e28a5adec9c72e04d96c52d194bdfb95fef00b0d')throw new Error('Unexpected HC3 revision');
const train=[],test=[];
function sample(text) {
  const f=vector(clean(text));
  return f.han>=120 && f.han/f.n>=.45 ? f.values : null;
}
for(const line of data.toString('utf8').split(/\r?\n/)) {
  if(!line.trim())continue;
  const row=JSON.parse(line);
  const human=row.human_answers.map(sample).find(Boolean);
  const machine=row.chatgpt_answers.map(sample).find(Boolean);
  if(!human||!machine)continue;
  const group=String(row.question).normalize('NFKC').replace(/\s+/g,'').trim();
  const bucket=createHash('sha256').update(group).digest()[0];
  (bucket<51?test:train).push({x:human,y:0},{x:machine,y:1});
}
const dims=train[0].x.length;
const norms=Array.from({length:dims},(_,i)=>{
  const mu=train.reduce((sum,row)=>sum+row.x[i],0)/train.length;
  const sd=Math.max(.005,Math.sqrt(train.reduce((sum,row)=>sum+(row.x[i]-mu)**2,0)/train.length));
  return {mu,sd};
});
const matrix=train.map(row=>({x:row.x.map((x,i)=>(x-norms[i].mu)/norms[i].sd),y:row.y}));
let bias=0;
const w=Array(dims).fill(0);
for(let epoch=0;epoch<450;epoch++) {
  const grad=Array(dims).fill(0);let db=0;
  for(const {x,y} of matrix) {
    const z=x.reduce((acc,v,i)=>acc+v*w[i],bias);
    const err=1/(1+Math.exp(-z))-y;
    db+=err;
    for(let i=0;i<dims;i++)grad[i]+=err*x[i];
  }
  for(let i=0;i<dims;i++)w[i]-=.21*(grad[i]/train.length+.025*w[i]);
  bias-=.21*db/train.length;
}
const round=x=>Number(x.toFixed(8));
const weights=w.map((v,i)=>round(v/norms[i].sd));
bias=round(bias-weights.reduce((acc,x,i)=>acc+x*norms[i].mu,0));
const confusion=[[0,0],[0,0]];
for(const {x,y} of test) {
  const score=x.reduce((acc,v,i)=>acc+v*weights[i],bias);
  confusion[y][Number(score>=0)]++;
}
console.log(JSON.stringify({bias,weights,train:train.length,test:test.length,confusion,
  balancedAccuracy:(confusion[0][0]/(test.length/2)+confusion[1][1]/(test.length/2))/2}));
