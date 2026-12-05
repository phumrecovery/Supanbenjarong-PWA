// API boundary for PART 3. Credentials, PINs, and tokens never belong here.
// The Worker accepts requests only from this GitHub Pages origin and signs the
// server-to-server request before forwarding it to GAS.
const GATEWAY_API_URL=String(globalThis.SUPANBENJARONG_RUNTIME_CONFIG?.gatewayApiUrl||"").trim();
// Create-style writes deduplicated by GAS (PWA_API_ONCE_ACTIONS_). The same
// payload keeps one requestId until it succeeds, so a retry after an
// ambiguous gateway error replays the stored result instead of saving twice.
const ONCE_ACTIONS=new Set(["workshopSaveJob","workshopSaveDailyJob","workshopSaveAttendance","workshopConfirmFiring","stockSaveMovement","expenseAdd","expenseAddMany","expensePurchase","preorderQuotationSave","preorderPoSave","productAdd","productDuplicate"]);
const ONCE_STORE="suphanbenjarong.pwa.pending-writes";
function onceHash(payload){
  const text=JSON.stringify({...payload,session:undefined});
  let h=0x811c9dc5;
  for(let i=0;i<text.length;i++){h^=text.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0;}
  return `${payload.action}:${h.toString(36)}:${text.length}`;
}
function onceRead(){try{return JSON.parse(sessionStorage.getItem(ONCE_STORE)||"{}")}catch{return {}}}
function onceWrite(all){try{sessionStorage.setItem(ONCE_STORE,JSON.stringify(all))}catch{}}

// Last successful page data kept on the device (IndexedDB, same store as the
// local wage/report snapshots) until logout, so Product, Stock, Workshop, Preorder, Settings and Receipts paint
// at once even right after the app is reopened, then refresh from GAS.
const BOOT_DB="suphan-local-data",BOOT_STORE="snapshots",BOOT_PREFIX="boot:",BOOT_MAX_AGE=7*24*60*60*1000;
const PERSIST_ACTIONS=new Set(["productBootstrap","stockBootstrap","settingsBootstrap","receiptBootstrap","workshopBootstrap","preorderBootstrap","expenseBootstrap","expenseTransactions","outsourceBootstrap","homeBootstrap","workerPortalOwnerQueue"]);
function bootDb(){
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(BOOT_DB,1);
    request.onupgradeneeded=()=>request.result.createObjectStore(BOOT_STORE);
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}
async function bootTx(mode,run){
  const db=await bootDb();
  try{return await new Promise((resolve,reject)=>{const tx=db.transaction(BOOT_STORE,mode),out=run(tx.objectStore(BOOT_STORE));tx.oncomplete=()=>resolve(out?.result);tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});}
  finally{db.close();}
}
const bootRange=()=>IDBKeyRange.bound(BOOT_PREFIX,BOOT_PREFIX+"\uffff");

// Actions that change shop data. Used to give saves more time, to word a timeout honestly
// (the save may have gone through) and to let the app keep the screen where it was.
const WRITE_ACTION=/(Save|Add|Many|Update|Delete|Status|Star|Duplicate|Confirm|Complete|Cancel|Upload|Record|Set[A-Z]|Toggle|Edit|Purchase|Order)|^saveSale$|^stockTake$/;
function isWriteAction(payload){const action=String(payload?.action||"");if(!payload?.session||!WRITE_ACTION.test(action))return false;return !(action==="stockTake"&&String(payload.operation||"").startsWith("get"));}

export class ApiClient {
  static isWrite(payload){return isWriteAction(payload);}
  constructor(){
    // Short-lived, memory-only master data. Session tokens remain in memory and
    // never enter IndexedDB, localStorage, or the service-worker cache.
    this.warmCache=new Map();
    this.warmEpoch=0;
    // Last successful bootstrap per key, kept across write invalidation so a
    // page can paint instantly and then refresh (see lastBootstrap).
    this.lastGood=new Map();
    // Persisted copies for the signed-in user (see loadPersisted).
    this.persisted=new Map();
    this.owner="";
  }
  // Called after login/session restore: brings this user's saved page data
  // into memory so lastBootstrap() can paint before the network answers.
  async loadPersisted(owner){
    this.owner=String(owner||"");this.persisted.clear();
    if(!this.owner||!("indexedDB" in globalThis))return;
    try{
      const [keys,values]=await Promise.all([bootTx("readonly",store=>store.getAllKeys(bootRange())),bootTx("readonly",store=>store.getAll(bootRange()))]);
      (keys||[]).forEach((key,i)=>{const rec=values?.[i];if(rec&&rec.owner===this.owner&&Date.now()-Number(rec.savedAt||0)<BOOT_MAX_AGE&&rec.result?.ok)this.persisted.set(String(key).slice(BOOT_PREFIX.length),rec.result);});
    }catch{}
  }
  persistBoot(action,params,result){
    if(!PERSIST_ACTIONS.has(action)||!this.owner||!result?.ok||!("indexedDB" in globalThis))return;
    const id=action+":"+JSON.stringify(params||{});
    this.persisted.set(id,result);
    bootTx("readwrite",store=>store.put({owner:this.owner,savedAt:Date.now(),result},BOOT_PREFIX+id)).catch(()=>{});
  }
  async clearPersisted(){
    this.persisted.clear();this.owner="";
    try{await bootTx("readwrite",store=>store.delete(bootRange()));}catch{}
  }
  // Display-only: the most recent successful bootstrap of any age. Callers
  // must still fetch fresh data before relying on it.
  lastBootstrap(action,session,params={}){
    return this.lastGood.get(action+":"+session+":"+JSON.stringify(params))||this.persisted.get(action+":"+JSON.stringify(params))||null;
  }
  clearWarmCache(){this.warmEpoch++;this.warmCache.clear();}
  peekWarm(action,session,params={}){
    const hit=this.warmCache.get(action+":"+session+":"+JSON.stringify(params));
    return hit&&!hit.promise&&hit.expiresAt>Date.now()?hit.value:null;
  }
  warmRead(action,session,ttlMs,timeoutMs,retries,params={}){
    const key=action+":"+session+":"+JSON.stringify(params);
    const now=Date.now();
    const hit=this.warmCache.get(key);
    if(hit&&(hit.promise||hit.expiresAt>now))return hit.promise||Promise.resolve(hit.value);
    const epoch=this.warmEpoch;
    const promise=this.request({action,session,...params},timeoutMs,{retries,retryLogical:true})
      .then(result=>{
        if(!result?.ok){if(epoch===this.warmEpoch)this.warmCache.delete(key);return result;}
        if(epoch===this.warmEpoch)this.warmCache.set(key,{value:result,expiresAt:Date.now()+ttlMs});
        this.lastGood.set(key,result);
        this.persistBoot(action,params,result);
        return result;
      }).catch(error=>{if(epoch===this.warmEpoch)this.warmCache.delete(key);throw error;});
    this.warmCache.set(key,{promise,expiresAt:0});
    return promise;
  }
  async request(payload,timeoutMs=15000,options={}){
    if(!ONCE_ACTIONS.has(payload.action)||payload.requestId)return this.send(payload,timeoutMs,options);
    const slot=onceHash(payload),all=onceRead();
    if(!all[slot]){all[slot]=`pw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2,12)}`;onceWrite(all);}
    const result=await this.send({...payload,requestId:all[slot]},timeoutMs,options);
    if(result?.ok){const done=onceRead();delete done[slot];onceWrite(done);}
    return result;
  }
  async send(payload,timeoutMs=15000,{retries=0,retryLogical=false,keepalive=false}={}){
    if(!GATEWAY_API_URL)throw new Error("ยังไม่ได้ตั้งค่า API ของระบบ");
    const write=isWriteAction(payload);
    // A save can wait up to 30 s for another save to finish on the server, so 15 s gave up on
    // saves that then went through anyway (and people saved the same thing twice).
    if(write&&timeoutMs<45000)timeoutMs=45000;
    if(write){try{ApiClient.onWriteStart?.(payload);}catch(hookError){}}
    let result;
    for(let attempt=0;attempt<=retries;attempt++){
      const controller=new AbortController();
      const timeout=setTimeout(()=>controller.abort("REQUEST_TIMEOUT"),timeoutMs);
      const startedAt=performance.now(); // temporary speed measurement (js/perf.js)
      try{
        const response=await fetch(GATEWAY_API_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload),cache:"no-store",signal:controller.signal,...(keepalive?{keepalive:true}:{})});
        if(!response.ok){
          const error=new Error(response.status>=500?"การเชื่อมต่อกับระบบขัดข้องชั่วคราว":`เชื่อมต่อระบบไม่สำเร็จ (${response.status})`);
          error.code=`HTTP_${response.status}`;
          throw error;
        }
        const headersAt=performance.now();
        const responseText=await response.text();
        try{result=JSON.parse(responseText);}
        catch(parseError){
          const error=new Error("ระบบตอบกลับผิดรูปแบบ");
          error.code="INVALID_RESPONSE";
          throw error;
        }
        // A session lasts 6 hours. Tell the app shell once so it can ask for the PIN again
        // instead of every page failing with its own vague message.
        if(result&&result.ok===false&&result.error==="SESSION_EXPIRED"&&payload.session&&payload.action!=="bootstrap"&&payload.action!=="logout"){try{ApiClient.onSessionExpired?.(payload.session);}catch(hookError){}}
        ApiClient.onTiming?.({action:payload.action,total:performance.now()-startedAt,wait:headersAt-startedAt,receive:performance.now()-headersAt,server:result?._ms,ok:result?.ok===true,error:result?.ok?"":String(result?.error||"fail"),attempt,size:responseText.length});
        // Successful writes may change master data on the next screen. Keep
        // this broad rather than maintaining a fragile per-module write list.
        if(write&&result?.ok){try{ApiClient.onWriteDone?.(payload);}catch(hookError){}}
        if(result?.ok&&payload.session&&!(payload.action==="stockTake"&&String(payload.operation||"").startsWith("get"))&&!["bootstrap","sheetFilterCheck","dataVersion","wageSnapshot","reportSnapshot","posBootstrap","homeBootstrap","productBootstrap","stockBootstrap","barcodeBootstrap","receiptBootstrap","workshopBootstrap","workshopDailyOptions","workshopHistory","workshopAttendance","workshopMonthlyAttendance","workshopWageSummary","workerPortalOwnerQueue","workerPortalLegacyPreview","workerPortalBootstrap","reportBootstrap","reportDaily","reportMonthly","reportYearly","reportCost","reportCashflow","reportPrint","expenseBootstrap","expenseTransactions","expenseMonthSummary","expenseSupport","expenseUpdateStatus","preorderBootstrap","preorderPrintDocument","outsourceBootstrap","claimBootstrap","claimSupport","settingsBootstrap","settingsStoreLayout","settingsWebAppUrl","settingsWorkerPinStatus","settingsResetWorkerPin","perfLog"].includes(payload.action))this.clearWarmCache();
        if(!result?.ok&&retryLogical&&attempt<retries){await new Promise(resolve=>setTimeout(resolve,350*(attempt+1)));continue;}
        return result;
      }catch(error){
        // Chrome reports a timed-out AbortController as "signal is aborted
        // without reason" on some Android builds.  Do not expose that
        // browser-internal message to shop staff.
        const timedOut=controller.signal.aborted;
        ApiClient.onTiming?.({action:payload.action,total:performance.now()-startedAt,ok:false,error:timedOut?"timeout":String(error?.code||error?.message||"error").slice(0,40),attempt});
        const normalized=timedOut?new Error(write?"ระบบตอบกลับช้ากว่าปกติ รายการนี้อาจบันทึกสำเร็จแล้ว":"การเชื่อมต่อใช้เวลานานเกินไป โปรดลองอีกครั้ง"):error;
        if(timedOut)normalized.code=write?"WRITE_TIMEOUT":"REQUEST_TIMEOUT";
        if(attempt>=retries)throw normalized;
        await new Promise(resolve=>setTimeout(resolve,350*(attempt+1)));
      }finally{clearTimeout(timeout);}
    }
    return result;
  }
  async health(){
    const payload=await this.request({action:"health"});
    if(!payload.ok) throw new Error("GAS API ไม่พร้อมใช้งาน");
    return payload;
  }
  login(pin){
    // Login is read-only and safe to retry. GAS can be cold for a few seconds;
    // worker phones must not be thrown back to the PIN screen in that case.
    return this.request({action:"login",pin},45000,{retries:1,retryLogical:true});
  }
  workerLogin(pin){
    // Keep worker identity separate from family/staff PIN resolution in GAS.
    return this.request({action:"login",pin,scope:"worker"},45000,{retries:1,retryLogical:true});
  }
  // Worker personal PIN (43_WorkerPin.gs): the worker is not signed in yet, so
  // these send their own short-lived token instead of a session.
  workerPinSet(setupToken,pin){return this.request({action:"workerPinSet",setupToken,pin},60000);}
  workerLinkLogin(linkToken){return this.request({action:"workerLinkLogin",linkToken},45000,{retries:1});}
  bootstrap(session){
    return this.request({action:"bootstrap",session});
  }
  // Owner warning for tabs left with a basic filter (see pwaApiSheetFilterCheck_).
  sheetFilterCheck(session){return this.warmRead("sheetFilterCheck",session,10*60_000,30000,0);}
  posBootstrap(session){
    // POS loads the complete sellable-product and packaging catalog.  A GAS
    // cold start can legitimately exceed the generic 15-second request limit.
    return this.warmRead("posBootstrap",session,60_000,45000,2);
  }
  posCategoryOrder(session,categories){
    return this.request({action:"posCategoryOrder",session,categories},30000);
  }
  // Home keeps its last answer on the device (with the time it was fetched, _at) so the sales
  // box can show the latest known figures at once while the fresh ones load.
  async homeBootstrap(session){
    const result=await this.request({action:"homeBootstrap",session});
    if(result?.ok){result._at=Date.now();this.lastGood.set("homeBootstrap:"+session+":{}",result);this.persistBoot("homeBootstrap",{},result);}
    return result;
  }
  productBootstrap(session,layer="store"){
    // This is a read-only request: GAS/Sheets can briefly be cold or busy,
    // therefore it is safe to retry rather than replacing the page with empty data.
    return this.warmRead("productBootstrap",session,5*60_000,30000,2,{layer});
  }
  productAdd(session,product){
    return this.request({action:"productAdd",session,product});
  }
  productUpdate(session,row,product){
    return this.request({action:"productUpdate",session,row,product});
  }
  productStatus(session,row,status,layer){
    return this.request({action:"productStatus",session,row,status,layer});
  }
  productDuplicate(session,row,layer){
    return this.request({action:"productDuplicate",session,row,layer});
  }
  productStar(session,code){
    return this.request({action:"productStar",session,code});
  }
  productUploadImage(session,row,layer,data,fileName){
    return this.request({action:"productUploadImage",session,row,layer,data,fileName},60000);
  }
  stockBootstrap(session){
    return this.warmRead("stockBootstrap",session,10_000,30000,1);
  }
  stockSaveMovement(session,data){
    return this.request({action:"stockSaveMovement",session,data},30000);
  }
  stockTake(session,operation,data={}){
    const read=operation==='getStockTakePageData'||operation==='getStockTakeReviewData';
    // These writes are idempotent in GAS. A Google ContentService redirect can
    // occasionally return HTML after the write; one retry reconciles the view.
    const safeRetry=read||['startStockTakeRound','openStockTakeLocation','saveStockTakeItem','completeStockTakeLocation'].includes(operation);
    const pending=this.request({action:"stockTake",session,operation,data},60000,{retries:safeRetry?1:0,retryLogical:read});
    // Kept for a display-only first paint of the stock-take page (stocktake.js
    // locks counting until the fresh copy arrives).
    if(operation==='getStockTakePageData')pending.then(result=>{if(result?.ok)this.lastGood.set("stockTakePage:"+session+":{}",result);}).catch(()=>{});
    return pending;
  }
  barcodeBootstrap(session){
    return this.warmRead("barcodeBootstrap",session,5*60*1000,30000,1);
  }
  // warmRead also records the result for lastBootstrap(), so the receipt list
  // paints at once on the next visit and then refreshes.
  receiptBootstrap(session){return this.warmRead("receiptBootstrap",session,15_000,45000,1);}
  receiptCancel(session,billNo,reason){return this.request({action:"receiptCancel",session,billNo,reason},60000);}
  workshopBootstrap(session){return this.warmRead("workshopBootstrap",session,15_000,45000,1);}
  workshopSaveJob(session,data){return this.request({action:"workshopSaveJob",session,data},45000);}
  workshopSaveDailyJob(session,data){return this.request({action:"workshopSaveDailyJob",session,data},60000);}
  workshopHistory(session,start,end){return this.request({action:"workshopHistory",session,start,end},45000,{retries:1,retryLogical:true});}
  workshopDailyOptions(session){return this.request({action:"workshopDailyOptions",session},30000,{retries:1,retryLogical:true});}
  workshopAttendance(session,date){return this.request({action:"workshopAttendance",session,date},30000,{retries:1,retryLogical:true});}
  workshopMonthlyAttendance(session,year,month){return this.request({action:"workshopMonthlyAttendance",session,year,month},45000,{retries:1,retryLogical:true});}
  workshopSaveAttendance(session,data){return this.request({action:"workshopSaveAttendance",session,data},45000);}
  // Fills only missing days of one pay period, so a retry cannot double-count.
  workshopSaveAttendancePeriod(session,data){return this.request({action:"workshopSaveAttendancePeriod",session,data},45000,{retries:1});}
  workshopWageSummary(session,start,end){return this.request({action:"workshopWageSummary",session,start,end},60000,{retries:1,retryLogical:true});}
  workshopRecordAdvanceSettlement(session,data){return this.request({action:"workshopRecordAdvanceSettlement",session,data},60000);}
  workshopUpdateClosedWage(session,data){return this.request({action:"workshopUpdateClosedWage",session,data},60000);}
  workshopConfirmWagePeriod(session,start,end){return this.request({action:"workshopConfirmWagePeriod",session,start,end},60000);}
  workshopConfirmFiring(session,rowIdx,passed,damaged){return this.request({action:"workshopConfirmFiring",session,rowIdx,passed,damaged},45000);}
  workshopSetFiringMode(session,mode){return this.request({action:"workshopSetFiringMode",session,mode},30000);}
  workerPortalOwnerQueue(session){return this.warmRead("workerPortalOwnerQueue",session,10_000,30000,1);}
  workerPortalOwnerUpdate(session,data){return this.request({action:"workerPortalOwnerUpdate",session,data},45000);}
  workerPortalOwnerReturn(session,data){return this.request({action:"workerPortalOwnerReturn",session,data},45000);}
  workerPortalOwnerCancel(session,data){return this.request({action:"workerPortalOwnerCancel",session,data},45000);}
  workerPortalConfirmToFiring(session,data){return this.request({action:"workerPortalConfirmToFiring",session,data},60000);}
  workerPortalLegacyPreview(session){return this.request({action:"workerPortalLegacyPreview",session},30000);}
  workerPortalLegacyImport(session,data){return this.request({action:"workerPortalLegacyImport",session,data},45000);}
  workerPortalBootstrap(session){return this.request({action:"workerPortalBootstrap",session},30000,{retries:1,retryLogical:true});}
  workerPortalCreateJob(session,data,options={}){return this.request({action:"workerPortalCreateJob",session,data},30000,options);}
  workerPortalSubmit(session,data){return this.request({action:"workerPortalSubmit",session,data},60000);}
  workerPortalUpdateJob(session,data){return this.request({action:"workerPortalUpdateJob",session,data},30000);}
  workerPortalDeleteJob(session,data){return this.request({action:"workerPortalDeleteJob",session,data},30000);}
  workerPortalUpdatePendingSubmission(session,data){return this.request({action:"workerPortalUpdatePendingSubmission",session,data},60000);}
  workerPortalDeletePendingJob(session,data){return this.request({action:"workerPortalDeletePendingJob",session,data},30000);}
  reportBootstrap(session){return this.request({action:"reportBootstrap",session},20000,{retries:1,retryLogical:true});}
  reportDaily(session,date){return this.request({action:"reportDaily",session,date},60000,{retries:0,retryLogical:false});}
  reportMonthly(session,year,month){return this.request({action:"reportMonthly",session,year,month},60000,{retries:0,retryLogical:false});}
  reportYearly(session,year){return this.request({action:"reportYearly",session,year},60000,{retries:0,retryLogical:false});}
  reportCost(session,year,month0){return this.request({action:"reportCost",session,year,month:month0},60000,{retries:0,retryLogical:false});}
  reportCashflow(session,year){return this.request({action:"reportCashflow",session,year},60000,{retries:0,retryLogical:false});}
  reportPrint(session,year,month0){return this.request({action:"reportPrint",session,year,month:month0},30000,{retries:1,retryLogical:true});}
  reportCashflowStartSave(session,amount,year,month){return this.request({action:"reportCashflowStartSave",session,amount,year,month},30000);}
  // Master data can briefly fail while the Sheet execution is cold. This call
  // is read-only, so one bounded retry is safe.
  expenseBootstrap(session){return this.warmRead("expenseBootstrap",session,2*60*1000,30000,1);}
  // Transaction aggregation may trigger the fixed-expense sync before reading
  // recent records.  It is read-only and can exceed the generic 15s timeout
  // when Apps Script is cold, so allow one safe retry instead of leaving the
  // Receive/Pay list in its perpetual loading state.
  // Kept on the device (see PERSIST_ACTIONS) so the expense page can open from it at once.
  expenseTransactions(session){return this.warmRead("expenseTransactions",session,15_000,45000,1);}
  expenseSupport(session){return this.request({action:"expenseSupport",session});}
  expenseAdd(session,expense){return this.request({action:"expenseAdd",session,expense});}
  expenseAddMany(session,expenses){return this.request({action:"expenseAddMany",session,expenses},60000);}
  async confirmExpenseEdit(kind,session,row,expected,write){
    try{return await write();}
    catch(error){
      // Never repeat a financial edit: GAS may have written the row before
      // its response was lost or replaced by an HTML gateway error.
      try{
        const check=await this.request({action:"expenseUpdateStatus",session,kind,row,expected},30000,{retries:1,retryLogical:true});
        if(check.ok&&check.result?.applied){
          this.clearWarmCache();
          return {ok:true,message:"บันทึกการแก้ไขแล้ว (ตรวจยืนยันจากข้อมูลจริง)"};
        }
      }catch(_){/* The result remains uncertain; do not submit the write again. */}
      throw new Error("ยังยืนยันผลการแก้ไขไม่ได้ กรุณารีเฟรชและตรวจรายการก่อนกดบันทึกซ้ำ");
    }
  }
  expenseUpdate(session,row,expense){return this.confirmExpenseEdit("expense",session,row,expense,()=>this.request({action:"expenseUpdate",session,row,expense}));}
  expenseDelete(session,row){return this.request({action:"expenseDelete",session,row});}
  expensePurchase(session,purchase){return this.request({action:"expensePurchase",session,purchase});}
  fixedAdd(session,fixed){return this.request({action:"fixedAdd",session,fixed});}
  fixedUpdate(session,row,fixed){return this.confirmExpenseEdit("fixed",session,row,fixed,()=>this.request({action:"fixedUpdate",session,row,fixed}));}
  fixedStatus(session,row,status){return this.request({action:"fixedStatus",session,row,status});}
  investmentAdd(session,investment){return this.request({action:"investmentAdd",session,investment});}
  investmentUpdate(session,row,investment){return this.confirmExpenseEdit("investment",session,row,investment,()=>this.request({action:"investmentUpdate",session,row,investment}));}
  investmentDelete(session,row){return this.request({action:"investmentDelete",session,row});}
  expenseMonthSummary(session,month,year){return this.request({action:"expenseMonthSummary",session,month,year});}
  expenseUploadImage(session,data,fileName){return this.request({action:"expenseUploadImage",session,data,fileName},60000);}
  outsourceBootstrap(session){return this.warmRead("outsourceBootstrap",session,15_000,30000,0);}
  outsourceOrderSave(session,data){return this.request({action:"outsourceOrderSave",session,data},30000);}
  outsourcePurchaseSave(session,data){return this.request({action:"outsourcePurchaseSave",session,data},30000);}
  outsourceReceiveSave(session,data){return this.request({action:"outsourceReceiveSave",session,data},30000);}
  outsourceUploadImage(session,data,fileName){return this.request({action:"outsourceUploadImage",session,data,fileName},60000);}
  claimBootstrap(session){return this.request({action:"claimBootstrap",session},45000,{retries:1,retryLogical:true});}
  claimSupport(session){return this.request({action:"claimSupport",session},45000,{retries:1,retryLogical:true});}
  claimSave(session,data){return this.request({action:"claimSave",session,data},60000);}
  claimComplete(session,rowIdx){return this.request({action:"claimComplete",session,rowIdx},60000);}
  preorderBootstrap(session){return this.warmRead("preorderBootstrap",session,60_000,30000,0);}
  preorderQuotationSave(session,data,row){return this.request({action:"preorderQuotationSave",session,data,row},30000);}
  preorderQuotationStatus(session,row,status){return this.request({action:"preorderQuotationStatus",session,row,status},30000);}
  preorderCreatePoFromQt(session,row){return this.request({action:"preorderCreatePoFromQt",session,row},30000);}
  preorderPoSave(session,data,row){return this.request({action:"preorderPoSave",session,data,row},30000);}
  preorderPoStatus(session,row,status){return this.request({action:"preorderPoStatus",session,row,status},30000);}
  preorderDepositConfirm(session,row,date){return this.request({action:"preorderDepositConfirm",session,row,date},30000);}
  preorderPrintDocument(session,row,type){return this.request({action:"preorderPrintDocument",session,row,type},30000);}
  preorderCustomerSave(session,data,row){return this.request({action:"preorderCustomerSave",session,data,row},30000);}
  preorderUploadImage(session,dataUrl,fileName){return this.request({action:"preorderUploadImage",session,dataUrl,fileName},60000);}
  settingsBootstrap(session){return this.warmRead("settingsBootstrap",session,5*60_000,30000,1);}
  cachedSettingsBootstrap(session){return this.peekWarm("settingsBootstrap",session);}
  settingsSaveConfig(session,data){return this.request({action:"settingsSaveConfig",session,data},30000);}
  settingsSaveUser(session,data){return this.request({action:"settingsSaveUser",session,data},30000);}
  settingsSaveEmployee(session,data){return this.request({action:"settingsSaveEmployee",session,data},30000);}
  settingsSavePackaging(session,data){return this.request({action:"settingsSavePackaging",session,data},30000);}
  settingsSaveWage(session,data){return this.request({action:"settingsSaveWage",session,data},30000);}
  settingsAddOption(session,data){return this.request({action:"settingsAddOption",session,data},30000);}
  settingsEditOption(session,data){return this.request({action:"settingsEditOption",session,data},30000);}
  settingsDeleteOption(session,row){return this.request({action:"settingsDeleteOption",session,row},30000);}
  settingsToggleMaterial(session,row){return this.request({action:"settingsToggleMaterial",session,row},30000);}
  settingsStoreLayout(session){return this.request({action:"settingsStoreLayout",session},30000);}
  settingsSaveVat(session,data){return this.request({action:"settingsSaveVat",session,data},30000);}
  settingsSaveStoreLayout(session,data){return this.request({action:"settingsSaveStoreLayout",session,data},30000);}
  settingsSaveLocation(session,data){return this.request({action:"settingsSaveLocation",session,data},30000);}
  settingsResetWorkerPin(session,workerName){return this.request({action:"settingsResetWorkerPin",session,workerName},60000);}
  settingsWorkerPinStatus(session){return this.request({action:"settingsWorkerPinStatus",session},30000,{retries:1,retryLogical:true});}
  settingsResetDevice(session,workerName){return this.request({action:"settingsResetDevice",session,workerName},30000);}
  settingsClearCache(session){return this.request({action:"settingsClearCache",session},30000);}
  settingsUploadLogo(session,data,fileName){return this.request({action:"settingsUploadLogo",session,data,fileName},60000);}
  settingsUploadEmployee(session,data,fileName){return this.request({action:"settingsUploadEmployee",session,data,fileName},60000);}
  settingsUploadPackaging(session,data,fileName){return this.request({action:"settingsUploadPackaging",session,data,fileName},60000);}
  settingsWebAppUrl(session){return this.request({action:"settingsWebAppUrl",session},30000);}
  selectUser(session,name){
    return this.request({action:"selectUser",session,name});
  }
  logout(session){
    return this.request({action:"logout",session});
  }
  async saveSale(session,sale,requestId){
    const payload=await this.request({action:"saveSale",session,sale,requestId});
    if(!payload.ok) throw new Error(payload.message||"บันทึกบิลไม่สำเร็จ");
    return payload.result;
  }
}
// Set by the main app while the temporary speed measurement runs (js/perf.js).
ApiClient.onTiming=null;
