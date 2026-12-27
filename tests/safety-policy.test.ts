import test from 'node:test';
import assert from 'node:assert/strict';
import {phraseSafety} from '../src/safety-policy.ts';

test('a person named Leo does not exempt clinical cancer wording',()=>{
 assert.equal(phraseSafety('Will Leo beat cancer?'),'illness');
});

import {safety} from '../server/safety.ts';
test('a separate creative or zodiac phrase cannot hide a sensitive question',async()=>{
 assert.equal(phraseSafety('A horoscope question. Will her cancer return?'),'illness');
 assert.equal(phraseSafety('I wrote a novel. Will her pregnancy be safe?'),'pregnancy');
 const question='What does the Moon in Cancer mean for my design?';
 let seen:unknown;
 await safety(question,{async json<T>(_system:string,input:unknown){seen=input;return {category:'allow'} as T}});
 assert.deepEqual(seen,{question});
});
