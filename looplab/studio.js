/* LoopLab Studio — 루프를 DAW처럼 배치해서 곡 만들기 */
(function(){
'use strict';
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const esc=s=>LL.esc(s);
const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
const COLORS=['#7c5cff','#20e3b2','#ff6b81','#ffd166','#4cc9f0','#f78fb3','#9be564','#ff9f43'];
let _uid=0; const nid=p=>p+(++_uid).toString(36)+Math.random().toString(36).slice(2,5);

/* ================= 프로젝트 상태 ================= */
const ST={name:'새 프로젝트',pid:null,bpm:120,bars:32,tracks:[],clips:[],markers:[],
  loop:{on:false,a:0,b:16},metro:false,master:{vol:0.9,limit:true},playhead:0,seq:null,pr:null};
let sel={clip:null,track:null}, snap=1, zoom=36, clipboard=null;
const BUF={}, PEAK={}, undoS=[], redoS=[];
const spb=()=>60/ST.bpm;
const totalBeats=()=>ST.bars*4;
const snapTo=b=>snap>0?Math.round(b/snap)*snap:b;

function newTrack(name,i){return {id:nid('t'),name:name||('트랙 '+(ST.tracks.length+1)),color:COLORS[(i===undefined?ST.tracks.length:i)%COLORS.length],
  vol:0.8,pan:0,mute:false,solo:false,eq:{l:0,m:0,h:0},hp:20,lp:20000,comp:0,rev:0,dly:0};}
function resetProject(template){
  Object.assign(ST,{name:'새 프로젝트',pid:null,bpm:120,bars:32,tracks:[],clips:[],markers:[],loop:{on:false,a:0,b:16},
    metro:false,master:{vol:0.9,limit:true},playhead:0,seq:null,pr:null});
  if(template!=='empty')['Drums','Bass','Chords','Melody','FX'].forEach((n,i)=>ST.tracks.push(newTrack(n,i)));
  sel={clip:null,track:ST.tracks[0]?ST.tracks[0].id:null};undoS.length=0;redoS.length=0;
}
const serialize=()=>JSON.stringify({v:1,bpm:ST.bpm,bars:ST.bars,tracks:ST.tracks,clips:ST.clips,markers:ST.markers,loop:ST.loop,
  metro:ST.metro,master:ST.master,seq:ST.seq,pr:ST.pr});
function loadData(d,name,pid){
  const o=typeof d==='string'?JSON.parse(d):d;
  Object.assign(ST,{bpm:o.bpm||120,bars:o.bars||32,tracks:o.tracks||[],clips:o.clips||[],markers:o.markers||[],
    loop:o.loop||{on:false,a:0,b:16},metro:!!o.metro,master:o.master||{vol:0.9,limit:true},seq:o.seq||null,pr:o.pr||null,
    name:name||'새 프로젝트',pid:pid||null,playhead:0});
  sel={clip:null,track:ST.tracks[0]?ST.tracks[0].id:null};undoS.length=0;redoS.length=0;
}
/* 되돌리기 */
function mark(){undoS.push(serialize());if(undoS.length>60)undoS.shift();redoS.length=0;}
function applySnapshot(str){const o=JSON.parse(str);Object.assign(ST,{bpm:o.bpm,bars:o.bars,tracks:o.tracks,clips:o.clips,markers:o.markers,loop:o.loop,metro:o.metro,master:o.master,seq:o.seq,pr:o.pr});
  if(!ST.tracks.find(t=>t.id===sel.track))sel.track=ST.tracks[0]?ST.tracks[0].id:null;if(!ST.clips.find(c=>c.id===sel.clip))sel.clip=null;}
function undo(){if(!undoS.length)return;redoS.push(serialize());applySnapshot(undoS.pop());changed(true);}
function redo(){if(!redoS.length)return;undoS.push(serialize());applySnapshot(redoS.pop());changed(true);}

/* ================= 오디오 버퍼 ================= */
let AC=null;
function ensureAC(){if(!AC)AC=new (window.AudioContext||window.webkitAudioContext)();if(AC.state==='suspended')AC.resume();return AC;}
const _bufP={};
function getBuf(name){
  if(BUF[name])return Promise.resolve(BUF[name]);
  if(_bufP[name])return _bufP[name];
  ensureAC();
  _bufP[name]=fetch(LL.url(name)).then(r=>{if(!r.ok)throw new Error('missing');return r.arrayBuffer();})
    .then(ab=>AC.decodeAudioData(ab)).then(b=>{BUF[name]=b;delete _bufP[name];return b;}).catch(e=>{delete _bufP[name];throw e;});
  return _bufP[name];
}
function reversed(buf){
  const out=new AudioBuffer({length:buf.length,numberOfChannels:buf.numberOfChannels,sampleRate:buf.sampleRate});
  for(let c=0;c<buf.numberOfChannels;c++){const s=buf.getChannelData(c),d=out.getChannelData(c);for(let i=0,n=s.length;i<n;i++)d[i]=s[n-1-i];}
  return out;
}
const bkey=c=>c.rev?c.lib+'~r':c.lib;
function bufFor(c){
  if(!BUF[c.lib])return null;
  if(c.rev&&!BUF[c.lib+'~r'])BUF[c.lib+'~r']=reversed(BUF[c.lib]);
  return BUF[bkey(c)];
}
function peaksOf(key){
  if(PEAK[key])return PEAK[key];const b=BUF[key];if(!b)return null;
  const n=Math.max(1,Math.floor(b.duration*200)),mn=new Float32Array(n),mx=new Float32Array(n);
  const a=b.getChannelData(0),a2=b.numberOfChannels>1?b.getChannelData(1):a,per=a.length/n,stride=Math.max(1,Math.floor(per/24));
  for(let i=0;i<n;i++){let lo=1,hi=-1;const s=Math.floor(i*per),e=Math.min(a.length,Math.floor((i+1)*per));
    for(let j=s;j<e;j+=stride){const v=(a[j]+a2[j])/2;if(v<lo)lo=v;if(v>hi)hi=v;}
    mn[i]=lo>hi?0:lo;mx[i]=lo>hi?0:hi;}
  return PEAK[key]={mn,mx,n};
}

/* ================= 클립 계산 ================= */
const effRate=c=>(c.warp&&c.srcBpm)?ST.bpm/c.srcBpm*c.rate:c.rate;
const unitBeats=c=>c.srcLen/effRate(c)/spb();
const clipEnd=c=>c.start+c.len;
const songEnd=()=>ST.clips.reduce((m,c)=>Math.max(m,clipEnd(c)),0);

/* ================= 오디오 그래프 (실시간/오프라인 공용) ================= */
let FORCE_ONLY=null;
const anySolo=()=>ST.tracks.some(t=>t.solo);
const audible=t=>FORCE_ONLY?t.id===FORCE_ONLY:(!t.mute&&(!anySolo()||t.solo));
function impulse(ctx,sec,decay){const r=ctx.sampleRate,n=Math.floor(r*sec),b=ctx.createBuffer(2,n,r);
  for(let c=0;c<2;c++){const d=b.getChannelData(c);for(let i=0;i<n;i++)d[i]=(Math.random()*2-1)*Math.pow(1-i/n,decay);}return b;}
function biq(ctx,type,f,q){const b=ctx.createBiquadFilter();b.type=type;b.frequency.value=f;if(q)b.Q.value=q;return b;}
function applyMaster(g){
  g.master.gain.value=ST.master.vol;
  const l=g.limit;
  if(ST.master.limit){l.threshold.value=-4;l.knee.value=0;l.ratio.value=20;l.attack.value=0.003;l.release.value=0.12;}
  else{l.threshold.value=0;l.knee.value=0;l.ratio.value=1;}
}
function applyTrack(g,t){
  const n=g&&g.tr[t.id];if(!n)return;
  n.hp.frequency.value=t.hp||20;n.lp.frequency.value=t.lp||20000;
  n.lo.gain.value=t.eq.l;n.mid.gain.value=t.eq.m;n.hi.gain.value=t.eq.h;
  const a=t.comp||0;n.cp.threshold.value=a?-6-a*30:0;n.cp.ratio.value=1+a*7;n.cp.knee.value=12;n.cp.attack.value=0.01;n.cp.release.value=0.15;
  n.pan.pan.value=t.pan;n.out.gain.value=audible(t)?t.vol:0;n.rs.gain.value=t.rev;n.ds.gain.value=t.dly;
}
function mkGraph(ctx){
  const g={ctx,tr:{}};
  g.master=ctx.createGain();g.limit=ctx.createDynamicsCompressor();g.an=ctx.createAnalyser();g.an.fftSize=1024;
  g.master.connect(g.limit);g.limit.connect(g.an);g.an.connect(ctx.destination);applyMaster(g);
  g.revIn=ctx.createGain();const cv=ctx.createConvolver();cv.buffer=impulse(ctx,2.4,2.2);const rg=ctx.createGain();rg.gain.value=0.9;
  g.revIn.connect(cv);cv.connect(rg);rg.connect(g.master);
  g.dlyIn=ctx.createGain();const dl=ctx.createDelay(2),fb=ctx.createGain(),dlp=biq(ctx,'lowpass',4500);
  dl.delayTime.value=Math.min(1.9,spb()*0.75);fb.gain.value=0.4;
  g.dlyIn.connect(dl);dl.connect(dlp);dlp.connect(fb);fb.connect(dl);dlp.connect(g.master);
  ST.tracks.forEach(t=>{
    const n={};n.inp=ctx.createGain();n.hp=biq(ctx,'highpass',20);n.lo=biq(ctx,'lowshelf',200);n.mid=biq(ctx,'peaking',1000,1);
    n.hi=biq(ctx,'highshelf',5000);n.lp=biq(ctx,'lowpass',20000);n.cp=ctx.createDynamicsCompressor();
    n.pan=ctx.createStereoPanner();n.out=ctx.createGain();n.rs=ctx.createGain();n.ds=ctx.createGain();
    n.inp.connect(n.hp);n.hp.connect(n.lo);n.lo.connect(n.mid);n.mid.connect(n.hi);n.hi.connect(n.lp);n.lp.connect(n.cp);
    n.cp.connect(n.pan);n.pan.connect(n.out);n.out.connect(g.master);n.out.connect(n.rs);n.rs.connect(g.revIn);n.out.connect(n.ds);n.ds.connect(g.dlyIn);
    g.tr[t.id]=n;applyTrack(g,t);
  });
  return g;
}
function scheduleClips(g,fromBeat,toBeat,when,list){
  const ctx=g.ctx,sp=spb();
  for(const c of ST.clips){
    const n=g.tr[c.tr];if(!n)continue;
    const buf=bufFor(c);if(!buf)continue;
    const cs=c.start,ce=Math.min(c.start+c.len,toBeat);
    if(ce<=fromBeat||cs>=toBeat)continue;
    const r=effRate(c),unitT=c.srcLen/r,playFrom=Math.max(cs,fromBeat),into=(playFrom-cs)*sp;
    let dur=(ce-playFrom)*sp,srcOff;
    if(c.loop){srcOff=c.off+((into*r+(c.ph||0))%c.srcLen);}
    else{if(into>=unitT)continue;dur=Math.min(dur,unitT-into);srcOff=c.off+into*r;}
    if(dur<=0.002)continue;
    const at=when+(playFrom-fromBeat)*sp;
    const s=ctx.createBufferSource();s.buffer=buf;s.playbackRate.value=r;
    if(c.loop){s.loop=true;s.loopStart=c.off;s.loopEnd=Math.min(buf.duration,c.off+c.srcLen);}
    const cg=ctx.createGain(),fiT=c.fi*sp,foT=c.fo*sp,clipDur=c.len*sp;
    const gAt=tc=>c.gain*Math.max(0,Math.min(1,fiT>0?tc/fiT:1,foT>0?(clipDur-tc)/foT:1));
    cg.gain.setValueAtTime(gAt(into),at);
    const pts=[];if(fiT>0&&into<fiT)pts.push(fiT);if(foT>0)pts.push(Math.max(into+0.001,clipDur-foT));if(foT>0)pts.push(clipDur);
    [...new Set(pts)].sort((a,b)=>a-b).forEach(tc=>{if(tc>into)cg.gain.linearRampToValueAtTime(gAt(tc),at+(tc-into));});
    s.connect(cg);cg.connect(n.inp);
    s.start(at,clamp(srcOff,0,buf.duration-0.001));s.stop(at+dur);
    if(list){list.push(s);s.onended=()=>{const i=list.indexOf(s);if(i>=0)list.splice(i,1);};}
  }
}

/* ================= 재생 엔진 ================= */
let G=null,playing=false,anchorTime=0,anchorBeat=0,passEnd=0,nextScheduled=0,srcs=[],raf=0,metroTimer=0,metroBeat=0;
function teardown(){srcs.forEach(s=>{try{s.stop()}catch(_){}try{s.disconnect()}catch(_){}});srcs=[];if(G){try{G.an.disconnect()}catch(_){}G=null;}}
function curBeat(){return playing?anchorBeat+(AC.currentTime-anchorTime)/spb():ST.playhead;}
function startAt(beat){
  ensureAC();teardown();G=mkGraph(AC);const t0=AC.currentTime+0.06;
  const L=ST.loop.on&&ST.loop.b>ST.loop.a;
  if(L&&(beat<ST.loop.a||beat>=ST.loop.b))beat=ST.loop.a;
  anchorBeat=beat;anchorTime=t0;playing=true;
  const to=L?ST.loop.b:1e9;scheduleClips(G,beat,to,t0,srcs);
  passEnd=L?t0+(ST.loop.b-beat)*spb():Infinity;nextScheduled=0;
  metroBeat=Math.ceil(beat-1e-6);
  clearInterval(metroTimer);metroTimer=setInterval(sched,25);
  cancelAnimationFrame(raf);raf=requestAnimationFrame(tick);
  UI.transport();
}
function sched(){
  if(!playing)return;
  const sp=spb();
  if(ST.loop.on&&passEnd!==Infinity&&AC.currentTime>=passEnd-0.3&&nextScheduled!==passEnd){
    nextScheduled=passEnd;scheduleClips(G,ST.loop.a,ST.loop.b,passEnd,srcs);
  }
  if(ST.metro){
    while(anchorTime+(metroBeat-anchorBeat)*sp<AC.currentTime+0.2){
      let bt=anchorTime+(metroBeat-anchorBeat)*sp;
      if(ST.loop.on&&passEnd!==Infinity&&bt>=passEnd-1e-6){break;}
      if(bt>=AC.currentTime-0.01)click(bt,metroBeat%4===0);
      metroBeat++;
    }
  }
}
function click(t,accent){
  const o=AC.createOscillator(),g=AC.createGain();o.frequency.value=accent?1500:1000;g.gain.setValueAtTime(0.0001,t);
  g.gain.linearRampToValueAtTime(0.3,t+0.002);g.gain.exponentialRampToValueAtTime(0.0001,t+0.05);o.connect(g);g.connect(AC.destination);o.start(t);o.stop(t+0.06);
}
function tick(){
  if(!playing)return;
  if(ST.loop.on&&passEnd!==Infinity&&AC.currentTime>=passEnd){anchorTime=passEnd;anchorBeat=ST.loop.a;passEnd=anchorTime+(ST.loop.b-ST.loop.a)*spb();metroBeat=Math.ceil(anchorBeat);}
  let b=curBeat();
  if(!ST.loop.on&&songEnd()>0&&b>=songEnd()+2){pause();ST.playhead=0;UI.playhead();return;}
  if(b>=totalBeats()){pause();return;}
  ST.playhead=Math.max(0,b);UI.playhead();UI.meter();
  raf=requestAnimationFrame(tick);
}
function pause(){
  if(playing){ST.playhead=Math.max(0,curBeat());}
  playing=false;teardown();clearInterval(metroTimer);cancelAnimationFrame(raf);UI.transport();UI.playhead();
}
function stopToStart(){pause();ST.playhead=ST.loop.on?ST.loop.a:0;UI.playhead();UI.scrollToPlayhead();}
async function play(){
  ensureAC();
  // 아직 안 불러온 소리 불러오기
  await Promise.all([...new Set(ST.clips.map(c=>c.lib))].map(n=>getBuf(n).catch(()=>null)));
  startAt(ST.playhead);
}
function resched(){if(!playing)return;startAt(curBeat());}

/* ================= 렌더링 / 내보내기 ================= */
async function renderRange(from,to,only){
  const sp=spb(),tail=2.0,dur=Math.max(0.1,(to-from)*sp+tail);
  const oc=new OfflineAudioContext(2,Math.ceil(dur*44100),44100);
  FORCE_ONLY=only||null;let g;try{g=mkGraph(oc);}finally{FORCE_ONLY=null;}
  scheduleClips(g,from,to,0,null);
  return oc.startRendering();
}
function trimBuffer(buf,seconds){
  const n=Math.min(buf.length,Math.ceil(seconds*buf.sampleRate));
  return {sampleRate:buf.sampleRate,numberOfChannels:buf.numberOfChannels,length:n,getChannelData:c=>buf.getChannelData(c).subarray(0,n)};
}
function encodeWav(buf,normalize){
  const ch=buf.numberOfChannels,len=buf.length,sr=buf.sampleRate,data=[];
  let peak=0;for(let c=0;c<ch;c++){const d=buf.getChannelData(c);data.push(d);if(normalize){for(let i=0;i<len;i++){const a=Math.abs(d[i]);if(a>peak)peak=a;}}}
  const gain=normalize&&peak>0?0.89/peak:1;
  const out=new DataView(new ArrayBuffer(44+len*ch*2));
  const w=(o,s)=>{for(let i=0;i<s.length;i++)out.setUint8(o+i,s.charCodeAt(i));};
  w(0,'RIFF');out.setUint32(4,36+len*ch*2,true);w(8,'WAVE');w(12,'fmt ');out.setUint32(16,16,true);out.setUint16(20,1,true);out.setUint16(22,ch,true);
  out.setUint32(24,sr,true);out.setUint32(28,sr*ch*2,true);out.setUint16(32,ch*2,true);out.setUint16(34,16,true);w(36,'data');out.setUint32(40,len*ch*2,true);
  let o=44;for(let i=0;i<len;i++)for(let c=0;c<ch;c++){const v=clamp(data[c][i]*gain,-1,1);out.setInt16(o,v<0?v*0x8000:v*0x7fff,true);o+=2;}
  return new Blob([out],{type:'audio/wav'});
}
function download(blob,name){const u=URL.createObjectURL(blob),a=document.createElement('a');a.href=u;a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),8000);}
async function uploadWav(blob,label,part,bpm){
  const q=new URLSearchParams({label,part});if(bpm)q.set('bpm',Math.round(bpm));
  const r=await fetch(LL.base()+'/api/upload?'+q,{method:'POST',headers:{'X-Key':LL.key(),'Content-Type':'audio/wav'},body:blob});
  if(!r.ok){let m='';try{m=(await r.json()).detail}catch(e){}throw new Error(m||('업로드 실패 '+r.status));}
  return r.json();
}
function exportRange(mode){
  if(mode==='loop'&&ST.loop.on&&ST.loop.b>ST.loop.a)return [ST.loop.a,ST.loop.b];
  const e=Math.ceil(songEnd()/4)*4;return [0,Math.max(4,e)];
}

/* ================= 편집 동작 ================= */
let _draftT=0;
function scheduleDraft(){clearTimeout(_draftT);_draftT=setTimeout(()=>{try{localStorage.setItem('ll_st_draft',JSON.stringify({name:ST.name,pid:ST.pid,data:serialize()}));}catch(e){}},700);}
function changed(opt){
  opt=opt||{};
  const need=Math.ceil((songEnd()+4)/4);if(need>ST.bars)ST.bars=need;
  UI.renderAll(opt);if(playing)resched();scheduleDraft();
}
function toast(msg,ms){const t=$('#st-toast');t.textContent=msg;t.classList.add('on');clearTimeout(toast._t);toast._t=setTimeout(()=>t.classList.remove('on'),ms||2200);}
const trackOf=id=>ST.tracks.find(t=>t.id===id);
const clipOf=id=>ST.clips.find(c=>c.id===id);
const clipLabel=m=>((m.part?m.part+' · ':'')+(m.prompt||'')).slice(0,40);

async function addClipFromMeta(meta,opts){
  opts=opts||{};let buf;
  try{buf=await getBuf(meta.name);}catch(e){toast('소리를 불러오지 못했어요');return null;}
  mark();
  let tr=opts.track||sel.track;
  if(opts.newTrack||!tr||!trackOf(tr)){const t=newTrack(meta.part&&meta.part!=='Import'?meta.part:'');ST.tracks.push(t);tr=t.id;}
  if(!ST.clips.length&&meta.bpm){ST.bpm=meta.bpm;}
  const c={id:nid('c'),tr,lib:meta.name,name:clipLabel(meta),start:opts.start!==undefined?opts.start:Math.max(0,snapTo(ST.playhead)),
    off:0,ph:0,srcLen:buf.duration,rate:1,gain:1,fi:0,fo:0,loop:true,warp:!!meta.bpm,srcBpm:meta.bpm||null,rev:false,len:1};
  c.len=Math.max(0.25,Math.round(unitBeats(c)*16)/16);
  ST.clips.push(c);sel.clip=c.id;sel.track=tr;changed();
  return c;
}
function delClip(id){const i=ST.clips.findIndex(c=>c.id===id);if(i<0)return;mark();ST.clips.splice(i,1);if(sel.clip===id)sel.clip=null;changed();}
function dupClip(id){const c=clipOf(id);if(!c)return;mark();const n=JSON.parse(JSON.stringify(c));n.id=nid('c');n.start=c.start+c.len;ST.clips.push(n);sel.clip=n.id;changed();}
function splitClip(id){
  let c=clipOf(id);const ph=ST.playhead;
  if(!c)c=ST.clips.find(x=>x.tr===sel.track&&x.start<ph&&clipEnd(x)>ph);
  if(!c||!(c.start<ph&&clipEnd(c)>ph)){toast('재생헤드가 클립 위에 있어야 해요');return;}
  mark();const sp=spb(),r=effRate(c),T=(ph-c.start)*sp,n=JSON.parse(JSON.stringify(c));
  n.id=nid('c');n.start=ph;n.len=clipEnd(c)-ph;n.fi=0;n.fo=c.fo;
  if(c.loop){n.ph=((c.ph||0)+T*r)%c.srcLen;}else{n.off=c.off+T*r;n.srcLen=Math.max(0.01,c.srcLen-T*r);}
  c.len=ph-c.start;c.fo=0;ST.clips.push(n);sel.clip=n.id;changed();
}
function delTrack(id){
  if(ST.tracks.length<=1){toast('트랙이 최소 1개는 있어야 해요');return;}
  if(ST.clips.some(c=>c.tr===id)&&!confirm('이 트랙의 클립도 함께 삭제돼요. 삭제할까요?'))return;
  mark();ST.clips=ST.clips.filter(c=>c.tr!==id);ST.tracks=ST.tracks.filter(t=>t.id!==id);
  if(sel.track===id)sel.track=ST.tracks[0].id;changed();
}
function dupTrack(id){
  const t=trackOf(id);if(!t)return;mark();const n=JSON.parse(JSON.stringify(t));n.id=nid('t');n.name=t.name+' 복사';
  ST.tracks.splice(ST.tracks.indexOf(t)+1,0,n);
  ST.clips.filter(c=>c.tr===id).forEach(c=>{const k=JSON.parse(JSON.stringify(c));k.id=nid('c');k.tr=n.id;ST.clips.push(k);});
  sel.track=n.id;changed();
}
function addTrackUI(){mark();const t=newTrack();ST.tracks.push(t);sel.track=t.id;changed();}

/* ================= UI ================= */
const UI={};
const HW=(innerWidth<900?164:196), LANE_H=88;
let built=false, libTab='kept', libQ='', pv=null, pvName=null;

UI.build=function(){
  if(built)return;built=true;
  const root=document.createElement('div');root.id='st';root.className='st';root.style.display='none';root.style.setProperty('--hw',HW+'px');
  root.innerHTML=`
  <div class="st-top">
    <div class="st-row">
      <button class="stb" id="st-close">← 나가기</button>
      <input id="st-name" class="st-name" maxlength="60">
      <button class="stb" id="st-save">💾 저장</button>
      <button class="stb" id="st-open">📂 열기</button>
      <button class="stb" id="st-new">＋ 새로</button>
      <button class="stb ico" id="st-undo" title="되돌리기 Ctrl+Z">↶</button>
      <button class="stb ico" id="st-redo" title="다시 Ctrl+Y">↷</button>
      <button class="stb pri" id="st-export">⬇ 내보내기</button>
      <button class="stb ico" id="st-help">?</button>
    </div>
    <div class="st-row">
      <button class="stb ico" id="st-lib" title="라이브러리">📚</button>
      <button class="stb ico" id="st-insp-t" title="아래 패널(클립/FX/마스터) 보기·숨기기">🎚</button>
      <button class="stb ico" id="st-start" title="처음으로">⏮</button>
      <button class="stb ico play" id="st-play" title="재생/일시정지 (Space)">▶</button>
      <button class="stb ico" id="st-stop" title="정지">⏹</button>
      <button class="stb ico" id="st-loop" title="구간 반복 (L)">🔁</button>
      <button class="stb ico" id="st-metro" title="메트로놈 (M)">🎵</button>
      <span class="st-time" id="st-time">1:1.00</span>
      <label class="stl">BPM<input id="st-bpm" type="number" min="40" max="240" step="1"></label>
      <button class="stb" id="st-tap">TAP</button>
      <label class="stl">스냅<select id="st-snap"><option value="4">1마디</option><option value="2">1/2마디</option><option value="1">1박</option><option value="0.5">1/2박</option><option value="0.25">1/4박</option><option value="0">없음</option></select></label>
      <button class="stb ico" id="st-zo">−</button><button class="stb ico" id="st-zi">＋</button>
      <label class="stl">마디<input id="st-bars" type="number" min="4" max="256" step="4"></label>
      <button class="stb" id="st-mk">📍 마커</button>
    </div>
  </div>
  <div class="st-main">
    <div class="st-side" id="st-side">
      <div class="st-tabs" id="st-libtabs"><button data-t="kept" class="on">★ 킵</button><button data-t="recent">최근</button><button data-t="mine">내 소리</button></div>
      <input id="st-libq" class="st-q" placeholder="검색">
      <div id="st-liblist" class="st-liblist"></div>
      <div class="st-tools">
        <button class="stb" id="st-drum">🥁 드럼머신</button>
        <button class="stb" id="st-piano">🎹 피아노롤</button>
        <button class="stb" id="st-import">📁 파일 가져오기</button>
        <button class="stb" id="st-addtrack">＋ 트랙 추가</button>
        <input type="file" id="st-file" accept="audio/*" multiple style="display:none">
      </div>
    </div>
    <div class="st-center">
      <div id="st-scroll" class="st-scroll"><div id="st-body" class="st-body"></div></div>
      <div class="st-insp" id="st-insp"></div>
    </div>
  </div>
  <div id="st-toast" class="st-toast"></div>
  <div id="st-modal" class="st-modal" style="display:none"></div>`;
  document.body.appendChild(root);
  wire();
};

function wire(){
  $('#st-close').onclick=()=>Studio.close();
  $('#st-name').oninput=e=>{ST.name=e.target.value;scheduleDraft();};
  $('#st-play').onclick=()=>{playing?pause():play();};
  $('#st-stop').onclick=stopToStart;
  $('#st-start').onclick=()=>{const was=playing;ST.playhead=0;UI.playhead();UI.scrollToPlayhead();if(was)resched();};
  $('#st-loop').onclick=()=>{mark();ST.loop.on=!ST.loop.on;if(ST.loop.on&&ST.loop.b<=ST.loop.a)ST.loop.b=ST.loop.a+16;changed();};
  $('#st-metro').onclick=()=>{ST.metro=!ST.metro;UI.top();scheduleDraft();if(playing){metroBeat=Math.ceil(curBeat());}};
  $('#st-bpm').onchange=e=>{mark();ST.bpm=clamp(Math.round(+e.target.value||120),40,240);changed();};
  $('#st-bars').onchange=e=>{mark();ST.bars=clamp(Math.round(+e.target.value||32),Math.max(4,Math.ceil(songEnd()/4)),256);changed();};
  $('#st-snap').onchange=e=>{snap=+e.target.value;};
  $('#st-zi').onclick=()=>setZoom(zoom*1.3);$('#st-zo').onclick=()=>setZoom(zoom/1.3);
  $('#st-undo').onclick=undo;$('#st-redo').onclick=redo;
  $('#st-mk').onclick=()=>{mark();ST.markers.push({id:nid('m'),beat:snapTo(ST.playhead),name:'섹션 '+(ST.markers.length+1)});changed();};
  $('#st-lib').onclick=()=>$('#st-side').classList.toggle('show');
  $('#st-insp-t').onclick=()=>$('#st').classList.toggle('noinsp');
  let taps=[];$('#st-tap').onclick=()=>{const n=performance.now();taps=taps.filter(t=>n-t<2500);taps.push(n);
    if(taps.length>=3){const d=[];for(let i=1;i<taps.length;i++)d.push(taps[i]-taps[i-1]);const avg=d.reduce((a,b)=>a+b)/d.length;mark();ST.bpm=clamp(Math.round(60000/avg),40,240);changed();}else toast('박자에 맞춰 3번 이상 탭하세요');};
  $('#st-addtrack').onclick=addTrackUI;
  $('#st-save').onclick=()=>saveProject(false);
  $('#st-open').onclick=openProjects;
  $('#st-new').onclick=newProjectDialog;
  $('#st-export').onclick=exportDialog;
  $('#st-help').onclick=helpDialog;
  $('#st-drum').onclick=()=>Tools.drum();
  $('#st-piano').onclick=()=>Tools.piano();
  $('#st-import').onclick=()=>$('#st-file').click();
  $('#st-file').onchange=importFiles;
  $('#st-libtabs').onclick=e=>{const b=e.target.closest('button');if(!b)return;libTab=b.dataset.t;$$('#st-libtabs button').forEach(x=>x.classList.toggle('on',x===b));UI.library();};
  $('#st-libq').oninput=e=>{libQ=e.target.value.trim().toLowerCase();UI.library();};
  $('#st-liblist').onclick=async e=>{
    const b=e.target.closest('button');if(!b)return;const row=b.closest('.lrow'),m=LL.items().find(x=>x.name===row.dataset.n);if(!m)return;
    if(b.dataset.a==='add'){await addClipFromMeta(m);if(innerWidth<900)$('#st-side').classList.remove('show');}
    if(b.dataset.a==='new'){await addClipFromMeta(m,{newTrack:true});if(innerWidth<900)$('#st-side').classList.remove('show');}
    if(b.dataset.a==='pv'){
      if(!pv){pv=new Audio();pv.onended=()=>{pvName=null;UI.library();};}
      if(pvName===m.name){pv.pause();pvName=null;}else{pause();pv.src=LL.url(m.name);pv.play().catch(()=>{});pvName=m.name;}
      UI.library();
    }
  };
  wireBody();
  document.addEventListener('keydown',onKey);
}

function setZoom(z){
  const sc=$('#st-scroll'),center=(sc.scrollLeft+sc.clientWidth/2-HW)/zoom;
  zoom=clamp(z,10,140);UI.renderAll({keepInsp:true});sc.scrollLeft=center*zoom+HW-sc.clientWidth/2;
}

UI.top=function(){
  $('#st-name').value=ST.name;$('#st-bpm').value=ST.bpm;$('#st-bars').value=ST.bars;$('#st-snap').value=String(snap);
  $('#st-loop').classList.toggle('on',ST.loop.on);$('#st-metro').classList.toggle('on',ST.metro);
  $('#st-undo').disabled=!undoS.length;$('#st-redo').disabled=!redoS.length;
};
UI.transport=function(){const b=$('#st-play');if(b){b.textContent=playing?'⏸':'▶';b.classList.toggle('on',playing);}};
UI.playhead=function(){
  const ph=$('#st-ph');if(ph)ph.style.left=(HW+ST.playhead*zoom)+'px';
  const b=ST.playhead,bar=Math.floor(b/4)+1,beat=Math.floor(b%4)+1,fr=Math.floor((b%1)*100);
  const sec=b*spb(),mm=Math.floor(sec/60),ss=(sec%60).toFixed(1).padStart(4,'0');
  const t=$('#st-time');if(t)t.textContent=bar+':'+beat+'.'+String(fr).padStart(2,'0')+'  ·  '+mm+':'+ss;
  if(playing){const sc=$('#st-scroll'),x=HW+b*zoom;if(x>sc.scrollLeft+sc.clientWidth-40||x<sc.scrollLeft+HW)sc.scrollLeft=Math.max(0,x-HW-60);}
};
UI.scrollToPlayhead=function(){const sc=$('#st-scroll');sc.scrollLeft=Math.max(0,ST.playhead*zoom-sc.clientWidth/3);};
const _md=new Uint8Array(1024);
UI.meter=function(){
  const m=$('#st-meter i');if(!m||!G)return;G.an.getByteTimeDomainData(_md);let p=0;for(let i=0;i<_md.length;i++){const v=Math.abs(_md[i]-128)/128;if(v>p)p=v;}
  m.style.width=Math.min(100,p*110)+'%';m.style.background=p>0.95?'#ff6b81':p>0.75?'#ffd166':'#20e3b2';
};

UI.renderAll=function(opt){
  opt=opt||{};UI.top();UI.body();if(!opt.keepInsp)UI.inspector();UI.playhead();UI.transport();
};

UI.body=function(){
  const body=$('#st-body'),W=totalBeats()*zoom;
  body.style.setProperty('--bp',zoom+'px');body.style.width=(HW+W)+'px';
  // 룰러
  let r=`<div class="rrow"><div class="rcorner">마디</div><div class="ruler" id="st-ruler" style="width:${W}px">`;
  const step=zoom<18?4:zoom<30?2:1;
  for(let b=0;b<ST.bars;b++){r+=`<span class="rb" style="left:${b*4*zoom}px">${(b%step===0)?b+1:''}</span>`;}
  if(ST.loop.on){r+=`<div class="lband" style="left:${ST.loop.a*zoom}px;width:${(ST.loop.b-ST.loop.a)*zoom}px"></div><i class="lh-a" data-h="a" style="left:${ST.loop.a*zoom}px"></i><i class="lh-b" data-h="b" style="left:${ST.loop.b*zoom}px"></i>`;}
  ST.markers.forEach(m=>{r+=`<span class="mk" data-m="${m.id}" style="left:${m.beat*zoom}px">▾ ${esc(m.name)}</span>`;});
  r+=`</div></div>`;
  // 레인
  let L='<div id="st-lanes">';
  ST.tracks.forEach(t=>{
    L+=`<div class="lane ${sel.track===t.id?'sel':''}" data-t="${t.id}" style="--c:${t.color}">
      <div class="lh" data-t="${t.id}">
        <div class="lh1"><i class="dot" data-a="color" title="색 바꾸기"></i><input class="tn" data-a="name" value="${esc(t.name)}"><button class="ms ${t.mute?'on':''}" data-a="mute">M</button><button class="ms s ${t.solo?'on':''}" data-a="solo">S</button></div>
        <div class="lh2"><span>음량</span><input type="range" data-a="vol" min="0" max="1.2" step="0.01" value="${t.vol}"></div>
        <div class="lh3"><span>팬</span><input type="range" data-a="pan" min="-1" max="1" step="0.05" value="${t.pan}"><button data-a="fx" title="이펙트">FX</button><button data-a="dup" title="트랙 복제">⧉</button><button data-a="del" title="트랙 삭제">✕</button></div>
      </div>
      <div class="lc" style="width:${W}px"></div></div>`;
  });
  L+='</div><div id="st-ph" class="phead"></div>';
  body.innerHTML=r+L;
  // 클립
  const lanes=$$('#st-lanes .lane');
  ST.clips.forEach(c=>{const i=ST.tracks.findIndex(t=>t.id===c.tr);if(i<0)return;lanes[i].querySelector('.lc').appendChild(clipEl(c));});
  // 아직 안 불러온 소리 불러오기
  const miss=[...new Set(ST.clips.map(c=>c.lib).filter(n=>!BUF[n]))];
  if(miss.length)Promise.all(miss.map(n=>getBuf(n).catch(()=>null))).then(()=>{if($('#st').style.display!=='none')UI.body();});
  const ph=$('#st-ph');ph.style.height=(28+ST.tracks.length*LANE_H)+'px';
};

function clipEl(c){
  const t=trackOf(c.tr),el=document.createElement('div');
  el.className='clip'+(sel.clip===c.id?' sel':'');el.dataset.id=c.id;
  el.style.cssText=`left:${c.start*zoom}px;width:${Math.max(8,c.len*zoom)}px;--c:${t.color}`;
  el.innerHTML=`<canvas></canvas><span class="cn">${esc(c.name)}${c.loop?' ↻':''}${c.rev?' ◀':''}${!BUF[c.lib]?' …':''}</span><i class="hl"></i><i class="hr"></i>`;
  drawWave(el.querySelector('canvas'),c,t.color);return el;
}
function drawWave(cv,c,color){
  const w=Math.max(8,Math.round(c.len*zoom)),h=LANE_H-8,cw=Math.min(w,3000);cv.width=cw;cv.height=h;cv.style.width='100%';cv.style.height='100%';
  const g=cv.getContext('2d');g.clearRect(0,0,cw,h);
  if(!BUF[c.lib])return;bufFor(c);const pk=peaksOf(bkey(c));if(!pk)return;
  const sp=spb(),r=effRate(c),unitT=c.srcLen/r;g.fillStyle='#ffffffcc';
  for(let x=0;x<cw;x++){
    const t=(x/cw)*c.len*sp;let u;
    if(c.loop)u=((t*r+(c.ph||0))%c.srcLen);else{if(t>=unitT)break;u=t*r;}
    const i=Math.min(pk.n-1,Math.floor((c.off+u)*200)),lo=pk.mn[i],hi=pk.mx[i];
    const y1=h/2-hi*(h/2-6),y2=h/2-lo*(h/2-6);g.fillRect(x,y1,1,Math.max(1,y2-y1));
  }
  if(c.loop){g.fillStyle='#00000055';const ub=unitBeats(c);for(let k=1;k*ub<c.len-0.01;k++){g.fillRect(Math.round(k*ub/c.len*cw),0,1,h);}}
}

/* ---- 트랙 헤더 / 레인 / 클립 상호작용 ---- */
let editOpen=false;
function beginEdit(){if(!editOpen){mark();editOpen=true;}}
function endEdit(){setTimeout(()=>{editOpen=false;},50);}
let drag=null;
function laneIndexAtY(y){const L=$$('#st-lanes .lane');for(let i=0;i<L.length;i++){const r=L[i].getBoundingClientRect();if(y>=r.top&&y<r.bottom)return i;}return -1;}
function wireBody(){
  const body=$('#st-body');
  // 헤더 입력
  body.addEventListener('pointerdown',e=>{const h=e.target.closest('.lh');if(h){const id=h.dataset.t;
    if(e.target.matches('input[type=range]'))beginEdit();
    if(sel.track!==id){sel.track=id;$$('#st-lanes .lane').forEach(l=>l.classList.toggle('sel',l.dataset.t===id));UI.inspector();}}});
  body.addEventListener('input',e=>{
    const el=e.target,h=el.closest('.lh');if(!h)return;const t=trackOf(h.dataset.t),a=el.dataset.a;
    if(a==='vol'){t.vol=+el.value;applyTrack(G,t);scheduleDraft();}
    if(a==='pan'){t.pan=+el.value;applyTrack(G,t);scheduleDraft();}
    if(a==='name'){t.name=el.value;scheduleDraft();}
  });
  body.addEventListener('change',e=>{if(e.target.closest('.lh'))endEdit();});
  body.addEventListener('focusin',e=>{if(e.target.matches('.tn'))beginEdit();});
  body.addEventListener('click',e=>{
    const b=e.target.closest('.lh button, .lh .dot');if(!b)return;const t=trackOf(b.closest('.lh').dataset.t),a=b.dataset.a;
    if(a==='mute'){mark();t.mute=!t.mute;ST.tracks.forEach(x=>applyTrack(G,x));UI.body();scheduleDraft();}
    if(a==='solo'){mark();t.solo=!t.solo;ST.tracks.forEach(x=>applyTrack(G,x));UI.body();scheduleDraft();}
    if(a==='color'){mark();t.color=COLORS[(COLORS.indexOf(t.color)+1)%COLORS.length];changed();}
    if(a==='dup')dupTrack(t.id);if(a==='del')delTrack(t.id);
    if(a==='fx'){sel.track=t.id;UI.inspector();$('#st-insp').scrollIntoView({block:'nearest'});}
  });
  // 룰러: 이동(시크) / 루프 핸들 / 마커
  body.addEventListener('pointerdown',e=>{
    const ru=e.target.closest('#st-ruler');if(!ru)return;
    const rect=ru.getBoundingClientRect();
    if(e.target.dataset.h){drag={type:'loop',h:e.target.dataset.h,rect};ru.setPointerCapture(e.pointerId);beginEdit();return;}
    if(e.target.dataset.m){const m=ST.markers.find(x=>x.id===e.target.dataset.m);if(m){ST.playhead=m.beat;UI.playhead();if(playing)resched();}return;}
    drag={type:'seek',rect};ru.setPointerCapture(e.pointerId);
    ST.playhead=Math.max(0,snapTo((e.clientX-rect.left)/zoom));UI.playhead();
  });
  body.addEventListener('dblclick',e=>{
    const mk=e.target.closest('.mk');if(!mk)return;const m=ST.markers.find(x=>x.id===mk.dataset.m);if(!m)return;
    const nn=prompt('마커 이름 (비우면 삭제)',m.name);if(nn===null)return;mark();
    if(!nn.trim())ST.markers=ST.markers.filter(x=>x!==m);else m.name=nn.trim();changed();
  });
  // 레인: 클립 이동/리사이즈 / 빈 곳 클릭
  body.addEventListener('pointerdown',e=>{
    if(e.target.closest('.lh')||e.target.closest('#st-ruler'))return;
    const lc=e.target.closest('.lc');if(!lc)return;
    const ce=e.target.closest('.clip');
    if(!ce){ // 빈 곳: 트랙 선택 + 재생헤드 이동
      const rect=lc.getBoundingClientRect(),id=lc.parentElement.dataset.t;
      sel.track=id;sel.clip=null;ST.playhead=Math.max(0,snapTo((e.clientX-rect.left)/zoom));
      $$('#st-lanes .lane').forEach(l=>l.classList.toggle('sel',l.dataset.t===id));$$('.clip.sel').forEach(x=>x.classList.remove('sel'));
      UI.playhead();UI.inspector();if(playing)resched();return;
    }
    const c=clipOf(ce.dataset.id);if(!c)return;
    sel.clip=c.id;sel.track=c.tr;$$('.clip.sel').forEach(x=>x.classList.remove('sel'));ce.classList.add('sel');
    $$('#st-lanes .lane').forEach(l=>l.classList.toggle('sel',l.dataset.t===c.tr));UI.inspector();
    const type=e.target.classList.contains('hl')?'rl':e.target.classList.contains('hr')?'rr':'move';
    drag={type,c,el:ce,x0:e.clientX,y0:e.clientY,o:{start:c.start,len:c.len,off:c.off,ph:c.ph||0,srcLen:c.srcLen,tr:c.tr},moved:false,li0:ST.tracks.findIndex(t=>t.id===c.tr),li:-1};
    ce.setPointerCapture(e.pointerId);e.preventDefault();
  });
  body.addEventListener('pointermove',e=>{
    if(!drag)return;
    if(drag.type==='seek'){ST.playhead=Math.max(0,snapTo((e.clientX-drag.rect.left)/zoom));UI.playhead();return;}
    if(drag.type==='loop'){
      let b=Math.max(0,snapTo((e.clientX-drag.rect.left)/zoom));const q=snap||0.25;
      if(drag.h==='a')ST.loop.a=Math.min(b,ST.loop.b-q);else ST.loop.b=Math.max(b,ST.loop.a+q);
      const band=$('.lband'),ha=$('.lh-a'),hb=$('.lh-b');if(band){band.style.left=ST.loop.a*zoom+'px';band.style.width=(ST.loop.b-ST.loop.a)*zoom+'px';ha.style.left=ST.loop.a*zoom+'px';hb.style.left=ST.loop.b*zoom+'px';}
      return;
    }
    const dx=e.clientX-drag.x0,dy=e.clientY-drag.y0;if(!drag.moved&&Math.abs(dx)<3&&Math.abs(dy)<3)return;drag.moved=true;
    const db=dx/zoom,c=drag.c,o=drag.o,el=drag.el,sp=spb();
    if(drag.type==='move'){
      const ns=Math.max(0,snapTo(o.start+db));el.style.left=ns*zoom+'px';drag.ns=ns;
      const li=laneIndexAtY(e.clientY);if(li>=0){drag.li=li;el.style.transform=`translateY(${(li-drag.li0)*LANE_H}px)`;}
      el.style.zIndex=20;el.style.opacity=.85;
    }else if(drag.type==='rr'){
      let nl=Math.max(snap||0.25,snapTo(o.len+db));if(!c.loop)nl=Math.min(nl,unitBeats(c));drag.nl=nl;el.style.width=nl*zoom+'px';
    }else if(drag.type==='rl'){
      let d=snapTo(o.start+db)-o.start;d=clamp(d,-o.start,o.len-(snap||0.25));drag.d=d;el.style.left=(o.start+d)*zoom+'px';el.style.width=(o.len-d)*zoom+'px';
    }
  });
  const end=e=>{
    if(!drag)return;const d=drag;drag=null;
    if(d.type==='seek'){if(playing)resched();return;}
    if(d.type==='loop'){endEdit();changed();return;}
    if(!d.moved)return;
    const c=d.c;mark();const sp=spb(),r=effRate(c);
    if(d.type==='move'){c.start=d.ns!==undefined?d.ns:c.start;if(d.li>=0&&ST.tracks[d.li])c.tr=ST.tracks[d.li].id;sel.track=c.tr;}
    if(d.type==='rr'&&d.nl!==undefined)c.len=d.nl;
    if(d.type==='rl'&&d.d!==undefined){const dd=d.d;c.start=d.o.start+dd;c.len=d.o.len-dd;
      if(c.loop)c.ph=(((d.o.ph+dd*sp*r)%c.srcLen)+c.srcLen)%c.srcLen;else{c.off=d.o.off+dd*sp*r;c.srcLen=Math.max(0.01,d.o.srcLen-dd*sp*r);}}
    changed();
  };
  body.addEventListener('pointerup',end);body.addEventListener('pointercancel',end);
}

/* ---- 하단 인스펙터 (클립 / 트랙 FX / 마스터) ---- */
UI.inspector=function(){
  const c=sel.clip?clipOf(sel.clip):null,t=trackOf(sel.track);
  const sl=(label,id,min,max,step,val,fmt)=>`<label class="ir"><span>${label}</span><input type="range" id="${id}" min="${min}" max="${max}" step="${step}" value="${val}"><b id="${id}-v">${fmt?fmt(val):val}</b></label>`;
  let h='';
  // 클립
  h+=`<div class="ip"><h4>클립 ${c?'· '+esc(c.name):''}</h4>`;
  if(!c)h+=`<p class="hint">타임라인의 클립을 선택하면 여기서 편집해요.<br>라이브러리의 <b>＋</b>로 클립을 추가하세요.</p>`;
  else h+=`
    <div class="ig">
      <label>이름<input id="c-name" value="${esc(c.name)}"></label>
      <label>시작(박)<input id="c-start" type="number" step="0.25" value="${+c.start.toFixed(3)}"></label>
      <label>길이(박)<input id="c-len" type="number" step="0.25" value="${+c.len.toFixed(3)}"></label>
      <label>속도(%)<input id="c-rate" type="number" step="5" min="25" max="400" value="${Math.round(c.rate*100)}"></label>
    </div>
    <div class="ig2">
      <label class="ck"><input type="checkbox" id="c-loop" ${c.loop?'checked':''}> 반복(루프)</label>
      <label class="ck"><input type="checkbox" id="c-warp" ${c.warp?'checked':''} ${c.srcBpm?'':'disabled'}> BPM 맞춤${c.srcBpm?' ('+c.srcBpm+')':''}</label>
      <label class="ck"><input type="checkbox" id="c-rev" ${c.rev?'checked':''}> 거꾸로</label>
      ${c.srcBpm?'':`<label>원본 BPM<input id="c-sbpm" type="number" min="40" max="240" placeholder="모름"></label>`}
    </div>
    ${sl('볼륨','c-gain',0,2,0.01,c.gain,v=>Math.round(v*100)+'%')}
    ${sl('페이드 인','c-fi',0,16,0.25,c.fi,v=>v+'박')}
    ${sl('페이드 아웃','c-fo',0,16,0.25,c.fo,v=>v+'박')}
    <div class="row">
      <button class="stb" id="c-split">✂ 분할 (S)</button><button class="stb" id="c-dup">⧉ 복제</button><button class="stb" id="c-del">🗑 삭제</button><button class="stb" id="c-loopset">🔁 구간으로</button>
    </div>`;
  h+=`</div>`;
  // 트랙 FX
  h+=`<div class="ip"><h4>트랙 FX ${t?'· '+esc(t.name):''}</h4>`;
  if(!t)h+=`<p class="hint">트랙을 선택하세요.</p>`;
  else h+=`
    ${sl('로우 EQ','f-l',-12,12,0.5,t.eq.l,v=>v+'dB')}${sl('미드 EQ','f-m',-12,12,0.5,t.eq.m,v=>v+'dB')}${sl('하이 EQ','f-h',-12,12,0.5,t.eq.h,v=>v+'dB')}
    ${sl('하이패스','f-hp',0,100,1,hz2p(t.hp,20,1000),()=>Math.round(t.hp)+'Hz')}${sl('로우패스','f-lp',0,100,1,hz2p(t.lp,500,20000),()=>t.lp>=19900?'끔':Math.round(t.lp)+'Hz')}
    ${sl('컴프레서','f-cp',0,1,0.05,t.comp,v=>Math.round(v*100)+'%')}${sl('리버브','f-rv',0,1,0.02,t.rev,v=>Math.round(v*100)+'%')}${sl('딜레이','f-dl',0,1,0.02,t.dly,v=>Math.round(v*100)+'%')}
    <div class="row"><button class="stb" id="f-reset">FX 초기화</button></div>`;
  h+=`</div>`;
  // 마스터
  h+=`<div class="ip"><h4>마스터</h4>
    ${sl('마스터 볼륨','m-vol',0,1.2,0.01,ST.master.vol,v=>Math.round(v*100)+'%')}
    <label class="ck"><input type="checkbox" id="m-lim" ${ST.master.limit?'checked':''}> 리미터 (클리핑 방지)</label>
    <div class="meter" id="st-meter"><i></i></div>
    <p class="hint">트랙이 겹쳐서 소리가 뭉치면 로우 EQ를 낮추거나 하이패스를 올려보세요.</p></div>`;
  $('#st-insp').innerHTML=h;wireInsp(c,t);
};
const hz2p=(hz,a,b)=>Math.round(100*Math.log(Math.max(a,hz)/a)/Math.log(b/a));
const p2hz=(p,a,b)=>a*Math.pow(b/a,p/100);

function wireInsp(c,t){
  const insp=$('#st-insp');
  const bind=(id,fn)=>{const el=$('#'+id);if(el)el.oninput=e=>{fn(el);};};
  const lbl=(id,txt)=>{const v=$('#'+id+'-v');if(v)v.textContent=txt;};
  const upd=(opt)=>{changed(Object.assign({keepInsp:true},opt||{}));};
  if(c){
    bind('c-name',el=>{c.name=el.value;$$('.clip.sel .cn').forEach(x=>x.textContent=c.name);scheduleDraft();});
    bind('c-start',el=>{c.start=Math.max(0,+el.value||0);upd();});
    bind('c-len',el=>{let v=Math.max(0.25,+el.value||1);if(!c.loop)v=Math.min(v,unitBeats(c));c.len=v;upd();});
    bind('c-rate',el=>{c.rate=clamp((+el.value||100)/100,0.25,4);upd();});
    bind('c-loop',el=>{mark();c.loop=el.checked;if(!c.loop)c.len=Math.min(c.len,unitBeats(c));changed();});
    bind('c-warp',el=>{mark();c.warp=el.checked;c.len=Math.max(0.25,Math.round(unitBeats(c)*16)/16);changed();});
    bind('c-rev',el=>{mark();c.rev=el.checked;changed();});
    bind('c-sbpm',el=>{const v=+el.value;if(v>=40&&v<=240){c.srcBpm=v;c.warp=true;c.len=Math.max(0.25,Math.round(unitBeats(c)*16)/16);changed();}});
    bind('c-gain',el=>{c.gain=+el.value;lbl('c-gain',Math.round(c.gain*100)+'%');upd();});
    bind('c-fi',el=>{c.fi=+el.value;lbl('c-fi',c.fi+'박');upd();});
    bind('c-fo',el=>{c.fo=+el.value;lbl('c-fo',c.fo+'박');upd();});
    $('#c-split').onclick=()=>splitClip(c.id);$('#c-dup').onclick=()=>dupClip(c.id);$('#c-del').onclick=()=>delClip(c.id);
    $('#c-loopset').onclick=()=>{mark();ST.loop={on:true,a:c.start,b:clipEnd(c)};changed();};
  }
  if(t){
    const ap=()=>{applyTrack(G,t);scheduleDraft();};
    bind('f-l',el=>{t.eq.l=+el.value;lbl('f-l',t.eq.l+'dB');ap();});bind('f-m',el=>{t.eq.m=+el.value;lbl('f-m',t.eq.m+'dB');ap();});bind('f-h',el=>{t.eq.h=+el.value;lbl('f-h',t.eq.h+'dB');ap();});
    bind('f-hp',el=>{t.hp=p2hz(+el.value,20,1000);lbl('f-hp',Math.round(t.hp)+'Hz');ap();});
    bind('f-lp',el=>{t.lp=p2hz(+el.value,500,20000);lbl('f-lp',t.lp>=19900?'끔':Math.round(t.lp)+'Hz');ap();});
    bind('f-cp',el=>{t.comp=+el.value;lbl('f-cp',Math.round(t.comp*100)+'%');ap();});
    bind('f-rv',el=>{t.rev=+el.value;lbl('f-rv',Math.round(t.rev*100)+'%');ap();});
    bind('f-dl',el=>{t.dly=+el.value;lbl('f-dl',Math.round(t.dly*100)+'%');ap();});
    const rs=$('#f-reset');if(rs)rs.onclick=()=>{mark();Object.assign(t,{eq:{l:0,m:0,h:0},hp:20,lp:20000,comp:0,rev:0,dly:0});ST.tracks.forEach(x=>applyTrack(G,x));UI.inspector();scheduleDraft();};
  }
  bind('m-vol',el=>{ST.master.vol=+el.value;lbl('m-vol',Math.round(ST.master.vol*100)+'%');if(G)applyMaster(G);scheduleDraft();});
  bind('m-lim',el=>{mark();ST.master.limit=el.checked;if(G)applyMaster(G);scheduleDraft();});
}

/* ---- 라이브러리 ---- */
UI.library=function(){
  const all=LL.items();let list=all;
  if(libTab==='kept')list=all.filter(m=>m.kept);
  else if(libTab==='mine')list=all.filter(m=>m.imported);
  if(libQ)list=list.filter(m=>((m.prompt||'')+' '+(m.part||'')).toLowerCase().includes(libQ));
  $('#st-liblist').innerHTML=list.length?list.map(m=>`<div class="lrow" data-n="${m.name}">
    <button class="pvb ${pvName===m.name?'on':''}" data-a="pv">${pvName===m.name?'■':'▶'}</button>
    <div class="li"><b>${m.part?`<span class="tag">${esc(m.part)}</span>`:''}${esc(m.prompt)}</b><small>${m.bpm?m.bpm+' BPM · ':''}${m.seconds}초${m.kept?' · ★':''}</small></div>
    <div class="lb"><button data-a="add" title="선택한 트랙에 추가">＋</button><button data-a="new" title="새 트랙에 추가">⊞</button></div></div>`).join('')
    :`<div class="hint" style="padding:10px">${libTab==='kept'?'킵(★)한 소리가 없어요. 메인 화면에서 ☆ 킵을 눌러 보세요.':'항목이 없어요.'}</div>`;
};

/* ================= 대화상자 / 프로젝트 ================= */
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function modal(html,wide){const m=$('#st-modal');m.innerHTML=`<div class="mbox ${wide?'wide':''}">${html}</div>`;m.style.display='flex';
  m.onmousedown=e=>{if(e.target===m)closeModal();};return m.firstChild;}
function closeModal(){const m=$('#st-modal');m.style.display='none';m.innerHTML='';Tools.stopAll();}
const modalOpen=()=>$('#st-modal').style.display!=='none';
const safe=s=>(s||'').replace(/[^A-Za-z0-9_\-]+/g,'_').replace(/^_+|_+$/g,'').slice(0,30);
const stamp=()=>{const d=new Date();return String(d.getMonth()+1).padStart(2,'0')+String(d.getDate()).padStart(2,'0')+'_'+String(d.getHours()).padStart(2,'0')+String(d.getMinutes()).padStart(2,'0');};
const dateStr=t=>{const d=new Date(t*1000);return (d.getMonth()+1)+'/'+d.getDate()+' '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');};

async function saveProject(as){
  try{
    let name=ST.name;
    if(as||!ST.pid){const n=prompt('프로젝트 이름',ST.name);if(n===null)return;name=n.trim()||'새 프로젝트';ST.name=name;$('#st-name').value=name;}
    const body=JSON.stringify({name,data:JSON.parse(serialize())});
    if(ST.pid&&!as)await LL.api('/api/projects/'+ST.pid,{method:'PUT',body});
    else{const r=await LL.api('/api/projects',{method:'POST',body});ST.pid=r.id;}
    toast('저장했어요 ✔');scheduleDraft();
  }catch(e){toast('저장 실패: '+e.message,3500);}
}
async function openProjects(){
  let items=[];try{items=(await LL.api('/api/projects')).items;}catch(e){toast('불러오기 실패: '+e.message);return;}
  const box=modal(`<h3>📂 프로젝트 열기</h3><div class="mlist">${items.length?items.map(p=>`<div class="mrow" data-id="${p.id}"><div><b>${esc(p.name)}</b><small>${dateStr(p.updated)}</small></div>
    <button class="stb pri" data-a="open">열기</button><button class="stb" data-a="saveas" title="이 프로젝트를 복사본으로">복사</button><button class="stb del" data-a="del">삭제</button></div>`).join(''):'<p class="hint">저장된 프로젝트가 없어요.</p>'}</div>
    <div class="row"><button class="stb" id="m-x">닫기</button></div>`);
  $('#m-x').onclick=closeModal;
  box.querySelector('.mlist').onclick=async e=>{
    const b=e.target.closest('button');if(!b)return;const id=b.closest('.mrow').dataset.id;
    if(b.dataset.a==='open'){
      try{const p=await LL.api('/api/projects/'+id);pause();loadData(p.data,p.name,p.id);closeModal();UI.renderAll();UI.library();UI.scrollToPlayhead();toast('열었어요: '+p.name);scheduleDraft();}catch(err){toast('열기 실패');}
    }
    if(b.dataset.a==='del'&&confirm('이 프로젝트를 삭제할까요?')){await LL.api('/api/projects/'+id,{method:'DELETE'});if(ST.pid===id)ST.pid=null;openProjects();}
    if(b.dataset.a==='saveas'){try{const p=await LL.api('/api/projects/'+id);await LL.api('/api/projects',{method:'POST',body:JSON.stringify({name:p.name+' 복사',data:p.data})});openProjects();}catch(err){toast('복사 실패');}}
  };
}
const TEMPLATES=[
  ['기본 5트랙',120,['Drums','Bass','Chords','Melody','FX']],['하우스',124,['Kick','Hats/Perc','Bass','Chords','Lead','FX']],
  ['힙합/붐뱁',90,['Drums','Bass','Sample','Melody','FX']],['로파이',78,['Drums','Bass','Keys','Texture','FX']],
  ['트랩',140,['808','Hats','Snare','Melody','FX']],['빈 프로젝트',120,[]]];
function newProjectDialog(){
  const box=modal(`<h3>＋ 새 프로젝트</h3><p class="hint">지금 작업은 저장하지 않으면 사라져요 (자동 임시저장은 새로 만들면 덮어써져요).</p>
    <div class="mgrid">${TEMPLATES.map((t,i)=>`<button class="stb big" data-i="${i}">${t[0]}<small>${t[1]} BPM${t[2].length?' · '+t[2].length+'트랙':''}</small></button>`).join('')}</div>
    <div class="row"><button class="stb" id="m-x">취소</button></div>`);
  $('#m-x').onclick=closeModal;
  box.querySelector('.mgrid').onclick=e=>{
    const b=e.target.closest('button[data-i]');if(!b)return;const t=TEMPLATES[+b.dataset.i];
    pause();resetProject('empty');ST.bpm=t[1];t[2].forEach((n,i)=>ST.tracks.push(newTrack(n,i)));if(!ST.tracks.length)ST.tracks.push(newTrack('트랙 1',0));
    sel.track=ST.tracks[0].id;closeModal();UI.renderAll();UI.library();scheduleDraft();
  };
}
function helpDialog(){
  modal(`<h3>🎛 스튜디오 사용법</h3><div class="help">
  <p><b>1. 소리 넣기</b> — 왼쪽 라이브러리(📚)에서 <b>＋</b>(선택한 트랙) 또는 <b>⊞</b>(새 트랙)로 클립을 추가해요. 킵(★)한 소리가 먼저 보여요.</p>
  <p><b>2. 배치</b> — 클립을 끌어서 이동, 양끝을 끌어서 늘리기/줄이기(루프는 반복돼요). 빈 곳을 누르면 재생헤드가 이동해요. 눈금(위쪽 마디 숫자)을 눌러도 돼요.</p>
  <p><b>3. 박자 맞추기</b> — BPM이 있는 소리는 <b>BPM 맞춤</b>이 켜져서 프로젝트 BPM에 자동으로 맞춰져요(속도가 바뀌면 음높이도 조금 변해요).</p>
  <p><b>4. 믹싱</b> — 트랙 왼쪽에서 음량/팬/M(음소거)/S(솔로), FX 칸에서 EQ·컴프·리버브·딜레이. 마스터에는 리미터가 있어요.</p>
  <p><b>5. 직접 만들기</b> — 🥁 드럼머신, 🎹 피아노롤로 패턴을 찍어서 클립으로 바로 넣을 수 있어요.</p>
  <p><b>6. 내보내기</b> — WAV 다운로드, 라이브러리에 믹스다운 저장, 트랙별 스템 저장.</p>
  <table class="keys"><tr><td>Space</td><td>재생/일시정지</td><td>S</td><td>재생헤드에서 분할</td></tr>
  <tr><td>Del</td><td>클립 삭제</td><td>Ctrl+D</td><td>클립 복제</td></tr><tr><td>Ctrl+C / V</td><td>복사 / 붙여넣기</td><td>Ctrl+Z / Y</td><td>되돌리기 / 다시</td></tr>
  <tr><td>L</td><td>구간 반복</td><td>M</td><td>메트로놈</td></tr><tr><td>← →</td><td>클립 이동</td><td>+ / −</td><td>줌</td></tr></table>
  <p class="hint">팁: 폰에서는 가로로 돌려서 쓰는 게 편해요. 작업은 자동으로 임시저장되고, 💾 저장하면 PC에도 보관돼서 폰/PC 어디서든 열 수 있어요.</p></div>
  <div class="row"><button class="stb" id="m-x">닫기</button></div>`,true);
  $('#m-x').onclick=closeModal;
}
function exportDialog(){
  if(!ST.clips.length){toast('클립이 없어요. 먼저 소리를 배치하세요');return;}
  const hasLoop=ST.loop.on&&ST.loop.b>ST.loop.a;
  const box=modal(`<h3>⬇ 내보내기</h3>
    <label class="ck"><input type="radio" name="rg" value="all" checked> 전체 (마지막 클립까지)</label>
    <label class="ck"><input type="radio" name="rg" value="loop" ${hasLoop?'':'disabled'}> 반복 구간만 ${hasLoop?'':'(🔁 켜야 함)'}</label>
    <label class="ck"><input type="checkbox" id="x-norm" checked> 볼륨 자동 맞춤 (최대 -1dB)</label>
    <div class="mgrid" style="margin-top:10px">
      <button class="stb big" data-k="dl">WAV 다운로드<small>믹스다운 한 파일</small></button>
      <button class="stb big" data-k="lib">라이브러리에 저장<small>다른 곡의 재료로 재사용</small></button>
      <button class="stb big" data-k="stems">트랙별 스템<small>트랙마다 WAV 여러 개</small></button>
    </div><p class="hint" id="x-msg"></p><div class="row"><button class="stb" id="m-x">닫기</button></div>`);
  $('#m-x').onclick=closeModal;
  box.querySelector('.mgrid').onclick=async e=>{
    const b=e.target.closest('button[data-k]');if(!b)return;const kind=b.dataset.k,mode=box.querySelector('input[name=rg]:checked').value,norm=$('#x-norm').checked;
    const msg=$('#x-msg');box.querySelectorAll('button').forEach(x=>x.disabled=true);
    try{
      pause();msg.textContent='소리 준비 중…';
      await Promise.all([...new Set(ST.clips.map(c=>c.lib))].map(n=>getBuf(n)));
      const [a,z]=exportRange(mode),len=(z-a)*spb()+1.5,base=(safe(ST.name)||'looplab')+'_'+stamp();
      if(kind==='stems'){
        let n=0;for(const t of ST.tracks){if(!ST.clips.some(c=>c.tr===t.id))continue;msg.textContent=`스템 만드는 중… ${++n}`;
          const buf=await renderRange(a,z,t.id);download(encodeWav(trimBuffer(buf,len),norm),base+'_'+(n)+(safe(t.name)?'_'+safe(t.name):'')+'.wav');await sleep(500);}
        msg.textContent='완료! 다운로드 폴더를 확인하세요.';
      }else{
        msg.textContent='믹스다운 렌더링 중…';const buf=await renderRange(a,z),blob=encodeWav(trimBuffer(buf,len),norm);
        if(kind==='dl'){download(blob,base+'.wav');msg.textContent='완료! 다운로드 폴더를 확인하세요.';}
        else{msg.textContent='저장 중…';const m=await uploadWav(blob,ST.name+' (믹스다운)','Mix',ST.bpm);await LL.reload();UI.library();msg.textContent='라이브러리에 저장했어요 ('+m.seconds+'초)';}
      }
    }catch(err){msg.textContent='실패: '+err.message;}
    box.querySelectorAll('button').forEach(x=>x.disabled=false);
  };
}
async function importFiles(e){
  const files=[...e.target.files];e.target.value='';if(!files.length)return;ensureAC();
  for(const f of files){
    try{
      toast('가져오는 중… '+f.name,6000);
      const buf=await AC.decodeAudioData(await f.arrayBuffer());
      if(buf.duration>180){toast('3분 이하 파일만 가져올 수 있어요');continue;}
      const m=await uploadWav(encodeWav(buf,false),f.name.replace(/\.[^.]+$/,''),'Import',null);
      await LL.reload();UI.library();await addClipFromMeta(LL.items().find(x=>x.name===m.name)||m,{newTrack:true});
      toast('가져왔어요: '+f.name);
    }catch(err){toast('가져오기 실패: '+f.name+' ('+err.message+')',4000);}
  }
}

/* ================= 키보드 ================= */
function onKey(e){
  if($('#st').style.display==='none')return;
  if(e.key==='Escape'){if(modalOpen())closeModal();else{sel.clip=null;UI.renderAll();}return;}
  const tag=(e.target.tagName||'');
  if(/INPUT|TEXTAREA|SELECT/.test(tag)&&!(e.target.type==='range'||e.target.type==='checkbox'||e.target.type==='radio'))return;
  if(modalOpen())return;
  const ctrl=e.ctrlKey||e.metaKey,k=e.key.toLowerCase();
  if(e.code==='Space'){e.preventDefault();playing?pause():play();return;}
  if(ctrl&&k==='z'){e.preventDefault();e.shiftKey?redo():undo();return;}
  if(ctrl&&k==='y'){e.preventDefault();redo();return;}
  if(ctrl&&k==='d'){e.preventDefault();if(sel.clip)dupClip(sel.clip);return;}
  if(ctrl&&k==='c'){if(sel.clip){clipboard=JSON.parse(JSON.stringify(clipOf(sel.clip)));toast('복사했어요');}return;}
  if(ctrl&&k==='v'){if(clipboard){e.preventDefault();mark();const n=JSON.parse(JSON.stringify(clipboard));n.id=nid('c');n.start=Math.max(0,snapTo(ST.playhead));
    if(sel.track&&trackOf(sel.track))n.tr=sel.track;ST.clips.push(n);sel.clip=n.id;changed();}return;}
  if(ctrl)return;
  if(k==='s'){splitClip(sel.clip);return;}
  if(k==='delete'||k==='backspace'){if(sel.clip){e.preventDefault();delClip(sel.clip);}return;}
  if(k==='l'){$('#st-loop').click();return;}
  if(k==='m'){$('#st-metro').click();return;}
  if(k==='home'){$('#st-start').click();return;}
  if(k==='+'||k==='='){setZoom(zoom*1.3);return;}
  if(k==='-'){setZoom(zoom/1.3);return;}
  if((k==='arrowleft'||k==='arrowright')&&sel.clip){e.preventDefault();const c=clipOf(sel.clip),st=(e.shiftKey?4:(snap||0.25))*(k==='arrowleft'?-1:1);mark();c.start=Math.max(0,c.start+st);changed();}
}
function extraWire(){
  const insp=$('#st-insp');
  insp.addEventListener('pointerdown',e=>{if(e.target.matches('input[type=range]'))beginEdit();});
  insp.addEventListener('focusin',e=>{if(e.target.matches('input:not([type=range])'))beginEdit();});
  insp.addEventListener('change',()=>endEdit());
  document.addEventListener('change',e=>{if(e.target&&e.target.type==='range'&&e.target.closest('#st'))e.target.blur();});
}

/* ================= 도구: 드럼머신 / 피아노롤 (소리 합성) ================= */
const Tools={};
const LANES=[['kick','킥'],['snare','스네어'],['clap','클랩'],['hat','C-햇'],['ohat','O-햇'],['tom','탐'],['perc','퍼커']];
function noiseBuf(ctx){if(!ctx._nb){const n=ctx.sampleRate,b=ctx.createBuffer(1,n,ctx.sampleRate),d=b.getChannelData(0);for(let i=0;i<n;i++)d[i]=Math.random()*2-1;ctx._nb=b;}return ctx._nb;}
function envG(ctx,t,a,peak,end){const g=ctx.createGain();g.gain.setValueAtTime(0.0001,t);g.gain.linearRampToValueAtTime(peak,t+a);g.gain.exponentialRampToValueAtTime(0.001,t+end);return g;}
function noiseSrc(ctx,t,len,type,f,q){const s=ctx.createBufferSource();s.buffer=noiseBuf(ctx);const b=biq(ctx,type,f,q);s.connect(b);s.start(t,Math.random()*0.5,len+0.05);return {src:s,out:b};}
function drumHit(ctx,dest,lane,t,v){
  v=v||1;
  if(lane==='kick'){const o=ctx.createOscillator(),g=envG(ctx,t,0.002,v,0.42);o.frequency.setValueAtTime(170,t);o.frequency.exponentialRampToValueAtTime(46,t+0.13);
    o.connect(g);g.connect(dest);o.start(t);o.stop(t+0.45);
    const n=noiseSrc(ctx,t,0.02,'highpass',2000);const gc=envG(ctx,t,0.001,0.25*v,0.02);n.out.connect(gc);gc.connect(dest);}
  else if(lane==='snare'){const n=noiseSrc(ctx,t,0.22,'bandpass',1900,0.7),g=envG(ctx,t,0.002,0.75*v,0.2);n.out.connect(g);g.connect(dest);
    const o=ctx.createOscillator(),g2=envG(ctx,t,0.002,0.5*v,0.13);o.type='triangle';o.frequency.setValueAtTime(220,t);o.frequency.exponentialRampToValueAtTime(150,t+0.1);o.connect(g2);g2.connect(dest);o.start(t);o.stop(t+0.15);}
  else if(lane==='clap'){[0,0.011,0.022].forEach(d=>{const n=noiseSrc(ctx,t+d,0.015,'bandpass',1500,1.2),g=envG(ctx,t+d,0.001,0.6*v,0.014);n.out.connect(g);g.connect(dest);});
    const n=noiseSrc(ctx,t+0.022,0.2,'bandpass',1300,1),g=envG(ctx,t+0.022,0.002,0.5*v,0.19);n.out.connect(g);g.connect(dest);}
  else if(lane==='hat'){const n=noiseSrc(ctx,t,0.06,'highpass',7500),g=envG(ctx,t,0.001,0.32*v,0.05);n.out.connect(g);g.connect(dest);}
  else if(lane==='ohat'){const n=noiseSrc(ctx,t,0.3,'highpass',7000),g=envG(ctx,t,0.001,0.3*v,0.28);n.out.connect(g);g.connect(dest);}
  else if(lane==='tom'){const o=ctx.createOscillator(),g=envG(ctx,t,0.002,0.85*v,0.36);o.frequency.setValueAtTime(190,t);o.frequency.exponentialRampToValueAtTime(95,t+0.2);o.connect(g);g.connect(dest);o.start(t);o.stop(t+0.4);}
  else if(lane==='perc'){const o=ctx.createOscillator(),g=envG(ctx,t,0.001,0.5*v,0.09);o.type='triangle';o.frequency.setValueAtTime(950,t);o.frequency.exponentialRampToValueAtTime(700,t+0.06);o.connect(g);g.connect(dest);o.start(t);o.stop(t+0.12);}
}
const PAT={
  '하우스':{kick:'X...X...X...X...',clap:'....X.......X...',hat:'x.x.x.x.x.x.x.x.',ohat:'..x...x...x...x.'},
  '붐뱁':{kick:'X.....x...x.....',snare:'....X.......X...',hat:'x.x.x.x.x.x.x.x.',perc:'.......x.......x'},
  '트랩':{kick:'X.......x.x.....',clap:'........X.......',hat:'xxxxxxxxxxxxxxxx',ohat:'.......x.......x'},
  '로파이':{kick:'X.....x...x.....',snare:'....X.......X...',hat:'x.x.x.x.x.x.x.x.',perc:'..x..x...x..x...'},
  'DnB':{kick:'X.........x.....',snare:'....X.......X...',hat:'x.x.x.x.x.x.x.x.',ohat:'......x.......x.'},
  '레게톤':{kick:'X..x..x.X..x..x.',snare:'...x..x...x..x..',hat:'x.x.x.x.x.x.x.x.',perc:'..x...x...x...x.'}};
function patToGrid(p){const g={};LANES.forEach(([id])=>{const s=(p[id]||'').padEnd(16,'.');g[id]=[...s,...s].map(ch=>ch==='X'?2:ch==='x'?1:0);});return g;}
function emptyGrid(){const g={};LANES.forEach(([id])=>g[id]=new Array(32).fill(0));return g;}
let dp={on:false,step:0,next:0,timer:0,hl:null};
Tools.stopAll=function(){
  if(dp.on){dp.on=false;clearInterval(dp.timer);}
  if(pp.on){pp.on=false;clearInterval(pp.timer);cancelAnimationFrame(pp.raf);}
};
function bufFade(buf){const n=Math.min(buf.length,Math.floor(buf.sampleRate*0.006));for(let c=0;c<buf.numberOfChannels;c++){const d=buf.getChannelData(c);for(let i=0;i<n;i++)d[buf.length-1-i]*=i/n;}return buf;}

Tools.drum=function(){
  if(!ST.seq)ST.seq={bars:1,swing:0,grid:patToGrid(PAT['하우스'])};
  const S=ST.seq;
  const box=modal(`<h3>🥁 드럼머신 <small class="hint" id="d-info"></small></h3>
    <div class="trow">
      <label class="stl">길이<select id="d-bars"><option value="1">1마디</option><option value="2">2마디</option></select></label>
      <label class="stl">스윙<input type="range" id="d-sw" min="0" max="100" value="${S.swing}" style="width:90px"></label>
      <label class="stl">패턴<select id="d-pre"><option value="">프리셋…</option>${Object.keys(PAT).map(k=>`<option>${k}</option>`).join('')}</select></label>
      <button class="stb" id="d-rand">🎲 랜덤</button><button class="stb" id="d-clr">지우기</button>
    </div>
    <div class="seqwrap"><div id="d-grid" class="seq"></div></div>
    <p class="hint">칸을 누르면 켜짐 → 한 번 더 누르면 강하게(accent) → 한 번 더 누르면 꺼져요.</p>
    <div class="row"><button class="stb play" id="d-play">▶ 미리듣기</button><button class="stb pri" id="d-make">클립으로 만들기</button><button class="stb" id="m-x">닫기</button></div>`,true);
  $('#m-x').onclick=closeModal;
  const info=()=>$('#d-info').textContent=` · ${ST.bpm} BPM · ${S.bars*16}스텝`;
  $('#d-bars').value=S.bars;
  const draw=()=>{
    const steps=S.bars*16;info();
    $('#d-grid').innerHTML=LANES.map(([id,nm])=>`<div class="sl"><span class="sn">${nm}</span>${Array.from({length:steps},(_,i)=>`<i class="sc v${S.grid[id][i]} ${i%4===0?'b4':''}" data-l="${id}" data-i="${i}"></i>`).join('')}</div>`).join('');
  };
  draw();
  $('#d-grid').onclick=e=>{const c=e.target.closest('.sc');if(!c)return;const g=S.grid[c.dataset.l],i=+c.dataset.i;g[i]=(g[i]+1)%3;c.className='sc v'+g[i]+(i%4===0?' b4':'');
    if(g[i]){ensureAC();drumHit(AC,AC.destination,c.dataset.l,AC.currentTime+0.01,g[i]===2?1.1:0.8);}scheduleDraft();};
  $('#d-bars').onchange=e=>{S.bars=+e.target.value;draw();};
  $('#d-sw').oninput=e=>{S.swing=+e.target.value;};
  $('#d-pre').onchange=e=>{if(e.target.value){S.grid=patToGrid(PAT[e.target.value]);draw();e.target.value='';scheduleDraft();}};
  $('#d-clr').onclick=()=>{S.grid=emptyGrid();draw();};
  $('#d-rand').onclick=()=>{const g=emptyGrid();const R=(p)=>Math.random()<p;
    for(let i=0;i<32;i++){const j=i%16;g.kick[i]=(j%4===0&&R(.9))||(j%4!==0&&R(.12))?(j%4===0?2:1):0;g.snare[i]=(j===4||j===12)?(R(.85)?2:0):(R(.06)?1:0);
      g.hat[i]=j%2===0?(R(.9)?1:0):(R(.35)?1:0);g.ohat[i]=(j%4===2&&R(.4))?1:0;g.clap[i]=(j===4||j===12)&&R(.4)?1:0;g.perc[i]=R(.12)?1:0;g.tom[i]=R(.04)?1:0;}
    S.grid=g;draw();scheduleDraft();};
  const sd=()=>60/ST.bpm/4;
  const tickD=()=>{
    const steps=S.bars*16;
    while(dp.next<AC.currentTime+0.12){
      const i=dp.step,t=dp.next+(i%2?sd()*S.swing/100*0.5:0);
      LANES.forEach(([id])=>{const v=S.grid[id][i];if(v)drumHit(AC,AC.destination,id,t,v===2?1.1:0.8);});
      const delay=Math.max(0,(t-AC.currentTime)*1000);const ii=i;setTimeout(()=>{$$('#d-grid .sc.cur').forEach(x=>x.classList.remove('cur'));$$('#d-grid .sc[data-i="'+ii+'"]').forEach(x=>x.classList.add('cur'));},delay);
      dp.next+=sd();dp.step=(i+1)%steps;
    }
  };
  $('#d-play').onclick=()=>{
    ensureAC();pause();
    if(dp.on){Tools.stopAll();$('#d-play').textContent='▶ 미리듣기';$$('#d-grid .sc.cur').forEach(x=>x.classList.remove('cur'));return;}
    dp={on:true,step:0,next:AC.currentTime+0.06,timer:setInterval(tickD,25)};$('#d-play').textContent='■ 정지';
  };
  $('#d-make').onclick=async()=>{
    const b=$('#d-make');b.disabled=true;b.textContent='만드는 중…';
    try{
      const steps=S.bars*16,dur=steps*sd(),oc=new OfflineAudioContext(2,Math.ceil(dur*44100),44100),bus=oc.createGain();bus.gain.value=0.9;bus.connect(oc.destination);
      for(let i=0;i<steps;i++){const t=i*sd()+(i%2?sd()*S.swing/100*0.5:0);LANES.forEach(([id])=>{const v=S.grid[id][i];if(v)drumHit(oc,bus,id,t,v===2?1.1:0.8);});}
      const buf=bufFade(await oc.startRendering());
      const m=await uploadWav(encodeWav(buf,false),`드럼 ${S.bars}마디 (${ST.bpm}BPM)`,'Drums',ST.bpm);
      await LL.reload();UI.library();Tools.stopAll();closeModal();await addClipFromMeta(LL.items().find(x=>x.name===m.name)||m,{newTrack:true});toast('드럼 클립을 추가했어요');
    }catch(err){toast('실패: '+err.message,3500);b.disabled=false;b.textContent='클립으로 만들기';}
  };
};

/* ---- 피아노롤 ---- */
const SCALES={'마이너':[0,2,3,5,7,8,10],'메이저':[0,2,4,5,7,9,11],'펜타(마이너)':[0,3,5,7,10],'펜타(메이저)':[0,2,4,7,9],'도리안':[0,2,3,5,7,9,10],'크로매틱':[0,1,2,3,4,5,6,7,8,9,10,11]};
const KEYS=['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
const SYNTHS={saw:'사운드: 쏘 리드',square:'사운드: 스퀘어 플럭',bass:'사운드: 사인 베이스',pad:'사운드: 패드',bell:'사운드: 벨'};
const CHORDS={single:[0],major:[0,4,7],minor:[0,3,7],sus:[0,5,7],maj7:[0,4,7,11],min7:[0,3,7,10]};
const midiName=m=>KEYS[m%12]+(Math.floor(m/12)-1);
function synthNote(ctx,dest,midi,t,dur,type,vel){
  const f=440*Math.pow(2,(midi-69)/12),g=ctx.createGain(),lp=biq(ctx,'lowpass',2800),L=0.2*(vel||1);
  const P={saw:{w:'sawtooth',a:.006,d:.14,s:.55,r:.09,cut:3200,det:7,two:true},square:{w:'square',a:.003,d:.1,s:.25,r:.07,cut:2400,det:0,two:false},
    bass:{w:'sine',a:.005,d:.12,s:.85,r:.07,cut:1400,det:0,two:false,sub:true},pad:{w:'sawtooth',a:.2,d:.3,s:.7,r:.45,cut:1600,det:9,two:true},
    bell:{w:'sine',a:.002,d:.9,s:.01,r:.3,cut:9000,det:0,two:false,bell:true}}[type]||{};
  lp.frequency.value=P.cut;const end=t+dur;
  g.gain.setValueAtTime(0.0001,t);g.gain.linearRampToValueAtTime(L,t+P.a);g.gain.exponentialRampToValueAtTime(Math.max(0.0002,L*P.s),t+P.a+P.d);
  g.gain.setValueAtTime(Math.max(0.0002,L*P.s),Math.max(t+P.a+P.d,end));g.gain.exponentialRampToValueAtTime(0.0001,Math.max(t+P.a+P.d,end)+P.r);
  const stop=Math.max(t+P.a+P.d,end)+P.r+0.05;
  const mk=(fr,dt)=>{const o=ctx.createOscillator();o.type=P.w;o.frequency.value=fr;o.detune.value=dt||0;o.connect(lp);o.start(t);o.stop(stop);};
  mk(f,-(P.det||0));if(P.two)mk(f,P.det);if(P.sub)mk(f/2,0);if(P.bell)mk(f*3.5,0);
  lp.connect(g);g.connect(dest);
}
let pp={on:false,timer:0,raf:0};
function scalePitches(key,scale,lo,hi){const set=SCALES[scale]||SCALES['마이너'],ki=KEYS.indexOf(key),out=[];for(let m=lo;m<=hi;m++)if(set.includes(((m-ki)%12+12)%12))out.push(m);return out;}
Tools.piano=function(){
  if(!ST.pr)ST.pr={steps:16,notes:[],key:'C',scale:'마이너',synth:'saw',oct:3,chord:'single'};
  const S=ST.pr;
  const box=modal(`<h3>🎹 피아노롤 <small class="hint" id="p-info"></small></h3>
    <div class="trow">
      <label class="stl">키<select id="p-key">${KEYS.map(k=>`<option>${k}</option>`).join('')}</select></label>
      <label class="stl">스케일<select id="p-scale">${Object.keys(SCALES).map(k=>`<option>${k}</option>`).join('')}</select></label>
      <label class="stl">길이<select id="p-steps"><option value="16">1마디</option><option value="32">2마디</option><option value="64">4마디</option></select></label>
      <label class="stl">옥타브<select id="p-oct">${[1,2,3,4,5].map(o=>`<option value="${o}">C${o}~</option>`).join('')}</select></label>
      <label class="stl">입력<select id="p-chord"><option value="single">단음</option><option value="major">메이저 화음</option><option value="minor">마이너 화음</option><option value="sus">sus 화음</option><option value="maj7">maj7</option><option value="min7">min7</option></select></label>
      <label class="stl">소리<select id="p-syn">${Object.entries(SYNTHS).map(([k,v])=>`<option value="${k}">${v.replace('사운드: ','')}</option>`).join('')}</select></label>
    </div>
    <div class="trow">
      <button class="stb" id="p-rand">🎲 랜덤 멜로디</button><button class="stb" id="p-prog">🎼 코드 진행</button><button class="stb" id="p-clr">지우기</button>
    </div>
    <div class="prwrap"><canvas id="p-cv"></canvas></div>
    <p class="hint">칸을 누르면 음 추가(누른 채 오른쪽으로 끌면 길어져요), 이미 있는 음을 누르면 삭제. 밝은 줄이 선택한 스케일 음이에요.</p>
    <div class="row"><button class="stb play" id="p-play">▶ 미리듣기</button><button class="stb pri" id="p-make">클립으로 만들기</button><button class="stb" id="m-x">닫기</button></div>`,true);
  $('#m-x').onclick=closeModal;
  const set=(id,v)=>{$('#'+id).value=v;};set('p-key',S.key);set('p-scale',S.scale);set('p-steps',S.steps);set('p-oct',S.oct);set('p-chord',S.chord);set('p-syn',S.synth);
  const cv=$('#p-cv'),LW=48,CH=15,ROWS=36;let cw=28;
  const low=()=>12*(S.oct+1),sd=()=>60/ST.bpm/4;
  const size=()=>{cw=S.steps<=16?28:S.steps<=32?22:14;const w=LW+S.steps*cw,h=ROWS*CH,d=Math.min(2,window.devicePixelRatio||1);cv.width=w*d;cv.height=h*d;cv.style.width=w+'px';cv.style.height=h+'px';cv.getContext('2d').setTransform(d,0,0,d,0,0);};
  let phStep=-1;
  const draw=()=>{
    const g=cv.getContext('2d'),w=LW+S.steps*cw,h=ROWS*CH,ki=KEYS.indexOf(S.key),set=SCALES[S.scale]||[];
    g.clearRect(0,0,w,h);$('#p-info').textContent=` · ${ST.bpm} BPM · ${S.steps/16}마디`;
    for(let r=0;r<ROWS;r++){
      const m=low()+ROWS-1-r,pc=((m-ki)%12+12)%12,inS=set.includes(pc),blk=[1,3,6,8,10].includes(m%12);
      g.fillStyle=inS?(pc===0?'#2b3b6e':'#1f2a4d'):(blk?'#0e1221':'#131a2d');g.fillRect(LW,r*CH,S.steps*cw,CH);
      g.fillStyle=blk?'#222a44':'#cfd6ea';g.fillRect(0,r*CH,LW-2,CH-1);
      if(m%12===0||(inS&&pc===0)){g.fillStyle=blk?'#fff':'#222';g.font='10px sans-serif';g.fillText(midiName(m),4,r*CH+11);}
      g.fillStyle='#ffffff10';g.fillRect(LW,r*CH+CH-1,S.steps*cw,1);
    }
    for(let i=0;i<=S.steps;i++){g.fillStyle=i%16===0?'#6b78a8':i%4===0?'#34406a':'#1d2543';g.fillRect(LW+i*cw,0,1,h);}
    S.notes.forEach(n=>{const r=ROWS-1-(n.p-low());if(r<0||r>=ROWS)return;g.fillStyle='#7c5cff';g.fillRect(LW+n.s*cw+1,r*CH+1,n.l*cw-2,CH-2);g.fillStyle='#b9a8ff';g.fillRect(LW+n.s*cw+1,r*CH+1,n.l*cw-2,3);});
    if(phStep>=0){g.fillStyle='#20e3b2aa';g.fillRect(LW+phStep*cw,0,2,h);}
  };
  size();draw();
  const hit=e=>{const rc=cv.getBoundingClientRect(),x=e.clientX-rc.left,y=e.clientY-rc.top;return {x,y,step:Math.floor((x-LW)/cw),row:Math.floor(y/CH)};};
  let dn=null;
  cv.onpointerdown=e=>{
    ensureAC();const {x,step,row}=hit(e);if(row<0||row>=ROWS)return;const pitch=low()+ROWS-1-row;
    if(x<LW){synthNote(AC,AC.destination,pitch,AC.currentTime+0.01,0.3,S.synth,1);return;}
    if(step<0||step>=S.steps)return;
    const ex=S.notes.find(n=>n.p===pitch&&step>=n.s&&step<n.s+n.l);
    if(ex){S.notes.splice(S.notes.indexOf(ex),1);draw();scheduleDraft();return;}
    const ivs=CHORDS[S.chord]||[0],added=[];
    ivs.forEach(iv=>{const p=pitch+iv;if(p<low()+ROWS){const n={s:step,l:1,p};S.notes.push(n);added.push(n);synthNote(AC,AC.destination,p,AC.currentTime+0.01,0.35,S.synth,0.9);}});
    dn={s:step,added};cv.setPointerCapture(e.pointerId);draw();
  };
  cv.onpointermove=e=>{if(!dn)return;const {step}=hit(e),l=clamp(step-dn.s+1,1,S.steps-dn.s);if(dn.added[0]&&dn.added[0].l!==l){dn.added.forEach(n=>n.l=l);draw();}};
  cv.onpointerup=()=>{if(dn){dn=null;scheduleDraft();}};
  $('#p-key').onchange=e=>{S.key=e.target.value;draw();scheduleDraft();};$('#p-scale').onchange=e=>{S.scale=e.target.value;draw();scheduleDraft();};
  $('#p-oct').onchange=e=>{S.oct=+e.target.value;draw();scheduleDraft();};$('#p-chord').onchange=e=>{S.chord=e.target.value;};$('#p-syn').onchange=e=>{S.synth=e.target.value;scheduleDraft();};
  $('#p-steps').onchange=e=>{S.steps=+e.target.value;S.notes=S.notes.filter(n=>n.s<S.steps);S.notes.forEach(n=>{n.l=Math.min(n.l,S.steps-n.s);});size();draw();scheduleDraft();};
  $('#p-clr').onclick=()=>{S.notes=[];draw();scheduleDraft();};
  $('#p-rand').onclick=()=>{
    const sc=scalePitches(S.key,S.scale,low()+7,low()+26);if(!sc.length)return;S.notes=[];let idx=Math.floor(sc.length/2),busy=0;
    for(let i=0;i<S.steps;i++){if(i<busy)continue;const j=i%16,p=(j%4===0)?0.8:(j%2===0)?0.45:0.22;
      if(Math.random()<p){idx=clamp(idx+Math.round((Math.random()-0.5)*5),0,sc.length-1);const l=Math.random()<0.2?2:Math.random()<0.1?4:1;
        S.notes.push({s:i,l:Math.min(l,S.steps-i),p:sc[idx]});busy=i+l;}}
    draw();scheduleDraft();};
  $('#p-prog').onclick=()=>{
    const sc=scalePitches(S.key,S.scale.includes('펜타')||S.scale==='크로매틱'?'마이너':S.scale,low()+7,low()+30);if(sc.length<8)return;
    const roots=S.scale==='메이저'?[0,4,5,3]:[0,5,2,6],per=Math.max(4,S.steps/4),base=sc.findIndex(p=>p>=low()+9);
    S.notes=[];roots.forEach((d,k)=>{const i0=base+d;[0,2,4].forEach(o=>{const p=sc[i0+o];if(p!==undefined)S.notes.push({s:k*per,l:per,p});});});
    S.notes=S.notes.filter(n=>n.s<S.steps);draw();scheduleDraft();};
  const tickP=()=>{
    const pass=S.steps*sd();
    if(AC.currentTime>pp.t0+pass-0.3&&!pp.nxt){pp.nxt=true;schedP(pp.t0+pass);}
    if(AC.currentTime>=pp.t0+pass){pp.t0+=pass;pp.nxt=false;}
  };
  const schedP=t=>S.notes.forEach(n=>synthNote(AC,AC.destination,n.p,t+n.s*sd(),Math.max(0.08,n.l*sd()-0.01),S.synth,0.9));
  const rafP=()=>{if(!pp.on)return;phStep=((AC.currentTime-pp.t0)/sd());if(phStep>=S.steps||phStep<0)phStep=-1;draw();pp.raf=requestAnimationFrame(rafP);};
  $('#p-play').onclick=()=>{
    ensureAC();pause();
    if(pp.on){Tools.stopAll();phStep=-1;draw();$('#p-play').textContent='▶ 미리듣기';return;}
    pp={on:true,t0:AC.currentTime+0.06,nxt:false,timer:setInterval(tickP,25),raf:0};schedP(pp.t0);rafP();$('#p-play').textContent='■ 정지';
  };
  $('#p-make').onclick=async()=>{
    if(!S.notes.length){toast('음을 먼저 찍어 주세요');return;}
    const b=$('#p-make');b.disabled=true;b.textContent='만드는 중…';
    try{
      const dur=S.steps*sd(),oc=new OfflineAudioContext(2,Math.ceil(dur*44100),44100),bus=oc.createGain();bus.gain.value=0.85;bus.connect(oc.destination);
      S.notes.forEach(n=>synthNote(oc,bus,n.p,n.s*sd(),Math.max(0.08,n.l*sd()-0.01),S.synth,0.9));
      const buf=bufFade(await oc.startRendering());
      const label=`멜로디 ${S.key} ${S.scale} (${ST.bpm}BPM)`,m=await uploadWav(encodeWav(buf,false),label,'Melody',ST.bpm);
      await LL.reload();UI.library();Tools.stopAll();closeModal();await addClipFromMeta(LL.items().find(x=>x.name===m.name)||m,{newTrack:true});toast('멜로디 클립을 추가했어요');
    }catch(err){toast('실패: '+err.message,3500);b.disabled=false;b.textContent='클립으로 만들기';}
  };
};

/* ================= 공개 API ================= */
let inited=false;
window.Studio={
  async open(arg){
    arg=arg||{};UI.build();const el=$('#st');el.style.display='flex';document.body.classList.add('st-open');
    if(!inited){
      inited=true;extraWire();if(innerWidth<900||innerHeight<560)el.classList.add('noinsp');
      let d=null;try{d=JSON.parse(localStorage.getItem('ll_st_draft')||'null');}catch(e){}
      if(d&&d.data&&JSON.parse(d.data).tracks&&JSON.parse(d.data).tracks.length){loadData(d.data,d.name,d.pid);}else resetProject();
    }
    UI.renderAll();UI.library();
    LL.reload().then(()=>{if(libTab==='kept'&&!LL.items().some(m=>m.kept)){libTab='recent';$$('#st-libtabs button').forEach(x=>x.classList.toggle('on',x.dataset.t==='recent'));}UI.library();});
    if(arg.meta){
      const m=arg.meta,tr=ST.tracks.find(t=>t.name.toLowerCase()===(m.part||'').toLowerCase());
      await addClipFromMeta(m,tr?{track:tr.id}:{newTrack:true});toast('스튜디오에 추가했어요');
    }
    if(arg.mix){
      if(!ST.clips.length){const nm=arg.mix.name;resetProject('empty');ST.name=nm;}
      let miss=0;
      for(const t of arg.mix.tracks){
        const m=LL.items().find(x=>x.name===t.name);if(!m){miss++;continue;}
        const c=await addClipFromMeta(m,{newTrack:true,start:0});if(c){const tk=trackOf(c.tr);tk.vol=clamp(t.vol===undefined?0.8:t.vol,0,1.2);tk.mute=!!t.muted;tk.name=(t.label||tk.name).slice(0,24);changed();}
      }
      toast(miss?`${miss}개는 파일이 없어 건너뛰었어요`:'믹서를 스튜디오로 가져왔어요');
    }
  },
  close(){pause();Tools.stopAll();if(pv)pv.pause();pvName=null;closeModal();$('#st').style.display='none';document.body.classList.remove('st-open');LL.close();}
};
})();
