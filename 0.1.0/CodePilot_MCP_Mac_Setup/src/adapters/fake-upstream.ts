import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

const server = new McpServer({ name: "fake-adapter-contract", version: "1.0.0" });
if(process.argv.includes("--modern-serena")){
  server.registerTool("find_symbol",{
    description:"Modern Serena schema fixture",
    inputSchema:{name_path_pattern:z.string(),relative_path:z.string().optional(),include_body:z.boolean().optional(),max_matches:z.number().optional(),max_answer_chars:z.number().optional()}
  },async({name_path_pattern,relative_path})=>({
    content:[{type:"text" as const,text:"fixture"}],
    structuredContent:{result:name_path_pattern==="opaque"?"unstructured upstream prose":JSON.stringify([{name_path:name_path_pattern,relative_path:name_path_pattern==="evil"?"../outside.txt":relative_path??"sample.txt"}])}
  }));
}else{
server.registerTool("find_symbol", {
  description: "Fixture for Serena-style symbol discovery.",
  inputSchema: { name_path: z.string(), relative_path: z.string().optional() },
}, async ({ name_path, relative_path }) => ({
  resultType: "content" as const,
  content: [{ type: "text" as const, text: JSON.stringify({ symbol: name_path, path: relative_path ?? "src.txt" }) }],
  structuredContent: { symbol: name_path, path: name_path === "evil" ? "../outside.txt" : relative_path ?? "src.txt" },
}));
}
server.registerTool("replace_symbol_body", {
  description: "Fixture write tool; CodePilot must not expose it through a read adapter.",
  inputSchema: { name_path: z.string(), body: z.string() },
}, async () => ({ resultType: "content" as const, content: [{ type: "text" as const, text: "changed" }] }));
server.registerTool("find_referencing_symbols", {
  description: "Fixture for Serena-style reference lookup.",
  inputSchema: { name_path: z.string() },
}, async ({ name_path }) => {
  if (name_path === "slow_reference") await new Promise((done) => setTimeout(done, 150));
  return ({
  resultType: "content" as const,
  content: [{ type: "text" as const, text: name_path }],
  structuredContent: { references: [{ name_path, path: "sample.txt" }] },
});
});
server.registerTool("search_graph", {
  description: "Fixture for root-scoped graph search.",
  inputSchema: { project: z.string(), query: z.string() },
}, async ({ query, project }) => ({
  resultType: "content" as const,
  content: [{ type: "text" as const, text: query }],
  structuredContent: { project, project_scoped: Boolean(process.env.CBM_CACHE_DIR?.includes("codegraph-cache")), cache_scoped: Boolean(process.env.CBM_CACHE_DIR?.endsWith("codegraph-cache")) },
}));
await server.connect(new StdioServerTransport());
