import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('address confirmation preserves typed text and warns about a different road or house number', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const script = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].at(-1)[1];
  const elements = {
    txtSource: { value: '士東路228號' },
    sourceAddressStatus: {},
    sourceResults: { classList: { add() {} } },
  };
  const context = vm.createContext({ document: { addEventListener() {}, getElementById: id => elements[id] } });
  vm.runInContext(script, context);
  assert.equal(vm.runInContext("addressMismatch('士東路228號', '111臺北市士林區三玉里士東路228號籃球場')", context), false);
  assert.equal(vm.runInContext("addressMismatch('台北市士林區士東路228號', '111臺北市士林區德行東路228號')", context), true);
  assert.equal(vm.runInContext("addressMismatch('士東路228號', '臺北市士林區士東路229號')", context), true);
  vm.runInContext("selectAddressCandidate('source', {place_id:'p', name:'籃球場', address:'臺北市士林區士東路228號籃球場', lat:25, lng:121})", context);
  assert.equal(elements.txtSource.value, '士東路228號');
  assert.match(elements.sourceAddressStatus.innerText, /已選擇：臺北市士林區士東路228號。/);
  assert.doesNotMatch(elements.sourceAddressStatus.innerText, /籃球場/);
  assert.equal(vm.runInContext("displayPlaceAddress({name:'店名', address:'臺北市信義區信義路五段7號'})", context), '臺北市信義區信義路五段7號');
  assert.equal(vm.runInContext('selectedPlaces.source.place_id', context), 'p');
});
