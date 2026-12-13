/* Game Tips: a live card in the Knowledge tab. It suggests one game a day for each brand and a plain tip on how
   that game works, so the agent can start a conversation in their own words. Tips only: the card shows no payout
   amounts, winner counts or player counts, because it has no real figures to show (decision of 13 Dec 2026).
   Uses the helpers of knowledge.js (esc, button, icon, scrolling, render, copy, toast, ADMIN, S). */
/* Agents see the card only once this is true; the admin preview always shows it. */
const GAME_TIPS_LIVE=true;
const GT_ID='__game-tips';
const GT_BRANDS=['TC','Zyra'];
const GT_TYPES={M:'Mahjong',A:'Ace',S:'Scatter tumble',C:'Coin',R:'Classic 3-reel',W:'Ways',J:'Jackpot'};
const GT_EMOJI=['🙂','👍','🍀','😊'];
/* Agents reply only in BM, English or Chinese; a BM reply to an Indonesian player is allowed. */
const GT_LANGS=[['en','EN'],['ms','BM'],['zh','中文']];
const GT_FOOTER='Reply in BM, English or Chinese. Never promise a win.';
const GT={data:null,config:{games:[],providers:{}},loading:null,error:'',brand:'TC',spin:{TC:0,Zyra:0},view:'list',lang:'en',message:null,saving:false,form:{brand:'TC',name:'',provider:'',type:'',familiar:false},provDraft:{}};
const gameTipsShown=()=>ADMIN||GAME_TIPS_LIVE;

/* ---- pure helpers (also used by the tests) ---- */
function gtHash(s){let h=2166136261;for(const ch of String(s)){h^=ch.charCodeAt(0);h=Math.imul(h,16777619)}return h>>>0}
function gtRng(seed){let a=gtHash(seed);return()=>{a|=0;a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}}
const gtPick=(r,arr)=>arr[Math.floor(r()*arr.length)];
/* The day in Malaysia (UTC+8), as YYYY-MM-DD, so every agent gets the same games all day. */
function gtDay(now=Date.now()){return new Date(now+8*3600e3).toISOString().slice(0,10)}
function gtNextDay(now=Date.now()){return gtDay(now+864e5)}
function gtProvider(data,config,code){return config?.providers?.[code]||data.providers[code]||''}
/* The games in rotation for a brand on a day: the built-in pool plus games the admin added before that day. */
function gtPool(data,config,brand,day){
  const base=(data.groups[brand]||[]).map(g=>({...g}));
  const names=new Set(base.map(g=>g.name.toLowerCase()));
  for(const g of config?.games||[])if(g.brand===brand&&g.from<=day&&!names.has(g.name.toLowerCase())){names.add(g.name.toLowerCase());base.push({name:g.name,provider:g.provider,type:g.type,familiar:!!g.familiar,added:true})}
  return base;
}
/* Today's pick: half the time a well-known game, half the time a lesser-known game of the same type as a well-known
   one ("If you like X, try Y"). The link is made only when both games really are the same type.
   spin 0 is the day's shared pick; Shuffle asks for spin 1, 2, … to get other games: each shuffle shows the next
   3 games of the whole list in a mixed order for the day, so every game comes up before any game repeats. */
function gtToday(data,config,brand,day,spin=0){
  const pool=gtPool(data,config,brand,day),fams=pool.filter(g=>g.familiar),others=pool.filter(g=>!g.familiar);
  if(!pool.length)return null;
  if(spin>0){
    const order=[...pool],rs=gtRng(brand+'|order|'+day);
    for(let i=order.length-1;i>0;i--){const j=Math.floor(rs()*(i+1));[order[i],order[j]]=[order[j],order[i]]}
    const n=Math.min(3,order.length),list=Array.from({length:n},(_,i)=>order[((spin-1)*n+i)%order.length]);
    const pick=list[0],same=pick.familiar?[]:fams.filter(g=>g.type===pick.type);
    /* "plays like" a well-known game of the same type, shown as a label only */
    const anchor=same.length?same[Math.floor(gtRng(brand+'|anchor|'+day+'|'+spin)()*same.length)]:null;
    return{pick,anchor,spin,list};
  }
  const r=gtRng(brand+'|pick|'+day+(spin?'|'+spin:''));
  let pick=null,anchor=null;
  if(fams.length&&r()<0.5)pick=gtPick(r,fams);
  else if(fams.length){
    const start=Math.floor(r()*fams.length);
    for(let i=0;i<fams.length&&!pick;i++){const a=fams[(start+i)%fams.length],same=others.filter(g=>g.type===a.type);if(same.length){anchor=a;pick=gtPick(r,same)}}
    if(!pick)pick=gtPick(r,fams);
  }else pick=gtPick(r,pool);
  const more=fams.filter(g=>g!==pick&&g!==anchor),extra=[];
  while(more.length&&extra.length<2)extra.push(more.splice(Math.floor(r()*more.length),1)[0]);
  return{pick,anchor,spin,list:[pick,...(anchor?[anchor]:[]),...extra].slice(0,3)};
}
/* The next shuffle after `spin` whose pick differs from the current one (a few tries; small pools may repeat). */
function gtNextSpin(data,config,brand,day,spin){
  const now=gtToday(data,config,brand,day,spin)?.pick?.name;
  let s=spin+1;for(let i=0;i<20&&gtToday(data,config,brand,day,s)?.pick?.name===now;i++)s++;
  return s;
}
function gtSentences(text,lang){const parts=lang==='zh'?text.split(/(?<=[。！？])/):text.split(/(?<=[.!?])\s+(?=[A-Z“"0-9])/);return parts.map(x=>x.trim()).filter(Boolean)}
/* A ready message: one sentence per bubble, at most one emoji in the whole message, never a win promise. */
function gtCompose(data,config,today,lang,rand=Math.random){
  const P=data.parts[lang],pk=a=>a[Math.floor(rand()*a.length)];
  const name=g=>{const prov=gtProvider(data,config,g.provider);return prov?P.from.replace('{game}',g.name).replace('{prov}',prov):g.name};
  const fill=(s,o)=>s.replace(/\{(\w+)\}/g,(_,k)=>o[k]??'');
  const tip=pk(data.tips[lang][today.pick.type]||data.tips[lang].W);
  const bubbles=[];const open=pk(P.open),close=pk(P.close);
  if(open)bubbles.push(open);
  const main=fill(pk(today.anchor?P.bridge:P.pick),{game:name(today.pick),anchor:today.anchor?.name||''});
  const mainAt=bubbles.length;bubbles.push(...gtSentences(main,lang));
  const tpl=pk(P.tip),tipText=lang!=='zh'&&!tpl.startsWith('{tip}')?tip[0].toLowerCase()+tip.slice(1):tip;
  bubbles.push(...gtSentences(fill(tpl,{tip:tipText}),lang));
  if(close)bubbles.push(close);
  if(rand()<0.6){const at=close&&rand()<0.5?bubbles.length-1:open&&rand()<0.5?0:mainAt;bubbles[at]+=(lang==='zh'?'':' ')+pk(GT_EMOJI)}
  return{bubbles,tip};
}

/* ---- loading ---- */
async function gtLoad(){
  if(GT.data)return;
  if(!GT.loading)GT.loading=(async()=>{
    const res=await fetch('game-tips/data.json');if(!res.ok)throw new Error('Game list could not be loaded.');
    GT.data=await res.json();
    try{const c=await(await fetch('/game-tips')).json();if(c&&c.ok)GT.config={games:c.games||[],providers:c.providers||{}}}catch(e){}
  })().catch(e=>{GT.error=e.message;GT.loading=null});
  await GT.loading;
}
function openGameTips(){
  S.libraryScroll=app.querySelector('.scroller')?.scrollTop||0;S.open=GT_ID;GT.message=null;GT.error='';
  const brand=GT_BRANDS.find(b=>b.toLowerCase()===String(S.brand).toLowerCase());if(brand)GT.brand=brand;
  GT.lang=['en','ms','zh'].includes(S.lang)?S.lang:'en';
  render({focus:'.document-heading h1'});
  if(!GT.data)gtLoad().then(()=>{if(S.open===GT_ID)render({focus:'.document-heading h1'})});
}

/* ---- markup ---- */
function gtTile(){if(!gameTipsShown())return '';return `<button type="button" class="category-tile" style="--cat:var(--green)" data-action="g-open">Game Tips<span class="category-count">${GAME_TIPS_LIVE?'Live card':'Live card · admin preview'}</span></button>`}
const gtSeg=(action,items,current,label)=>`<div class="brand-segments" role="group" aria-label="${label}">${items.map(([v,t])=>button(action,esc(t),'brand-segment',`data-value="${esc(v)}" aria-pressed="${current===v}"`)).join('')}</div>`;
function gtIcon(g){
  if(g.icon)return `<img class="gt-icon" src="game-tips/${esc(g.icon)}" alt="" loading="lazy">`;
  const ini=g.name.replace(/[^A-Za-z0-9 ]/g,'').split(' ').filter(Boolean).slice(0,2).map(w=>w[0]).join('').toUpperCase();
  return `<span class="gt-icon gt-initials" aria-hidden="true">${esc(ini)}</span>`;
}
const gtLine=g=>{const prov=gtProvider(GT.data,GT.config,g.provider);return g.name+(prov?` (${prov})`:'')};
function gtListView(today){
  const LBL={en:{pick:"Today's pick",shuf:'Suggestion',known:'Well-known',like:'plays like',tip:'Tip idea'},ms:{pick:'Pilihan hari ini',shuf:'Cadangan',known:'Popular',like:'cara main macam',tip:'Idea tip'},zh:{pick:'今日推荐',shuf:'推荐',known:'热门',like:'玩法像',tip:'小贴士'}}[GT.lang];
  const rows=today.list.map((g,i)=>{const sub=[gtProvider(GT.data,GT.config,g.provider),i===0?(today.spin?LBL.shuf:LBL.pick)+(today.anchor?` · ${LBL.like} ${today.anchor.name}`:''):g===today.anchor?LBL.known:''].filter(Boolean).join(' · ');
    return `<div class="gt-row">${gtIcon(g)}<span class="gt-name"><strong>${esc(g.name)}</strong><span>${esc(sub)}</span></span><span class="gt-btns">${g.icon?button('g-image','Image','btn gt-small',`data-i="${i}" aria-label="Copy the ${esc(g.name)} icon"`):''}${button('g-copy-one','Copy','btn gt-small',`data-i="${i}" aria-label="Copy ${esc(g.name)}"`)}</span></div>`}).join('');
  if(!GT.tipFor||GT.tipFor!==today.pick.name+GT.lang){GT.tipFor=today.pick.name+GT.lang;GT.tip=gtPick(Math.random,GT.data.tips[GT.lang][today.pick.type]||GT.data.tips[GT.lang].W)}
  const shuffle=`<div class="gt-shuffle"><span class="muted small">${today.spin?`Shuffled · ${today.spin===1?'1 time':today.spin+' times'}`:'Same 3 games for every agent today'}</span><span class="gt-btns">${today.spin?button('g-unshuffle',"Today's pick",'btn gt-small'):''}${button('g-shuffle','Shuffle','btn gt-small',`aria-label="Shuffle: show 3 other games"`)}</span></div>`;
  return `<section class="doc-card">${shuffle}<div class="gt-list">${rows}</div><p class="gt-tip"><b>${esc(LBL.tip)} (${esc(today.pick.name)}):</b> ${esc(GT.tip)}${button('g-new-tip','Another tip','text-button')}</p></section>`;
}
function gtMessageView(today){
  /* The message is made as soon as the view opens (and again after a brand, language or shuffle change). */
  if(!GT.message)GT.message=gtCompose(GT.data,GT.config,today,GT.lang);
  return `<section class="doc-card reply-card"><div class="doc-card-head"><h2>Message</h2></div><div class="reply-bubbles">${GT.message.bubbles.map((s,i)=>`<button type="button" class="reply-bubble" data-action="g-copy-bubble" data-i="${i}" aria-label="Copy bubble ${i+1}"><span>${esc(s)}</span>${icon('copy')}</button>`).join('')}</div><p class="doc-tip">Send each bubble on its own. Use Message view at most once per chat.</p></section>`;
}
function gtAdmin(){
  if(!ADMIN)return '';
  const f=GT.form,provs=Object.entries({...GT.data.providers,...GT.config.providers}).filter(([,n])=>n).sort((a,b)=>a[1].localeCompare(b[1]));
  const missing=[...new Set(Object.values(GT.data.groups).flat().map(g=>g.provider))].filter(c=>!gtProvider(GT.data,GT.config,c));
  const added=GT.config.games;
  return `<section class="doc-card gt-admin"><div class="doc-card-head"><h2>Add a game</h2><span class="muted small">Admin only</span></div>
<p class="f-hint">A new game joins the rotation from tomorrow (Malaysia time). Without an icon it shows its initials.</p>
<div class="gt-form">${gtSeg('g-f-brand',GT_BRANDS.map(b=>[b,b]),f.brand,'Brand of the new game')}
<label class="f-field"><span class="f-label">Game name</span><input class="f-input" data-g="name" value="${esc(f.name)}" maxlength="60" autocomplete="off"></label>
<label class="f-field"><span class="f-label">Provider</span><select class="f-input" data-g="provider"><option value="">Choose…</option>${provs.map(([c,n])=>`<option value="${esc(c)}" ${f.provider===c?'selected':''}>${esc(n)}</option>`).join('')}</select></label>
<label class="f-field"><span class="f-label">Game type (decides the tips)</span><select class="f-input" data-g="type"><option value="">Choose…</option>${Object.entries(GT_TYPES).map(([c,n])=>`<option value="${c}" ${f.type===c?'selected':''}>${esc(n)}</option>`).join('')}</select></label>
<label class="gt-check"><input type="checkbox" data-g="familiar" ${f.familiar?'checked':''}> Well-known game (players already know it)</label>
${button('g-add','Add game','btn primary',GT.saving?'disabled':'')}</div>
${added.length?`<h3 class="gt-sub">Added games</h3>${added.map((g,i)=>`<div class="gt-row"><span class="gt-name"><strong>${esc(g.name)}</strong><span>${esc([g.brand,gtProvider(GT.data,GT.config,g.provider),GT_TYPES[g.type],g.familiar?'well-known':'','from '+g.from].filter(Boolean).join(' · '))}</span></span>${button('g-remove','Remove','btn gt-small',`data-i="${i}" ${GT.saving?'disabled':''}`)}</div>`).join('')}`:''}
<h3 class="gt-sub">Add a provider</h3><p class="f-hint">Give a short code and the name players see. ${missing.length?`Codes with no name yet: ${missing.map(esc).join(', ')}.`:''}</p>
<div class="f-add-row"><input class="f-input" data-g-prov="code" value="${esc(GT.provDraft.code||'')}" placeholder="Code, e.g. ${esc(missing[0]||'NEW')}" maxlength="8" aria-label="Provider code" autocomplete="off"><input class="f-input" data-g-prov="name" value="${esc(GT.provDraft.name||'')}" placeholder="Name, e.g. Pragmatic Play" maxlength="40" aria-label="Provider name" autocomplete="off">${button('g-provider','Save','btn',GT.saving?'disabled':'')}</div></section>`;
}
function gameTipsView(){
  const nav=`<div class="guide-navigation">${button('back',icon('back')+' Library','btn ghost')}</div>`;
  const head=`<header class="document-heading"><div class="document-badges"><span class="category-name">Game Tips</span>${GAME_TIPS_LIVE?'':'<span class="draft-mark">Admin preview · agents cannot see it</span>'}</div><h1 tabindex="-1">Game Tips</h1><p>One game for today and a tip on how it works. Write to the player in your own words.</p></header>`;
  if(!GT.data)return nav+scrolling(`<article class="guide-document">${head}<p class="muted">${GT.error?esc(GT.error)+' Go back and open it again.':'Loading games…'}</p></article>`);
  const today=gtToday(GT.data,GT.config,GT.brand,gtDay(),GT.spin[GT.brand]||0);
  const controls=`<section class="doc-card gt-controls"><div class="gt-ctl"><span class="muted small">Brand</span>${gtSeg('g-brand',GT_BRANDS.map(b=>[b,b]),GT.brand,'Brand')}</div><div class="gt-ctl"><span class="muted small">View</span>${gtSeg('g-view',[['list','List'],['msg','Message']],GT.view,'View')}</div><div class="gt-ctl"><span class="muted small">Language</span>${gtSeg('g-lang',GT_LANGS,GT.lang,'Language')}</div></section>`;
  const body=!today?'<section class="doc-card"><p class="muted">No games for this brand yet.</p></section>':GT.view==='list'?gtListView(today):gtMessageView(today);
  const rules=`<p class="gt-footer">${esc(GT_FOOTER)}</p>`;
  const bar=`<div class="actionbar"><div class="actions">${GT.view==='msg'?button('g-generate','Generate again','btn')+(GT.message?button('g-copy-all',icon('copy')+' Copy all','btn primary copy'):''):button('g-copy-list',icon('copy')+' Copy list','btn primary copy')}</div></div>`;
  return nav+scrolling(`<article class="guide-document">${head}${controls}${body}${rules}${gtAdmin()}</article>`)+(today?bar:'');
}

/* ---- actions ---- */
/* Copies the game's 1920 x 1080 picture when it has one, otherwise its icon. */
async function gtCopyImage(g){
  try{
    const im=new Image();im.src='game-tips/'+(g.hd||g.icon);await im.decode();
    const c=document.createElement('canvas');c.width=im.naturalWidth;c.height=im.naturalHeight;c.getContext('2d').drawImage(im,0,0);
    const blob=await new Promise(r=>c.toBlob(r,'image/png'));
    await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);toast(g.hd?'Picture copied (1080p). Paste it into the chat.':'Icon copied. Paste it into the chat.');
  }catch(e){gtShowPicture(g);toast('Copy is blocked here. Right-click the picture and choose Copy image.')}
}
/* Opens the picture full size in the Knowledge picture viewer, where it can be right-clicked and copied. */
function gtShowPicture(g){
  const dlg=app.querySelector('dialog.picture-modal');if(!dlg)return;
  const im=dlg.querySelector('img');S.zoom=1;im.removeAttribute('style');dlg.querySelector('.image-window').classList.remove('zoomed');
  dlg.querySelector('#picture-title').textContent='Game picture';dlg.querySelector('#picture-subtitle').textContent=g.name;
  im.onload=()=>{fitWidth=im.getBoundingClientRect().width;zoomControls()};
  im.alt=g.name;im.src='game-tips/'+(g.hd||g.icon);if(!dlg.open)dlg.showModal();
}
async function gtSave(body){
  GT.saving=true;render({keepScroll:true});
  try{
    const res=await fetch('/game-tips',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const data=await res.json().catch(()=>({}));
    if(!res.ok||!data.ok)throw new Error(data.error||'Could not save. Try again.');
    GT.config={games:data.games||[],providers:data.providers||{}};return true;
  }catch(e){toast(e.message);return false}
  finally{GT.saving=false;render({keepScroll:true})}
}
async function gameTipsAction(a,b){
  const today=GT.data&&gtToday(GT.data,GT.config,GT.brand,gtDay(),GT.spin[GT.brand]||0);
  if(a==='g-open')return openGameTips();
  if(a==='g-shuffle'&&GT.data){GT.spin[GT.brand]=gtNextSpin(GT.data,GT.config,GT.brand,gtDay(),GT.spin[GT.brand]||0);GT.message=null}
  if(a==='g-unshuffle'){GT.spin[GT.brand]=0;GT.message=null}
  if(a==='g-brand'){GT.brand=b.dataset.value;GT.message=null}
  if(a==='g-view')GT.view=b.dataset.value;
  if(a==='g-lang'){GT.lang=b.dataset.value;GT.message=null}
  if(a==='g-new-tip')GT.tipFor=null;
  if(a==='g-generate'&&today)GT.message=gtCompose(GT.data,GT.config,today,GT.lang);
  if(a==='g-copy-list'&&today)return copy(today.list.map(gtLine).join('\n'));
  if(a==='g-copy-one'&&today)return copy(gtLine(today.list[Number(b.dataset.i)]));
  if(a==='g-image'&&today)return gtCopyImage(today.list[Number(b.dataset.i)]);
  if(a==='g-copy-bubble'&&GT.message)return copy(GT.message.bubbles[Number(b.dataset.i)]);
  if(a==='g-copy-all'&&GT.message)return copy(GT.message.bubbles.join('\n\n'));
  if(a==='g-f-brand')GT.form.brand=b.dataset.value;
  if(a==='g-add'){const f=GT.form;if((GT.data.groups[f.brand]||[]).some(g=>g.name.toLowerCase()===f.name.trim().toLowerCase())){toast(`${f.name.trim()} is already in the ${f.brand} list.`);return}if(await gtSave({action:'add',brand:f.brand,name:f.name.trim(),provider:f.provider,type:f.type,familiar:f.familiar})){GT.form={...f,name:'',familiar:false};render({keepScroll:true});toast('Game added. It joins the rotation tomorrow.')}return}
  if(a==='g-remove'){const g=GT.config.games[Number(b.dataset.i)];if(g&&confirm(`Remove ${g.name} from ${g.brand}?`)&&await gtSave({action:'remove',brand:g.brand,name:g.name}))toast('Game removed.');return}
  if(a==='g-provider'){if(await gtSave({action:'provider',code:(GT.provDraft.code||'').trim(),name:(GT.provDraft.name||'').trim()})){GT.provDraft={};render({keepScroll:true});toast('Provider saved.')}return}
  render({keepScroll:true});
}
function gameTipsInput(t){
  if(t.dataset.g){const k=t.dataset.g;GT.form[k]=t.type==='checkbox'?t.checked:t.value;return true}
  if(t.dataset.gProv){GT.provDraft[t.dataset.gProv]=t.value;return true}
  return false;
}
if(typeof module!=='undefined')module.exports={gtNextSpin,gtDay,gtNextDay,gtPool,gtToday,gtCompose,gtSentences,GT_TYPES,GT_LANGS,GT_FOOTER};
