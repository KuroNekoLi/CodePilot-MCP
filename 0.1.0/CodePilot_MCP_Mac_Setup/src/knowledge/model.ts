import { z } from "zod";
export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const identifier = z.string().regex(/^[\w.-]{1,120}$/);
export const path = z.string().min(1).max(500).refine(v => !v.startsWith('/') && !/[\\\x00-\x1f:]/.test(v) && v.split('/').every(s => s !== '' && s !== '.' && s !== '..'));
export const section = z.enum(['source','bff','authentication','transform']);
export const fileSchema = z.strictObject({path,sha256:hash,semantic_sha256:hash,section});
export const nodeSchema = z.strictObject({id:identifier,kind:z.enum(['source','symbol','api','bff','downstream','authentication','transform','configuration']),section,path:path.optional(),label:z.string().max(500)});
export const edgeSchema = z.strictObject({from:identifier,to:identifier,kind:z.enum(['calls','imports','routes_to','depends_on','authenticates','transforms']),section});
export const discoverySchema = z.strictObject({path:z.string().max(500),sha256:hash});
export const extensionSchema = z.strictObject({
  git:z.strictObject({available:z.boolean(),head:z.string().nullable(),branch:z.string().nullable(),dirty:z.boolean().nullable()}).optional(),
  format:z.literal(2),files:z.array(fileSchema).max(500),nodes:z.array(nodeSchema).max(2000),edges:z.array(edgeSchema).max(4000),
  discovery:z.array(discoverySchema).max(500),
  uncertainties:z.array(z.string().regex(/^[A-Z_]+$/)).max(100),
});
export type Section = z.infer<typeof section>;
export type Knowledge = z.infer<typeof extensionSchema>;
export type KnowledgeFile = z.infer<typeof fileSchema>;
export type Budget = {max_files:number;max_nodes:number;max_edges:number;max_depth:number;timeout_ms:number;signal?:AbortSignal};
export const defaultBudget:Budget = {max_files:100,max_nodes:1000,max_edges:2000,max_depth:8,timeout_ms:15000};
export const budgetSchema = z.strictObject({max_files:z.number().int().min(1).max(500).default(100),max_nodes:z.number().int().min(1).max(2000).default(1000),max_edges:z.number().int().min(1).max(4000).default(2000),max_depth:z.number().int().min(1).max(32).default(8),timeout_ms:z.number().int().min(10).max(60000).default(15000)});
