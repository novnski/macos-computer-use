function makeBrowserRegistry(call,helpers){
  const groups=new Map(),tabs=new Map();
  const groupFor=(id,provided)=>{
    let group=groups.get(id);if(group&&!group.closed)return group;
    const info=provided??call('browser.get',{id});group={info,pages:new Map(),closed:false};groups.set(id,group);
    const check=()=>{if(group.closed)throw new Error('browser_context_closed');helpers.request(info.handle,'list_tabs',{limit:1});};
    const close=async()=>{if(group.closed)return;group.closed=true;let failure;for(const entry of group.pages.values()){try{helpers.request(entry.info.handle,'release');}catch(error){failure??=error;}tabs.delete(entry.info.handle);}group.pages.clear();if(failure)throw failure;};
    const created=makeBrowserContext({freeze:helpers.freeze,guardCallback:helpers.guardCallback,options:helpers.options,check,
      pages:()=>[...group.pages.values()].map(entry=>entry.tab.playwright),
      newPage:async()=>{const browser=await helpers.getBrowser(id);return (await browser.tabs.new()).playwright;},
      browser:()=>group.browser,close,
    });group.context=created.context;group.created=created.created;
    group.browser=helpers.api({contexts:()=>group.closed?[]:[group.context],isConnected:()=>{try{check();return true;}catch{return false;}},version:async()=>helpers.request(info.handle,'browser_surface',{kind:'version'}).version,close:()=>group.context.close(),newPage:input=>{helpers.options(input,[]);return group.context.newPage();}});
    return group;
  };
  return {group:groupFor,existing:handle=>tabs.get(handle),
    add:async(info,tab,group)=>{tabs.set(info.handle,tab);group.pages.set(info.providerTabId,{info,tab});await group.created(tab.playwright);},
    remove:info=>{tabs.delete(info.handle);groups.get(info.browserId)?.pages.delete(info.providerTabId);},
  };
}
function makeBrowserInventory(call,request){
  const profiles=()=>call('browser.list',{});
  const tabs=(info,input={})=>{
    const result=[],explicit=input.limit!==undefined||input.offset!==undefined;let offset=input.offset??0,total=0,truncated=false;
    for(let page=0;page<20;page++){
      const data=request(info.handle,'list_tabs',{limit:input.limit??500,offset});total=data.total;truncated=data.truncated;
      result.push(...data.tabs.map(tab=>({...tab,id:`${info.id}:${tab.id}`,providerTabId:String(tab.id),browserId:info.id})));
      if(explicit||!data.truncated)return {tabs:result,total,truncated};offset+=data.tabs.length;if(!data.tabs.length)throw new Error('browser_inventory_incomplete');
    }
    throw new Error('browser_inventory_limit: use explicit pagination');
  };
  const select=options=>{
    if(options.url===undefined)return options;
    if(typeof options.url!=='string')throw new TypeError('browser URL must be exact text');
    const choices=profiles().filter(profile=>options.id===undefined||profile.id===options.id||profile.name.toLowerCase()===String(options.id).toLowerCase()),matches=[];
    for(const profile of choices){const info=call('browser.get',{id:profile.id});if(tabs(info).tabs.some(tab=>tab.url===options.url))matches.push(info.id);}
    if(matches.length!==1)throw new Error(matches.length?'ambiguous_browser_url':'browser_url_not_found');
    const result={...options,id:matches[0]};delete result.url;return result;
  };
  return {profiles,tabs,select,allTabs:()=>profiles().flatMap(profile=>tabs(call('browser.get',{id:profile.id})).tabs)};
}
