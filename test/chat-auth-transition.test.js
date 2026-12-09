'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../public/shipping-chat.js'),'utf8');
function harness(){
 const calls={retired:0,sharedReset:0,removed:[],drafts:0};const state={orderId:'pending-form-order',selected:null},choice={partnerId:'1',priceSar:16.99};
 const ctx={chatConfigVersion:0,sessionReady:Promise.resolve(),api:async()=>({draftOwner:'account-owner'}),chatOwner:'guest-owner',chatSubmitting:false,chatStarted:false,chatAnswers:{senderName:'old chat name'},chatPending:{city:'old chat city'},chatPhase:'idle',chatStep:0,chatLastOrder:null,chatStageSeen:'',chatDraftOffer:null,CHAT_DRAFT_KEY:'chat-draft',sessionStorage:{removeItem:key=>calls.removed.push(key)},chatBox:{children:[]},hide(){},chatGreeting(){},chatReadDraft:()=>null,chatSaveDraft:()=>calls.drafts++,chatRetireActions:()=>calls.retired++,disableStaleChatButtons(){},clearChatLocation(){},chatInputState(){},chatProgress(){},resetFlow(){calls.sharedReset++;state.orderId=null;choice.partnerId=null}};
 vm.createContext(ctx);vm.runInContext(source.slice(source.indexOf('async function chatLoadConfig()'),source.indexOf('function chatCoerce('))+source.slice(source.indexOf('function chatClear('),source.indexOf('function chatGreeting(')),ctx);return {ctx,calls,state,choice};
}
test('OTP identity transition clears private chat draft without resetting form checkout or carrier preference',async()=>{
 const {ctx,calls,state,choice}=harness();await ctx.chatLoadConfig();assert.equal(ctx.chatOwner,'account-owner');assert.equal(Object.keys(ctx.chatAnswers).length,0);assert.deepEqual(calls.removed,['chat-draft']);assert.equal(calls.retired,0);assert.equal(calls.sharedReset,0);assert.equal(state.orderId,'pending-form-order');assert.equal(choice.partnerId,'1');
});
test('explicit conversation reset still retires its payment controls; in-flight chat submission survives OTP',async()=>{
 const a=harness();a.ctx.chatClear();assert.equal(a.calls.retired,1);
 const b=harness();b.ctx.chatSubmitting=true;b.ctx.chatStarted=true;await b.ctx.chatLoadConfig();assert.equal(b.ctx.chatAnswers.senderName,'old chat name');assert.equal(b.calls.drafts,1);assert.equal(b.calls.sharedReset,0);
});
