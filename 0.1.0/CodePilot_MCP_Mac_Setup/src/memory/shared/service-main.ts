import { isAbsolute } from "node:path";
import { CentralMemoryStore } from "./central-store.js";
import { createMemoryTlsServer, readPrivateFile, type CertificateBinding } from "./transport-auth.js";
const path=process.env.CODEPILOT_SHARED_MEMORY_SERVER_CONFIG;
if(process.env.CODEPILOT_SHARED_MEMORY_SERVER_ENABLED!=="1"||!path)throw Error("SHARED_MEMORY_SERVER_DISABLED");
const config=JSON.parse(readPrivateFile(path).toString("utf8")) as {
  database:string;host:string;port:number;ca_file:string;cert_file:string;key_file:string;bindings:CertificateBinding[];
};
if(!["127.0.0.1","::1"].includes(config.host)||!Number.isInteger(config.port)||config.port<1024||config.port>65535||
   typeof config.database!=="string"||!isAbsolute(config.database))throw Error("SHARED_MEMORY_CONFIGURATION_INVALID");
const tls={ca:readPrivateFile(config.ca_file),cert:readPrivateFile(config.cert_file),key:readPrivateFile(config.key_file)};
const store=new CentralMemoryStore(config.database);
const server=createMemoryTlsServer(store,tls,config.bindings);
server.on("error",()=>{store.close();process.exitCode=1;});
server.listen(config.port,config.host,()=>process.stdout.write("Shared memory service listening on configured loopback.\n"));
for(const signal of ["SIGTERM","SIGINT"] as const)process.once(signal,()=>server.close(()=>store.close()));
