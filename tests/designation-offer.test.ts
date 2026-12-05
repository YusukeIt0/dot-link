import assert from 'node:assert/strict';
import test from 'node:test';
import {hasDesignationRedirectEvidence,designationChoiceQuestion,matchesDesignationChoice} from '../server/relationships/designation-offer.ts';

test('a target and a time-limited excerpt cannot serve as an ongoing instruction',()=>{
  for(const qualifier of ['今日は','今回だけ','今日だけは','今日のところは','今夜だけ','just today','for this evening only',
    'solo hoy','uniquement aujourd’hui','nur heute','오늘만','僅限今天','仅限今天','solo oggi'])
    assert.equal(hasDesignationRedirectEvidence(qualifier+' North','North',qualifier),false,qualifier);
  for(const qualifier of ['今日から','from today on','à partir d’aujourd’hui','ab heute','从今天起'])
    assert.equal(hasDesignationRedirectEvidence(qualifier+' North','North',qualifier),true,qualifier);
});

test('an unresolved choice names its purpose and alternatives in the final question and accepts one named option',()=>{
  const choices=['赤','白'];
  const prompt='寝室は赤と白、どっちにする？';
  assert.equal(designationChoiceQuestion(prompt,'寝室',choices,'書斎は青で覚えたよ。'),'書斎は青で覚えたよ。\n'+prompt);
  assert.equal(designationChoiceQuestion('書斎は青で覚えたよ。'+prompt,'寝室',choices),'書斎は青で覚えたよ。'+prompt);
  assert.equal(designationChoiceQuestion('寝室は赤と白。書斎はどちら？','寝室',choices),undefined);
  assert.equal(designationChoiceQuestion('寝室は赤色でいい？','寝室',['赤','赤色']),undefined);
  assert.equal(matchesDesignationChoice('赤で','赤',choices),true);
  for(const reply of ['うん','赤か白','赤？']) assert.equal(matchesDesignationChoice(reply,'赤',choices),false);
  assert.equal(matchesDesignationChoice('Infrared','red',['red','white']),false);
  assert.equal(matchesDesignationChoice('Red, please','red',['red','white']),true);
});
