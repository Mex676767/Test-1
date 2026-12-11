import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {isPositiveBonusStatus,isUnavailableBonusStatus} from './_lib/bonus-status.js';
import {isConfiguredBonusEligible,normalizeBonusConfig} from './_lib/bonus-config.js';
import {initEnv} from './_lib/lark.js';
import {handler} from './lark-search.js';
const positives=['Pass','Passed','Eligible','Approved','Qualified','Valid','Available','Ready','Active'];
const negatives=['Not eligible','Not approved','Not qualified','Not valid','Not available','Not ready','Not active','Not passed','Invalid','Unavailable','Unqualified','Disqualified','Inactive','Claimed','Redeemed','Failed','Expired','Rejected','Cancelled','No bonus'];
test('positive wording is shared by regular and configured bonuses, with negative status taking precedence',()=>{
 const config=normalizeBonusConfig({key:'test-bonus',label:'Test',sourceTableId:'table',rule:'equals',ruleValue:'custom',inquiry:'Test'});
 for(const status of positives)for(const value of [status,status.toLowerCase()+' RM38']){assert.equal(isPositiveBonusStatus(value),true,value);assert.equal(isConfiguredBonusEligible(config,value),true,value);}
 for(const value of ['', 'Pending',...negatives,...negatives.map(n=>'Pass - '+n)])assert.equal(isPositiveBonusStatus(value),false,value);
 for(const value of negatives)assert.equal(isConfiguredBonusEligible(config,value),false,value);
});
test('client hides the same negative wording as the backend',()=>{
 const app=readFileSync(new URL('../app.js',import.meta.url),'utf8');const fn=app.match(/function isHiddenStatus\([^)]*\) \{[\s\S]*?\n\}/)[0];
 const hidden=vm.runInNewContext(fn+'\nisHiddenStatus');
 for(const value of [...positives,...negatives])assert.equal(hidden(value),isUnavailableBonusStatus(value),value);
});
test('every standard bonus accepts positive status wording with old inspection but active expiry',async t=>{
 const original=globalThis.fetch;t.after(()=>{globalThis.fetch=original});let status='';
 initEnv({LARK_APP_ID:'status-app',LARK_APP_SECRET:'fake',LARK_BASE_APP_TOKEN:'base',LARK_TABLE_TOP_PNL_NIGHT:'top',LARK_TABLE_LTV_DAY:'ltv',LARK_TABLE_GRACE_PERIOD:'grace',LARK_TABLE_RISK_PLAYER:'risk',LARK_TABLE_VIP_BOOSTER:'vip',LARK_TABLE_SPECIAL_RELOAD:'reload',LARK_TABLE_TELEGRAM28:'telegram',LARK_TABLE_REDEEM_CODE:'redeem',LARK_TABLE_MOONCAKE:'moon',LARK_TABLE_VS96_FEEDBACK:'feedback'});
 globalThis.fetch=async url=>{
  if(String(url).includes('tenant_access_token'))return new Response(JSON.stringify({code:0,tenant_access_token:'fake',expire:3600}));
  const table=String(url).match(/\/tables\/([^/]+)\/records\/search/)?.[1];
  return new Response(JSON.stringify({code:0,data:{items:table?[{record_id:table,fields:{'SW Check':status,'SW Checker':status,Status:status,'Time of Inspection':1,Date:1,Expired:Date.now()+86400000,'Date Expired':Date.now()+86400000}}]:[]}}));
 };
 for(status of positives){
  const result=await handler({body:JSON.stringify({username:'positive-user',brand:'MY',preview:true})});assert.equal(result.statusCode,200);const {row}=JSON.parse(result.body);
  for(const key of ['topPnl','ltvTest','gracePeriod','riskPlayer','mooncake','vs96Feedback'])assert.equal(row[key],status,key+' '+status);
  assert.equal(row.vipBooster,'Eligible');
  for(const key of ['specialReload','telegram28','redeemCode'])assert.equal(row[key]?.status,status,key+' '+status);
 }
});
