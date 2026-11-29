import test from 'node:test';import assert from 'node:assert/strict';import{spawnSync}from'node:child_process';import{fileURLToPath}from'node:url';
test('shipped self-contained worker stays byte-synchronized with the compatibility and bounded-retry sources',()=>{
 const result=spawnSync(process.execPath,[fileURLToPath(new URL('./generate-document-editor-worker.mjs',import.meta.url)),'--check'],{encoding:'utf8'});assert.equal(result.status,0,result.stderr);
});
