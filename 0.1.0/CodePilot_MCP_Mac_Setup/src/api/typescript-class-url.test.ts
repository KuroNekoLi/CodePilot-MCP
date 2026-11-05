import assert from 'node:assert/strict';
import {test} from 'node:test';
import {extractFlowFacts} from './fullstack-analyzer.js';
import {componentContract} from '../workflows/readiness.js';
const endpoint='/twct-api/dcisi/list-dci-otmbp-setting-4002';
const literal='${middlewareBaseUrl}'+endpoint;
const component=(field:string,method='return this.http.post(this.uri,{"mo-srch-instrument-list":{},"skip-error-ids":[0]});')=>`class Screen { constructor(private http: HttpClient){} ${field} load=()=>{${method}} }`;
const fact=(text:string)=>extractFlowFacts({path:'screen.ts',text,sha256:'0'.repeat(64)}).filter(n=>n.kind==='http_call');
test('trace and readiness agree on same-class readonly URL and retain declaration evidence',()=>{
 const text=component(`private readonly uri=${JSON.stringify(literal)};`);const call=fact(text)[0]!;assert.equal(call.details.url,literal);assert.equal(call.details.dynamic,false);assert.equal((call.details.url_resolution as any).field,'uri');
 const ready=componentContract(text,'POST',endpoint);assert.deepEqual(ready.required,['mo-srch-instrument-list','skip-error-ids']);assert.equal(ready.url_resolution?.class_name,'Screen');assert.equal(ready.url_resolution?.declaration_line,1);
});
test('same-named fields never leak across classes; nested arrows retain this, ordinary functions do not',()=>{
 const text=component(`private readonly uri=${JSON.stringify(literal)};`)+`class Other { constructor(private http: HttpClient){} load(){return this.http.post(this.uri,{});} }`;
 assert.equal(fact(text)[0]!.details.url,literal);assert.equal(fact(text)[1]!.details.dynamic,true);
 assert.equal(componentContract(component(`private readonly uri=${JSON.stringify(literal)};`,'return (()=>this.http.post(this.uri,{}))();'),'POST',endpoint).url_resolution?.field,'uri');
 assert.throws(()=>componentContract(component(`private readonly uri=${JSON.stringify(literal)};`,'function callback(){return this.http.post(this.uri,{});}'),'POST',endpoint),/NOT_PROVEN/);
});
test('mutable, reassigned, decorated, inherited, static, computed, getter and dynamic URL fields fail closed',()=>{
 const fields=[`private uri=${JSON.stringify(literal)};`,`private readonly uri=getUrl();`,`private readonly uri=\`/twct-api/${'${runtime}'}\`;`,`static readonly uri=${JSON.stringify(literal)};`,`get uri(){return ${JSON.stringify(literal)};}`,`@Input() readonly uri=${JSON.stringify(literal)};`,`readonly ['uri']=${JSON.stringify(literal)};`];
 for(const field of fields){const text=component(field);assert.equal(fact(text)[0]!.details.dynamic,true,field);assert.throws(()=>componentContract(text,'POST',endpoint),/NOT_PROVEN/);}
 for(const write of ['this.uri="changed";','this.uri+="suffix";','this[dynamicKey]="changed";','(this as any).uri="changed";','Object.assign(this,{uri:"changed"});','Reflect.set(this,"uri","changed");']){
  const text=component(`readonly uri=${JSON.stringify(literal)}; mutate(){${write}}`);assert.equal(fact(text)[0]!.details.dynamic,true,write);assert.throws(()=>componentContract(text,'POST',endpoint),/NOT_PROVEN/);
 }
 assert.throws(()=>componentContract(`class Base {readonly uri=${JSON.stringify(literal)};} class Child extends Base {constructor(private http:HttpClient){} load(){this.http.post(this.uri,{});}}`,'POST',endpoint),/NOT_PROVEN/);
});
test('comments, duplicate fields and ambiguous same-endpoint calls cannot establish readiness',()=>{
 assert.throws(()=>componentContract(component(`// readonly uri=${JSON.stringify(literal)};\n`),'POST',endpoint),/NOT_PROVEN/);
 assert.throws(()=>componentContract(component(`readonly uri=${JSON.stringify(literal)};readonly uri=${JSON.stringify(literal)};`),'POST',endpoint),/NOT_PROVEN/);
 const text=component(`readonly uri=${JSON.stringify(literal)};`,'this.http.post(this.uri,{});this.http.post(this.uri,{});');assert.throws(()=>componentContract(text,'POST',endpoint),/NOT_PROVEN/);
});

test('generated nested widget mutations do not replace a readonly URL field',()=>{
 const text=component(`readonly uri=${JSON.stringify(literal)}; update(){this[screen][grid].ServerpageNumber=1;this[screen][grid]["selected"]=[];}`);assert.equal(fact(text)[0]!.details.url,literal);assert.equal(componentContract(text,'POST',endpoint).url_resolution?.field,'uri');
});
