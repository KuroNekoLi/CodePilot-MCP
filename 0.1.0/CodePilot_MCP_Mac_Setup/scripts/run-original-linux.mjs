import { originalLinuxPreflight } from "../dist/workflows/original-linux-runtime.js";
import { runAssignedOriginal } from "../dist/workflows/original-worker.js";
import { coordinatorRequest } from "../dist/coordinator/bbc-client.js";

const mode=process.argv[2];
if(!["--check","--serve"].includes(mode))throw Error("ORIGINAL_LINUX_MODE_REQUIRED");
const preflight=await originalLinuxPreflight();
if(mode==="--check"||!preflight.ready||!preflight.config){
  console.log(JSON.stringify({ready:preflight.ready,checks:preflight.checks}));
  if(!preflight.ready)process.exitCode=1;
}else{
  const config=preflight.config;
  let stopping=false;
  for(const signal of ["SIGTERM","SIGINT"])process.on(signal,()=>{stopping=true;});
  while(!stopping){
    try{
      const {jobs}=await coordinatorRequest(config,"/workflows/original-content-v1/assigned");
      for(const job of jobs){
        if(stopping)break;
        console.log(JSON.stringify(await runAssignedOriginal(config,job.job_key,process.env.ORIGINAL_VERTEX_PROJECT)));
      }
    }catch(error){
      console.error(JSON.stringify({event:"original_worker_hold",code:error instanceof Error&&/^[A-Z0-9_]+$/.test(error.message)?error.message:"ORIGINAL_WORKER_FAILED"}));
      process.exitCode=1;break;
    }
    if(!stopping)await new Promise(r=>setTimeout(r,10000));
  }
}
