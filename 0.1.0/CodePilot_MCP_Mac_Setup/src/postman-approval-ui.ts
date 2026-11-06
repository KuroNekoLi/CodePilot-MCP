import {connectApprovalCard,distinctResult} from './approval-ui-stability.js';
import { App } from '@modelcontextprotocol/ext-apps';
const app=new App({name:'CodePilot Postman approval',version:'1.0.0'},{},{autoResize:false});
const summary=document.querySelector<HTMLElement>('#summary')!;
const details=document.querySelector<HTMLElement>('#diff')!;
const status=document.querySelector<HTMLElement>('#status')!;
const buttons=[...document.querySelectorAll<HTMLButtonElement>('button[data-decision]')];
const remember=document.querySelector<HTMLInputElement>('#remember')!;
let requestId='';let busy=false;
function parse(result:{content?:Array<{type:string;text?:string}>}){const text=result.content?.find(x=>x.type==='text')?.text;if(!text)return;try{return JSON.parse(text);}catch{return;}}
const changed=distinctResult();
app.ontoolresult=result=>{
 const value=parse(result);if(busy||!value||!changed(value))return;
 buttons.forEach(b=>b.disabled=true);remember.disabled=true;remember.checked=false;
 if(value?.status==='applied'){status.textContent='已依一律允許執行並記錄結果。';details.textContent=JSON.stringify(value.data,null,2);return;}
 if(value?.status!=='pending_approval'||!value.data?.approval_request_id){status.textContent=value?.error?.message??'此操作尚未要求寫入核准。';return;}
 requestId=value.data.approval_request_id;remember.disabled=true;remember.closest('label')?.setAttribute('hidden','');
 summary.textContent=`專案 ${value.data.project_id} · 有效期剩餘約 ${Math.ceil((value.data.expires_in_seconds??0)/60)} 分鐘；Restricted Mode 僅核准本次操作。持久 Full Trust 請使用本機統一權限介面。`;
 details.textContent=JSON.stringify(value.data.summary,null,2);
 status.textContent='確認目標和內容後，選擇允許或拒絕。';buttons.forEach(b=>b.disabled=false);
};
buttons.forEach(button=>button.addEventListener('click',async()=>{
 if(busy||!requestId)return;const decision=button.dataset.decision;if(decision!=='approve'&&decision!=='deny')return;
 busy=true;remember.disabled=true;buttons.forEach(b=>b.disabled=true);status.textContent=decision==='approve'?'正在核准並執行…':'正在記錄拒絕…';
 try{const result=await app.callServerTool({name:'postman_approval_decide',arguments:{approval_request_id:requestId,decision,remember:false}});const value=parse(result);status.textContent=result.isError?'執行失敗，請先檢查遠端狀態再重新提出變更。':value?.status==='denied'?'已拒絕，未執行遠端變更。':'已執行並記錄結果。';
 if(!result.isError&&value?.status==='applied'){
  try{const notice={approval_request_id:requestId,status:value.status,result:value.data};await app.updateModelContext({content:[{type:'text',text:JSON.stringify(notice)}]});const sent=await app.sendMessage({role:'user',content:[{type:'text',text:'Postman 核准卡已執行完成：'+JSON.stringify(notice)+'。請只讀回 Collection 驗證並與參考 Request 比對，不要再次新增或執行銀行 API；設定保存不能視為 Token 已實測。'}]});if(sent.isError)status.textContent+=' 請在對話要求回讀驗證。';}catch{status.textContent+=' 請在對話要求回讀驗證。';}
 }
 }
 catch{status.textContent='連線中斷；請先確認遠端狀態，避免重複寫入。';}finally{busy=false;}
}));
void connectApprovalCard(app).catch(()=>{status.textContent='無法連線到核准卡服務，請稍後重新顯示卡片。';});
