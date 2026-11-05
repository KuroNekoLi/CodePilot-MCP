import {connectApprovalCard,distinctResult} from './approval-ui-stability.js';
import { App } from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "CodePilot project access approval", version: "1.0.0" }, {}, {autoResize:false});
const root = document.querySelector<HTMLElement>("#root")!;
const details = document.querySelector<HTMLElement>("#details")!;
const status = document.querySelector<HTMLElement>("#status")!;
const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")];
let requestId = "";
let busy = false;

app.ontoolinput = ({ arguments: args }) => {
  if(busy||requestId)return;
  if (typeof args?.root_path === "string") {
    status.textContent = "正在確認專案路徑…";
    buttons.forEach((button) => { button.disabled = true; });
    return;
  }
  if (typeof args?.registration_request_id === "string") requestId = args.registration_request_id;
};

const changed=distinctResult();
app.ontoolresult = (result) => {
  if(busy)return;
  const text = result.content?.find((item: { type: string }) => item.type === "text") as { type: "text"; text: string } | undefined;
  if (typeof text?.text !== "string") return;
  try {
    const envelope = JSON.parse(text.text) as { data?: Record<string, unknown>; status?: string; error?: {code?:string} };
    if(!changed(envelope))return;
    if(envelope.error){status.textContent=`無法重新顯示：${envelope.error.code??"UNKNOWN"}。請確認申請是否仍待核准。`;buttons.forEach(button=>button.disabled=true);return;}
    const data = envelope.data;
    if (typeof data?.registration_request_id === "string") requestId = data.registration_request_id;
    if (typeof data?.canonical_root === "string") root.textContent = data.canonical_root;
    const git = data?.is_git_repo === true ? "Git Repository" : "一般資料夾";
    details.textContent = typeof data?.root_type === "string" ? `${git} · ${data.root_type}` : git;
    if (envelope.status === "pending_approval" && requestId) {
      status.textContent = "請確認完整路徑，並選擇是否授權。";
      buttons.forEach((button) => { button.disabled = false; });
    } else if (envelope.status === "approved") {
      status.textContent = "存取權已記錄。";
    } else if (envelope.status === "denied") {
      status.textContent = "已拒絕專案存取。";
    } else if (envelope.status) {
      status.textContent = `請求狀態：${envelope.status}`;
    }
  } catch {
    status.textContent = "無法讀取 CodePilot 回應。";
  }
};

async function decide(decision: "approve" | "deny", accessMode?: "read_only" | "read_write") {
  if (!requestId || busy) return;
  busy = true;
  buttons.forEach((button) => { button.disabled = true; });
  status.textContent = "正在記錄您的選擇…";
  try {
    const result = await app.callServerTool({
      name: "workspace_approval_decide",
      arguments: { registration_request_id: requestId, decision, ...(accessMode ? { access_mode: accessMode } : {}) },
    });
    const text = result.content?.find((item) => item.type === "text");
    status.textContent = result.isError ? "處理失敗。請重新提出存取請求。" : (text?.type === "text" ? text.text : "選擇已記錄。");
  } catch {
    status.textContent = "無法連線到本機 CodePilot。請稍後重試。";
    buttons.forEach((button) => { button.disabled = false; });
  } finally {
    busy = false;
  }
}

document.querySelectorAll<HTMLButtonElement>("button[data-access]").forEach((button) => {
  button.addEventListener("click", () => decide("approve", button.dataset.access as "read_only" | "read_write"));
});
document.querySelector("button[data-deny]")?.addEventListener("click", () => decide("deny"));
void connectApprovalCard(app,400).catch(()=>{status.textContent='無法連線，請稍後重新顯示核准卡。';});
