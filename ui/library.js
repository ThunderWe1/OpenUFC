'use strict';
let libraryWarnings=[],recordMeta;
function localDay(date){
  const d=new Date(date);
  return new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,10);
}
function instrumentName(row) {
  return row.instrument_id.split(',').slice(0,3).map(s=>s.trim()).filter(Boolean).join(' · ');
}
const recordName=r=>r.display_name||label(r);
function recordList() {
  const names=new Map(entries.map(row=>[row.instrument_id,(row.alias?row.alias+' · ':'')+row.instrument_id.split(',').slice(1,3).join(' ')]));
  return `<section class="page" aria-label="Library"><div class="bar"><h2 id="record-count"></h2><div class="actions">
    ${button('folder',icon('folder-open')+' Open folder')+tool('reload','refresh-cw','Refresh recordings')}</div></div>
    <form class="filters">
      ${input('Search','text',query.text,'type="search" placeholder="Recording name or device"')}
      ${select('Instrument','instrument',[['','All'],...names],query.instrument)}
      ${select('Status','status',[['','All'],'Complete','Recording','Interrupted','Incomplete'],query.status)}
      ${input('From','from',query.from,'type="date"')+input('To','to',query.to,'type="date"')}
      ${button('clear','Clear','ghost')}</form>
    <p class="details">${state.demo?demoNotice:esc(state.directory)}</p>
    <div id="records" class="sheet"></div>
    ${libraryWarnings.length?`<details class="sheet"><summary>Unreadable files · ${libraryWarnings.length}</summary>
      ${libraryWarnings.map(e=>`<p class="warning">${esc(e)}</p>`).join('')}</details>`:''}</section>`;
}
function mountLibrary() {
  const form=$('.filters');
  form.onsubmit=e=>e.preventDefault();
  form.oninput=()=>{
    query=Object.fromEntries(new FormData(form));
    const rows=entries.filter(r=>
      (!query.text||[recordName(r),r.file,r.alias,r.instrument_id].join(' ').toLowerCase().includes(query.text.toLowerCase()))&&
      (!query.status||r.health===query.status)&&(!query.instrument||r.instrument_id===query.instrument)&&
      (!query.from||localDay(r.started_at)>=query.from)&&(!query.to||localDay(r.started_at)<=query.to));
    $('#record-count').textContent=fmt(rows.length)+(rows.length===1?' recording':' recordings');
    $('[data-act=clear]',form).disabled=!Object.values(query).some(Boolean);
    $('#records').innerHTML=rows.map(r=>`<button class="row record" data-kind="${r.app_type}" data-page="history" data-record="${esc(r.record_id)}">
      <span class="symbol">${icon(kinds[r.app_type][2])}</span><span class="grow stack-name">
        <b title="${esc(r.file)}">${esc(recordName(r))}</b><br><small>${esc(instrumentName(r))}${r.verified?'':' · Unverified'}</small></span>
      <small>${esc(new Date(r.started_at).toLocaleString())}</small><small>${fmt(r.sample_count)} samples</small>
      ${r.health==='Complete'?'':status(r.health,r.active?'rec':'warn')}${icon('chevron-right')}</button>`).join('');
    icons($('#records'));
  };
  form.oninput();
}
function historyPage() {
  const m=recordMeta;
  const title=m.display_name||m.file_name;
  return `<section class="history" data-kind="${m.app_type}">
    <div class="line apart"><div class="line grow">${tool('back','arrow-left','Back to Library')}
      <h2 class="ellipsis" title="${esc(title)}">${esc(title)}</h2></div><div class="actions">
      ${tool('info','info','Recording details')}
      ${m.active?status('Recording','rec'):tool('edit-title','pencil','Rename')+tool('trash','trash-2','Move to trash')+
      button('export',icon('download')+' CSV')}</div></div>
    <div class="line apart"><span class="ellipsis dim">${esc(instrumentName(m))}${m.verified?'':' · Unverified'}</span>
      <small class="ellipsis" id="selection"></small></div>
    ${plotMarkup(m.app_type,!m.active)}</section>`;
}
function mountHistory() {
  const m=recordMeta;
  panel=new Plots(m.app_type,!m.active,{full:true,delta:m.app_type==='ufc'});
  const r=Object.values(runs).find(x=>x.id===m.record_id);
  panel.set(m.active&&r?r:{id:m.record_id,settings:m.settings,unit:m.unit,file:m.file_name,count:m.sample_count,status:'Saved'});
}
async function libraryAction(act,b) {
  const m=recordMeta,record=m?.record_id;
  switch(act) {
    case 'folder':await call('folder');break;
    case 'clear':query={};render();break;
    case 'back':case 'reload':await navigate('library');break;
    case 'info':
      dialog('Recording details',`<p class="details">${esc(m.file_name)} · ${esc(m.instrument_id)}<br>${esc(m.resource)}<br>${esc(m.started_at)}</p>
        <p class="details">${esc(m.acquisition_error||m.recording_error||m.interruption_reason||'')}</p>
        ${Object.entries(m.settings).map(([k,v])=>`<div class="line apart"><span class="dim">${esc(k.replaceAll('_',' '))}</span><b>${esc(v)}</b></div>`).join('')}`,'Done',()=>{});break;
    case 'edit-title':
      dialog('Rename recording',input('Name','title',m.display_name,'maxlength="160" required'),'Save',async f=>{
        await call('title',{record,name:f.elements.namedItem('title').value});await navigate('history',record);
      });break;
    case 'trash':
      dialog('Move to trash?',`<p class="details">${esc(m.display_name||m.file_name)} will move to the .trash folder in your recording directory.</p>`,'Move to trash',async()=>{
        await call('delete',{record});await navigate('library');
      },null,true);break;
    case 'export': {
      const data=panel.data,sel=panel.selection;
      const choices=[['waveform','Full waveform'],['adev','Allan deviation']];
      if(sel){
        choices.splice(1,0,['section-waveform',`Selected section waveform · ${fmt(sel.end-sel.start)} samples`]);
        choices.push(['section-adev',`Selected section Allan deviation · ${fmt(sel.end-sel.start)} samples`]);
      }
      if(data&&data.end-data.first<data.count)choices.splice(sel?2:1,0,['interval',`Visible interval · ${fmt(data.end-data.first)} samples`]);
      dialog('Export CSV',select('Data','series',choices,'waveform'),'Choose file',async f=>{
        const value=f.elements.series.value;
        const series=value.includes('adev')?'adev':'waveform';
        const interval=value.startsWith('section-')?[sel.start,sel.end]:value==='interval'?[data.first,data.end]:null;
        await call('csv',{record,series,interval});
      });break;
    }
    default:panel?.action(act,b);
  }
}
