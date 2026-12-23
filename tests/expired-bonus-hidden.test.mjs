import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const app=readFileSync(new URL('../app.js',import.meta.url),'utf8');
const fn=name=>app.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
function harness(row,extra={}){
 const state={c:{matchedRow:row,claimedPrograms:{},...extra}};
 const context={state,NO_BONUS_PATTERN:/^\s*\d+D\s*No Bonus\s*$/i,FREE_BONUS_PROGRAMS:new Set(),BONUS_CARD_MARKS:{},AUTO_TICKET_PROGRAMS:{},
 allBonusPrograms:()=>['topPnl','ltvTest','gracePeriod','riskPlayer','vipBooster','mooncake','vs96Feedback','custom-bonus'].map(key=>({key,label:key})),usedProgramsInOtherCases:()=>new Set(),
 renderFreeBonusPreviewSwitch:()=>'',renderGraceInstant:()=>'',renderHalloweenCard:()=>'',halloweenActionable:()=>false,graceMetaHtml:()=>'',riskPlayerCalculation:()=>null,isRiskInformed:()=>false,needsReloadDeposit:()=>false,bonusCardTone:()=>'',formatTicketMeta:value=>value,renderExpiryLine:()=>''};
 return vm.runInNewContext([...['escapeHtml','isHiddenStatus','isClaimableValue','bonusExpired','bonusCardExpired','hasAnyBonus','renderTickets'].map(fn),'({ready:()=>hasAnyBonus("c"),html:()=>renderTickets("c")})'].join('\n'),context);
}
test('expired Grace and Risk cards are hidden, including saved results without the expiry map',()=>{
 for(const [key,expiry,label,value] of [['gracePeriod','graceExpiryMs','Grace Period','Pass - 58'],['riskPlayer','riskExpiryMs','Risk Player','7D 20% Reload']]){
  for(const date of [1,Date.now()-86400000,Date.now()+86400000,null]){
   const h=harness({[key]:value,[expiry]:date});const visible=date===null||date>Date.now();assert.equal(h.ready(),visible);
   assert.equal(h.html().includes(`data-program="${key}"`),visible);
  }
 }
});

test('expiry is enforced for every regular, special and configured bonus',()=>{
 for(const key of ['topPnl','ltvTest','gracePeriod','riskPlayer','vipBooster','mooncake','vs96Feedback','custom-bonus','telegram28','redeemCode','specialReload','christmas']){
  for(const expired of [true,false]){
   const value=['telegram28','redeemCode','specialReload','christmas'].includes(key)?{recordId:'fake',status:'Eligible'}:'Pass RM18';
   const h=harness({[key]:value,bonusExpiryMs:{[key]:Date.now()+(expired?-1000:86400000)}});
   assert.equal(h.ready(),!expired,key);
   assert.equal(h.html().includes(`data-program="${key}"`),!expired,key);
  }
 }
});

test('a bonus already claimed or activated in this chat keeps its card after expiry, so it can be undone',()=>{
 for(const key of ['topPnl','gracePeriod','telegram28','redeemCode','specialReload','christmas']){
  const value=['telegram28','redeemCode','specialReload','christmas'].includes(key)?{recordId:'fake',status:'Eligible'}:'Pass RM18';
  const row={[key]:value,ltvTest:'Pass RM8',bonusExpiryMs:{[key]:1,ltvTest:1}};
  const html=harness(row,{claimedPrograms:{[key]:true}}).html();
  assert.match(html,new RegExp('data-action="unclaim" data-program="'+key+'"'));
  assert.ok(!html.includes('data-program="ltvTest"'),'other expired cards stay hidden');
 }
 assert.ok(harness({gracePeriod:'Pass - 58',graceExpiryMs:1},{gracePeriodActivated:true}).html().includes('data-program="gracePeriod"'));
});

test('a source-table claim is remembered so unclaim then claim again works',()=>{
 assert.match(app,/s\.sourceClaims = \{ \.\.\.s\.sourceClaims, \[programKey\]: source\.recordId \}/);
 assert.match(app,/s\.sourceClaims\?\.\[programKey\] === source\.recordId \? \{ reclaim: true \}/);
});

test('a saved card becomes unavailable exactly at expiry, independent of local timezone',()=>{
 const now=Date.parse('2026-12-11T23:59:00+08:00');
 const expired=vm.runInNewContext(fn('bonusExpired')+'\nbonusExpired', {Date:{now:()=>now}});
 assert.equal(expired('topPnl',{bonusExpiryMs:{topPnl:now}}),true);
 assert.equal(expired('topPnl',{bonusExpiryMs:{topPnl:now+1}}),false);
 assert.equal(expired('topPnl',{bonusExpiryMs:{topPnl:null}}),false);
});
test('terminal statuses remain hidden regardless of dates',()=>{
 for(const status of ['Claimed','Expired','Failed','Not eligible','Ineligible','']){
  const h=harness({topPnl:status,gracePeriod:status,riskPlayer:status,graceExpiryMs:1,riskExpiryMs:1});assert.equal(h.ready(),false);assert.match(h.html(),/No active bonuses/);
 }
});

test('clicks on a card that expired after rendering cannot claim or reactivate it',()=>{
 for(const action of ['claim','reactivateGracePeriod']){
  const start=app.indexOf(`  if (btn.dataset.action === "${action}") {`);
  const end=app.indexOf(action==='claim'?'    if (programKey === "halloween")':'    const wasClaimed',start);
  const statuses=[];
  const context={btn:{dataset:{action,program:'gracePeriod'}},s:{matchedRow:{graceExpiryMs:1}},chatId:'fake',
   setStatus:message=>statuses.push(message),card:{querySelector:()=>({innerHTML:''})},renderTickets:()=>'',};
  vm.runInNewContext(fn('bonusExpired')+'\n(function(){'+app.slice(start,end)+'}\nthrow Error("Expired action was not stopped");})()',context);
  assert.match(statuses[0],/expired/);
 }
});
