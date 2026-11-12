// Temporary speed measurement for the main app (asked for by the shop to find
// out why loading is slow on some devices). It records, per device:
//   - every API call: total time, the server's own time (_ms stamped by GAS),
//     result, attempt number and response size;
//   - every page open: time until content is shown and until it is up to date.
// Records are sent in small batches to the "วัดความเร็วแอป" sheet. Nothing a
// user typed, no PIN and no page data is included. It switches itself off at
// PERF_UNTIL; remove this module and its hooks after the analysis.
//
// STATUS (12 Nov 2026): collection has STOPPED (it ended by itself at the end of
// 11 Nov). The code is KEPT on purpose, at the owner's request, so measuring can be
// switched on again later. Results of both rounds (11-26 Oct and 28 Oct-11 Nov) are
// in SPEED_BASELINE_2026-10-27.md in the project folder.
//   To measure again: move PERF_UNTIL here AND PWA_PERF_UNTIL_ in 44_PerfLog.gs
//   to the new end date, bump the perf.js ?v= (js/app.js, worker/worker.js and both
//   service-worker.js files), deploy GAS to every deployment and publish the PWA.
//   To remove for good (only when the owner says so): delete 44_PerfLog.gs, this file, the
//   pwaPerfStamp_ call in 04_WebApp.gs, the 'perfLog' route and its two mentions in
//   36_PwaApi.gs, the perf imports/calls in js/app.js and worker/worker.js, and the
//   "วัดความเร็วแอป" sheet if it is no longer wanted.
const PERF_UNTIL=Date.parse("2026-11-12T00:00:00+07:00");
const MAX_QUEUE=300,BATCH=60,FLUSH_MS=45000;
export const perfOn=()=>Date.now()<PERF_UNTIL;

const queue=[];
let sender=null,flushing=false,timer=null,pageToken=0;
const now=()=>new Date().toISOString();
const round=v=>Math.round(Number(v)||0);

function deviceId(){
  try{
    let id=localStorage.getItem("suphan.perf.device");
    if(!id){id=Math.random().toString(36).slice(2,8);localStorage.setItem("suphan.perf.device",id);}
    return id;
  }catch{return "nostore";}
}
// A fixed bit of arithmetic: the same work takes longer on a slower device.
function cpuScore(){
  const t0=performance.now();let x=0;
  for(let i=0;i<3000000;i++)x+=Math.sqrt(i%1000);
  return round(performance.now()-t0)+(x<0?1:0);
}
let deviceInfo=null;
function device(){
  if(deviceInfo)return deviceInfo;
  const ua=navigator.userAgent||"",shortSide=Math.min(screen.width||0,screen.height||0);
  const kind=/Android/i.test(ua)?(shortSide>=600&&!/Mobile/i.test(ua)?"Tablet Android":shortSide>=600?"Tablet Android":"มือถือ Android"):/iPad/i.test(ua)||(/Macintosh/i.test(ua)&&navigator.maxTouchPoints>1)?"iPad":/iPhone/i.test(ua)?"iPhone":
    // Chrome on an Android tablet asks for the desktop site by default and then
    // calls itself "X11; Linux" with no "Android": a touch screen gives it away.
    /Linux/i.test(ua)&&navigator.maxTouchPoints>1?"Tablet Android (โหมดเดสก์ท็อป)":"PC";
  const c=navigator.connection||{};
  const model=(ua.match(/Android [\d.]+; ([^;)]+)/)||ua.match(/\(([^;)]+)/)||[])[1]||"";
  const chrome=(ua.match(/(?:Chrome|CriOS|Firefox|Version)\/(\d+)/)||[])[1]||"";
  const standalone=window.matchMedia?.("(display-mode: standalone)").matches?"ติดตั้ง":"เบราว์เซอร์";
  const version=(document.querySelector('script[src*="app.js"],script[src*="worker.js"]')?.src.match(/v=([\w-]+)/)||[])[1]||"";
  deviceInfo={id:deviceId(),kind,version,
    detail:[model.trim(),`browser ${chrome}`,`${screen.width}x${screen.height}@${window.devicePixelRatio||1}`,`RAM ${navigator.deviceMemory||"?"}GB`,`CPU ${navigator.hardwareConcurrency||"?"} cores`,`touch ${navigator.maxTouchPoints||0}`,`viewport ${window.innerWidth}x${window.innerHeight}`,`cpuTest ${cpuScore()}ms`,standalone].join(" · ")};
  return deviceInfo;
}
function network(){
  const c=navigator.connection;
  return c?`${c.effectiveType||""} ${c.downlink||"?"}Mbps rtt${c.rtt||"?"}`:(navigator.onLine?"":"offline");
}
function push(row){
  if(!perfOn())return;
  if(queue.length>=MAX_QUEUE)queue.shift();
  queue.push(row);
}

// Called by ApiClient for every attempt of every request.
// wait = until the reply starts arriving; receive = downloading the body and
// turning it into data on this device (large on a slow device or big reply).
export function perfApi({action,total,server,ok,error,attempt,size,wait,receive}){
  if(action==="perfLog")return;
  const s=Number.isFinite(Number(server))?round(server):"";
  push([now(),"api",String(action||""),round(total),s,s===""?"":Math.max(0,round(total)-s),ok?"ok":String(error||"fail"),Number(attempt)||0,size?Math.round(size/102.4)/10:"",network(),wait===undefined?"":round(wait),receive===undefined?"":round(receive)]);
}

// Baseline of the connection itself, with no Google involved:
//   net/static  = a tiny file from the app's own host (GitHub Pages)
//   net/gateway = the Cloudflare gateway answering by itself
// API total − server − gateway baseline ≈ time spent on Google's side.
async function timeFetch(url,options){
  const t0=performance.now();
  try{await fetch(url,{cache:"no-store",...options});return [round(performance.now()-t0),"ok"];}
  catch{return [round(performance.now()-t0),"fail"];}
}
async function baseline(){
  if(!perfOn()||document.visibilityState!=="visible")return;
  const [staticMs,staticOk]=await timeFetch(`./manifest.webmanifest?ping=${Date.now()}`);
  push([now(),"net","static",staticMs,"","",staticOk,0,"",network()]);
  const gateway=String(globalThis.SUPANBENJARONG_RUNTIME_CONFIG?.gatewayApiUrl||"");
  if(gateway){
    const [gatewayMs,gatewayOk]=await timeFetch(gateway.replace(new RegExp("/api$"),"/ping")+`?t=${Date.now()}`,{mode:"no-cors"});
    push([now(),"net","gateway",gatewayMs,"","",gatewayOk,0,"",network()]);
  }
}
// Main-thread stalls of 50 ms or more: taps and scrolling feel stuck during these.
let longCount=0,longTotal=0;
try{new PerformanceObserver(list=>{for(const e of list.getEntries()){longCount++;longTotal+=e.duration;}}).observe({entryTypes:["longtask"]});}catch{}

// Called on every navigation. "shown" = content visible (maybe from the
// device); "fresh" = the background update finished as well.
export function perfPage(route,main){
  if(!perfOn()||!main)return;
  const token=++pageToken,t0=performance.now(),long0=longCount,longMs0=longTotal;
  let shown=0,sawRefresh=false,quietSince=0;
  const finish=(note)=>{clearInterval(poll);push([now(),"page",String(route),round(shown||performance.now()-t0),"",round(performance.now()-t0),note,0,"",`${sawRefresh?"อัปเดตเบื้องหลัง":"ไม่มีอัปเดตเบื้องหลัง"} · จอค้าง ${longCount-long0} ครั้ง รวม ${round(longTotal-longMs0)}ms · ${network()}`]);};
  const poll=setInterval(()=>{
    const elapsed=performance.now()-t0;
    if(token!==pageToken)return finish(shown?"ออกก่อนอัปเดตเสร็จ":"ออกก่อนแสดงผล");
    const loading=!!main.querySelector(".bj-loader,.spinner,.app-loading")||!main.children.length;
    const refreshing=document.body.classList.contains("pwa-refreshing");
    if(refreshing)sawRefresh=true;
    if(!shown&&!loading)shown=elapsed;
    if(shown&&!loading&&!refreshing){
      // No refresh badge for a moment after content appeared: the page is done.
      if(!quietSince)quietSince=elapsed;
      if(sawRefresh||elapsed-quietSince>1500)return finish("ok");
    }else quietSince=0;
    if(elapsed>120000)return finish(shown?"อัปเดตไม่เสร็จใน 120 วิ":"ไม่แสดงผลใน 120 วิ");
  },100);
}

async function flush(){
  if(flushing||!sender||!queue.length)return;
  const session=sender.session();
  if(!session)return;
  flushing=true;
  const rows=queue.splice(0,BATCH);
  try{
    const r=await sender.api.send({action:"perfLog",session,device:device(),rows},20000);
    if(!r?.ok&&r?.error!=="PERF_CLOSED")queue.unshift(...rows);
  }catch{queue.unshift(...rows);}
  finally{flushing=false;}
}
// api: ApiClient, session: () => current session token ("" before sign-in).
export function perfStart(api,session){
  if(!perfOn()||timer)return;
  sender={api,session};
  device();
  timer=setInterval(()=>{if(!perfOn()){clearInterval(timer);return;}void flush();},FLUSH_MS);
  setTimeout(()=>void baseline(),4000);setInterval(()=>void baseline(),5*60000);
  document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="hidden")void flush();});
}
