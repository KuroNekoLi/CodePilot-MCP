// Advisory metadata only; the CI planner independently evaluates committed trees.
const prefix="0.1.0/CodePilot_MCP_Mac_Setup/";
export function isCodePilotOrigin(origin:string):boolean {
 return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)kuronekoli\/codepilot-mcp(?:\.git)?\/?$/i.test(origin.trim());
}
export function appendCiMetadata(message:string,paths:readonly string[]):string {
 if(/(?:^|\r?\n)CI-(?:Scope|Level):/i.test(message))return message;
 const hints=new Set<string>();
 for(const path of paths){
  if(path==="README.md"){hints.add("docs");continue;}
  if(["docs/agent/memory-v2/21_GITNEXUS_LIFECYCLE_V1.md","docs/agent/memory-v2/22_GITNEXUS_LIFECYCLE_V1_1.md"].includes(path)){hints.add("code-intelligence");hints.add("mcp-runtime");continue;}
  if(!path.startsWith(prefix)){hints.add("full");continue;}
  const name=path.slice(prefix.length);
  if(name.startsWith("src/agent-intelligence/")){hints.add("agent-intelligence");hints.add("mcp-runtime");}
  else if(["scripts/gitnexus-local.mjs","scripts/gitnexus-local.test.mjs"].includes(name)){hints.add("code-intelligence");hints.add("mcp-runtime");}
  else if(name.startsWith("src/memory/shared/")){hints.add("memory");hints.add("memory-image");hints.add("mcp-runtime");}
  else if(/^scripts\/memory-history-[\w.-]+\.mjs$/.test(name)){hints.add("memory-history");hints.add("mcp-runtime");}
  else if(/^src\/(coordinator|publisher|workflows)\//.test(name)){for(const scope of ["coordinator","publisher","media","mcp-runtime"])hints.add(scope);}
  else hints.add("full");
 }
 const full=!hints.size||hints.has("full");
 const scope=full?"full":[...hints].sort().join(", ");
 const level=full?"full":scope==="docs"?"minimal":"targeted";
 return message.trimEnd()+"\n\nCI-Scope: "+scope+"\nCI-Level: "+level;
}
