import { parentPort, workerData } from "node:worker_threads";
import { claimNextJob, openCoordinatorDatabase } from "./store.js";

const input=workerData as {databasePath:string;workerId:string;workflowId:string;now:number;agentSlot?:number};
const db=openCoordinatorDatabase(input.databasePath);
try{parentPort?.postMessage(claimNextJob(db,input.workerId,input.workflowId,30_000,input.now,undefined,input.agentSlot??1));}
catch(error){parentPort?.postMessage({error:error instanceof Error?error.message:"UNKNOWN"});}
finally{db.close();}
