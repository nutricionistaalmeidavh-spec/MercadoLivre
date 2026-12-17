import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const source=fs.readFileSync(new URL('../license-center.js',import.meta.url),'utf8');
test('central só oferece edição Web quando autoridade anuncia suporte',()=>{
  assert.match(source,/r\.license\?\.webAccess&&!r\.reserved/);
  assert.match(source,/obra-web-access/);
  assert.match(source,/\{webAccess\},'Autorização Web/);
  assert.match(source,/PERMANENTE/);
});
