import {test} from 'node:test';import assert from 'node:assert/strict';import {isEmptyCollectionCreation} from './empty-collection.js';
const empty={workspace:'workspace',collection:{info:{name:'test',schema:'https://schema.postman.com/json/collection/v2.1.0/collection.json'},item:[],variable:[{key:'middlewareBaseUrl',value:'http://localhost:8091/BFF/bancs2'}]}};
test('only an empty metadata-only Collection is allowed through raw GBP container creation',()=>{
 assert.equal(isEmptyCollectionCreation('createCollection',empty),true);
 for(const key of ['auth','event','items','request'])assert.equal(isEmptyCollectionCreation('createCollection',{...empty,collection:{...empty.collection,[key]:{}}}),false);
 assert.equal(isEmptyCollectionCreation('createCollection',{...empty,collection:{...empty.collection,item:[{name:'smuggled',request:{method:'POST'}}]}}),false);
 assert.equal(isEmptyCollectionCreation('updateCollection',empty),false);
 assert.equal(isEmptyCollectionCreation('createCollection',{...empty,collection:{...empty.collection,variable:[{key:'password',value:'secret'}]}}),false);
 assert.equal(isEmptyCollectionCreation('createCollection',{...empty,collection:{...empty.collection,variable:[{key:'middlewareBaseUrl',value:'https://username:password@example.test'}]}}),false);
});
