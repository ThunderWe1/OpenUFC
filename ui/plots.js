'use strict';
function surface(canvas) {
  const w=canvas.clientWidth,h=canvas.clientHeight;
  if(w<2||h<2)return;
  const dpi=devicePixelRatio;
  const width=Math.round(w*dpi),height=Math.round(h*dpi);
  if(canvas.width!==width)canvas.width=width;
  if(canvas.height!==height)canvas.height=height;
  const ctx=canvas.getContext('2d');
  ctx.reset();
  ctx.scale(dpi,dpi);
  const {color,fontFamily}=getComputedStyle(canvas);
  return {ctx,w,h,color,fontFamily};
}

// Animate only the viewport. Data and gaps stay in sample coordinates.
function stopSweep(canvas){
  cancelAnimationFrame(canvas.sweep?.frame);
  canvas.sweep=null;
}
function sweep(canvas,run,first,last,draw) {
  const old=canvas.sweep;
  stopSweep(canvas);
  if(run?.status!=='Recording'||reduced.matches||document.hidden||first===last){
    draw(first,last,1);return;
  }
  const now=performance.now();
  const prev=old?.id===run.id&&old.last>=first&&old.last<last?old:null;
  const state=canvas.sweep={id:run.id,first,last,at:now};
  if(!prev&&old?.id===run.id){draw(first,last,1);return}
  const duration=prev?Math.min(620,Math.max(100,(now-prev.at)*.82)):440;
  const step=time=>{
    const t=document.hidden||reduced.matches?1:Math.min(1,Math.max(0,(time-now)/duration));
    const k=t*(2-t);
    if(prev) {
      state.first=first+(prev.first-first)*(1-k);
      state.last=last+(prev.last-last)*(1-k);
    }
    draw(state.first,state.last,k);
    state.frame=t<1?requestAnimationFrame(step):null;
  };
  step(now);
}
function tip(ctx,x,y,k) {
  ctx.beginPath();ctx.arc(x,y,3,0,2*Math.PI);ctx.fill();
  if(k===1)return;
  ctx.beginPath();ctx.arc(x,y,4+k*8,0,2*Math.PI);
  ctx.globalAlpha=.36*(1-k);ctx.fill();ctx.globalAlpha=1;
}
function drawRibbon(canvas,run) {
  const s=surface(canvas);
  const points=run.trend,valid=points.filter(Boolean);
  if(!s||!valid.length){canvas.windowRange=null;return}
  const {ctx,w,h,color}=s;
  const levels=valid.map(p=>p[1]);
  const lo=Math.min(...levels),hi=Math.max(...levels);
  ctx.strokeStyle=ctx.shadowColor=ctx.fillStyle=color;
  ctx.lineJoin='round';
  const from=valid[0][0],span=valid.at(-1)[0]-from;
  const path=new Path2D();
  let gap=true,y;
  for(const p of points){
    if(!p){gap=true;continue}
    const x=span?(p[0]-from)/span*(w-11):w-11;
    y=h*(.42-(p[1]-(lo+hi)/2)/(hi-lo||1)*.61);
    if(gap)path.moveTo(x,y);else path.lineTo(x,y);
    gap=false;
  }
  for(let j=14;j>=0;j--){
    ctx.setTransform(devicePixelRatio,0,0,devicePixelRatio,0,j*h*.014*devicePixelRatio);
    ctx.globalAlpha=j===0?1:.29-j*.018;
    ctx.lineWidth=j===0?1.6:.75;
    ctx.shadowBlur=j===0?7:0;
    ctx.stroke(path);
  }
  tip(ctx,w-11,y,1);

  // With no chart axes the compositor can pan the already drawn filaments.
  const old=canvas.windowRange,now=performance.now();
  canvas.windowRange={from,span,id:run.id,at:now};
  canvas.pan?.cancel();
  if(!old?.span||old.id!==run.id||reduced.matches||run.status!=='Recording'||from>=old.from+old.span)return;
  const dx=(from-old.from)/old.span*(w-11),scale=span/old.span;
  if(dx||scale!==1)canvas.pan=canvas.animate([
    {transform:`translateX(${dx}px) scaleX(${scale})`},{transform:'none'}
  ],{duration:Math.min(680,(now-old.at)*.83),easing:'cubic-bezier(.22,.55,.35,1)'});
}
const compactNumber=v=>v===0?'0':Math.abs(v)<.001||Math.abs(v)>=1e6?v.toExponential(2):String(Number(v.toPrecision(5)));
function plotMarkup(type,history=false) {
  const frequency=type==='ufc';
  const tab=(key,label)=>button('tab',label,'',`data-tab="${key}"`);
  const sub=(short)=>tab('adev',short?'ADEV':'Allan deviation')+(frequency?tab('noise',short?'Noise':'Frequency noise'):'');
  const sectionChip=title=>`<button type="button" class="ghost chip" data-act="clear-section" hidden title="${title}"><span class="ellipsis"></span>${icon('x')}</button>`;
  const plot=(name,title)=>`<figure class="panel ${name}">
    <div class="toolrow">
      ${name==='wave'?`<h3>${icon('activity')}${title}</h3>`:(frequency?`<div class="tabs">${sub(false)}</div>`:'<h3>Allan deviation</h3>')}
      <span class="grow"></span>
      ${name==='wave'?(
        (history?sectionChip('Clear selected section')+`<button type="button" class="ghost" data-act="select" aria-pressed="false" title="Select section for ADEV (or Shift+drag)">Select</button>`:'')+
        (frequency?button('delta','ΔHz','ghost'):'')+
        (history?`<div class="segment">${tool('out','minus','Zoom out')+tool('in','plus','Zoom in')+button('fit','Fit')}</div>`:
        `<div class="segment">${button('recent','Recent')+button('full','Full')}</div>`)
      ):`<span class="dim ellipsis" id="analysisInfo"></span>${history?sectionChip('Show full recording ADEV'):''}${frequency?tool('noise-options','sliders-horizontal','Frequency noise settings'):''}`}
      ${tool('expand','maximize','Expand or restore chart')}
    </div>
    <div class="plot"><canvas ${history&&name==='wave'?'tabindex="0"':''} aria-label="${title}"></canvas>
      ${name==='analysis'?'<div class="probe" role="tooltip" hidden><span></span></div>':''}</div>
    </figure>`;
  return `<div class="tabs compact-tabs">${tab('trace','Trace')+sub(true)}</div>
    <section class="plots">${plot('wave','Waveform')+plot('analysis','Allan deviation')}</section>`;
}

// Logarithmic coordinates are base-10 exponents. Only whole decades receive labels.
function decades(lo,hi) {
  const first=Math.floor(lo);
  return [first,Math.max(first+1,Math.ceil(hi))];
}
function logTicks(first,last,pixels,spacing,draw) {
  const step=Math.max(1,Math.ceil((last-first)*spacing/pixels));
  for(let e=first;e<=last;e++){
    draw(e,true,(e-first)%step===0);
    if(e<last)for(let n=2;n<10;n++)draw(e+Math.log10(n),false,false);
  }
}
function tauTick(e) {
  return e<0?'0.'+'0'.repeat(-e-1)+'1':'1'+'0'.repeat(e);
}

function graph(canvas,points,{xTitle,yTitle,logX,logY,transform=v=>v,run,analysis,empty,selection}) {
  const s=surface(canvas);
  if(!s){stopSweep(canvas);return}
  const {ctx,w,h,color}=s;
  const fs=Math.max(12,Math.min(17,w/60));
  ctx.font=fs+'px '+s.fontFamily;ctx.textBaseline='middle';
  const dim=getComputedStyle($('#status')).color;
  const adev=analysis==='adev';
  const px=(v,log)=>log?(v>0?Math.log10(v):NaN):v;
  const valid=[];
  for(const p of points||[]) {
    if(!p||p[1]==null){valid.push(null);continue}
    const x=px(p[0],logX),y=px(transform(p[1]),logY);
    valid.push(Number.isFinite(x)&&Number.isFinite(y)?[x,y,p]:null);
  }
  const samples=valid.filter(Boolean);
  if(!samples.length){
    stopSweep(canvas);
    ctx.fillStyle=dim;ctx.textAlign='center';
    const zero=adev&&points?.length&&points.every(p=>p[1]===0);
    ctx.fillText(zero?'ADEV = 0 · Outside log scale':points?.length?'No plottable samples':empty,w/2,h/2);
    return;
  }
  let min=Math.min(...samples.map(p=>p[1])),max=Math.max(...samples.map(p=>p[1]));
  let from=samples[0][0],to=samples.at(-1)[0];
  if(adev){
    [min,max]=decades(min,max);
    [from,to]=decades(from,to);
  }else{
    const pad=(max-min)*.096||Math.max(Math.abs(max)*.000001,1e-9);
    min-=pad;max+=pad;
  }
  const decimals=Math.max(0,2-Math.floor(Math.log10(max-min)));
  const magnitude=Math.max(Math.abs(min),Math.abs(max));
  const digits=Math.min(15,Math.max(2,Math.ceil(Math.log10(magnitude/(max-min)))+2));
  const yLabel=v=>adev?'1E'+v:logY?compactNumber(10**v):
    magnitude<.001||magnitude>=1e10?v.toExponential(digits):String(+v.toFixed(Math.min(16,decimals)));
  const left=Math.max(46,ctx.measureText(yLabel(min)).width+14,ctx.measureText(yLabel(max)).width+14);
  const right=w-20,top=fs+10,bottom=h-fs-10;
  if(bottom<=top||right<=left){stopSweep(canvas);return}
  const scale={left,right,top,bottom};
  sweep(canvas,run,from,to,(from,to,k)=>{
    ctx.clearRect(0,0,w,h);
    const X=x=>left+(right-left)*(to===from?.5:(x-from)/(to-from));
    const Y=y=>bottom-(y-min)/(max-min)*(bottom-top);
    scale.X=X;scale.from=from;scale.to=to;
    const grid=(x,y,a,b,major=true)=>{
      ctx.strokeStyle=dim;ctx.globalAlpha=major ? (adev ? .3 : .16) : .12;ctx.lineWidth=major ? .85 : .65;
      ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(a,b);ctx.stroke();ctx.globalAlpha=1;
    };
    ctx.fillStyle=dim;
    ctx.textAlign='right';
    if(adev) {
      logTicks(min,max,bottom-top,fs+4,(v,major,label)=>{
        const y=Y(v);
        grid(left,y,right,y,major);
        if(label)ctx.fillText(yLabel(v),left-8,y);
      });
      const gap=Math.max(ctx.measureText(tauTick(from)).width,ctx.measureText(tauTick(to)).width)+13;
      logTicks(from,to,right-left,gap,(v,major,label)=>{
        const x=X(v);
        grid(x,top,x,bottom,major);
        if(label){
          ctx.textAlign=v===from?'left':v===to?'right':'center';
          ctx.fillText(tauTick(v),x,h-fs*.6);
        }
      });
    }else{
      const ny=Math.max(1,Math.min(6,Math.floor((bottom-top)/(fs+12))));
      const nx=Math.max(1,Math.min(9,Math.floor((right-left)/86)));
      for(let i=0;i<=ny;i++){
        const v=min+i/ny*(max-min);grid(left,Y(v),right,Y(v));
        ctx.fillText(yLabel(v),left-8,Y(v),left-9);
      }
      const step=(samples.at(-1)[0]-samples[0][0]||1)/nx;
      const base=10**Math.floor(Math.log10(step));
      const tick=run?([1,2,5,10].find(n=>n*base>=step)||10)*base:step;
      const start=run?Math.ceil(from/tick)*tick:from;
      const dp=Math.max(0,Math.min(9,Math.ceil(-Math.log10(tick))+1));
      for(let i=0;i<=nx;i++){
        const v=start+i*tick,x=X(v);
        if(x>right+.01)break;
        if(to===from&&i)break;
        grid(x,top,x,bottom);
        ctx.textAlign=x>right-35?'right':x<left+35?'left':'center';
        ctx.fillText(logX?compactNumber(10**v):String(+v.toFixed(dp)),x,h-fs*.6,(right-left)/nx*.94);
      }
    }
    ctx.textAlign='left';ctx.fillText(yTitle,2,fs*.55,w*.66);
    ctx.textAlign='right';ctx.fillText(xTitle,right,fs*.55,w*.31);
    if(selection&&Number.isFinite(selection.startTime)&&Number.isFinite(selection.endTime)){
      const rawA=X(Math.min(selection.startTime,selection.endTime));
      const rawB=X(Math.max(selection.startTime,selection.endTime));
      const x1=Math.max(left,Math.min(right,rawA));
      const x2=Math.max(left,Math.min(right,rawB));
      if(x2>x1){
        ctx.fillStyle=color;ctx.globalAlpha=.14;
        ctx.fillRect(x1,top,x2-x1,bottom-top);
      }
      const hh=Math.min(24,Math.max(10,(bottom-top)*.34));
      for(const ex of [rawA,rawB]){
        if(ex<left-1||ex>right+1)continue;
        ctx.strokeStyle=color;ctx.globalAlpha=.85;ctx.lineWidth=1.5;
        ctx.beginPath();ctx.moveTo(ex,top);ctx.lineTo(ex,bottom);ctx.stroke();
        ctx.fillStyle=color;ctx.globalAlpha=1;
        ctx.beginPath();ctx.roundRect(ex-2.5,(top+bottom)/2-hh/2,5,hh,2.5);ctx.fill();
      }
      ctx.globalAlpha=1;
    }
    ctx.strokeStyle=ctx.fillStyle=color;ctx.lineWidth=1.65;ctx.lineJoin='round';
    ctx.save();
    ctx.beginPath();ctx.rect(left-4,0,right-left+(k===1?8:4),h);ctx.clip();
    let gap=true;
    ctx.beginPath();
    for(const v of valid) {
      if(!v){gap=true;continue}
      const x=X(v[0]),y=Y(v[1]);
      if(gap)ctx.moveTo(x,y);else ctx.lineTo(x,y);
      gap=false;
      if(v[0]>to)break;
    }
    ctx.shadowBlur=4;ctx.shadowColor=color;ctx.stroke();
    ctx.restore();
    const dot=(x,y,r)=>{ctx.beginPath();ctx.arc(x,y,r,0,2*Math.PI);ctx.fill()};
    const visible=samples.findLastIndex(v=>v[0]<=to);
    if(samples.length<70)for(let i=0;i<=visible;i++)dot(X(samples[i][0]),Y(samples[i][1]),2.5);
    const head=samples[visible];
    if(head&&(samples.length>=70||run))tip(ctx,X(head[0]),Y(head[1]),k);
    if(analysis){
      scale.atX=x=>{
        const target=from+(x-left)/(right-left)*(to-from);
        let lo=0,hi=samples.length-1;
        while(lo<hi){
          const mid=(lo+hi)>>1;
          if((samples[mid][0]+samples[mid+1][0])/2<target)lo=mid+1;else hi=mid;
        }
        const [tx,ty,raw]=samples[lo];
        return {x:X(tx),y:Y(ty),raw};
      };
    }
  });
  return scale;
}
class Plots {
  constructor(type,history,opts) {
    this.type=type;this.history=history;this.opts=opts;
    this.wave=$('.wave canvas');this.analysis=$('.analysis canvas');
    this.probe=$('.probe');
    this.selectMode=false;this.selection=null;this.draftSelection=null;
    this.ro=new ResizeObserver(()=>this.paint());
    this.ro.observe(this.wave);this.ro.observe(this.analysis);
    this.analysisInput();
    if(history)this.historyInput();
    this.tabs();
  }
  formatSpan(sel) {
    return `${compactNumber(sel.startTime)}–${compactNumber(sel.endTime)} s · ${fmt(sel.end-sel.start)}`;
  }
  syncSelectionUI() {
    for(const b of all('[data-act=select]')){
      b.classList.toggle('sel',this.selectMode);
      b.setAttribute('aria-pressed',String(this.selectMode));
    }
    this.wave.classList.toggle('selecting',this.selectMode);
    const shown=this.draftSelection||this.selection;
    for(const chip of all('[data-act=clear-section]')){
      chip.hidden=!shown;
      const text=shown?this.formatSpan(shown):'';
      if(chip.firstElementChild.textContent!==text)chip.firstElementChild.textContent=text;
    }
  }
  timeToIndex(t,preferEnd=false) {
    if(!this.data||!this.data.count)return 0;
    const count=this.data.count;
    if(this.type==='ufc'){
      const rate=this.run.settings.sample_rate_hz;
      if(preferEnd&&t>=(count-1)/rate-.5/rate)return count;
      return Math.max(0,Math.min(count,Math.round(t*rate)));
    }
    const pts=this.data.points,idxs=this.data.indices||[];
    const valid=[];
    for(let i=0;i<pts.length;i++)if(pts[i]&&idxs[i]!=null)valid.push([pts[i][0],idxs[i]]);
    if(!valid.length)return preferEnd?count:0;
    if(t<=valid[0][0])return preferEnd?Math.min(count,valid[0][1]+1):valid[0][1];
    if(t>=valid.at(-1)[0])return preferEnd?Math.min(count,valid.at(-1)[1]+1):valid.at(-1)[1];
    let lo=1,hi=valid.length-1;
    while(lo<hi){
      const mid=(lo+hi)>>1;
      if(valid[mid][0]<t)lo=mid+1;else hi=mid;
    }
    const a=valid[lo-1],b=valid[lo];
    let idx;
    if(b[1]-a[1]<=1||b[0]===a[0])idx=(t-a[0])<(b[0]-t)?a[1]:b[1];
    else idx=Math.round(a[1]+(t-a[0])/(b[0]-a[0])*(b[1]-a[1]));
    return Math.max(0,Math.min(count,preferEnd?idx+1:idx));
  }
  buildSelection(tA,tB) {
    const loT=Math.min(tA,tB),hiT=Math.max(tA,tB);
    const count=this.data.count;
    let start=this.timeToIndex(loT,false),end=this.timeToIndex(hiT,true);
    start=Math.max(0,Math.min(count-1,start));
    end=Math.max(start+1,Math.min(count,end));
    if(this.type==='ufc'){
      const rate=this.run.settings.sample_rate_hz;
      return {start,end,startTime:start/rate,endTime:(end-1)/rate};
    }
    return {start,end,startTime:loT,endTime:hiT};
  }
  commitSelection(sel) {
    this.draftSelection=null;this.selection=sel;this.adev=null;this.pointer=null;
    this.syncSelectionUI();this.paint(true);
    if(this.opts.analysis!=='noise')this.analyze();
  }
  clearSelection() {
    if(!this.selection&&!this.draftSelection&&!this.selectMode)return false;
    if(this.selection||this.draftSelection){
      this.selection=null;this.draftSelection=null;this.adev=null;this.pointer=null;
      this.syncSelectionUI();this.paint(true);
      if(this.opts.analysis!=='noise')this.analyze();
    }else if(this.selectMode){
      this.selectMode=false;this.syncSelectionUI();
    }
    return true;
  }
  destroy() {stopSweep(this.wave);this.ro.disconnect();this.dead=true;cancelAnimationFrame(this.timer)}
  tabs() {
    const key=this.opts.tab||'trace', trace=key==='trace';
    $('.wave').classList.toggle('current',trace);
    $('.analysis').classList.toggle('current',!trace);
    choose($('.compact-tabs [data-tab='+key+']'));
    choose($('.analysis [data-tab='+(this.opts.analysis||'adev')+']'));
    $('[data-act=delta]')?.classList.toggle('sel',!!this.opts.delta);
    choose($(this.opts.full?'[data-act=full]':'[data-act=recent]'));
    const settings=$('[data-act=noise-options]');
    if(settings)settings.hidden=this.opts.analysis!=='noise'||!this.run?.file;
    this.paint();
  }
  set(run) {
    if(!run)return;
    const fileChanged=this.run?.file!==run.file;
    if(this.run?.id!==run.id){
      if(this.opts.record!==run.id){this.opts.record=run.id;this.opts.noise=null}
      stopSweep(this.wave);
      this.range=null;this.data=null;this.adev=this.noise=null;
      this.selectMode=false;this.selection=null;this.draftSelection=null;
      this.syncSelectionUI();
      this.lastAnalysis=0;this.rendered='';
    }
    this.run=run;
    if(fileChanged)this.tabs();
    if(!run.file||document.hidden){this.paint();return}
    if(run.status!=='Recording'&&this.wave.sweep)this.paint();
    const stamp=[run.id,run.count,run.status,this.opts.full].join(':');
    if(this.rendered!==stamp) {
      this.rendered=stamp;
      this.refresh();
      if(!active(run)||!this.lastAnalysis||Date.now()-this.lastAnalysis>Math.min(120000,Math.max(3000,run.elapsed*35)))this.analyze();
    }
  }
  async refresh() {
    if(this.dead||!this.run?.file)return;
    if(this.loading){this.queued=true;return}
    this.loading=true;
    const record=this.run.id,range=this.range;
    try {
      const result=await call('trace',{record,recent:!this.history&&!this.opts.full,
        budget:Math.min(6000,Math.max(1200,Math.round(this.wave.clientWidth*2))),...range});
      if(this.dead||record!==this.run.id||range!==this.range)return;
      this.data=result;this.paint(true);
    } catch(e) { if(!this.dead)toast(briefError(e)) }
    finally {
      this.loading=false;
      if(this.queued&&!this.dead) {this.queued=false;this.refresh()}
    }
  }
  async analyze() {
    if(this.dead||!this.run?.file)return;
    if(this.computing){this.recompute=true;return}
    const {id:record}=this.run,s={...this.run.settings,...this.opts.noise};
    const sel=this.selection;
    this.computing=true;
    this.lastAnalysis=Date.now();
    const noise=this.opts.analysis==='noise';
    try {
      const result=noise?await call('noise',{record,length:s.fn_segment_length,window:s.fn_window,overlap:s.fn_overlap_percent}):
        await call('allan',sel?{record,start:sel.start,end:sel.end}:{record});
      if(this.dead || this.run.id!==record || (!noise && this.selection!==sel))return;
      if(noise)this.noise=result;
      else {
        this.adev=result;
        if(sel&&result.start_time!=null&&result.end_time!=null){
          sel.startTime=result.start_time;sel.endTime=result.end_time;
          this.syncSelectionUI();this.paint(true);
        }
      }
      if(!reduced.matches&&active(this.run)&&result.points?.length&&this.analysis.clientWidth){
        this.analysis.animate([{filter:'brightness(1.36)'},{filter:'none'}],{duration:420,easing:'ease-out'});
      }
      this.lastAnalysis=Date.now();this.paintAnalysis();
    } catch(e){if(!this.dead)toast(briefError(e))}
    finally {
      this.computing=false;
      if(this.recompute&&!this.dead){this.recompute=false;this.analyze()}
    }
  }

  paint(waveOnly=false) {
    if(this.dead||!this.run||document.hidden)return;
    const {unit,settings:s}=this.run,o=this.opts;
    const delta=this.type==='ufc'&&o.delta;
    const mode=this.type==='opm'?(o.unit||s.display_unit):unit;
    const transform=v=>delta?v-s.expected_frequency_hz:mode==='dBm'?10*Math.log10(v*1000):mode==='mW'?1000*v:v;
    const live=this.run.status==='Recording';
    this.wave.parentElement.classList.toggle('pending',live&&!this.data?.points.length);
    this.scale=graph(this.wave,this.data?.points,{transform,run:live?this.run:null,
      selection:this.history?(this.draftSelection||this.selection):null,
      empty:active(this.run)||!this.data?'':'No samples recorded',
      xTitle:this.type==='ufc'||this.type==='dmm'?'Nominal time (s)':'Elapsed (s)',
      yTitle:delta?'ΔHz · '+fmt(s.expected_frequency_hz)+' Hz ref.':mode});
    if(!waveOnly)this.paintAnalysis();
    if($('#selection')&&this.data)$('#selection').textContent=`${fmt(this.data.first+1)} – ${fmt(this.data.end)} · ${this.data.raw?'Raw samples':'Overview'}`;
  }
  paintAnalysis(){
    if(this.dead||!this.run||document.hidden)return;
    const o=this.opts,s={...this.run.settings,...o.noise};
    const noise=o.analysis==='noise',a=noise?this.noise:this.adev;
    this.analysis.setAttribute('aria-label',noise?'Frequency noise':'Allan deviation');
    const tooShort=!noise&&this.selection&&this.selection.end-this.selection.start<4;
    this.analysisScale=graph(this.analysis,a?.points.map(p=>[p.x,p.y]),{
      empty:tooShort?'Select at least 4 samples for ADEV':active(this.run)||(!this.run.count&&this.wave.clientWidth)?'':'Not enough samples for analysis',
      analysis:noise?'noise':'adev',logX:!noise||s.fn_log_x,logY:!noise||s.fn_log_y,
      xTitle:noise?'Frequency (Hz)':'τ (s)',yTitle:a?.unit||''});
    this.inspect();
    $('#analysisInfo').textContent=noise?(a?a.averages+' averages':''):
      this.selection?`Section · ${fmt(this.selection.end-this.selection.start)} samples${this.type==='ufc'?' · λ '+s.wavelength_nm+' nm':''}`:
      this.type==='ufc'?'λ  '+s.wavelength_nm+' nm':'';
    if($('#adev'))digits($('#adev'),this.adev?.adev_1s==null?'—':compactNumber(this.adev.adev_1s));
  }
  rangeTo(first,n) {
    if(!this.data||!this.history)return;
    const count=this.data.count;
    n=Math.min(count,Math.max(2,Math.round(n)));
    const start=Math.max(0,Math.min(count-n,Math.round(first)));
    this.range={start,end:start+n};
    if(!this.timer)this.timer=requestAnimationFrame(()=>{this.timer=null;this.refresh()});
  }
  zoom(factor,anchor=.5) {
    if(!this.data)return;
    const first=this.range?.start??this.data.first,end=this.range?.end??this.data.end;
    const n=Math.min(this.data.count,Math.max(2,(end-first)*factor));
    this.rangeTo(first+(end-first-n)*anchor,n);
  }
  action(act,b) {
    const o=this.opts;
    if(act==='tab') {
      const tab=b.dataset.tab;
      if(b.classList.contains('sel'))return;
      this.pointer=null;
      o.tab=tab;
      if(tab!=='trace'){o.analysis=tab;this.analyze()}
    } else if(act==='expand') {
      const target=b.closest('.wave')?'focus-trace':'focus-analysis';
      o.tab=target==='focus-trace'?'trace':o.analysis||'adev';
      const frame=b.closest('.panel'),before=frame.getBoundingClientRect();
      $('.plots').classList.toggle(target);
      const after=frame.getBoundingClientRect();
      if(!reduced.matches&&after.height)frame.animate([
        {transform:`translateY(${before.top-after.top}px) scaleY(${before.height/after.height})`,transformOrigin:'top'},
        {transform:'none',transformOrigin:'top'}],{duration:360,easing:'cubic-bezier(.2,.8,.22,1)'});
    } else if(act==='select'){this.selectMode=!this.selectMode;this.syncSelectionUI();return}
    else if(act==='clear-section'){this.clearSelection();return}
    else if(act==='delta')o.delta=!o.delta;
    else if(act==='in')this.zoom(.35);
    else if(act==='out')this.zoom(3);
    else if(act==='fit'){this.range=null;this.refresh()}
    else if(act==='recent'||act==='full'){o.full=act==='full';this.refresh()}
    else if(act==='noise-options'&&this.run?.file)noiseOptions(this);
    this.tabs();
  }
  inspect() {
    const tip=this.probe,scale=this.analysisScale;
    if(!scale||!this.pointer){tip.hidden=true;return}
    const rect=this.analysis.getBoundingClientRect();
    const x=(this.pointer.x-rect.left)*this.analysis.clientWidth/rect.width;
    const y=(this.pointer.y-rect.top)*this.analysis.clientHeight/rect.height;
    const {left,right,top,bottom}=scale;
    if(!rect.width||!rect.height||x<left||x>right||y<top||y>bottom){tip.hidden=true;return}
    const point=scale.atX(x);
    const noise=this.opts.analysis==='noise';
    const xValue=Number(point.raw[0].toPrecision(9));
    const value=point.raw[1].toExponential(5).replace(/e\+?/,'E');
    const unit=noise?this.noise.unit:this.adev.unit;
    const text=`${noise?'f':'τ'}  ${xValue} ${noise?'Hz':'s'}\n${noise?'Sν':unit}  ${value}${noise?' '+unit:''}`;
    if(tip.textContent!==text)tip.firstElementChild.textContent=text;
    tip.hidden=false;
    tip.style.left=point.x+'px';
    tip.style.top=top+'px';
    tip.style.height=(bottom-top)+'px';
    tip.style.setProperty('--y',(point.y-top)+'px');
    tip.classList.toggle('flipped',point.x>(left+right)/2);
  }
  analysisInput() {
    const hide=()=>{this.pointer=null;this.probe.hidden=true};
    this.analysis.onpointermove=this.analysis.onpointerdown=e=>{
      this.pointer={x:e.clientX,y:e.clientY};
      this.inspect();
    };
    this.analysis.onpointerleave=this.analysis.onpointercancel=hide;
    this.analysis.onpointerup=e=>{if(e.pointerType!=='mouse')hide()};
  }
  historyInput() {
    const el=this.wave;
    const pointers=new Map();
    const local=e=>e.clientX-el.getBoundingClientRect().left;
    const width=()=>this.scale.right-this.scale.left;
    const pixelToTime=px=>{
      const clamped=Math.max(this.scale.left,Math.min(this.scale.right,px));
      return this.scale.from+(clamped-this.scale.left)/width()*(this.scale.to-this.scale.from);
    };
    const hitEdge=(px,pointerType)=>{
      if(!this.selection||!this.scale?.X)return null;
      const tol=pointerType==='mouse'?10:18;
      const dStart=Math.abs(px-this.scale.X(this.selection.startTime));
      const dEnd=Math.abs(px-this.scale.X(this.selection.endTime));
      const min=Math.min(dStart,dEnd);
      if(min>tol)return null;
      return dStart<=dEnd?'start':'end';
    };
    let drag;
    el.onpointerdown=e=>{
      if(!this.scale||e.button!==0)return;
      if(e.isTrusted)el.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId,local(e));
      const [a,b]=pointers.values();
      const {first,end}=this.data;
      if(pointers.size===1){
        const edge=hitEdge(a,e.pointerType);
        if(edge)drag={mode:'resize',fixedTime:edge==='start'?this.selection.endTime:this.selection.startTime,startX:a};
        else if(this.selectMode||e.shiftKey)drag={mode:'select',anchorTime:pixelToTime(a),startX:a,moved:false};
        else drag={mode:'pan',x:a,first,n:end-first,distance:0,mid:a};
      }else{
        if(this.draftSelection){this.draftSelection=null;this.syncSelectionUI();this.paint(true)}
        drag={mode:'pan',x:a,first,n:end-first,distance:Math.abs(a-b),mid:(a+b)/2};
      }
    };
    el.onpointermove=e=>{
      if(!this.scale)return;
      const x=local(e);
      if(!drag){el.classList.toggle('resizing',Boolean(hitEdge(x,e.pointerType)));return}
      if(!pointers.has(e.pointerId))return;
      if(drag.mode==='select'||drag.mode==='resize'){
        if(drag.mode==='select'&&!drag.moved&&Math.abs(x-drag.startX)<4)return;
        drag.moved=true;
        const anchor=drag.mode==='select'?drag.anchorTime:drag.fixedTime;
        this.draftSelection=this.buildSelection(anchor,pixelToTime(x));
        this.syncSelectionUI();this.paint(true);
        return;
      }
      pointers.set(e.pointerId,x);
      const [a,b]=pointers.values();
      if(b!=null&&drag.distance>0){
        const n=drag.n*drag.distance/Math.max(1,Math.abs(a-b));
        const focus=(drag.mid-this.scale.left)/width();
        this.rangeTo(drag.first+focus*drag.n-((a+b)/2-this.scale.left)*n/width(),n);
      }else if(b==null&&Math.abs(x-drag.x)>4)this.rangeTo(drag.first+(drag.x-x)*drag.n/width(),drag.n);
    };
    el.onpointerup=el.onpointercancel=e=>{
      if(drag&&(drag.mode==='select'||drag.mode==='resize')){
        if(e.type==='pointerup'&&this.draftSelection)this.commitSelection(this.draftSelection);
        else if(this.draftSelection){this.draftSelection=null;this.syncSelectionUI();this.paint(true)}
      }
      pointers.delete(e.pointerId);drag=null;
    };
    el.onpointerleave=()=>{if(!drag)el.classList.remove('resizing')};
    el.onwheel=e=>{
      if(!this.scale)return;
      e.preventDefault();this.zoom(e.deltaY>0?1.5:.65,Math.min(1,Math.max(0,(local(e)-this.scale.left)/width())));
    };
    el.onkeydown=e=>{
      if(!['+','=','-'].includes(e.key))return;
      e.preventDefault();this.zoom(e.key==='-'?2:.5);
    };
  }
}
