import {loadSourceSnapshot,withKnowledgeDatabase} from './store.js';
import {getApprovedProject} from '../workspace/registry.js';
import type {Knowledge} from './model.js';

export function impact(graph:Knowledge,changedPaths:string[],maxDepth=16,maxNodes=1000){
 if(!Number.isInteger(maxDepth)||maxDepth<1||maxDepth>32||!Number.isInteger(maxNodes)||maxNodes<1||maxNodes>2000)throw new Error('PPI_GRAPH_QUERY_INVALID');
 const changed=new Set(changedPaths),seeds=graph.nodes.filter(n=>n.path&&changed.has(n.path));
 const affected=new Set(seeds.slice(0,maxNodes).map(n=>n.id));
 let frontier=[...affected],depth=0,truncated=seeds.length>maxNodes;
 while(frontier.length&&depth++<maxDepth){const next:string[]=[],current=new Set(frontier);for(const edge of graph.edges){if(current.has(edge.to)&&!affected.has(edge.from)){if(affected.size>=maxNodes){truncated=true;continue;}affected.add(edge.from);next.push(edge.from);}}frontier=next;}
 if(frontier.length)truncated=true;
 return {nodes:graph.nodes.filter(n=>affected.has(n.id)),sections:[...new Set(graph.nodes.filter(n=>affected.has(n.id)).map(n=>n.section))],visited_nodes:affected.size,truncated};
}
export async function queryGraph(projectId:string,source:string,changedPaths:string[]=[],limit=200,maxDepth=16){
 if(!Number.isInteger(limit)||limit<1||limit>500||changedPaths.length>500)throw new Error('PPI_GRAPH_QUERY_INVALID');
 const record=await loadSourceSnapshot(projectId,source);if(!record?.snapshot.knowledge)return null;
 const graph=record.snapshot.knowledge;
 return {analysis_id:record.analysis_id,nodes:graph.nodes.slice(0,limit),edges:graph.edges.filter(e=>graph.nodes.slice(0,limit).some(n=>n.id===e.from)&&graph.nodes.slice(0,limit).some(n=>n.id===e.to)).slice(0,limit),truncated:graph.nodes.length>limit||graph.edges.length>limit,impact:impact(graph,changedPaths,maxDepth,limit),dependency_complete:record.snapshot.dependency_complete,validation_state:'UNVALIDATED'};
}
export async function knowledgeStats(projectId:string){
 const project=await getApprovedProject(projectId);
 return withKnowledgeDatabase(db=>({project_id:projectId,...db.prepare(`SELECT count(*) AS snapshots,count(DISTINCT source_path) AS sources FROM ppi_source_snapshots WHERE project_id=? AND root_identity=? AND approval_id=?`).get(projectId,project.canonical_root,project.approval_id) as {snapshots:number;sources:number}}));
}
