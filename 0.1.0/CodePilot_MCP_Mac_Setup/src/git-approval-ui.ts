import {connectApprovalCard,distinctResult} from './approval-ui-stability.js';
import {App} from '@modelcontextprotocol/ext-apps';
const app=new App({name:'CodePilot Git approval',version:'1.0.0'},{},{autoResize:false});
const summary=document.querySelector<HTMLElement>('#summary')!;
const diff=document.querySelector<HTMLElement>('#diff')!;
const status=document.querySelector<HTMLElement>('#status')!;
const buttons=[...document.querySelectorAll<HTMLButtonElement>('button[data-decision]')];
let id='',busy=false;
function parse(result:{content?:Array<{type:string;text?:string}>}){try{return JSON.parse(result.content?.find(x=>x.type==='text')?.text??'null');}catch{return null;}}
const changed=distinctResult();
app.ontoolresult=result=>{
 const value=parse(result);if(busy||!value||!changed(value))return;id='';buttons.forEach(b=>b.disabled=true);if(value?.status!=='pending_approval'){summary.textContent='Git 查詢／預覽結果';diff.textContent=JSON.stringify(value,null,2);status.textContent=value?.error?'此核准已失效、已處理或無法讀取，請先查詢 Git 狀態。':'';return;}id=value.data.approval_request_id;summary.textContent=`專案 ${value.data.project_id} · 有效期剩餘約 ${Math.ceil((value.data.expires_in_seconds??0)/60)} 分鐘；僅執行本次列出的操作。`;diff.textContent=JSON.stringify(value.data.summary,null,2);status.textContent='檢查操作、分支、檔案與差異後，選擇允許或拒絕。';buttons.forEach(b=>b.disabled=false);};
buttons.forEach(button=>button.addEventListener('click',async()=>{if(!id||busy)return;const decision=button.dataset.decision;if(decision!=='approve'&&decision!=='deny')return;busy=true;buttons.forEach(b=>b.disabled=true);status.textContent='正在記錄決定…';try{const result=await app.callServerTool({name:'git_approval_decide',arguments:{approval_request_id:id,decision}});const value=parse(result);status.textContent=result.isError?'執行未完成：'+(value?.error?.code??'請先查詢 Git 狀態，再決定是否重試。'):value?.status==='denied'?'已拒絕；未執行操作。':'已執行並記錄結果。';if(!result.isError&&value?.status==='applied'){diff.textContent=JSON.stringify(value.data,null,2);await app.updateModelContext({content:[{type:'text',text:JSON.stringify(value)}]});try{await app.sendMessage({role:'user',content:[{type:'text',text:'Git App 操作已執行：'+JSON.stringify(value.data)+'。請唯讀檢查 Git 狀態與操作結果，勿再次執行寫入。'}]});}catch{status.textContent+=' 請在對話要求回讀驗證。';}}}catch{status.textContent='連線中斷；請先查詢 Git 狀態，避免重複執行。';}finally{busy=false;}}));
void connectApprovalCard(app).catch(()=>{status.textContent='無法連線到核准卡服務，請稍後重新顯示卡片。';});
