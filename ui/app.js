'use strict';
const $ = (selector, root=document) => root.querySelector(selector);
const all = (selector, root=document) => Array.from(root.querySelectorAll(selector));
const call = window.desktop.call;
const view = $('#view'), modal = $('#dialog');
const kinds = {
  ufc:['Frequency','counter','activity'], dmm:['Digital','multimeter','gauge'],
  wlm:['Wavelength','meter','waves'], opm:['Optical','power meter','sun']
};
const label = card => card.alias || kinds[card.type||card.app_type].slice(0,2).join(' ');
const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const icon = name => `<i aria-hidden="true" data-icon="${name}"></i>`;
const button = (act,text,cls='',attrs='') => `<button type="button" class="${cls}" data-act="${act}" ${attrs}>${text}</button>`;
const tool = (act,symbol,text) => button(act,icon(symbol),'ghost icon',`aria-label="${text}" title="${text}"`);
const options = (values,value) => values.map(v=>{
  const [key,title] = Array.isArray(v) ? v : [v,v];
  return `<option value="${esc(key)}" ${String(key)===String(value)?'selected':''}>${esc(title)}</option>`;
}).join('');
const select = (title,key,values,value) => `<label class="field">${title}<select name="${key}">${options(values,value)}</select></label>`;
const input = (title,key,value,extra='') => `<label class="field">${title}<input name="${key}" value="${esc(value)}" ${extra}></label>`;
const check = (title,key,value) => `<label class="check"><input type="checkbox" name="${key}" ${value?'checked':''}>${title}</label>`;
const fmt = n => Number(n).toLocaleString('en-US');
const clock = t => [Math.floor(t/3600),Math.floor(t/60)%60,Math.floor(t)%60].map(n=>String(n).padStart(2,'0')).join(':');
const active = run => ['Starting','Recording','Reconnecting','Saving'].includes(run?.status);
const briefError = e => String(e?.message||e).replace(/^Error invoking remote method 'command': Error: /,'');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const cardFor = id => state.cards.find(d => d.id===id);
const busy = new Set();
const drafts = new Map(), prefs = new Map();
let state, runs={}, version='', page='home', selected, panel, stream, scanPending, toastTimer, dialogCancel, focusDevice;
let entries=[], query={};
const status = (text,cls='') => `<span class="badge ${cls}">${esc(text)}</span>`;
function icons(root=document) {
  all('[data-icon]:not([style])',root).forEach(i=>i.style.setProperty('--icon',`url("../node_modules/lucide-static/icons/${i.dataset.icon}.svg")`));
}
function toast(message) {
  const box = $('#toast');
  if(!box.hidden&&box.textContent===message)return;
  clearTimeout(toastTimer);
  box.textContent=message;
  box.className=''; box.hidden=false;
  toastTimer=setTimeout(()=>{
    box.className='exiting';
    toastTimer=setTimeout(()=>box.hidden=true,170);
  },3600);
}
function dialog(title, body, confirm, apply, cancel, danger=false) {
  dialogCancel=cancel;
  modal.classList.remove('exiting');
  modal.innerHTML=`<form class="stack">
    <h2 id="dialogTitle">${esc(title)}</h2>
    ${body}<p role="alert" hidden class="failed"></p>
    <div class="actions">${['Dismiss','Done'].includes(confirm)?'':button('cancel',danger&&confirm.startsWith('Stop all')?'Keep open':'Cancel','ghost')}
    <button class="${danger?'danger':'primary'}" type="submit">${confirm}</button></div></form>`;
  icons(modal);
  if (!modal.open) modal.showModal();
  else if(!reduced.matches)$('form',modal).animate([{translate:'24px 0'},{translate:'0 0'}],{duration:260,easing:'ease-out'});
  const form = $('form',modal);
  form.onsubmit=async e=>{
    e.preventDefault();
    const submit=$('[type=submit]',form);
    if (submit.disabled) return;
    submit.disabled=true;
    try {
      await apply(form);
      if (form.isConnected) dismiss(false);
    } catch(e) {
      const box=$('[role=alert]',form);box.hidden=false;box.textContent=briefError(e);
    } finally {submit.disabled=false}
  };
  (danger ? $('.actions button',modal) : $('input,select,[type=submit]',form))?.focus();
}
function dismiss(cancel=true) {
  if (cancel && $('[type=submit]',modal)?.disabled) return;
  if (cancel) dialogCancel?.();
  dialogCancel=null;
  modal.classList.add('exiting');
  const finish=()=>{ if(modal.classList.contains('exiting')) modal.close() };
  if(reduced.matches) finish(); else setTimeout(finish,185);
}
modal.oncancel=e=>{e.preventDefault();dismiss()};
function problem(e) {
  if (modal.open) {
    const box=$('[role=alert]',modal);
    if (box) {box.hidden=false;box.textContent=briefError(e);return}
  }
  dialog('OpenUFC',`<p class="details">${esc(briefError(e))}</p>`,'Dismiss',()=>{});
}
function display(type,n,unit,mode) {
  if (!Number.isFinite(n)) return ['—',''];
  if (type==='opm' && mode==='dBm') return n>0?[(10*Math.log10(n*1000)).toFixed(5),'dBm']:['—','dBm'];
  if (type==='opm' && mode==='mW') return [(n*1000).toPrecision(7),'mW'];
  if (type==='ufc') {
    const divisor = Math.abs(n)>=1e9?1e9:Math.abs(n)>=1e6?1e6:Math.abs(n)>=1e3?1e3:1;
    return [(n/divisor).toPrecision(11),({1:'Hz',1000:'kHz',1000000:'MHz',1000000000:'GHz'})[divisor]];
  }
  return [n.toPrecision(type==='wlm'?9:7),unit];
}
// Only the glyphs roll. The text and the clipboard always use the latest sample.
function digits(el,value) {
  const next=String(value),old=el.textContent;
  if(old===next)return;
  if(!old||reduced.matches||document.hidden){
    el.textContent=next;return;
  }
  const now=performance.now();
  el.classList.toggle('fast',now-el.changedAt<360);
  el.changedAt=now;
  const aligned=old.length===next.length&&old.indexOf('.')===next.indexOf('.');
  if(!aligned||!/[0-9]/.test(old)){
    el.textContent=next;
    el.animate([{translate:'0 .22em',color:'var(--tone)'},{translate:'0 0'}],{duration:240,easing:'ease-out'});
    return;
  }
  const down=parseFloat(next.replaceAll(',',''))<parseFloat(old.replaceAll(',',''));
  el.innerHTML=Array.from(next,(n,i)=>n===old[i]||!/^\d\d$/.test(n+old[i])?esc(n):
    `<span class="wheel${down?' down':''}"><span data-old="${esc(old[i])}">${esc(n)}</span></span>`).join('');
}
function reading(el,card,run) {
  const [value,unit]=display(card.type,run?.stats.latest,run?.unit,prefs.get(card.id)?.unit||run?.settings.display_unit);
  if(!el.firstElementChild)el.innerHTML='<span></span> <small></small>';
  digits(el.firstElementChild,value);
  if(el.lastElementChild.textContent!==unit)el.lastElementChild.textContent=unit;
}
function choose(next) {
  if(!next)return;
  const nav=next.parentElement.tagName==='NAV';
  const old=$(nav?'[aria-current]':'.sel',next.parentElement);
  if(old===next)return;
  if(nav){old?.removeAttribute('aria-current');next.setAttribute('aria-current','page')}
  else {old?.classList.remove('sel');next.classList.add('sel')}
  if(old?.offsetWidth&&next.offsetWidth&&!reduced.matches){
    const x=old.offsetLeft-next.offsetLeft,y=old.offsetTop-next.offsetTop;
    next.animate([{transform:`translate(${x}px,${y}px) scaleX(${old.offsetWidth/next.offsetWidth})`},{transform:'none'}],
      {pseudoElement:'::before',duration:340,easing:'cubic-bezier(.18,.8,.23,1)'});
  }
}
function badge(card,run) {
  if (run?.status==='Reconnecting') return status(page==='work'?'Reconnecting':'Retry '+clock(run.remaining).slice(3),'warn');
  if (active(run)) return status(run.status,run.status==='Recording'?'rec':'warn');
  if (run?.status==='Interrupted'&&page!=='work') return status('Interrupted','warn');
  if (run?.status==='Failed'&&page!=='work') return status('Failed','warn');
  if (!card.online) return status('Offline');
  return card.serial ? status('Ready','on') : status('Temporary','warn');
}
function artwork(i) {
  let strands='';
  for(let j=0;j<=30;j++) {
    let path='';
    for(let x=0;x<=420;x+=2) {
      const t=x/420, k=j/30, a=t*Math.PI*2;
      const v=[
        (29*Math.sin(a*2.05+k*2.9)+10*Math.cos(a*3.1-k*2))*Math.sin(a*.5)**1.2,
        (36-8*k)*Math.tanh(5*Math.sin(a*2.4-1.1*k))*(.6+.4*Math.sin(a*.5)),
        (20+k*22)*Math.sin(a*2.2+4*k+a*k*.27)*Math.sin(a*.5),
        32*Math.cos((t-.5)*19+k*2.5)*Math.exp(-((t-.5)**2)*13)+18*(k-.5)
      ][i];
      path+=`${x?'L':'M'}${x} ${(50+v).toFixed(1)}`;
    }
    strands+=`<path d="${path}" opacity="${(.16+.63*j/30).toFixed(2)}"/>`;
  }
  return `<svg aria-hidden="true" viewBox="0 0 420 100" preserveAspectRatio="none" fill="none" stroke="currentColor" stroke-width=".85">${strands}</svg>`;
}
const art = Object.fromEntries(Object.keys(kinds).map((k,i)=>[k,artwork(i)]));
function instrumentTitle(d) {
  const [noun,em]=kinds[d.type], alias=d.alias.trim().split(/\s+/);
  const title=d.alias?`${esc(alias.slice(0,-1).join(' '))} <em>${esc(alias.at(-1))}</em>`:`${noun} <em>${em}</em>`;
  return `<span class="spine"><span>${esc(d.manufacturer.split(' ')[0])} <b>${esc(d.model)}</b></span></span>
    <span class="tile-title">${title}</span>`;
}
function home() {
  const cards = state.cards;
  if (!cards.length) return `<section class="empty page">
    <div class="graphic">${art.ufc}</div><h2>Connect your first instrument</h2>
    <button class="primary" data-page="devices">${icon('server')} Manage devices</button></section>`;
  return `<section class="page" aria-label="Instruments">
    <div class="tiles ${cards.length<=2?'few':cards.length>4?'many':''}">${cards.map((d,i)=>{
      return `<button class="tile" data-kind="${d.type}" data-device="${d.id}" data-act="workspace" style="--delay:${Math.min(i,6)*38}ms" title="${esc(label(d))}">
        ${instrumentTitle(d)}<i class="arrow" data-icon="arrow-up-right"></i>
        <span class="graphic">${art[d.type]}<canvas aria-hidden="true"></canvas></span>
        <span class="line apart"><span class="value"></span><span class="flag"></span></span></button>`;
    }).join('')}</div></section>`;
}
function updateHome() {
  if(document.hidden)return;
  for (const tile of all('.tile')) {
    const d=cardFor(tile.dataset.device);
    if(!d) continue;
    const r=runs[d.id],live=active(r)&&r.count>0;
    const stamp=[r?.id,r?.status,r?.count,r?.remaining,d.online,innerWidth,innerHeight,devicePixelRatio,nativeDark.matches].join('/');
    if(tile.dataset.stamp===stamp) continue;
    tile.dataset.stamp=stamp;
    tile.classList.toggle('measuring',live);
    tile.classList.toggle('offline',(!d.online&&!active(r))||r?.status==='Reconnecting');
    const flag=$('.flag',tile),markup=badge(d,r);
    if(flag.innerHTML!==markup)flag.innerHTML=markup;
    const value=$('.value',tile),canvas=$('canvas',tile);
    if(live){
      reading(value,d,r);
      drawRibbon(canvas,r);
    }else{
      value.textContent='';
      canvas.windowRange=null;canvas.pan?.cancel();
    }
  }
}
function devicePage() {
  const rows=state.found.filter(r=>!state.cards.some(d=>d.resource===r.resource&&
    (r.error||d.serial===r.serial&&d.model===r.model&&d.manufacturer===r.manufacturer)));
  const row=(d,known=false)=>{
    const match=known?d:state.cards.find(c=>c.serial && c.serial===d.serial && c.model===d.model && c.manufacturer===d.manufacturer);
    const id=known?d.id:match?.id;
    const run=runs[id],locked=active(run)?'disabled':'';
    const attrs=`data-device="${id||''}" data-address="${esc(d.resource)}" ${locked}`;
    const probe=state.found.find(r=>r.resource===d.resource);
    const name=known?label(d):d.model?d.manufacturer+' '+d.model:'Unidentified device';
    const info=`<span class="symbol">${icon(kinds[d.type]?.[2]||'unplug')}</span>
      <span class="grow device-info"><span class="line wrap"><b>${esc(name)}</b>
        ${known?icon('arrow-up-right'):''}
        ${known&&(!d.online||!d.serial||active(run)||run?.error||run?.status==='Interrupted')?badge(d,run):''}</span>
        <small>${known?esc(d.manufacturer+' '+d.model)+' · ':''}${esc(d.serial||'Unverified serial')}</small>
        <small class="mono">${esc(d.resource)}</small>
        ${probe?.sensor?`<small>${esc(probe.sensor.name)} · ${esc(probe.sensor.serial)} ${esc(probe.sensor.warning)}</small>`:''}
        ${probe?.error?`<small class="warning">${esc(probe.error)}</small>`:''}</span>`;
    return `<div class="row ${known && focusDevice===id?'target':''}" data-kind="${d.type||''}">
      ${known?button('workspace',info,'device-link',`data-device="${id}" title="Open workspace"`):info}
      ${known?button('edit-device','Manage','',attrs):
        d.error?button('retry','Retry','',attrs):button('attach',match?'Use connection':d.serial?'Add to Instruments':'Use temporarily','primary',attrs)}</div>`;
  };
  return `<section class="page" aria-label="Devices"><div class="bar"><h2>${state.cards.length?'My instruments':'Discovered'}</h2><div class="actions">
    ${(state.demo?'':button('manual','Manual connection'))+button('scan',icon('refresh-cw')+' Refresh')}</div></div>
    ${state.cards.length?`<div class="sheet">${state.cards.map(d=>row(d,true)).join('')}</div>`:''}
    ${rows.length||!state.cards.length?`<div class="sheet">${state.cards.length?'<h2>Discovered</h2>':''}${rows.map(d=>row(d)).join('')||`<p class="dim">${scanPending?'Discovering instruments…':'No devices detected.'}</p>`}</div>`:''}
    ${state.warnings.length?`<details class="sheet"><summary>Driver diagnostics · ${state.warnings.length}</summary>${state.warnings.map(w=>`<p class="details">${esc(w)}</p>`).join('')}</details>`:''}
    </section>`;
}

const demoNotice='Demo recordings are deleted on exit. Export CSV to keep a copy.';
function openSettings() {
  let path=state.directory;
  const old=state.theme;
  dialog('Settings',`${select('Appearance','theme',[['auto','Follow Windows'],['light','Light'],['dark','Dark']],old)}
    ${state.demo?'':`<div class="stack"><span class="dim">Save new recordings to</span><p class="mono details" id="directory">${esc(path)}</p>
    <div>${button('choose','Change folder')}</div></div>`}
    ${button('defaults','Reset appearance','ghost')}
    <div class="line apart details version-row"><span>Version</span><span class="mono" id="app-version">${esc(version)}</span></div>`,
    'Save',async f=>{
      state=await call('preferences',{directory:path,theme:f.elements.theme.value});
      await call('theme',state.theme);
      if(page==='library') await navigate('library');
    },()=>call('theme',old));
  const theme=$('[name=theme]',modal);
  theme.onchange=()=>call('theme',theme.value);
  $('[data-act=defaults]',modal).onclick=()=>{theme.value='auto';theme.onchange()};
  if(!state.demo)$('[data-act=choose]',modal).onclick=async()=>{
    path=await call('choose',path)||path;
    $('#directory').textContent=path;
  };
}
function openDevice(d) {
  dialog(label(d),`<p class="details">${esc(d.manufacturer)} ${esc(d.model)} · ${esc(d.serial||'Unverified serial')}</p>
    ${input('Alias','alias',d.alias,'maxlength="80"')+select('Connection','address',d.addresses,d.resource)}
    <div class="line wrap">${button('test','Check connection')+button('forget','Remove from home','ghost failed')}</div>
    <p class="details" id="diagnosis"></p>`,'Save',async f=>{
      const address=f.elements.address.value;
      if(address!==d.resource) {
        const result=await probe(address);
        if(result.error) throw Error(result.error);
        await call('attach',{address,device:d.id});
      }
      state=await call('rename',{device:d.id,alias:f.elements.alias.value});
      render();
    });
  $('[data-act=test]',modal).onclick=async()=>{
    const box=$('#diagnosis');box.textContent='Checking…';
    try {
      const item=await probe($('[name=address]',modal).value);
      box.textContent=item.error||[item.identity,item.sensor?.name].filter(Boolean).join(' · ');
    } catch(e){box.textContent=briefError(e)}
  };
  $('[data-act=forget]',modal).onclick=()=>dialog('Remove instrument?',`<p>Remove ${esc(label(d))} and its saved preferences? Recordings will stay in the library.</p>`,'Remove',async()=>{
    state=await call('remove',{device:d.id});focusDevice=null;drafts.delete(d.id);prefs.delete(d.id);render();
  },null,true);
}
async function probe(address,protocol) {
  state=await call('probe',{address,protocol:protocol||(/^(USB|TCPIP)/i.test(address)?'visa':'bristol')});
  render();
  if(!state.checked)throw Error('Could not verify the connection');
  return state.checked;
}
async function attach(item,id) {
  state=await call('attach',{address:item.resource,temporary:!item.serial,device:id});
  focusDevice=state.selected;
  render();
  $('.row.target')?.scrollIntoView({block:'nearest',behavior:reduced.matches?'instant':'smooth'});
}
function confirmAttach(item,id) {
  if(item.serial) return attach(item,id);
  dialog('Use temporarily?',`<p>${esc(item.model)} has no verified serial number. Recordings will be marked unverified. Automatic reconnection is unavailable and this card will disappear after exit.</p>`,
    'Use temporarily',()=>attach(item,id));
}
function manual() {
  dialog('Manual connection',`${select('Connection','protocol',[['visa','VISA · USB or LAN'],['bristol','Bristol · USB or Ethernet'],['power','Thorlabs · TLPMX']],'visa')}
    ${input('Address','address','','required maxlength="500" placeholder="USB0::… or host name"')}
    `,'Check connection',async f=>{
    const row=await probe(f.elements.address.value.trim(),f.elements.protocol.value);
    if(row.error) throw Error(row.error);
    if(!row.serial) return confirmAttach(row);
    dialog('Instrument identified',`<h3>${esc(row.manufacturer)} ${esc(row.model)}</h3><p>Serial · ${esc(row.serial)}</p><p class="details">${esc(row.resource)}</p>`,
      'Add to Instruments',()=>attach(row));
  });
  $('[name=protocol]',modal).onchange=e=>{
    $('[name=address]',modal).value=e.target.value==='bristol'?'10.199.199.1:23':'';
  };
}
function footer() {
  const bar=$('#status'),d=cardFor(selected),r=runs[selected];
  if(page==='work'&&d){
    if(bar.dataset.device!==d.id){
      bar.dataset.device=d.id;
      bar.innerHTML=`<span class="compact">${icon('plug')}${esc(d.model)}</span><span>${icon('activity')}<span id="samples"></span> samples</span><span class="end"></span>`;
      icons(bar);
    }
    digits($('#samples'),fmt(r?.count||0));
    const file=r?.file||d.resource;
    if($('.end',bar).textContent!==file)$('.end',bar).textContent=file;
    return;
  }
  delete bar.dataset.device;
  const count=Object.values(runs).filter(active).length;
  const content=`<span>${icon('server')}${state.cards.filter(d=>d.online||active(runs[d.id])).length} connected</span>
    ${count?`<span>${icon('activity')}${count} active</span>`:''}
    <span class="end">${state.free===null?'':(state.free/1073741824).toFixed(1)+' GB free'}</span>`;
  if(bar.dataset.text!==content||$('#samples')){bar.innerHTML=content;bar.dataset.text=content;icons(bar)}
}
function render() {
  unlight();
  panel?.destroy();panel=null;
  const heading=page==='work'?'home':page==='history'?'library':page;
  choose($(`nav [data-page=${heading}]`));
  view.classList.remove('arrive');
  view.innerHTML=page==='home'?home():page==='devices'?devicePage():page==='work'?workspace(cardFor(selected)):
    page==='history'?historyPage():recordList();
  if(page==='work') mountWorkspace();
  if(page==='library') mountLibrary();
  if(page==='history') mountHistory();
  if(page==='home') updateHome();
  icons(view);footer();
}
let navigation=0;
async function navigate(where,id) {
  const seq=++navigation;
  if (where==='library') {
    const response=await call('list');if(seq!==navigation)return;
    entries=response.items;libraryWarnings=response.warnings;
  }
  if (where==='history') {
    const record=await call('metadata',{record:id});if(seq!==navigation)return;
    recordMeta=record;
  }
  const changed=page!==where||selected!==id;
  const source=page==='home'&&where==='work'?all('.tile').find(el=>el.dataset.device===id):null;
  const rect=source?.getBoundingClientRect();
  view.style.setProperty('--origin',rect?(rect.x+rect.width/2)+'px '+(rect.y+rect.height/2-view.offsetTop)+'px':'50% 50%');
  const order=['home','work','library','history','devices'];
  view.style.setProperty('--step',order.indexOf(page)>order.indexOf(where)?'-38px':'38px');
  focusDevice=page==='work'&&where==='devices'?selected:null;
  page=where;selected=id;
  $('#toast').hidden=true;
  view.scrollTop=0;
  render();view.focus({preventScroll:true});
  if(changed)view.classList.add('arrive');
}
let latestSnapshot=0;
function live({sequence, runs:next}) {
  if(sequence<=latestSnapshot)return;
  latestSnapshot=sequence;
  for(const [id,r] of Object.entries(next)){
    if(cardFor(id)&&!active(r)&&active(runs[id])&&runs[id].id===r.id) {
      if(page==='work'&&selected===id)continue;
      if(r.error)problem((r.file||label(cardFor(id)))+' · '+r.error);
      else if(r.status==='Interrupted')toast(label(cardFor(id))+' · '+(r.message||'Recording interrupted'));
      if(page==='library')navigate('library').catch(problem);
    }
  }
  const changed=Object.keys(next).some(k=>runs[k]?.status!==next[k]?.status);
  runs=next;
  if(page==='home')updateHome();
  if(page==='work')updateWorkspace();
  if(page==='history'&&recordMeta.active){
    const r=Object.values(next).find(r=>r.id===recordMeta.record_id);
    if(active(r))panel.set(r);
    else if(!busy.has('reload-history')){
      busy.add('reload-history');
      navigate('history',recordMeta.record_id).catch(problem).finally(()=>busy.delete('reload-history'));
    }
  }
  if(page==='devices'&&changed)render();
  footer();
}
async function scan(force=false) {
  if(scanPending)return;
  scanPending=true;
  try {
    const fresh=await call('scan');
    const diff=JSON.stringify([state.found,state.warnings])!==JSON.stringify([fresh.found,fresh.warnings]);
    state=fresh;scanPending=false;
    if(page==='devices'&&(diff||force||$('.sheet p')?.textContent.includes('Discovering')))render();
    if(page==='home')updateHome();
    if(page==='work')updateWorkspace();
  } finally {scanPending=false;footer()}
}
document.addEventListener('click',async e=>{
  const b=e.target.closest('button');
  if(!b || b.disabled)return;
  const {win,page:where,device,act,address,record}=b.dataset;
  if(!win&&!where&&!act)return;
  const key=act==='run'?'run-'+selected:act||win||where;
  if(busy.has(key))return;
  busy.add(key);
  try {
    if(win)return await call(win);
    if(where){if(where!==page)await navigate(where,record);return}
    switch(act) {
      case 'cancel':dismiss();break;
      case 'preferences':openSettings();break;
      case 'manual':manual();break;
      case 'scan':await scan(true);break;
      case 'retry':await probe(address);break;
      case 'workspace':await navigate('work',device);break;
      case 'edit-device':openDevice(cardFor(device));break;
      case 'attach':await confirmAttach(state.found.find(d=>d.resource===address),device);break;
      default:
        if(page==='work')await workspaceAction(act,b);
        if(page==='library'||page==='history')await libraryAction(act,b);
    }
  } catch(e){problem(e)}
  finally {busy.delete(key)}
});
let lit;
function unlight() {
  if(!lit)return;
  lit.classList.remove('lit');
  for(const prop of ['--dx','--dy'])lit.style.removeProperty(prop);
  lit=null;
}
function light(e) {
  if(reduced.matches)return;
  const el=e.target.closest('.tile,.panel,.instrument');
  if(el!==lit)unlight();
  if(!el)return;
  lit=el;el.classList.add('lit');
  const rect=el.getBoundingClientRect(),x=e.clientX-rect.left,y=e.clientY-rect.top;
  el.style.setProperty('--x',x+'px');el.style.setProperty('--y',y+'px');
  el.style.setProperty('--dx',(0.5-x/rect.width)*5+'px');
  el.style.setProperty('--dy',5+(0.5-y/rect.height)*4+'px');
}
document.addEventListener('pointermove',light);
document.addEventListener('pointerdown',light);
document.addEventListener('pointerup',e=>{if(e.pointerType!=='mouse')unlight()});
document.addEventListener('pointercancel',unlight);
document.documentElement.addEventListener('pointerleave',unlight);
reduced.onchange=()=>{
  if(reduced.matches){
    for(const a of document.getAnimations())a.cancel();
    unlight();
  }
  redraw();
};
const nativeDark=matchMedia('(prefers-color-scheme:dark)');
function redraw(){if(page==='home')updateHome();panel?.paint()}
nativeDark.onchange=redraw;
window.addEventListener('resize',redraw);
document.addEventListener('visibilitychange',()=>{
  if(document.hidden)return;
  for(const tile of all('.tile'))delete tile.dataset.stamp;
  if(panel?.run){panel.rendered='';panel.set(panel.run)}
  redraw();
});
window.addEventListener('unhandledrejection',e=>problem(e.reason));
const fullscreen=$('[data-win=fullscreen]');
window.desktop.onFullscreen(full=>{
  fullscreen.setAttribute('aria-pressed',String(full));
  fullscreen.title=full?'Exit full screen (Esc)':'Full screen (F11)';
  fullscreen.innerHTML=icon(full?'minimize':'maximize');
  icons(fullscreen);
});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&!e.repeat&&!e.defaultPrevented&&!modal.open){
    if(fullscreen.ariaPressed==='true')fullscreen.click();
    else if(page==='history'&&panel?.clearSelection?.())e.preventDefault();
  }
});
window.desktop.onFailure(message=>{stream?.close();problem(message)});
window.desktop.onClose(ids=>{
  dialog('Measurements in progress',`<p>${state.demo?'Stop all virtual instruments and clear the temporary library?':'Stop all tasks and save before closing OpenUFC?'}</p>
    ${ids.map(id=>`<div class="line apart"><b>${esc(label(cardFor(id)))}</b>${badge(cardFor(id),runs[id])}</div>`).join('')}`,
    state.demo?'Stop all and clear demo':'Stop all, save and exit',()=>call('confirm'),null,true);
});
async function init(){
  [state,version]=await Promise.all([call('state'),call('version')]);runs=state.runs;
  if(state.demo) {
    document.title='OpenUFC Demo';
    $('.brand').insertAdjacentHTML('beforeend','<small class="demo">Demo</small>');
  }
  render();view.classList.add('arrive');icons();
  const url=await call('ready');
  stream=new EventSource(url);
  stream.onmessage=e=>live(JSON.parse(e.data));
  stream.onerror=()=>toast('Reconnecting to the measurement process…');
  if(state.warning)problem(state.warning);
  await scan(true);
  if(!state.demo)setInterval(()=>{if(!document.hidden&&!modal.open && ['home','devices','work'].includes(page))scan().catch(problem)},20000);
}
init().catch(async error=>{await call('ready');problem(error)});
