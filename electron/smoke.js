'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const assert = require('node:assert/strict');
const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));

module.exports = async function check(win,demo) {
  const js = code=>win.webContents.executeJavaScript(code);
  const matrix=!!process.env.OPENUFC_MATRIX;
  const errors=[];
  win.webContents.on('console-message',(_,level,message)=>{if(level>=3)errors.push(message)});
  async function performanceSample(label) {
    if(!matrix)return;
    const times=await js(`new Promise(resolve=>{
      const frames=[];let last=performance.now();
      function measure(){
        const now=performance.now();frames.push(now-last);last=now;
        if(frames.length<50)requestAnimationFrame(measure);
        else resolve(frames.sort((a,b)=>a-b));
      }
      requestAnimationFrame(measure)
    })`);
    console.log(label,'frame median/p95 ms',times[25].toFixed(1),times[47].toFixed(1));
  }
  async function displayMatrix(){
    if(!matrix)return;
    const session=win.webContents.debugger;
    session.attach();
    try {
      await session.sendCommand('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:5});
      for(const [width,height,deviceScaleFactor] of [[640,440,1],[1024,600,1.25],[1366,768,1.5],[1920,1080,1],[1920,1080,2],[3840,2160,1]]){
        await session.sendCommand('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor,mobile:false});
        await delay(300);
        const dims=await js(`[innerWidth,innerHeight,Number(devicePixelRatio.toFixed(2))]`);
        assert.deepEqual(dims,[width,height,deviceScaleFactor]);
        const count=await js(`all('.panel').filter(p=>p.clientWidth>0).length`);
        assert.equal(count,width<=895||height<=635?1:2);
        const issue=await js(`(() => {
          const target=all('[data-act=run]').find(b=>b.offsetWidth);
          const plot=panel.wave.getBoundingClientRect();
          const rail=$('.rail .scroller');
          if($('header').scrollWidth>innerWidth||$('[data-win=fullscreen]').offsetWidth<44)return 'window controls';
          if(rail.clientWidth && (rail.scrollHeight>rail.clientHeight+1||rail.scrollWidth>rail.clientWidth+1))return 'clipped instrument controls';
          if(target.offsetHeight<44||target.offsetWidth<44)return 'touch size';
          if(plot.width<250||plot.height<65||plot.bottom>innerHeight||plot.right>innerWidth)return JSON.stringify(plot);
          if(view.scrollWidth>innerWidth||$('.dash').scrollWidth>$('.dash').clientWidth+2)return 'overflow';
          return '';
        })()`);
        assert.equal(issue,'',dims.join(' / '));
        console.log('Touch layout',dims);
      }
      await session.sendCommand('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
      await wait('reduced.matches && !panel.wave.sweep');
      assert.equal(await js(`(() => {
        const field=document.createElement('span');
        field.textContent='123';digits(field,'124');
        return field.textContent==='124'&&!field.children.length;
      })()`),true);
    } finally {
      await session.sendCommand('Emulation.setEmulatedMedia',{features:[]});
      await session.sendCommand('Emulation.clearDeviceMetricsOverride');
      await session.sendCommand('Emulation.setTouchEmulationEnabled',{enabled:false});
      session.detach();
    }
  }
  async function wait(condition) {
    for(let attempt=0;attempt<140;attempt++){
      if(await js(`Boolean(${condition})`))return;
      await delay(70);
    }
    throw Error('Timed out waiting for '+condition+'\\n'+await js('document.body.innerText.slice(0,1200)'));
  }
  async function click(selector) {
    const target=`document.querySelector(${JSON.stringify(selector)})`;
    await wait(target+' && !'+target+'.disabled');
    await js(target+'.click()');
    await delay(80);
  }
  async function shot(title,width,height) {
    win.setContentSize(width,height);
    await delay(600);
    const folder=process.env.OPENUFC_SCREENSHOTS;
    if(folder) {
      await fs.mkdir(folder,{recursive:true});
      await js("Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished.catch(()=>{}))).then(()=>true)");
      win.webContents.invalidate();
      await delay(130);
      const image=await win.webContents.capturePage();
      await fs.writeFile(path.join(folder,title+'.png'), image.resize({width:Math.min(width*2,image.getSize().width)}).toPNG());
    }
    const fault=await js(`(() => {
      const view=document.querySelector('#view');
      if(view.scrollWidth>view.clientWidth+2)return 'horizontal overflow '+view.scrollWidth+' / '+view.clientWidth;
      for(const node of view.querySelectorAll('.tile,.panel.current,.reading,.row,button[data-act=run]')){
        const r=node.getBoundingClientRect();
        if(r.width>0&&(r.x< -1||r.right>innerWidth+2))return 'clipped '+node.className;
      }
      return '';
    })()`);
    assert.equal(fault,'',title+': '+fault);
  }
  async function checkReadout(name,ratio) {
    const value=await js(`(() => {
      const plot=panel.analysis,rect=plot.getBoundingClientRect();
      const {left,right}=panel.analysisScale;
      const x=left+(right-left)*${ratio};
      plot.dispatchEvent(new PointerEvent('pointermove',{pointerType:'mouse',
        clientX:rect.left+x*rect.width/plot.clientWidth,clientY:rect.top+rect.height/2}));
      const box=$('.probe span').getBoundingClientRect();
      const data=panel.opts.analysis==='noise'?panel.noise:panel.adev;
      const text=$('.probe').textContent;
      return {text,visible:!$('.probe').hidden,inside:box.left>=rect.left-1&&box.right<=rect.right+1,
        real:data.points.some(p=>text.includes(String(Number(p.x.toPrecision(9)))+' ') &&
          text.includes(p.y.toExponential(5).replace('e+','E').replace('e','E')))};
    })()`);
    assert.ok(value.visible&&value.real&&value.inside&&value.text.includes(name),JSON.stringify(value));
    if(process.env.OPENUFC_SCREENSHOTS)await shot(name+'-'+ratio,...(await js('[innerWidth,innerHeight]')));
    await js("panel.analysis.dispatchEvent(new PointerEvent('pointerleave'))");
    assert.ok(await js("$('.probe').hidden"));
  }
  await wait('state?.found?.length===4');
  assert.equal(await js('state.demo'),demo);
  await js("desktop.call('theme','dark')");
  if(demo){
    assert.equal(await js('state.cards.length'),4);
    assert.equal(await js('document.querySelector(".demo").textContent'),'Demo');
    assert.equal(await js("(async()=> (await desktop.call('list')).items.length)()"),0);
  } else {
    await shot('empty',1024,707);
    await click('nav [data-page=devices]');
    for(let i=0;i<4;i++){
      await click('[data-act=attach]');
      await wait('state.cards.length==='+String(i+1));
    }
    await shot('devices',1024,707);
    await click('.device-link');
    await wait("page==='work'");
    await click('nav [data-page=devices]');
    await wait("!!$('.row.target .device-link')");
    await click('nav [data-page=home]');
  }
  await wait('document.querySelectorAll(".tile").length===4');
  await js(`Promise.all(all('[data-icon]').map(node=>{
    const img=new Image();
    img.src='../node_modules/lucide-static/icons/'+node.dataset.icon+'.svg';
    return img.decode();
  })).then(()=>true)`);
  assert.equal(await js("all('[data-page=devices]').length"),1);
  await shot('home',1024,707);
  await shot('tablet',640,440);
  await js("desktop.call('theme','light')");
  await shot('light',1366,768);
  await js("desktop.call('theme','dark')");
  await click('.tile[data-kind=ufc]');
  assert.deepEqual(await js(`(() => {
    const rate=$('.rail input[type=range]');
    rate.value=4;rate.dispatchEvent(new Event('input',{bubbles:true}));
    return [rate.getAttribute('aria-valuetext'),$('.rail .storage').textContent,cardFor(selected).settings.sample_rate_hz];
  })()`),['5 kHz','144 MB/h',1000]);
  await js("$('.rail [name=sample_rate_hz]').dispatchEvent(new Event('change',{bubbles:true}))");
  await wait('cardFor(selected).settings.sample_rate_hz===5000');
  await click('.analysis [data-tab=noise]');
  assert.ok(await js("$('[data-act=noise-options]').hidden"));
  await click('.rail [data-act=reset]');
  await click('#dialog [type=submit]');
  await wait("!document.querySelector('dialog[open]') && $('.rail [name=sample_rate_hz]').getAttribute('aria-valuetext')==='1 kHz'");
  await click('[data-channel="2"]');
  await wait("cardFor(selected).settings.channel===2 && $('.rail [aria-pressed=true]').dataset.channel==='2'");
  assert.ok(await js("$('#toast').hidden"));
  await click('.rail [data-act=run]');
  await wait('runs[selected]?.count>0 && panel?.data?.points?.length>0');
  const bounds=win.getBounds();
  await click('[data-win=fullscreen]');
  await wait("fullscreen.ariaPressed==='true' && !$('.chrome').offsetWidth");
  assert.ok(win.isFullScreen());
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
  win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
  await wait("fullscreen.ariaPressed==='false' && $('.chrome').offsetWidth");
  assert.ok(!win.isFullScreen());
  assert.deepEqual(win.getBounds(),bounds);
  assert.ok(await js("$('.rail [name=runName]').matches(':disabled') && $('.rail [name=sample_rate_hz]').matches(':disabled')"));
  await wait('panel.adev?.points.length');
  await shot('counter',1024,707);
  assert.ok(await js("[panel.wave,panel.analysis].every(c=>c.getContext('2d').font.includes('Bahnschrift'))"));
  await checkReadout('ADEV',.37);
  assert.deepEqual(await js(`(() => {
    const chart=document.createElement('canvas'),labels=[];
    chart.style.cssText='position:absolute;visibility:hidden;top:0;width:800px;height:360px';
    document.body.append(chart);
    const ctx=chart.getContext('2d');
    ctx.fillText=text=>labels.push(text);
    let x0,y0,vertical=0,horizontal=0;
    ctx.moveTo=(x,y)=>{x0=x;y0=y};
    ctx.lineTo=(x,y)=>{if(x===x0)vertical++;if(y===y0)horizontal++};
    graph(chart,[[.001,1e-13],[1000,1e-11]],{analysis:'adev',logX:true,logY:true,xTitle:'τ (s)',yTitle:'ADEV'});
    chart.remove();
    return [vertical,horizontal,labels];
  })()`),[55,19,['1E-13','1E-12','1E-11','0.001','0.01','0.1','1','10','100','1000','ADEV','τ (s)']]);
  assert.equal(await js("all('.work .flag').length"),1);
  assert.equal(await js("$('#rate').parentElement.hidden"),true);
  assert.equal(await js("$('.reading .value span').textContent===display('ufc',runs[selected].stats.latest,'Hz')[0]"),true);
  if(matrix&&!await js('reduced.matches')){
    await wait('panel.wave.sweep?.frame && panel.wave.sweep.last<panel.data.points.at(-1)[0]');
  }
  await performanceSample('One recording');
  await displayMatrix();
  await shot('small',640,440);
  await click('.compact [data-act=parameters]');
  assert.equal(await js("document.querySelector('dialog fieldset').disabled"),true);
  await click('#dialog [type=submit]');
  await wait('!document.querySelector("dialog[open]")');
  await click('.compact-tabs [data-tab=noise]');
  await wait('panel?.noise?.points.length && panel.analysisScale');
  await checkReadout('Hz',.91);
  assert.ok(await js("!$('[data-act=noise-options]').hidden"));
  await click('[data-act=noise-options]');
  await click('#dialog [type=submit]');
  await click('.compact-tabs [data-tab=trace]');
  const previous=await js('panel.data.end');
  await wait('panel.data.end>'+previous);
  await click('nav [data-page=home]');
  for(const kind of ['dmm','wlm','opm']){
    await click('.tile[data-kind='+kind+']');
    assert.equal(await js("$('.rail [data-switch]').value"),await js('selected'));
    assert.equal(await js("$('.rail .spine b').textContent"),await js('cardFor(selected).model'));
    if(kind==='wlm')assert.ok(await js("!!$('.rail [name=runName]') && !$('.rail .setting,.rail .section-title')"));
    if(kind==='dmm'){
      await click('.compact [data-act=parameters]');
      await js(`(() => {
        const plc=$('dialog [name=nplc]');
        plc.value=1;plc.dispatchEvent(new Event('change',{bubbles:true}));
      })()`);
      await wait('cardFor(selected).settings.nplc===0.2');
      await click('#dialog [type=submit]');
      await wait("!document.querySelector('dialog[open]') && $('.rail [name=nplc]').getAttribute('aria-valuetext')==='0.2 NPLC'");
    }
    await click('.compact [data-act=run]');
    await wait('runs[selected]?.status==="Recording"');
    await click('nav [data-page=home]');
  }
  await wait('Object.values(runs).every(r=>r.count>0)');
  await shot('live',1024,707);
  await performanceSample('Four recordings');
  await click('[data-win=close]');
  await wait('document.querySelector("dialog[open]")');
  await click('#dialog .actions [data-act=cancel]');
  await delay(220);
  for(const kind of ['ufc','dmm','wlm','opm']){
    await click('.tile[data-kind='+kind+']');
    await wait('runs[selected]?.count>0');
    await click('.rail [data-act=run]');
    await wait('runs[selected]?.status==="Saved"');
    assert.ok(await js("page==='work' && $('#notice').hidden && $('#toast').hidden && !modal.open"));
    if(kind==='ufc'){
      assert.equal(await js("!panel.wave.sweep"),true);
      const id=await js('runs[selected].id');
      await click('nav [data-page=library]');
      await click('.record[data-record="'+id+'"]');
      await wait('page==="history" && panel?.data?.count>0');
      await click('[data-act=in]');
      await wait('panel.data.end-panel.data.first < panel.data.count');
      await shot('history',1024,707);
      await shot('history-small',640,440);
      await click('[data-act=in]');
      await click('[data-act=in]');
      await wait('panel.data.raw && panel.data.end===panel.range.end');
      await js(`(() => {
        const canvas=panel.wave, r=canvas.getBoundingClientRect();
        window.gesture=(type,id,x)=>canvas.dispatchEvent(new PointerEvent('pointer'+type,{
          bubbles:true,pointerType:'touch',pointerId:id,clientX:r.x+r.width*x,clientY:r.y+45}));
      })()`);
      const first=await js('panel.data.first');
      await js("gesture('down',1,.35);gesture('move',1,.55);gesture('up',1,.55)");
      await wait('panel.data.first<'+first);
      const span=await js('panel.data.end-panel.data.first');
      await js("gesture('down',1,.35);gesture('down',2,.65);gesture('move',2,.85);gesture('up',2,.85);gesture('up',1,.35)");
      await wait('panel.data.end-panel.data.first<'+span);
      await shot('zoom',640,440);
      await click('.compact-tabs [data-tab=adev]');
      await wait('panel.analysisScale');
      await checkReadout('ADEV',.02);
      win.setContentSize(1024,707);
      await delay(300);
      await click('[data-act=fit]');
      await wait('panel.data && panel.data.first===0 && panel.data.end===panel.data.count');
      await click('[data-act=select]');
      assert.equal(await js("$('[data-act=select]').getAttribute('aria-pressed')"),'true');
      await js(`(() => {
        const canvas=panel.wave, r=canvas.getBoundingClientRect();
        const {left,right}=panel.scale, sx=r.width/canvas.clientWidth;
        const px=f=>r.left+(left+(right-left)*f)*sx;
        window.selDrag=(type,f)=>canvas.dispatchEvent(new PointerEvent('pointer'+type,{
          bubbles:true,button:0,pointerType:'mouse',pointerId:7,clientX:px(f),clientY:r.top+r.height/2}));
      })()`);
      await js("selDrag('down',.25);selDrag('move',.75);selDrag('up',.75)");
      await wait('panel.selection && panel.adev?.start===panel.selection.start && panel.adev?.end===panel.selection.end');
      const selCheck=await js(`({
        start:panel.selection.start,end:panel.selection.end,total:panel.data.count,
        chipVisible:!$('[data-act=clear-section]').hidden
      })`);
      assert.ok(selCheck.start>0&&selCheck.end<selCheck.total&&selCheck.chipVisible,JSON.stringify(selCheck));
      await shot('section',1024,707);
      await click('[data-act=clear-section]');
      await wait('!panel.selection && panel.adev?.count===panel.data.count');
      await click('[data-act=back]');
    }
    await click('nav [data-page=home]');
  }
  await click('nav [data-page=library]');
  await wait('document.querySelectorAll(".record").length===4');
  await shot('library',1024,707);
  await js("$('.filters [name=text]').value='LAB-C';$('.filters').oninput()");
  assert.equal(await js('all(".record").length'),1);
  await click('[data-act=clear]');
  await click('.record[data-kind=dmm]');
  await click('[data-act=edit-title]');
  await js("$('#dialog input').value='Reference voltage'");
  await click('#dialog [type=submit]');
  await wait('!modal.open && recordMeta.display_name==="Reference voltage"');
  await click('[data-act=back]');
  await click('.record[data-kind=dmm]');
  await click('[data-act=trash]');
  await click('#dialog [type=submit]');
  await wait('!modal.open && all(".record").length===3');
  await click('[data-act=preferences]');
  assert.equal(await js("document.querySelector('#app-version').textContent"),require('../package.json').version);
  assert.equal(await js('!!document.querySelector("#dialog [data-act=choose]")'),!demo);
  assert.equal(await js("all('#dialog [data-act=cancel]').length"),1);
  await click('[data-act=defaults]');
  await click('#dialog [type=submit]');
  await wait('!document.querySelector("dialog[open]")');
  assert.ok(await js("$('#toast').hidden"));
  assert.equal(await js('state.cards.length'),4);
  assert.deepEqual(errors,[]);
  console.log('Photon desktop checks passed');
};
