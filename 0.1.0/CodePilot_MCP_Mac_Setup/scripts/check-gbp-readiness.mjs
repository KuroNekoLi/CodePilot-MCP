import {PostmanReadAdapter} from '../dist/adapters/postman.js';
import {prepareReadiness,buildReadinessRequest,materializeReadiness} from '../dist/workflows/readiness.js';
const root='BFF/gbp2-extn-parent/gbp2-extn-mw-host/src/main/java/com/tcs/bancs/middleware/banking/extn/host/header/gsp/';
const ui='UI_Workspace/src/dev/app/';
const [project,collectionUid,referenceId]=process.argv.slice(2);
if(!project||!collectionUid||!referenceId)throw new Error('Usage: node scripts/check-gbp-readiness.mjs PROJECT_ID COLLECTION_UID REFERENCE_REQUEST_ID');
process.env.CODEPILOT_POSTMAN_COMMAND='bash';process.env.CODEPILOT_POSTMAN_ARGS_JSON=JSON.stringify([new URL('./postman-macos.sh',import.meta.url).pathname]);
const adapter=await PostmanReadAdapter.connect(project);
try{const result=await prepareReadiness(project,{
 component:ui+'modules/GBPGUI/L1_DCISI_NetValueQueryOfStructuredProducts/L1_DCISI_NetValueQueryOfStructuredProducts.component.ts',
 service_xml:'BFF/gbp2-extn-parent/gbp2-extn-mw-api/src/main/resources/config/twct_api/dcisi/4009/service_bpm_dcisi_twct_4009.xml',
 header_sources:[root+'HeaderConfigGSPTwct.java',root+'HeaderInserterGspSipTwct.java',root+'HeaderInserterGspSioTwct.java','BFF/gbp2-extn-parent/gbp2-extn-core/src/main/java/com/tcs/bancs/middleware/banking/extn/core/header/SecpApAccessTokenProvider.java'],
 interceptors:[ui+'modules/shared/interceptors/CTBC-interceptor.ts',ui+'modules/shared/interceptors/index.ts',ui+'modules/bcuf/interceptor/rq-header-setter.interceptor.ts',ui+'modules/bcuf/bcuf.module.ts'],
 authentication_sources:[ui+'modules/bcuf/LoginScreen/LoginScreen.component.ts',ui+'modules/bcuf/service/CustomPropertyService.ts'],
 boa_login_url:process.argv[6],frontend_config:process.argv[5]||'UI_Workspace/src/dev/assets/json/bcuf/customProperty.json',method:'POST',url:'{{middlewareBaseUrl}}/twct-api/dcisi/query-structured-product-net-value-4009',collection_uid:collectionUid,reference_request_id:referenceId
},adapter);const desired=await buildReadinessRequest(project,result.analysis_id,{name:'read-only-materialization-check',dataMode:'raw',rawModeData:JSON.stringify({'instrument-short-name':null,'order-reference':null,'page-size':10,'page-num':1})});const wire=await materializeReadiness(project,result.analysis_id,desired);console.log(JSON.stringify({...result,materialization_verified:(wire.headerData??[]).filter(h=>h.key==='Authorization').every(h=>!h.value.startsWith('{{'))}));}catch(error){console.log(JSON.stringify({error:error.message?.match(/^[A-Z_]+$/)?error.message:'ANALYSIS_FAILED'}));process.exitCode=1;}finally{await adapter.close();}
