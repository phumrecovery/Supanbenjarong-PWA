// ═══════════════════════════════════════════════════════════════
// 47_VatCore.gs — pure VAT calculation shared by GAS and the PWA
//
// Prepared in Dec 2026 for when the shop registers for VAT (stage 1: settings
// and the calculation only; documents, numbering and tax reports come in stage 2
// with the shop's accountant). This file is copied byte-for-byte to
// pwa-publish/js/vat-core.js (checked by tests/wage-core-sync.test.mjs). It must
// never touch SpreadsheetApp, Utilities or the DOM.
//
// Money is handled in satang (integers) so 7/107 never leaves a 0.01 drift.
// VAT is worked out once per bill on the bill total (not per line), the usual
// practice for a retail abbreviated tax invoice; the accountant may ask otherwise.
// ═══════════════════════════════════════════════════════════════
var VatCore=(function(){
  var DEFAULTS={enabled:false,rate:7,priceMode:"inclusive",startDate:"",branch:"สำนักงานใหญ่"};
  var PRICE_MODES={inclusive:"ราคาสินค้ารวม VAT แล้ว",exclusive:"ราคาสินค้ายังไม่รวม VAT (บวกเพิ่มตอนขาย)"};

  function toSatang(value){var n=Number(value);return isFinite(n)?Math.round(n*100):0;}
  function fromSatang(value){return Math.round(value)/100;}

  // Settings as stored, made safe to use. Anything missing or invalid falls back to the default.
  function normalize(raw){
    raw=raw&&typeof raw==="object"?raw:{};
    var rate=Number(raw.rate);
    var startDate=String(raw.startDate||"");
    return {
      enabled:raw.enabled===true,
      rate:isFinite(rate)&&rate>0&&rate<=30?Math.round(rate*100)/100:DEFAULTS.rate,
      priceMode:PRICE_MODES[raw.priceMode]?raw.priceMode:DEFAULTS.priceMode,
      startDate:/^\d{4}-\d{2}-\d{2}$/.test(startDate)?startDate:"",
      branch:String(raw.branch||DEFAULTS.branch).slice(0,60)
    };
  }

  // Is VAT charged on a sale dated isoDate (yyyy-MM-dd)? Off, or before the start date: no.
  function appliesOn(settings,isoDate){
    var s=normalize(settings);
    if(!s.enabled)return false;
    if(!s.startDate)return true;
    return String(isoDate||"")>=s.startDate;
  }

  // Split one bill amount (after discounts, the figure the customer is asked to pay before VAT
  // is considered) into the parts a tax invoice shows.
  //   inclusive: amount already contains VAT -> base = amount - VAT, total = amount
  //   exclusive: VAT is added on top        -> base = amount, total = amount + VAT
  // When VAT does not apply the result is the same bill with vat 0 and applied false.
  function breakdown(amount,settings,isoDate){
    var s=normalize(settings),cents=toSatang(amount);
    if(!appliesOn(s,isoDate))return {applied:false,rate:0,priceMode:s.priceMode,base:fromSatang(cents),vat:0,total:fromSatang(cents)};
    var rateBp=Math.round(s.rate*100),base,vat,total;
    if(s.priceMode==="exclusive"){
      base=cents;vat=Math.round(cents*rateBp/10000);total=base+vat;
    }else{
      total=cents;vat=Math.round(cents*rateBp/(10000+rateBp));base=total-vat;
    }
    return {applied:true,rate:s.rate,priceMode:s.priceMode,base:fromSatang(base),vat:fromSatang(vat),total:fromSatang(total)};
  }

  return {version:1,DEFAULTS:DEFAULTS,PRICE_MODES:PRICE_MODES,normalize:normalize,appliesOn:appliesOn,breakdown:breakdown};
})();
if(typeof globalThis!=="undefined")globalThis.VatCore=VatCore;
