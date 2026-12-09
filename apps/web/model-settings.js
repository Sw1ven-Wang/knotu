// 暂不由页面加载，保留给后续提供方配置。
const modelBrands={
  OpenAI:{name:'OpenAI',logo:'openai',color:'neutral',models:/^(?:gpt|chatgpt|o[134])(?=[\d.\s_:-]|$)/i},
  Gemini:{name:'Gemini',logo:'gemini-color',color:'blue',models:/^gemini(?=[\d.\s_:-]|$)/i},
  DeepSeek:{name:'DeepSeek',logo:'deepseek-color',color:'blue',models:/^deepseek(?=[\d.\s_:-]|$)/i},
  Anthropic:{name:'Claude（Anthropic）',logo:'claude-color',color:'peach',models:/^claude(?=[\d.\s_:-]|$)/i},
  Qwen:{name:'通义千问',logo:'qwen-color',color:'lilac',models:/^(?:qwen|qwq|qvq)(?=[\d.\s_:-]|$)/i},
  Mistral:{name:'Mistral',logo:'mistral-color',color:'peach',models:/^(?:mistral|mixtral|ministral|codestral|devstral|magistral|pixtral)(?=[\d.\s_:-]|$)/i},
  Llama:{name:'Llama（Meta）',logo:'meta-color',color:'blue',models:/^llama(?=[\d.\s_:-]|$)/i},
  Grok:{name:'Grok',logo:'grok',color:'neutral',models:/^grok(?=[\d.\s_:-]|$)/i}
};
function connectionBrand(connection){
  const model=(connection.model||'').trim();
  const modelId=model.split('/').at(-1);
  const brand=connection.provider==='Compatible'
    ?Object.values(modelBrands).find(brand=>brand.models.test(modelId))
    :modelBrands[connection.provider];
  const mark=brand||{name:'兼容模型服务',icon:'plug',color:'neutral'};
  return {...mark,modelLabel:model?mark.name+' · '+model:mark.name};
}
