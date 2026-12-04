const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const src = fs.readFileSync('index.js', 'utf8');
const start = src.indexOf('const CARD_TEXT =');
const exportAt = src.indexOf('\nexport default', start);
assert(start >= 0 && exportAt > start, 'card source not found');
// 切片到 export default 之前：这一段只有定义（CARD_TEXT、renderCardHtml 及其依赖），不会启动 App。
const render = vm.runInNewContext(src.slice(start, exportAt) + '\nrenderCardHtml', { console });
class El {
  constructor(id='') { this.id=id; this.children=[]; this.attributes={}; this.handlers={}; this.style={}; this.value=''; this.className=''; this.hidden=false; this.scrollHeight=38; }
  appendChild(x){this.children.push(x);return x;}
  setAttribute(k,v){this.attributes[k]=v;}
  getAttribute(k){return this.attributes[k];}
  addEventListener(k,fn){this.handlers[k]=fn;}
  querySelectorAll(){return this.children;}
  click(){this.handlers.click?.({target:this});}
}
async function test() {
  const html=render({question:'Q',options:['A','B'],multi:true,allowCustom:true,uiLanguage:'zh'});
  const script=html.match(/<script>\s*([\s\S]*?)<\/script>/)[1];
  const ids=['box','o','h','custom','skip','confirm','tag','crow','done','tools','foot','head'];
  const els=Object.fromEntries(ids.map(id=>[id,new El(id)]));
  let calls=[]; let resolveEmit;
  const api={capabilities:()=>Promise.resolve({ok:true,result:{capabilities:{emit:'available'}}}),emit:(name,payload)=>{calls.push({name,payload});return new Promise(resolve=>{resolveEmit=resolve;});}};
  const context={window:{card:api,addEventListener(){}},document:{getElementById:id=>els[id],createElement:()=>new El()},getComputedStyle:()=>({lineHeight:'19',paddingTop:'0',paddingBottom:'0',borderTopWidth:'0',borderBottomWidth:'0'}),Promise,Event:class{}};
  vm.runInNewContext(script,context);
  els.o.children[0].click();
  els.custom.value='自定义';
  els.confirm.click(); els.confirm.click(); els.skip.click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,1,'must prevent duplicate sends');
  assert.equal(calls[0].payload.choice,'A、自定义');
  resolveEmit({ok:false}); await new Promise(resolve=>setImmediate(resolve));
  els.confirm.click(); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,2,'failed send must be retryable');
  resolveEmit({ok:true}); await new Promise(resolve=>setImmediate(resolve));
  els.confirm.click(); await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.length,2,'successful send must be final');
  console.log('PASS card multi/custom, duplicate lock, failure retry');
}
test().catch(e=>{console.error(e);process.exitCode=1;});
