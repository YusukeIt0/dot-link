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

/** Dot interprets the requested change. Require separate verbatim grounds for
 * the new target and the instruction, so an assent cannot stand in for both. */
export function hasDesignationRedirectEvidence(answer:string,targetWords:string,instructionWords:string) {
  if(!targetWords.trim() || !instructionWords.trim() ||
      targetWords.includes(instructionWords) || instructionWords.includes(targetWords)) return false;
  const targetAt=answer.indexOf(targetWords),instructionAt=answer.indexOf(instructionWords);
  if(targetAt<0 || instructionAt<0) return false;
  return answer.indexOf(targetWords,instructionAt+instructionWords.length)>=0 ||
    answer.indexOf(instructionWords,targetAt+targetWords.length)>=0;
}
