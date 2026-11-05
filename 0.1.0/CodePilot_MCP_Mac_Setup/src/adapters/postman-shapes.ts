/** Official MCP tools may wrap API records in {model_id, meta, data}. */
export function unwrapPostman(raw:Record<string,unknown>):Record<string,unknown>{
 if('model_id' in raw && raw.data && typeof raw.data==='object' && !Array.isArray(raw.data))return raw.data as Record<string,unknown>;
 return raw;
}
