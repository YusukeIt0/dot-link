// Dot supplies a single confirmation question. Compose the text before
// delivery so a quoted passage or matching suffix of another reply cannot
// establish that the owner was answering this proposal.
const questionMarks=/[?？؟]/gu;
const quotedBlock=/^\s*(?:[>＞]|`{3}|~{3})/mu;
const pairedQuotes=[['「','」'],['『','』'],['«','»']];

function unfinishedQuotation(text:string) {
  const asciiDoubleQuotes=text.match(/"/gu)?.length ?? 0;
  const curvedDoubleQuotes=text.match(/[“”„‟]/gu)?.length ?? 0;
  const openSingleQuote=/(?:^|[\s:：,(])(?:'[^']*|‘[^’]*|‚[^‘’]*)$/u.test(text);
  return openSingleQuote || asciiDoubleQuotes%2!==0 || curvedDoubleQuotes%2!==0 ||
    pairedQuotes.some(([open,close])=>text.split(open).length!==text.split(close).length);
}

export function composeDesignationOffer(question:string,answerText?:string) {
  const marks=[...question.matchAll(questionMarks)];
  if(/[\r\n]/u.test(question) || quotedBlock.test(question) || marks.length>1 ||
      (marks.length===1 && !question.endsWith(marks[0][0])) || unfinishedQuotation(question) ||
      /^["“‘「『«].*["”’」』»]$/u.test(question)) return;
  if(answerText===undefined) return question;
  if(/[?？؟]/u.test(answerText) || quotedBlock.test(answerText) || /[:：]$/u.test(answerText) ||
      unfinishedQuotation(answerText)) return;
  const text=answerText+'\n'+question;
  if(text.length<=8000) return text;
}

// Common one-time excerpts that can be checked without interpreting a sentence.
const oneTimeExcerpts=new Set([
  "aujourd'hui","juste aujourd'hui","uniquement aujourd'hui","seulement aujourd'hui","cette fois seulement",
  'heute','nur heute','nur dieses mal','hoy','solo hoy','sólo hoy','solo esta vez',
  'oggi','solo oggi','solo questa volta','오늘','오늘은','오늘만','이번만','이번 한 번만',
  '今天','只在今天','仅限今天','僅限今天','只限今天','就这一次','就這一次','仅限这次','僅限這次',
]);

/** Dot interprets the requested change. Require separate verbatim grounds for
 * the new target and the instruction, so an assent cannot stand in for both. */
export function hasDesignationRedirectEvidence(answer:string,targetWords:string,instructionWords:string) {
  if(!targetWords.trim() || !instructionWords.trim() ||
      targetWords.includes(instructionWords) || instructionWords.includes(targetWords)) return false;
  // A quoted one-time qualifier alone cannot evidence an ongoing instruction.
  // Dot interprets the full utterance and can cite a separate explicit ongoing clause.
  const qualifier=instructionWords.normalize('NFKC').trim().replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu,'')
    .toLowerCase().replace(/’/gu,"'").replace(/\s+/gu,' ');
  const japanese=/^(?:今日|今回|本日|今夜|今晩|今朝|今|この一回)(?:だけ|のみ|限り|のところ)?は?$/u;
  const english=/^(?:(?:just|only) )?(?:for )?(?:today|tonight|this (?:time|once|morning|afternoon|evening)|once)(?: only)?$/u;
  if(japanese.test(qualifier) || english.test(qualifier) || oneTimeExcerpts.has(qualifier)) return false;
  const targetAt=answer.indexOf(targetWords),instructionAt=answer.indexOf(instructionWords);
  if(targetAt<0 || instructionAt<0) return false;
  return answer.indexOf(targetWords,instructionAt+instructionWords.length)>=0 ||
    answer.indexOf(instructionWords,targetAt+targetWords.length)>=0;
}

/** Require literal choice labels to be distinct visible words; for scripts
 * written without spaces, a label may naturally be followed by a particle. */
export function mentionsDesignationWords(text:string,label:string) {
  const literal=label.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const spaced=/[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}]/u;
  const before=spaced.test([...label][0])?'(?<!'+spaced.source+')':'';
  const after=spaced.test([...label].at(-1)!)?'(?!'+spaced.source+')':'';
  return new RegExp(before+literal+after,'iu').test(text);
}

export function designationChoiceQuestion(question:string,purposeWords:string,choices:readonly string[],answerText?:string) {
  const prompt=question.split(/[。.!！]/u).at(-1)?.trim();
  if(!prompt || !mentionsDesignationWords(prompt,purposeWords) || choices.length<2 || choices.length>4 || choices.some(label=>!label.trim())) return;
  const normalized=choices.map(label=>label.normalize('NFC').toLowerCase());
  if(normalized.some((word,i)=>normalized.some((other,j)=>i!==j && mentionsDesignationWords(other,word))) || !choices.every(label=>mentionsDesignationWords(prompt,label))) return;
  return composeDesignationOffer(question,answerText);
}

export function matchesDesignationChoice(reply:string,choiceWords:string,choices:readonly string[]) {
  if(/[?？؟]/u.test(reply) || !choices.includes(choiceWords)) return false;
  const matches=choices.filter(label=>mentionsDesignationWords(reply,label));
  return matches.length===1 && matches[0]===choiceWords;
}
