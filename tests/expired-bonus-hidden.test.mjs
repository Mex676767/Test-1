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
 return vm.runInNewContext([...['escapeHtml','isHiddenStatus','isClaimableValue','hasAnyBonus','renderTickets'].map(fn),'({ready:()=>hasAnyBonus("c"),html:()=>renderTickets("c")})'].join('\n'),context);
}
// Owner decision, 29 Dec 2026: the status decides, a passed expiry date hides nothing.
test('Grace and Risk cards show whatever their expiry date',()=>{
 for(const [key,expiry,value] of [['gracePeriod','graceExpiryMs','Pass - 58'],['riskPlayer','riskExpiryMs','7D 20% Reload']]){
  for(const date of [1,Date.now()-86400000,Date.now()+86400000,null]){
   const h=harness({[key]:value,[expiry]:date});assert.equal(h.ready(),true);
   assert.ok(h.html().includes(`data-program="${key}"`));
  }
 }
});

test('every regular, special and configured bonus shows, also on results saved with a passed expiry',()=>{
 for(const key of ['topPnl','ltvTest','gracePeriod','riskPlayer','vipBooster','mooncake','vs96Feedback','custom-bonus','telegram28','redeemCode','specialReload','christmas']){
  const value=['telegram28','redeemCode','specialReload','christmas'].includes(key)?{recordId:'fake',status:'Eligible'}:'Pass RM18';
  const h=harness({[key]:value,bonusExpiryMs:{[key]:Date.now()-1000}});
  assert.equal(h.ready(),true,key);
  assert.ok(h.html().includes(`data-program="${key}"`),key);
 }
});

test('a source-table claim is remembered so unclaim then claim again works',()=>{
 assert.match(app,/s\.sourceClaims = \{ \.\.\.s\.sourceClaims, \[programKey\]: source\.recordId \}/);
 assert.match(app,/s\.sourceClaims\?\.\[programKey\] === source\.recordId \? \{ reclaim: true \}/);
});

test('terminal statuses remain hidden regardless of dates',()=>{
 for(const status of ['Claimed','Expired','Failed','Not eligible','Ineligible','']){
  const h=harness({topPnl:status,gracePeriod:status,riskPlayer:status,graceExpiryMs:1,riskExpiryMs:1});assert.equal(h.ready(),false);assert.match(h.html(),/No active bonuses/);
 }
});
