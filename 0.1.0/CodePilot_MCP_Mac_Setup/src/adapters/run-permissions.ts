export function scopedRunAllowed(projectId:string,name:string,raw=process.env.CODEPILOT_JETBRAINS_RUN_PERMISSIONS_JSON):boolean{
 if(!raw)return false;let value:unknown;try{value=JSON.parse(raw);}catch{throw new Error('JETBRAINS_RUN_PERMISSIONS_INVALID');}
 if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('JETBRAINS_RUN_PERMISSIONS_INVALID');
 for(const [id,names] of Object.entries(value)){if(!/^[\w-]{1,100}$/.test(id)||!Array.isArray(names)||names.length>30||names.some(n=>typeof n!=='string'||!n.trim()||n.length>300||/[\x00-\x1f\x7f*?]/.test(n)))throw new Error('JETBRAINS_RUN_PERMISSIONS_INVALID');}
 return ((value as Record<string,string[]>)[projectId]??[]).includes(name);
}
