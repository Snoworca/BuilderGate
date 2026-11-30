// #300 review L-10: Kiwi's known start-up notice is not written to the server log on every worker start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { kiwiLogLine } from './kiwiLog.js';

test('#300 review L-10: the quantization notice of the cong model is dropped; any other Kiwi message is kept', () => {
  assert.equal(kiwiLogLine('Quantization is not supported for ArchType::none. Fall back to non-quantized model.'), null);
  assert.equal(kiwiLogLine('Aborted(missing nounchr.mdl)'), '[MemorySearch] Kiwi: Aborted(missing nounchr.mdl)');
  assert.equal(kiwiLogLine(''), null);
});
