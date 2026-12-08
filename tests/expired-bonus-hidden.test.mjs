import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const app=readFileSync(new URL('../app.js',import.meta.url),'utf8');
const fn=name=>app.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
function harness(row){
 const state={c:{matchedRow:row,claimedPrograms:{}}};
 const context={state,NO_BONUS_PATTERN:/^\s*\d+D\s*No Bonus\s*$/i,FREE_BONUS_PROGRAMS:new Set(),BONUS_CARD_MARKS:{},AUTO_TICKET_PROGRAMS:{},
 allBonusPrograms:()=>[{key:'topPnl',label:'Top P&L'},{key:'gracePeriod',label:'Grace Period'},{key:'riskPlayer',label:'Risk Player'}],usedProgramsInOtherCases:()=>new Set(),
 renderFreeBonusPreviewSwitch:()=>'',renderHalloweenCard:()=>'',halloweenActionable:()=>false,graceMetaHtml:()=>'',riskPlayerCalculation:()=>null,isRiskInformed:()=>false,needsReloadDeposit:()=>false,bonusCardTone:()=>'',formatTicketMeta:value=>value,renderExpiryLine:()=>''};
 return vm.runInNewContext([...['escapeHtml','isHiddenStatus','isClaimableValue','hasAnyBonus','renderTickets'].map(fn),'({ready:()=>hasAnyBonus("c"),html:()=>renderTickets("c")})'].join('\n'),context);
}
test('old expiry dates do not hide eligible Grace and Risk cards or their ready summary',()=>{
 for(const [key,expiry,label,value] of [['gracePeriod','graceExpiryMs','Grace Period','Pass - 58'],['riskPlayer','riskExpiryMs','Risk Player','7D 20% Reload']]){
  for(const date of [1,Date.now()-86400000,Date.now()+86400000,null]){
   const h=harness({[key]:value,[expiry]:date});assert.equal(h.ready(),true);assert.match(h.html(),new RegExp(label));assert.match(h.html(),new RegExp(`data-program="${key}"`));
  }
 }
});
test('terminal statuses remain hidden regardless of dates',()=>{
 for(const status of ['Claimed','Expired','Failed','Not eligible','Ineligible','']){
  const h=harness({topPnl:status,gracePeriod:status,riskPlayer:status,graceExpiryMs:1,riskExpiryMs:1});assert.equal(h.ready(),false);assert.match(h.html(),/No active bonuses/);
 }
});
