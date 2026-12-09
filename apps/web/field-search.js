function outputCatalog(node,type){
 return schema(node).filter(f=>!type||f.type===type)
}
function fieldMatches(field,text){
 return [field.name,field.note,field.type,types[field.type]].join(' ').toLowerCase().includes(text.trim().toLowerCase())
}
function installMappingSearch(from,to){
 const route=dlg.querySelector('#handoff .mapping')
 if(route){
  const search=document.createElement('input');search.type='search';search.placeholder='检索要传递的上游输出'
  route.before(search);search.oninput=()=>{for(const row of route.querySelectorAll('[data-source]')){
   const f=outputCatalog(from).find(f=>f.name===row.dataset.source);row.style.display=f&&fieldMatches(f,search.value)?'':'none'
  }}
 }
 for(const select of dlg.querySelectorAll('[data-input]')){
  const input=(to.inputs??[goalInput()]).find(f=>f.name===select.dataset.input)
  const available=outputCatalog(from,input.type);
  select.setAttribute('aria-label','为 '+input.name+' 选择上游输出');
  if(available.length<2)continue;
  const search=document.createElement('input')
  search.type='search';search.placeholder='按名称或用途筛选可选项';search.setAttribute('aria-label','为 '+input.name+' 检索上游输出')
  const wrap=document.createElement('div');wrap.className='mappingPicker'
  const filter=document.createElement('details'),summary=document.createElement('summary');
  summary.textContent='筛选可选输出';filter.className='choiceFilter';filter.append(summary,search);
  select.replaceWith(wrap);wrap.append(select,filter)
  const matches=document.createElement('div');matches.className='fieldResults';filter.append(matches)
  search.oninput=()=>{
   matches.replaceChildren()
   if(!search.value.trim())return
   const fields=available.filter(f=>fieldMatches(f,search.value))
   if(!fields.length){matches.textContent='没有匹配类型的上游输出';return}
   for(const f of fields){const button=document.createElement('button');button.type='button';button.textContent=f.name+' · '+types[f.type]
    button.onclick=()=>{select.value=f.name;search.value='';matches.replaceChildren();filter.open=false;select.focus()};matches.append(button)}
  }
 }
}
function installConditionSearch(panel,from,expr){
 const search=panel.querySelector('.exprSearch'),box=panel.querySelector('.tokens'),hint=panel.querySelector('.exprHint')
 const catalog=outputCatalog(from)
 function render(query){
  box.replaceChildren()
  for(const f of catalog.filter(f=>fieldMatches(f,query))){
   const button=document.createElement('button');button.type='button';button.textContent=f.name+' · '+types[f.type];button.title=f.note||f.name
   button.onclick=()=>{
    const start=expr.selectionStart,end=expr.selectionEnd
    const partial=start===end&&expr.value.slice(0,start).match(/\bout\.\p{ID_Continue}*$/u)
    const tail=partial?expr.value.slice(end).match(/^\p{ID_Continue}*/u)[0].length:0
    expr.setRangeText('out.'+f.name,partial?start-partial[0].length:start,end+tail,'end')
    search.value='';check();render('');expr.focus()
   };box.append(button)
  }
  if(!box.childElementCount)box.textContent='没有匹配的上游输出'
 }
 function check(){
  try{compileCondition(expr.value,catalog);hint.textContent='字段与表达式校验通过';hint.className='exprHint good'}
  catch(error){hint.textContent=error.message;hint.className='exprHint invalid'}
 }
 search.oninput=()=>render(search.value)
 expr.oninput=()=>{check();const part=expr.value.slice(0,expr.selectionStart).match(/\bout\.(\p{ID_Continue}*)$/u);render(part?part[1]:search.value)}
 render('');check()
}
