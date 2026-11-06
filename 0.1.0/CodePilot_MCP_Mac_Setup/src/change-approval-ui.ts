import {connectApprovalCard,distinctResult} from './approval-ui-stability.js';
import { App } from "@modelcontextprotocol/ext-apps";

const app = new App({ name: "CodePilot change approval", version: "1.0.0" }, {}, {autoResize:false});
const title = document.querySelector<HTMLElement>("#title")!;
const summary = document.querySelector<HTMLElement>("#summary")!;
const filesElement = document.querySelector<HTMLUListElement>("#files")!;
const diffElement = document.querySelector<HTMLElement>("#diff")!;
const status = document.querySelector<HTMLElement>("#status")!;
const buttons = [...document.querySelectorAll<HTMLButtonElement>("button[data-decision]")];
let proposalKind: "patch" | "changes" | "" = "";
let proposalId = "";
let busy = false;

type Envelope = {
  ok?: boolean;
  status?: string;
  ui?: { required?: boolean };
  data?: {
    proposal_id?: string;
    project_id?: string;
    diff?: string;
    files?: Array<{ kind?: string; from?: string | null; to?: string | null }>;
    path?: string;
  };
  error?: { code?: string; message?: string };
};

function readEnvelope(result: { content?: Array<{ type: string; text?: string }> }): Envelope | undefined {
  const text = result.content?.find((item) => item.type === "text")?.text;
  if (!text) return undefined;
  try { return JSON.parse(text) as Envelope; } catch { return undefined; }
}

app.ontoolinput = ({ arguments: args }) => {
  if (typeof args?.proposal_id === "string") proposalId = args.proposal_id;
};

const changed=distinctResult();
app.ontoolresult = (result) => {
  const envelope = readEnvelope(result);
  if (!envelope||busy||!changed(envelope)) return;
  const data = envelope.data;
  // Defensive handling for a host that still has an old data-tool UI binding.
  // Current data-tool descriptors never open this App for authorized results.
  if (envelope.ui?.required === false || envelope.status === "previewed" || envelope.status === "applied") {
    proposalId = "";
    proposalKind = "";
    buttons.forEach(button => { button.disabled = true; button.hidden = true; });
    filesElement.replaceChildren();
    diffElement.textContent = data?.diff ?? "";
    title.textContent = envelope.ok === false ? "變更未執行" : envelope.status === "applied" ? "變更已套用" : "已由中央授權";
    summary.textContent = "此結果不需要人工核准。";
    status.textContent = envelope.ok === false ? `操作失敗：${envelope.error?.code ?? "UNKNOWN"}` : envelope.status === "applied" ? "已套用並記錄結果。" : "現有授權有效，Agent 可直接套用提案。";
    return;
  }
  if (!data) {
    if(envelope.error){status.textContent=`無法重新顯示：${envelope.error.code??"UNKNOWN"}。請先檢查提案狀態；過期或已處理的提案不能再次核准。`;buttons.forEach(button=>button.disabled=true);return;}
    if (envelope.status === "applied") status.textContent = "已套用並由 CodePilot 記錄結果。";
    else if (envelope.status === "denied") status.textContent = "已拒絕；提案已記錄，沒有修改檔案。";
    return;
  }
  if (typeof data.proposal_id === "string") proposalId = data.proposal_id;
  if (envelope.status !== "pending_approval" && envelope.status !== "pending_local_approval") return;
  if (!proposalKind) proposalKind = data.files ? "changes" : "patch";
  title.textContent = proposalKind === "patch" ? "核准單檔修改" : "核准多檔變更";
  summary.textContent = `${proposalKind === "patch" ? "單檔提案" : `${data.files?.length ?? 0} 個檔案`} · 專案 ${data.project_id ?? ""}${data.path ? ` · ${data.path}` : ""}`;
  filesElement.replaceChildren();
  for (const file of data.files ?? []) {
    const item = document.createElement("li");
    const source = file.from && file.from !== file.to ? `${file.from} → ` : "";
    item.textContent = `${file.kind ?? "change"}: ${source}${file.to ?? ""}`;
    filesElement.append(item);
  }
  diffElement.textContent = data.diff ?? "無法載入差異內容。請拒絕並重新產生提案。";
  const ready = Boolean(proposalId && data.diff);
  buttons.forEach((button) => { button.hidden = false; button.disabled = !ready; });
  status.textContent = ready ? "請檢查下方完整差異，再選擇核准並套用或拒絕。" : "提案資料不完整，無法在此核准。";
};

async function decide(decision: "approve" | "deny") {
  if (!proposalId || !proposalKind || busy) return;
  busy = true;
  buttons.forEach((button) => { button.disabled = true; });
  status.textContent = decision === "approve" ? "正在核准並套用…" : "正在記錄拒絕…";
  try {
    const result = await app.callServerTool({
      name: "code_change_set_decide",
      arguments: { proposal_kind: proposalKind, proposal_id: proposalId, decision },
    });
    const envelope = readEnvelope(result);
    if (result.isError || envelope?.ok === false) {
      status.textContent = `處理失敗：${envelope?.error?.code ?? "請重新提出提案"}`;
      buttons.forEach((button) => { button.disabled = false; });
    } else if (decision === "approve") {
      status.textContent = "已核准並套用；CodePilot 已記錄結果。";
    } else {
      status.textContent = "已拒絕並記錄；沒有修改檔案。";
    }
  } catch {
    status.textContent = "無法連線到 CodePilot。可重新載入提案卡，或使用 CLI 後備核准流程。";
    buttons.forEach((button) => { button.disabled = false; });
  } finally { busy = false; }
}

buttons.forEach((button) => button.addEventListener("click", () => {
  const decision = button.dataset.decision;
  if (decision === "approve" || decision === "deny") void decide(decision);
}));
void connectApprovalCard(app).catch(()=>{status.textContent='無法連線到核准卡服務，請稍後重新顯示卡片。';});
