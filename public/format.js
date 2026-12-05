'use strict';
// Shared display policy: Latin digits, Gregorian dates, Saudi local time.
(function(root){
  const dateFormat=new Intl.DateTimeFormat('en-GB',{calendar:'gregory',numberingSystem:'latn',timeZone:'Asia/Riyadh',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});
  function digits(value){return String(value??'').replace(/[٠-٩۰-۹]/g,c=>String(c.charCodeAt(0)-(c>='۰'?1776:1632)));}
  function date(value){
    if(value==null||value==='')return '—';
    let normalized=value;
    if(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(value))normalized=value.replace(' ','T')+'Z';
    const parsed=new Date(normalized);
    return Number.isNaN(parsed.getTime())?'—':dateFormat.format(parsed);
  }
  const api={digits,date};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  else root.shippingFormat=api;
})(globalThis);
