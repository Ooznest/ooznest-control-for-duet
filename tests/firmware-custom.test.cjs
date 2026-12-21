const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const app = fs.readFileSync('firmware/ooznest-workbee-z2plus.bin');
const frontend = fs.readFileSync('js/features/firmware-flasher.js','utf8').replace(/^import .*\r?\n/gm,'').replace('export class','class');
const requests = [];
const Class = vm.runInNewContext(frontend + '\nFirmwareFlasher', {Uint8Array, DataView, fetch: async url => {requests.push(url);return {ok:true,arrayBuffer: async()=>Uint8Array.of(1,2,3).buffer};}});
const file = (data, name='test.bin') => ({name,size:data.length,arrayBuffer:async()=>Uint8Array.from(data).buffer});
test('Custom application uses the supplied bytes with bundled bootloader and partitions',async()=>{
    const f = Object.create(Class.prototype);
    await f._selectCustomFirmware(file(app));
    const images = await f._loadFirmwareImages('custom');
    assert.deepEqual(Buffer.from(images.firmware),app);
    assert.deepEqual(requests,['./firmware/bootloader.bin','./firmware/partitions.bin']);
    assert.equal(f.customFirmwareName,'test.bin');
});
test('Custom selection rejects bootloader, merged, wrong-chip and oversized files',async()=>{
    const f = Object.create(Class.prototype);
    for(const data of [fs.readFileSync('firmware/bootloader.bin'),Buffer.alloc(256),Buffer.alloc(2097153)]) await assert.rejects(f._selectCustomFirmware(file(data)));
    const other = Buffer.from(app);other[12]=0;await assert.rejects(f._selectCustomFirmware(file(other)));
    await assert.rejects(f._selectCustomFirmware(file(app,'test.txt')));
    await assert.rejects(f._loadFirmwareImages('custom'));
});
const backend=vm.runInNewContext(fs.readFileSync('firmware-flash-backend.js','utf8')+'\nloadFirmwareImages',{require,module:{exports:{}},Buffer,Uint8Array,console,setTimeout,clearTimeout});
test('Desktop custom loader validates payload and keeps shared images',async()=>{
    const images = await backend(process.cwd(),'custom',app.toString('base64'));
    assert.deepEqual(Buffer.from(images.firmware),app);
    assert.deepEqual(Buffer.from(images.partitions),fs.readFileSync('firmware/partitions.bin'));
    await assert.rejects(backend(process.cwd(),'custom',Buffer.alloc(256).toString('base64')));
    await assert.rejects(backend(process.cwd(),'../other'));
});
