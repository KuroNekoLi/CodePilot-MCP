import {test} from 'node:test';import assert from 'node:assert/strict';import {extractHeaderBindings} from './header-inserters.js';
test('default Spring component names resolve exact class identities; comments and duplicate beans do not',()=>{
 const xml='<service id="s2" header-inserter="headerInserterCTBCExtnRqFrQuotation"/>';
 const source={path:'Header.java',text:'@Component public class HeaderInserterCTBCExtnRqFrQuotation { @Value("${ctbc.authorization.gbp-nvbk-ctbc-rqfrquotation}") private String authorization; void h(){headers.put("Authorization", authorization);} }'};
 const binding=extractHeaderBindings(xml,[source])[0]!;assert.equal(binding.status,'source_candidate');assert.deepEqual((binding as any).properties,['ctbc.authorization.gbp-nvbk-ctbc-rqfrquotation']);
 assert.equal(extractHeaderBindings(xml,[{...source,text:'/* '+source.text+' */'}])[0]!.status,'unresolved');
 assert.equal(extractHeaderBindings(xml,[source,{path:'Other.java',text:'@Component("headerInserterCTBCExtnRqFrQuotation") class Other {}'}])[0]!.status,'unresolved');
 assert.equal(extractHeaderBindings(xml,[{...source,text:source.text.replace('@Component','@Component("different")')}])[0]!.status,'unresolved');
});
