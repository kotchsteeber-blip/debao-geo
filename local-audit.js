(function (root) {
  'use strict';

  // Browser-side writing comparison. No network, storage, or provider credentials.
  const transitions = /首先|其次|此外|因此|同时|另外|然而|总之|最后|综上所述|值得注意的是|一般来说|总而言之|需要注意的是|在这种情况下|还可以考虑/g;
  const stockPhrases = /值得一提的是|不可忽视|不容忽视|至关重要|更好地了解|根据自身情况|在实际操作中|有助于|从而|进一步|相对而言|针对不同|具体情况具体分析|建议咨询专业|在选择.{0,8}时/g;
  const colloquial = /老实说|说实话|实话实说|反正|其实吧|真的是|就行了|我觉得|我个人|我当时|有点儿|挺.{1,5}的|咋|蛮|啦|嘛|啥|呗|咯|哈哈|唉/g;
  const enumeration = /^(?:[-*•]\s|[（(]?[一二三四五六七八九十\d]{1,3}[、.．)）]|第[一二三四五六七八九十\d]+[步点项])/;
  const maxInput = 20000;
  const mean = values => values.reduce((total,x)=>total+x,0)/Math.max(1,values.length);
  const count = (text, pattern) => (text.match(pattern)||[]).length;
  function clean(value) {
    const text=String(value||'').trim();
    return text.split('\n').map(line=>line.trim())
      .filter(line=>!/^#\S|^>\s|^(?:#{1,6}\s*)?(?:[【［\[]?资料来源|来源与待核|来源链接)[】］\]]?[\s：:]/.test(line))
      .join('\n').replace(/https?:\/\/[^\s）)】>]+/gi,'').replace(/\*{1,2}|_{1,2}/g,'').trim();
  }
  function vector(text) {
    const chars=[...text].filter(x=>!(/\s/u.test(x)));
    const han=count(text,/\p{Script=Han}/gu);
    const lines=text.split(/\n+/).map(x=>x.trim()).filter(Boolean);
    const sentences=text.split(/[。！？!?；;\n]+/).map(x=>x.trim()).filter(x=>x.length>=4);
    const spans=sentences.map(x=>[...x].length);
    const avg=mean(spans);
    const std=Math.sqrt(mean(spans.map(x=>(x-avg)**2)));
    const grams=new Map();
    const hanRuns=text.match(/\p{Script=Han}{2,}/gu)||[];
    let pairs=0;
    for (const run of hanRuns) {
      for (let i=0;i<run.length-1;i++) {
        const key=run.slice(i,i+2);
        grams.set(key,(grams.get(key)||0)+1);
        pairs++;
      }
    }
    const n=Math.max(1,chars.length);
    const repetition=[...grams.values()].reduce((acc,hits)=>acc+Math.max(0,hits-1),0)/Math.max(1,pairs);
    const rate=(pattern)=>100*count(text,pattern)/n;
    const values=[
      chars.length ? new Set(chars).size/n : 0, repetition, Math.min(120,avg)/40,
      Math.min(4,std/Math.max(1,avg)), mean(spans.map(x=>Number(x<13))),
      mean(spans.map(x=>Number(x>42))), rate(/[，,、]/g), rate(/[。；;]/g),
      rate(/[！？!?]/g), rate(/[：:]/g),rate(/[“”‘’「」]/g),rate(/[（()）]/g),
      rate(/[\d]/g),rate(/[\p{Extended_Pictographic}]/gu),rate(/\.\.\.|…|~~/g),
      100*lines.length/n, mean(lines.map(x=>Number(enumeration.test(x)))),
      mean(lines.map(x=>Number(x.length<24))),rate(transitions),rate(stockPhrases),rate(colloquial),
      rate(/我(?:家|在|的|们|当时|去|个人)?/g),rate(/你|您/g),rate(/它|他们|人们/g),
      rate(/的/g),rate(/是|有/g),rate(/了|过|着/g),rate(/也|和|与/g),
      rate(/比如|例如|举例|假如/g),rate(/建议|应当|需要|可以|应该/g),rate(/但|不过|只要|如果/g),
      rate(/另外|其次|此外|同时/g),rate(/不同|包括|多种|多方面|因素/g),rate(/根据|对于|针对|通过/g),
      rate(/方面|情况|过程|问题|影响/g),rate(/会|可能|一般|通常/g),
    ];
    const distinctStarts=new Set(sentences.map(part=>part.slice(0,4))).size;
    return {han,n,lines,sentences,values,stats:{repetition, transitions:count(text,transitions),stock:count(text,stockPhrases),
      repeatedStarts:sentences.length-distinctStarts,listLines:lines.filter(line=>enumeration.test(line)).length}};
  }

  // Weights fitted from Hello-SimpleAI/HC3-Chinese (CC BY-SA 4.0).
  // Attribution, pinned source and reproducibility in README.md.
  const model = {bias:1.42578197,weights:[
    -3.40409829,6.78389826,-0.92774056,-2.72024573,-3.31859506,-0.99170892,-0.12264732,0.13246286,
    -0.64460097,0.31798531,-0.29340458,-0.11115529,-0.07496916,-2.27798487,-0.62543548,0.21386356,
    -0.85872798,-1.82399868,0.47494006,0.85586114,-1.65792987,-0.07370605,0.11103105,0.86341604,
    -0.06000956,-0.1244763,-0.07834169,0.37972215,1.07833935,0.54282687,0.44939036,0.17932086,
    0.82508668,0.22004843,0.17929385,0.40381847,
  ]};

  function auditText(value) {
    const raw=String(value||'');
    if(raw.length>maxInput)return {status:'long',score:null,length:raw.length,observations:[]};
    const text=clean(raw);
    const f=vector(text);
    const observations=[];
    if(f.stats.repeatedStarts>=2) observations.push('若干句子使用相同开头，可核对是否有重复信息。');
    if(f.stats.stock>=3) observations.push('出现多处常见套语，可检查这些句子是否说明了具体动作或依据。');
    if(f.stats.transitions>=4 && f.stats.transitions*75>=f.han) observations.push('连接词较集中，审稿时可检查段落之间是否确有递进。');
    if(f.stats.listLines>=4) observations.push('正文含多段列举。对照实际用途，看看每项是否补充了不同的信息。');
    if(f.stats.repetition>=.29 && f.han>=180) observations.push('部分词组反复出现，可检查相邻段有没有给出新信息。');
    if(f.han<120 || f.han/f.n<.45)return {status:'sample',score:null,length:f.han,observations};
    const logit=model.bias + f.values.reduce((acc,x,i)=>acc+model.weights[i]*x,0);
    const score=Math.round(100/(1+Math.exp(-logit)));
    return {status:'scored',score,length:f.han,observations};
  }
  const api={clean,vector,auditText};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  else root.DebaoLocalAudit=api;
})(globalThis);
