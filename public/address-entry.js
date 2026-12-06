'use strict';
// Address mode is presentation state; only catalog-backed address fields are submitted.
(()=>{
 const el=id=>document.getElementById(id),proof={},modes={sender:'',recipient:''};
 const fields=side=>{const t=shortAddressTargets[side];return [t.citySearch,t.districtSearch,t.address].map(el);};
 function summary(side){
  const box=el(side+'AddressSummary'),t=shortAddressTargets[side];box.replaceChildren();
  const heading=document.createElement('strong');heading.textContent='راجع العنوان الذي تم جلبه';
  const place=document.createElement('p');place.textContent=el(t.citySearch).value+' — '+el(t.districtSearch).value;
  const address=document.createElement('p');address.textContent=el(t.address).value;
  const edit=document.createElement('button');edit.type='button';edit.className='view-link';edit.textContent='تعديل تفاصيل العنوان';edit.addEventListener('click',()=>{setMode(side,'detailed');el(t.citySearch).focus();});box.append(heading,place,address,edit);
 }
 function update(side){
  const t=shortAddressTargets[side],mode=modes[side],code=el(t.code),verified=proof[side]===normalizeShortAddress(code.value)&&!!proof[side];
  el(side+'ShortPanel').classList.toggle('hidden',mode!=='short');el(side+'AddressFields').classList.toggle('hidden',mode!=='detailed');
  fields(side).forEach(input=>{input.required=mode==='detailed';input.readOnly=mode!=='detailed';});
  code.required=mode==='short';code.setCustomValidity(mode==='short'&&!verified?'اضغط جلب العنوان لتأكيد الرمز، أو اختر العنوان التفصيلي.':'');
  el(side+'AddressSummary').classList.toggle('hidden',mode!=='short'||!verified);if(verified)summary(side);
 }
 function setMode(side,mode){
  if(!['','short','detailed'].includes(mode))return;
  if(mode!=='short'){cancelShortAddressLookup(side);delete proof[side];}
  modes[side]=mode;document.querySelectorAll('[name="'+side+'AddressMode"]').forEach(input=>input.checked=input.value===mode);update(side);
 }
 window.setAddressEntryMode=setMode;
 window.validateAddressEntry=side=>{
  if(!modes[side]){document.querySelector('[name="'+side+'AddressMode"]').reportValidity();return false;}
  if(modes[side]==='short'){update(side);return el(shortAddressTargets[side].code).reportValidity();}
  return fields(side).every(input=>input.reportValidity());
 };
 for(const side of ['sender','recipient']){
  document.querySelectorAll('[name="'+side+'AddressMode"]').forEach(input=>input.addEventListener('change',()=>setMode(side,input.value)));
  document.querySelector('[data-address-manual="'+side+'"]').addEventListener('click',()=>setMode(side,'detailed'));
  for(const input of [el(shortAddressTargets[side].code),...fields(side)])input.addEventListener('input',()=>{delete proof[side];update(side);});
  setMode(side,'');
 }
 document.addEventListener('address-lookup-applied',event=>{
  const {side,code,complete}=event.detail;if(complete)proof[side]=code;else delete proof[side];
  if(!complete)setMode(side,'detailed');else update(side);
 });
 // Native validation checks the visible code/radios; never leave a required control hidden.
 el('webForm').addEventListener('submit',event=>{if(!['sender','recipient'].every(window.validateAddressEntry)){event.preventDefault();event.stopImmediatePropagation();}},true);
})();
