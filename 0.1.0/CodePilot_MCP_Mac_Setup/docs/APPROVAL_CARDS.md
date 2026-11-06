# Approval card redisplay and stable layout

Display and execution are separate operations. To reopen an existing pending card use:

| Kind | Read-only tool | Input |
|---|---|---|
| Postman | postman_approval_show | project_id, approval_request_id |
| Git | git_approval_show | project_id, approval_request_id |
| Patch / change set | change_approval_show | project_id, proposal_id |
| Project access | workspace_approval_show | registration_request_id |

These tools never approve, execute, create a new proposal or extend expiration. They advertise explicit read-only, non-destructive and idempotent annotations. An expired/consumed approval cannot be reopened as pending; a restarted server loses its in-memory Postman/Git callbacks. Review current state and prepare a fresh plan through the normal workflow when that occurs. Redisplay is not a way around a platform safety denial. Actual write tools keep truthful side-effect annotations and server-side permission, freshness and user-decision checks. All persistent authorization comes from the central device/user/account-bound Full Trust grant; the read-only show endpoints never use it to write.

All four UI bundles disable SDK auto-resize, report a fixed intrinsic card height once, scroll the detail pane internally and ignore semantically duplicate results. They use no viewport-height sizing. This removes the feedback between iframe height, vh-sized content and ResizeObserver notifications. Duplicate host delivery no longer clears the Postman checkbox or rebuilds the diff while a decision is in progress. New resource URIs invalidate old cached bundles; existing open cards must be reopened with the new show tool. Project access uses 400px and the other cards use 576px.

Local synthetic-host evidence: old Postman bundle reported ten progressively changing heights (344–581px). New Postman/Git/change cards each reported 576px once; project access reported 400px once. After 21 repeated tool results all heights stayed fixed and the checked Postman option stayed checked. This reproduces the application-side resize churn; it does not establish the exact reason for a particular ChatGPT safety rejection without its original error/trace. Evidence: artifacts/approval-card-layout.json and approval-card-layout.png. No real permission was granted or remote write executed in this layout test.

Official guidance: https://developers.openai.com/plugins/plan/tools and https://developers.openai.com/plugins/build/chatgpt-ui .

## Data tools never render approval iframes

`code_patch`, `code_change_set`, `workspace_register`, `git_manage` and Postman mutation tools carry no UI resource descriptor. Their preview/readback/success/error results do not automatically launch an App. Only the four explicit show tools in the table above have UI resource metadata; App decision callbacks are App-only and have no render resource.

File preview responses use this route:

| Effective authority | Result | Next action |
| --- | --- | --- |
| Full Trust | `previewed`, `approval_mode:full_trust`, `ui.required:false` | Exact proposal apply through the same data tool |
| Restricted workspace routine permission | `previewed`, `ui.required:false` | Exact proposal apply through the same data tool |
| Human approval required | `pending_approval`, `ui.required:true` | `change_approval_show`, then wait for the person |

An in-scope Full Trust `workspace_register` reuses the registered root immediately, with `ui.required:false`. A Restricted pending registration returns `workspace_approval_show` as next_action. Postman returns applied/full_trust/ui.required:false for a valid grant and its show next_action only for a genuinely pending approval. Git likewise separates data operations and card display. Do not call a show tool for a previewed/applied/already-authorized result.

The persistent proposal may internally remain pending until apply validates and consumes it. That internal state is not a new human-consent requirement: outward Full Trust preview status is `previewed`, including its nested data status. Hash, scope, revision and stale-state checks still apply.

## Cached clients and validation limits

Removing server-side UI resource metadata prevents fresh clients from opening an approval iframe for a data tool. ChatGPT may cache previous tool descriptors; Refresh the **CodePilot MCP - Mac** connection to retrieve the new descriptor. Already rendered cards are chat history and are not removed by a Gateway deployment. A connection Refresh is not a new CodePilot permission grant.

The change-card client also hides its approval buttons for already-authorized, applied or failed data results if an old host binding opens it. Buttons are hidden before valid pending data arrives. This fallback does not claim to delete a host-created iframe; correct tool metadata is the primary fix.

Regression tests inspect the actual SDK tools/list to ensure only the four show tools expose resource pointers, exercise Full Trust patch/change-set preview→apply without a human handler, retain Restricted show/approve/deny behavior, and execute the change-card result handler against authorized/applied/error data to check that it offers no approval controls. Real ChatGPT rendering after refreshing its cached descriptors must be recorded separately from backend success.
