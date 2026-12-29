// Hits the real provider endpoints with an invalid key to verify validation and
// error mapping. Costs nothing: both requests are rejected before inference.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const openai = require('../server/providers/openai.js');
const gemini = require('../server/providers/gemini.js');

for (const [name, provider] of [['openai', openai], ['gemini', gemini]]) {
  try {
    await provider.validateKey('invalid-key-000000000000000000000000');
    console.log(`${name}: UNEXPECTED success`);
  } catch (err) {
    console.log(`${name}: status=${err.status} msg=${String(err.message).slice(0, 110)}`);
  }
}
