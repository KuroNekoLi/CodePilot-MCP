import {test} from 'node:test';import assert from 'node:assert/strict';import {scopedRunAllowed} from './run-permissions.js';
test('an exact run grant never authorizes other projects/configurations or wildcard patterns',()=>{
 const raw=JSON.stringify({p_gbp:['build:esbuild']});assert.equal(scopedRunAllowed('p_gbp','build:esbuild',raw),true);assert.equal(scopedRunAllowed('p_other','build:esbuild',raw),false);assert.equal(scopedRunAllowed('p_gbp','start',raw),false);assert.equal(scopedRunAllowed('p_gbp','build:esbuild extra',raw),false);assert.throws(()=>scopedRunAllowed('p_gbp','build','{"p_gbp":["*"]}'),/INVALID/);
});
