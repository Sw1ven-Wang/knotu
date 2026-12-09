function agentCardAction(n){
  // Up to nine full-width characters, or a similarly short Latin phrase.
  const fits=text=>text.length>0&&text.length<=18&&text.replace(/[^\x00-\x7f]|[A-Zmw@%]/gu,'xx').length<=18;
  const duty=(n.prompt||'').trim().replace(/^(?:你的职责是|你的任务是|你负责|请你|请|负责)\s*/u,'');
  const sentence=duty.split(/[。！？；;!?\n]|\.(?=\s|$)/u,1)[0].trim().replace(/\s+/gu,' ');
  if(fits(sentence))return sentence;
  // Recast an instruction about incoming material as an action on its subject.
  const handoff=sentence.match(/^(?:通过|根据|基于|依据|接收|收到)([^，,]+?)[，,]?\s*对其(?:进行|开展|执行)([\p{Script=Han}]{2,6})$/u);
  if(handoff){
    const verb=handoff[2];
    const subject=handoff[1].replace(/^.*(?:传来|传入|传递|提供|收到|给出)的/u,'').trim();
    const action=subject.startsWith(verb)&&subject!==verb?'按'+subject.slice(verb.length)+verb:verb+subject;
    if(subject&&fits(action))return action;
  }
  const [first,second]=sentence.split(/[，,]/u,2).map(part=>part.trim());
  const startsWithContext=/^(?:根据|基于|依据|通过|收到|接收|按|给定|作为|你是|given\b|using\b|based on\b|as a\b)/iu;
  const clause=second&&startsWithContext.test(first)?second:first;
  if(fits(clause))return clause;

  const fields=schema(n);
  if(fields.length===1){
    const note=(fields[0].note||'').trim().replace(/\s+/gu,' ').replace(/[。.!！]$/u,'');
    const label='交付'+(/^[a-z\d]/iu.test(note)?' ':'')+note;
    if(note&&fits(label))return label;
    if(fits(note))return note;
  }
  return fields.length>1?'交付 '+fields.length+' 项结果':'按职责处理输入';
}
