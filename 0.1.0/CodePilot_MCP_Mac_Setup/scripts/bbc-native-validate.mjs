import {loadConfig,platformPaths,runtimeEnvironment} from "./codepilot.mjs";
import {validateNativeArtifacts} from "../dist/workflows/bbc-bootstrap.js";
const args=process.argv.slice(2);
if(args.length!==2){console.error("Usage: node scripts/bbc-native-validate.mjs <reviewed.srt> <reviewed.learning.json>");process.exitCode=2;}
else try{const result=validateNativeArtifacts(runtimeEnvironment(loadConfig(platformPaths(),false)),...args);console.log(JSON.stringify(result));}catch{console.error("BBC_ELP_NATIVE_VALIDATION_FAILED");process.exitCode=1;}
