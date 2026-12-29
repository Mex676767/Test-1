import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
const source = fs.readFileSync(new URL('../blast/audit-log.js', import.meta.url), 'utf8');
function setup(fetcher) {
  const nodes = new Map();
  function element() { return { value:'', textContent:'', dataset:{}, children:[], listeners:{}, append(child){this.children.push(child)}, replaceChildren(){this.children=[]}, insertRow(){const child=element();this.append(child);return child}, insertCell(){return this.insertRow()}, addEventListener(name,fn){this.listeners[name]=fn}, click(){} }; }
  const get = id => { if(!nodes.has(id)) nodes.set(id,element()); return nodes.get(id); };
  get('auditAccount').value='lc1';get('auditChat').value='CHAT1';get('auditAdminKey').value='secret';
  let exported;
  class FakeURL extends URL { static createObjectURL(blob){exported=blob;return 'blob:test'} static revokeObjectURL(){} }
  vm.runInNewContext(source,{document:{getElementById:get,createElement:element},fetch:fetcher,URL:FakeURL,Blob,AbortController,setTimeout,clearTimeout});
  return {get,fire:(id,type='click')=>get(id).listeners[type]({preventDefault(){}}),exported:()=>exported};
}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const event=(at,extra={})=>({at:Date.parse(at),agent:'agent@example.com',action:'deactivate_chat',outcome:'accepted',requestedThreadId:'THREAD',runId:'RUN',messageId:'',...extra});
test('history filters Malaysia dates, paginates selected workspace and exports only matches',async()=>{
  const calls=[];const app=setup(async(_,options)=>{calls.push(JSON.parse(options.body));return {ok:true,json:async()=>({ok:true,events:[event('2026-12-02T17:00:00Z'),event('2026-12-02T15:00:00Z',{agent:'other'})],cursor:calls.length===1?'next':null})}});
  app.fire('auditSearchForm','submit');await tick();assert.equal(app.get('auditSearch').disabled,false);
  app.get('auditFrom').value='2026-12-03';app.get('auditTo').value='2026-12-03';app.fire('auditFrom','input');assert.match(app.get('auditCount').textContent,/1 matching \/ 2/);
  app.get('auditAction').value='send_event';app.fire('auditAction','input');assert.equal(app.get('auditExport').disabled,true);
  app.get('auditAction').value='deactivate_chat';app.fire('auditAction','input');app.fire('auditExport');const csv=await app.exported().text();assert.match(csv,/agent@example.com/);assert.doesNotMatch(csv,/other/);
  app.get('auditAccount').value='lc2';app.fire('auditMore');await tick();assert.equal(calls[1].accountKey,'lc1');assert.equal(calls[1].cursor,'next');
  app.fire('auditClear');assert.equal(app.get('auditAdminKey').value,'');assert.equal(app.get('auditExport').disabled,true);
});
test('the search asks on by itself while the server is still looking through the saved groups',async()=>{
  const cursors=[];const app=setup(async(_,options)=>{const {cursor}=JSON.parse(options.body);cursors.push(cursor);return {ok:true,json:async()=>({ok:true,events:cursor==='group:2'?[event('2026-12-30T00:00:00Z')]:[],cursor:[null,'group:1'].includes(cursor)?(cursor?'group:2':'group:1'):null})}});
  app.fire('auditSearchForm','submit');await tick();await tick();
  assert.deepEqual(cursors,[null,'group:1','group:2']);assert.match(app.get('auditStatus').textContent,/^1 entries/);assert.equal(app.get('auditMore').hidden,true);
});
test('locking discards an in-flight response',async()=>{
  let finish;const app=setup(()=>new Promise(resolve=>{finish=resolve}));app.fire('auditSearchForm','submit');app.fire('auditClear');
  finish({ok:true,json:async()=>({ok:true,events:[event('2026-12-03T00:00:00Z')],cursor:null})});await tick();
  assert.match(app.get('auditStatus').textContent,/Locked/);assert.match(app.get('auditCount').textContent,/0 matching \/ 0/);
});
