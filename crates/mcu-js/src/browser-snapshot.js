function makeBrowserSnapshot(request,info,helpers){
  const {options,emit,write}=helpers,rank=makeBrowserRanking();
  const aliases=new Map(),byNative=new Map();let next=1,previous,observed=true;
  const aliasFor=(row,frame,documentId)=>{
    let alias=byNative.get(row.ref);if(!alias){alias=`e${next++}`;byNative.set(row.ref,alias);}
    aliases.set(alias,{ref:row.ref,frame,documentId,role:row.role,name:row.name});
    while(aliases.size>20000){const oldest=aliases.keys().next().value;byNative.delete(aliases.get(oldest).ref);aliases.delete(oldest);}
    return alias;
  };
  const resolve=value=>{
    const alias=typeof value==='string'?/^@?(e[1-9]\d{0,8})$/.exec(value.trim())?.[1]:undefined;
    if(!alias)return undefined;const entry=aliases.get(alias);if(!entry)throw new Error(`unknown_ref: ${alias} was not issued for this tab`);
    if(!observed)throw new Error('stale_ref: observe after the uncertain action before acting');
    return {ref:entry.ref,frame:entry.frame,expected:{role:entry.role,name:entry.name}};
  };
  const read=config=>{
    const tree=request('frame_tree').tree,frames=[],elements=[];let truncated=false,remaining=config.limit??1000;
    const visit=(node,frame)=>{
      if(frames.length>=20||remaining<1){truncated=true;return;}
      const data=request('snapshot',{frame,limit:remaining,headings:config.headings!==false});
      const rows=data.elements.map(row=>({...row,alias:row.actionable===false?undefined:aliasFor(row,frame,data.documentId),frame}));
      frames.push({...data,elements:rows,frame});truncated||=data.truncated;
      for(const row of rows)if(row.actionable!==false){elements.push(row);remaining--;}
      for(const child of node.childFrames??[])visit(child,[{id:child.frame.id,deep:true}]);
    };
    visit(tree,[]);observed=true;
    const first=frames[0]??{},data={...first,elements,truncated,frames,frameScope:'all-reachable-frames-and-open-shadow'};helpers.observed(data);return data;
  };
  const line=row=>{
    let text=`@${row.alias} ${row.role}`;if(row.name)text+=` ${JSON.stringify(row.name)}`;
    if(row.value!==undefined)text+=` value=${JSON.stringify(row.secure?'[REDACTED]':row.value)}`;
    if(row.placeholder)text+=` placeholder=${JSON.stringify(row.placeholder)}`;
    if(row.states?.length)text+=` [${row.states.join(', ')}]`;return text;
  };
  const render=async(config,data)=>{
    const maxBytes=config.maxBytes??6000;if(!Number.isInteger(maxBytes)||maxBytes<500||maxBytes>100000)throw new TypeError('maxBytes must be an integer from500 to100000');
    const current=new Map(),all=[];
    for(const frame of data.frames){if(frame.frame.length)all.push(`frame ${JSON.stringify(frame.url)}`);for(const row of frame.elements){if(row.actionable===false&&row.role==='heading'){if(config.headings!==false)all.push(`${'#'.repeat(Math.min(6,Math.max(1,row.level??2)))} ${row.name}`);continue;}const text=line(row);current.set(row.alias,text);all.push(text);}}
    const document=data.frames.map(frame=>frame.documentId).join('|'),isDiff=config.diff!==false&&previous?.document===document;let header=`Tab ${info.providerTabId}: ${(data.title??'').slice(0,80)} — ${(data.url??'').slice(0,160)} (${data.elements.length} interactive${data.truncated?', truncated':''})`,body=all;
    if(config.diff!==false&&previous){if(document!==previous.document)header+='\nNew document: refs from the previous page are invalid.';else{const added=[],changed=[],removed=[];for(const [ref,text] of current){const before=previous.lines.get(ref);if(before===undefined)added.push(`+ ${text}`);else if(before!==text)changed.push(`~ ${text}`);}for(const [ref,text] of previous.lines)if(!current.has(ref))removed.push(`- ${text}`);header+=`\nDiff against the previous snapshot: ${added.length} added, ${removed.length} removed, ${changed.length} changed.`;body=[...added,...removed,...changed];if(!body.length)body=['No interactive changes.'];}}
    previous={document,lines:current};const full=[header,...body].join('\n'),size=value=>new TextEncoder().encode(value).length;
    if(size(full)<=maxBytes)return full;
    if(size(full)>960000)throw new Error('snapshot_output_limit: narrow the page');
    const artifact=request('snapshot_export',{text:full}),footer=count=>`… ${body.length-count} more lines not shown (${size(full)} bytes in all). Full ${isDiff?'diff':'snapshot'}: ${artifact.path}`;
    while(size(header)+size(footer(0))+2>maxBytes&&header.length)header=header.slice(0,-1);
    if(size(footer(0))+1>maxBytes)throw new Error('snapshot_path_exceeds_inline_budget');
    const kept=[header];let used=size(header)+size(footer(0))+2,count=0;for(const text of body){if(used+size(text)+1>maxBytes)break;kept.push(text);used+=size(text)+1;count++;}kept.push(footer(count));return kept.join('\n');
  };
  let axPrevious;
  const ax=config=>{
    const data=request('snapshot',{limit:config.limit??1000});helpers.observed(data);
    const header=`${data.title} · ${data.url}`,lines=data.elements.map((row,index)=>`[${index}] ${row.role} ${JSON.stringify(row.name)}${row.secure?' value="[REDACTED]"':row.value!==undefined?` value=${JSON.stringify(row.value)}`:''}${row.disabled?' disabled':''}${row.focused?' focused':''}`);
    let text=[header,...lines].join('\n');
    if(axPrevious&&!config.disableDiffing){const before=new Set(axPrevious),after=new Set(lines),changes=[...[...before].filter(line=>!after.has(line)).map(line=>`- ${line}`),...[...after].filter(line=>!before.has(line)).map(line=>`+ ${line}`)];text=changes.length?changes.join('\n'):'No accessibility changes.';}
    axPrevious=lines;if(data.truncated)text+='\n[Partial snapshot: narrow the page or inspect another region.]';if(data.intervention?.requiresObservation)text+='\n[User input: wait for quiet and snapshot again before acting.]';return {...data,text};
  };
  return {resolve,ax,invalidate:()=>{observed=false;},read,
    snapshotData:async input=>{const config=options(input,['emit','limit','diff','maxBytes','headings']),data=read(config);data.text=await render({...config,diff:false,maxBytes:config.maxBytes??100000},data);if(emit(config))write(data.text);return data;},
    snapshot:async input=>{const config=options(input,['emit','limit','diff','maxBytes','headings']),data=read(config),text=await render(config,data);if(emit(config))write(text);return text;},
    find:async(query,input)=>{const config=options(input,['emit','limit']),data=read({limit:1000}),elements=data.elements.map(row=>({...row,ref:row.alias,url:row.href,states:row.states??[],nearby:row.nearby??'',heading:row.heading??''}));const result=rank(elements,query,config.limit??20);if(emit(config))write(result.matches.length?result.matches.map(row=>`@${row.ref} ${row.role} ${JSON.stringify(row.name)} (${row.score}: ${row.reasons.join('; ')})`).join('\n'):result.hint??'No match.');return result;},
  };
}
