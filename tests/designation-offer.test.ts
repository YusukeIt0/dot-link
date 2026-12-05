import assert from 'node:assert/strict';
import test from 'node:test';
import {hasDesignationRedirectEvidence} from '../server/relationships/designation-offer.ts';

test('a target and a time-limited excerpt cannot serve as an ongoing instruction',()=>{
  for(const qualifier of ['今日は','今回だけ','今日だけは','今日のところは','今夜だけ','just today','for this evening only',
    'solo hoy','uniquement aujourd’hui','nur heute','오늘만','僅限今天','仅限今天','solo oggi'])
    assert.equal(hasDesignationRedirectEvidence(qualifier+' North','North',qualifier),false,qualifier);
  for(const qualifier of ['今日から','from today on','à partir d’aujourd’hui','ab heute','从今天起'])
    assert.equal(hasDesignationRedirectEvidence(qualifier+' North','North',qualifier),true,qualifier);
});
