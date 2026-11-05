import type {App} from '@modelcontextprotocol/ext-apps';

/** Tool results may be delivered again when the host restores a card. Preserve user input and focus. */
export function distinctResult(){let previous:string|undefined;return (value:unknown)=>{const fingerprint=JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b))):item);if(fingerprint===previous)return false;previous=fingerprint;return true;};}

/** Fixed-size cards scroll internally. Never feed iframe viewport height back into auto-resize. */
export async function connectApprovalCard(app:Pick<App,'connect'|'sendSizeChanged'>,height=576){
 await app.connect();await app.sendSizeChanged({height});
}
