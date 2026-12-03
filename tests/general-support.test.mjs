import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
const source=readFileSync(new URL('../app.js',import.meta.url),'utf8');
const fn=name=>source.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0];
const state={c:{username:'972936',brand:'RUSH',notVipResult:true,generalSupportIdentity:{username:'972936',brand:'RUSH'},matchedRow:{},lastUsernameChecked:true,lastUsernameFound:true,lastUsernameValue:'972936'}};
const api=vm.runInNewContext([...['escapeHtml','generalSupportBrand','isConfirmedNonVvip','generalSupportDetails','renderGeneralSupport','renderPlayerInfo'].map(fn),'({generalSupportBrand,isConfirmedNonVvip,generalSupportDetails,renderGeneralSupport,renderPlayerInfo})'].join('\n'),{state,playerNameEditor:()=>null,previewMode:false,COPY_ICON_SVG:''});
test('all supplied URLs are exact and short and full brands map consistently',()=>{
  const paths=['LPK777General','JOM99General','SPIN321General','EZ96General','PP96General','BM69General','RM68General','HOT321General','AS126General','MY36General','VS96General','SK69General','ONG66General','FUN36General','BIG321General','ACE33General','MAX39General','RUSH33General','JUS22GENERAL','NOW32GENERAL','YES82G','JK32G','OMG67G','AC69','ZAS36','SA696General','OG321General'];
  for(const path of paths){const full=path.replace(/GENERAL$/i,'').replace(/G$/,'');const short=full.replace(/[0-9]/g,'');for(const brand of [full,short,short.toLowerCase()]) assert.equal(api.generalSupportBrand(brand).url,'https://livechat96.com/'+path);}
  assert.equal(api.generalSupportBrand('SA969').url,'https://livechat96.com/SA696General');
  for(const brand of ['UNKNOWN','RUSH999','',null,'<img>'])assert.equal(api.generalSupportBrand(brand),null);
});
test('confirmed non-VVIP gets a badge and copy card, without inventing a customer name',()=>{
 const html=api.renderPlayerInfo('c');assert.match(html,/tier-non-vvip/);assert.match(html,/Non-VVIP/);assert.match(html,/copySupportReply/);assert.match(html,/RUSH33General/);assert.match(html,/pi-name/);assert.doesNotMatch(html,/Mr. Saim/);
 assert.equal(api.generalSupportDetails(state.c).reply,'Hi! Please contact our RUSH33 support team through this link for further assistance: https://livechat96.com/RUSH33General');
});
test('no link for VIP, unknown/manual, loading, failed lookup, changed brand or changed player',()=>{
 for(const extra of [{notVipResult:false},{generalSupportIdentity:null},{lookupInFlight:true},{brand:'JOM'},{usernameDraft:'someone-else'}])assert.equal(api.generalSupportDetails({...state.c,...extra}),null);
 assert.equal(api.generalSupportDetails({isUnknown:true,brand:'RUSH'}),null);
});
test('unmapped brand shows a helpful message and no copy action',()=>{
 const old=state.c;state.c={...old,brand:'BKK',generalSupportIdentity:{username:'972936',brand:'BKK'}};
 const html=api.renderGeneralSupport('c');assert.match(html,/No general-support link/);assert.doesNotMatch(html,/copySupport/);state.c=old;
});
