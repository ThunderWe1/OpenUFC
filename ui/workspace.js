'use strict';
function selectDevice(d,cover=false) {
  const name=esc(label(d));
  return `<label class="picker${cover?' instrument':''}" title="${name} · ${esc(d.manufacturer+' '+d.model)}">${cover?
    instrumentTitle(d)+`<span class="graphic">${art[d.type]}</span>`:`<span class="ellipsis">${name}</span>`}
    ${icon('chevron-down')}
    <select aria-label="Select instrument" data-switch>${options(state.cards.map(c=>[c.id,label(c)]),d.id)}</select></label>`;
}
function slider(key,values,current) {
  const rate=key==='sample_rate_hz',title=rate?'Nominal sample rate':'Integration';
  return `<div class="setting steps">
    <div class="line apart"><span class="ellipsis">${title}</span>${rate?'<span class="storage"></span>':''}</div>
    <strong><span></span><small></small></strong>
    <div class="track">
      <input type="range" name="${key}" aria-label="${title}" min="0" max="${values.length-1}" value="${values.indexOf(current)}">
      <div class="ticks" aria-hidden="true" style="--intervals:${values.length-1}">${values.map(v=>`<span data-value="${v}">${rate&&v>=1000?v/1000+'k':v}</span>`).join('')}</div>
    </div>
  </div>`;
}
function previewStep(field) {
  const box=field.closest('.steps'),rate=$('.storage',box);
  const tick=field.nextElementSibling.children[field.valueAsNumber];
  const n=Number(tick.dataset.value);
  const value=rate&&n>=1000?n/1000:n,unit=rate?(n>=1000?'kHz':'Hz'):'NPLC';
  field.setAttribute('aria-valuetext',value+' '+unit);
  digits($('strong span',box),value);
  $('strong small',box).textContent=unit;
  if(rate)rate.textContent=fmt(n*8*3600/1e6)+' MB/h';
  box.style.setProperty('--fill',field.valueAsNumber/field.max*100+'%');
  $('.current',box)?.classList.remove('current');
  tick.classList.add('current');
  return n;
}
function control(d,s) {
  const field=(title,key,values)=>select(title,key,values,s[key]);
  const wavelength=input('Wavelength (nm)','wavelength_nm',s.wavelength_nm,'type="number" min=".000001" step="any" required');
  const auto=check('Auto range','autorange',s.autorange);
  switch(d.type) {
    case 'ufc':
      return `<div class="channels line apart" role="group" aria-label="Channel">Channel
        <div class="segment">${[1,2,3].map(n=>button('channel',n,s.channel===n?'sel':'',`data-channel="${n}" aria-pressed="${s.channel===n}"`)).join('')}</div></div>
        ${slider('sample_rate_hz',d.capabilities.rates,s.sample_rate_hz)}
        <details><summary class="line">${icon('sliders-horizontal')}Analysis settings${icon('chevron-right')}</summary><div class="stack">${wavelength}
          ${check('Fractional ADEV','divide_adev_by_optical_frequency',s.divide_adev_by_optical_frequency)}
          ${check('Divide by √2','divide_adev_by_sqrt2',s.divide_adev_by_sqrt2)}</div></details>`;
    case 'dmm': {
      const functions=d.capabilities.functions;
      const fn=functions.find(f=>f.value===s.measurement_function);
      return `<div class="setting">${field('Function','measurement_function',functions.map(f=>[f.value,f.label]))}</div>`+
        (fn.current?`<p class="warning">Verify the current input and fuse before connecting. Terminals · ${d.capabilities.terminals.join(' A / ')} A</p>`:'')+
        auto+(!s.autorange?field('Input range','range_value',fn.ranges.map(([k,v])=>[v,k])):'')+
        (fn.nplc.length?slider('nplc',fn.nplc,s.nplc):'');
    }
    case 'opm': {
      const limits=d.sensor?.ranges;
      const choices=d.capabilities.ranges.filter(([,v])=>!limits||(v>=limits[0]&&v<=limits[1]));
      return `<div class="setting">${d.sensor?.wavelength===false?'<span>Wavelength</span><strong>Fixed</strong>':wavelength}
        <small class="ellipsis">${esc(d.sensor?.name||'Optical sensor')}</small></div>`+auto+
        (s.autorange?'':field('Power range','manual_range_w',choices.map(([k,v])=>[v,k])));
    }
  }
}
function parameters(d) {
  const s=d.settings;
  const lock=active(runs[d.id])?'disabled':'';
  return `<div class="parameters stack" data-kind="${d.type}">
    ${d.type==='wlm'?'':`<fieldset class="stack" ${lock}>
      <div class="line apart section-title">Acquisition
        ${button('reset',icon('rotate-ccw')+'Reset','ghost','title="Reset measurement parameters"')}</div>
      ${control(d,s)}
    </fieldset>`}
    ${d.type==='opm'?select('Display unit','display_unit',['W','mW','dBm'],prefs.get(d.id)?.unit||s.display_unit):''}
    <fieldset ${lock}>${input('Recording name','runName',drafts.get(d.id)||'','placeholder="Automatic" maxlength="160"')}</fieldset>
  </div>`;
}
function workspace(d) {
  if(!prefs.has(d.id))prefs.set(d.id,{delta:d.type==='ufc'});
  const launch=`<button data-act="run" class="primary" disabled>Start recording</button>`;
  return `<section class="work" data-kind="${d.type}">
    <aside class="rail">
      ${selectDevice(d,true)}
      <div class="scroller">${parameters(d)}</div>
      <div class="stack run"><div class="line apart"><span class="flag"></span><span class="mono elapsed"></span></div>${launch}</div>
    </aside>
    <section class="dash">
      <div class="stats">
        <div class="reading">
          <div class="compact">${selectDevice(d)}</div>
          <button data-act="copy" class="ghost value" aria-label="Copy reading" title="Copy reading">—</button>
        </div>
        <div class="metric extra"><small>Sample rate</small><strong id="rate">—</strong></div>
        <div class="metric"><small>ADEV at 1 s</small><strong id="adev">—</strong></div>
        <div class="line compact">${tool('parameters','sliders-horizontal','Measurement parameters')}${launch}</div>
      </div>
      <div id="notice" class="notice" role="alert" hidden></div>
      ${plotMarkup(d.type)}
    </section></section>`;
}
function mountWorkspace(){
  const d=cardFor(selected);
  panel=new Plots(d.type,false,prefs.get(d.id));
  all('[data-switch]').forEach(el=>el.onchange=()=>navigate('work',el.value));
  bindParameters($('.rail'),d);
  updateWorkspace();
}
function updateWorkspace() {
  const d=cardFor(selected),r=runs[selected],locked=active(r);
  if(!d)return;
  const rate=r?.rate||d.settings.sample_rate_hz;
  const rateText=rate?fmt(rate)+' <small>Sa/s</small>':'Auto';
  const metric=$('#rate');
  metric.parentElement.hidden=(d.type==='ufc'&&rate===d.settings.sample_rate_hz)||(d.type==='wlm'&&!rate);
  if(metric.innerHTML!==rateText)metric.innerHTML=rateText;
  reading($('.reading .value'),d,r);
  for(const b of all('[data-act=run]')) {
    const compact=!!b.closest('.compact');
    const cls=locked?'danger':'primary';
    if(b.className!==cls)b.className=cls;
    const content=r?.status==='Saving'?'Saving…':locked?icon('square')+(compact?'Stop':'Stop recording'):
      icon('play')+(compact?'Run':'Start recording');
    if(b.dataset.content!==content){b.dataset.content=content;b.innerHTML=content}
    b.disabled=r?.status==='Saving'||(!locked&&!d.online)||busy.has('run-'+d.id)||!!saving;
  }
  const flag=$('.work .flag'),markup=badge(d,r);
  if(flag.innerHTML!==markup)flag.innerHTML=markup;
  digits($('.elapsed'),clock(r?.elapsed||0));
  for(const fs of all('.parameters fieldset'))if(fs.disabled!==locked)fs.disabled=locked;
  const box=$('#notice');
  let text='';
  if(r?.error)text=r.error;
  else if(r?.status==='Reconnecting')text=`${clock(r.remaining)} left to reconnect · Showing last reading`;
  else if(r?.status==='Interrupted')text=r.message||'Recording interrupted';
  else if(locked&&r.message)text=r.message;
  if(!d.serial)text='Unverified serial · '+(text||'Temporary device');
  if(!locked&&!d.online){
    text='Offline · '+(text||'Check the connection in Devices');
  }
  if(box.textContent!==text){box.textContent=text;box.hidden=!text}
  if(r)panel.set(r);
  icons(view);
}
let saving=null;
async function storeSettings(d,patch) {
  const previous=saving;
  const task=(async()=>{
    if(previous)await previous;
    const current=cardFor(d.id);
    return call('settings',{device:d.id,settings:{...current.settings,...patch}});
  })();
  saving=task;
  try {
    const fresh=await task;
    state=fresh;
  } finally {
    if(saving===task)saving=null;
    if(page==='work')updateWorkspace();
  }
}
function bindParameters(root,d) {
  const form=$('.parameters',root);
  const details=$('details',form);
  if(details)details.ontoggle=()=>{
    if(details.open)details.scrollIntoView({block:'nearest',behavior:reduced.matches?'instant':'smooth'});
  };
  for(const field of all('input[type=range]',form)){
    previewStep(field);
    field.oninput=()=>previewStep(field);
  }
  form.oninput=e=>{if(e.target.name==='runName')drafts.set(d.id,e.target.value)};
  form.onchange=async e=>{
    const field=e.target,key=field.name;
    if(key==='runName'||!key)return;
    const current=cardFor(d.id);
    if(!field.reportValidity())return;
    const value=field.type==='range'?previewStep(field):field.type==='checkbox'?field.checked:
      typeof current.settings[key]==='number'?Number(field.value):field.value;
    const patch={[key]:value};
    if(key==='display_unit'){
      prefs.get(d.id).unit=field.value;
      if(page==='work'){updateWorkspace();panel.paint()}
      if(active(runs[d.id]))return;
    }
    if(key==='measurement_function'){
      const info=d.capabilities.functions.find(f=>f.value===field.value);
      patch.range_value=info.ranges[0][1];patch.autorange=true;patch.nplc=1;
    }
    if(key==='autorange'&&d.type==='opm'&&!field.checked){
      const range=d.sensor?.ranges,power=current.settings.manual_range_w;
      if(range&&(power<range[0]||power>range[1]))
        patch.manual_range_w=d.capabilities.ranges.find(([,v])=>v>=range[0]&&v<=range[1])?.[1]||range[0];
    }
    try {
      await storeSettings(current,patch);
      if(['measurement_function','autorange'].includes(key)&&form.isConnected) {
        form.outerHTML=parameters(cardFor(d.id));bindParameters(root,cardFor(d.id));
        icons(root);$('[name='+key+']',root).focus({preventScroll:true});
      }
    } catch(e){
      if(field.type==='range'&&field.isConnected){
        field.value=all('.ticks span',form).findIndex(t=>Number(t.dataset.value)===cardFor(d.id).settings[key]);
        previewStep(field);
      }
      problem(e);
    }
  };
}

function noiseOptions(plot) {
  const s={...plot.run.settings,...plot.opts.noise};
  dialog('Frequency noise',
    select('Segment length','lengthField',Array.from({length:11},(_,i)=>16*2**i),s.fn_segment_length)+
    select('Window','window',['hann','hamming','boxcar'],s.fn_window)+
    select('Overlap (%)','overlap',[0,50,75],s.fn_overlap_percent)+
    check('Log frequency axis','xaxis',s.fn_log_x)+check('Log density axis','yaxis',s.fn_log_y),'Apply',async f=>{
      const v=f.elements;
      const patch={fn_segment_length:Number(v.lengthField.value),fn_window:v.namedItem('window').value,
        fn_overlap_percent:Number(v.overlap.value),fn_log_x:v.xaxis.checked,fn_log_y:v.yaxis.checked};
      plot.opts.noise=patch;
      if(!plot.history&&!active(plot.run)){
        await storeSettings(cardFor(selected),patch);
      }
      plot.analyze();
    });
}
async function workspaceAction(act,b) {
  const d=cardFor(selected), r=runs[d.id], o=prefs.get(d.id);
  switch(act){
    case 'copy':{
      if(r?.stats.latest==null)break;
      await navigator.clipboard.writeText(display(d.type,r.stats.latest,r.unit,o.unit||r.settings.display_unit).join(' ')+' · '+r.received_at+' · '+r.file+' · '+r.count);
      break;
    }
    case 'parameters':
      dialog(label(d),`${badge(d,r)}${parameters(d)}`,'Done',async()=>{
        if(saving)await saving;
        if(page==='work')render();
      },()=>{if(page==='work')render()});
      bindParameters(modal,d);
      break;
    case 'channel':
      if(b.classList.contains('sel'))return;
      await storeSettings(d,{channel:Number(b.dataset.channel)});
      for(const ch of all('[data-channel]')){
        const on=ch.dataset.channel===b.dataset.channel;
        ch.setAttribute('aria-pressed',on);
        if(on)choose(ch);
      }
      break;
    case 'run':
      all('[data-act=run]').forEach(el=>el.disabled=true);
      try {
        if(active(r))live(await call('stop',{device:d.id,record:r.id}));
        else {
          if(saving)await saving;
          if(all('.rail input').some(input=>!input.reportValidity()))return;
          live(await call('start',{device:d.id,name:drafts.get(d.id)||''}));
          drafts.delete(d.id);
          if(page==='work'&&selected===d.id)all('[name=runName]').forEach(el=>el.value='');
        }
      } finally {busy.delete('run-'+d.id);if(page==='work')updateWorkspace()}
      break;
    case 'reset':
      dialog('Reset measurement parameters?',`<p>Restore defaults for ${esc(label(d))}. Your alias and recordings will stay unchanged.</p>`,'Reset',async()=>{
        state=await call('reset',{device:d.id});prefs.delete(d.id);render();
      });break;
    default:panel?.action(act,b);
  }
}
