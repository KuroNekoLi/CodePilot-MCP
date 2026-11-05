# Approval card redisplay and stable layout

Display and execution are separate operations. To reopen an existing pending card use:

| Kind | Read-only tool | Input |
|---|---|---|
| Postman | postman_approval_show | project_id, approval_request_id |
| Git | git_approval_show | project_id, approval_request_id |
| Patch / change set | change_approval_show | project_id, proposal_id |
| Project access | workspace_approval_show | registration_request_id |

These tools never approve, execute, create a new proposal or extend expiration. They advertise explicit read-only, non-destructive and idempotent annotations. An expired/consumed approval cannot be reopened as pending; a restarted server loses its in-memory Postman/Git callbacks. Review current state and prepare a fresh plan through the normal workflow when that occurs. Redisplay is not a way around a platform safety denial. Actual write tools keep truthful side-effect annotations and server-side permission, freshness and user-decision checks. Postman's saved Always allow remains project/account scoped; the read-only show endpoint never uses it to write.

All four UI bundles disable SDK auto-resize, report a fixed intrinsic card height once, scroll the detail pane internally and ignore semantically duplicate results. They use no viewport-height sizing. This removes the feedback between iframe height, vh-sized content and ResizeObserver notifications. Duplicate host delivery no longer clears the Postman checkbox or rebuilds the diff while a decision is in progress. New resource URIs invalidate old cached bundles; existing open cards must be reopened with the new show tool. Project access uses 400px and the other cards use 576px.

Local synthetic-host evidence: old Postman bundle reported ten progressively changing heights (344–581px). New Postman/Git/change cards each reported 576px once; project access reported 400px once. After 21 repeated tool results all heights stayed fixed and the checked Postman option stayed checked. This reproduces the application-side resize churn; it does not establish the exact reason for a particular ChatGPT safety rejection without its original error/trace. Evidence: artifacts/approval-card-layout.json and approval-card-layout.png. No real permission was granted or remote write executed in this layout test.

Official guidance: https://developers.openai.com/plugins/plan/tools and https://developers.openai.com/plugins/build/chatgpt-ui .

## No iframe for already-authorized Postman operations

Postman mutations (`postman_write`, `postman_sync_header`, `postman_request_workflow`) are data tools without any UI resource descriptor. A saved scoped Always allow decision returns `applied`, `approval_mode:always_allow`, `ui.required:false` and no render action. A new pending decision returns `next_action` pointing to read-only `postman_approval_show`; the assistant must call it to display the actual Allow/Deny App, then wait. Only this display tool carries the Postman UI resource. Preview/readback/success must not call the render tool. This follows OpenAI's decoupled data/render pattern and avoids creating an iframe for auto-approved writes; it does not weaken approval, expiry, account scope or auditing.
