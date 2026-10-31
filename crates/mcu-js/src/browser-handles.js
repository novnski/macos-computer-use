// Opaque remote values are scoped by Rust/Chrome to client, task, tab, frame and loader.
const browserHandleMetadata = new WeakMap();
const browserHandleGet = Function.prototype.call.bind(WeakMap.prototype.get);
const browserHandleSet = Function.prototype.call.bind(WeakMap.prototype.set);
const browserHandleOwnKeys=Reflect.ownKeys,browserHandleDescriptor=Object.getOwnPropertyDescriptor,browserHandleHasOwn=Object.hasOwn,browserHandlePrototype=Object.getPrototypeOf,browserHandleArray=Array.isArray;
function encodeBrowserHandleArgument(value) {
  const handles=[],indices=new Map(),seen=new Set();
  const visit=(value,depth=0)=>{
    if(depth>64)throw new TypeError('browser argument nesting limit');
    if(value&&typeof value==='object') {
      const handle=browserHandleGet(browserHandleMetadata,value);
      if(handle) {
        if(handle.disposed)throw new Error('disposed_handle');
        if(!handle.info.id)return handle.info.unserializableValue?{$mcuValue:handle.info.unserializableValue}:visit(handle.info.value,depth+1);
        let index=indices.get(handle.info.id);
        if(index===undefined){index=handles.length;indices.set(handle.info.id,index);handles.push(handle.info.id);}
        return {$mcuHandle:index};
      }
      if(seen.has(value))throw new TypeError('cyclic browser argument');
      if(!browserHandleArray(value)&&browserHandlePrototype(value)!==Object.prototype&&browserHandlePrototype(value)!==null)throw new TypeError('browser argument must be data or an owned handle');
      seen.add(value);const result=browserHandleArray(value)?[]:{};
      for(const key of browserHandleOwnKeys(value)) {
        const property=browserHandleDescriptor(value,key);if(!property.enumerable)continue;
        if(typeof key!=='string'||!browserHandleHasOwn(property,'value')||key==='$mcuHandle'||key==='$mcuValue')throw new TypeError('browser argument requires data descriptors');
        result[key]=visit(property.value,depth+1);
      }
      seen.delete(value);return result;
    }
    if(value===undefined)return {$mcuValue:'undefined'};
    if(typeof value==='number'&&(!Number.isFinite(value)||Object.is(value,-0)))return {$mcuValue:Object.is(value,-0)?'-0':String(value)};
    if(typeof value==='bigint')return {$mcuValue:`${value}n`};
    return value;
  };
  return {arg:visit(value),handles};
}
function makeBrowserHandle(request,info={},scope=[],helpers){
  scope=info.frame??scope;
  const {freeze,decode,complete,evaluate,options}=helpers;
  const state={info,disposed:false};
  const live=()=>{if(state.disposed)throw new Error('disposed_handle');};
  const call=(method,extra={})=>{live();return request('evaluate',{method,...(info.id?{handleId:info.id}:{}),frame:scope,...extra});};
  const wrap=other=>makeBrowserHandle(request,other,scope,helpers);
  const ref=()=>call('elementRef').ref;
  const act=async(method,args=[],input)=>{
    const config=options(input,['timeout','timeoutMs','force','trial','position','button','clickCount','delay','noWaitAfter','modifiers']);
    const result=await finishBrowserAction(request,request('locator',{ref:ref(),frame:scope,method,args,options:config,defer:true}),{pump:helpers.pump,invalidate:helpers.invalidate,dialog:!['scroll','scrollBy'].includes(method)});await helpers.pump();return result.value;
  };
  const evaluateHandle=(source,arg,asHandle=false)=>{
    live();return evaluate(source,arg,{method:info.id?'handleEvaluate':'valueEvaluate',...(info.id?{handleId:info.id}:{value:info}),frame:scope,asHandle});
  };
  const object={
    jsonValue:async()=>{live();return info.id?decode(await complete(call('jsonValue'),scope)):decode(info);},
    dispose:async()=>{if(state.disposed)return;state.disposed=true;if(info.id)await request('evaluate',{method:'dispose',handleId:info.id,frame:scope});},
    evaluate:(source,arg)=>evaluateHandle(source,arg),evaluateHandle:(source,arg)=>evaluateHandle(source,arg,true),
    getProperty:async name=>{
      if(typeof name!=='string')throw new TypeError('property name must be a string');
      if(!info.id)return evaluateHandle((value,key)=>value[key],name,true);
      return wrap((await complete(call('getProperty',{arg:name,asHandle:true}),scope)).handle);
    },
    getProperties:async()=>{
      live();if(!info.id)return new Map();
      return new Map(Object.entries(call('getProperties').properties).map(([name,value])=>[name,wrap(value)]));
    },
    asElement:()=>info.subtype==='node'?object:null,
    toString:()=>info.description??(info.id?'JSHandle':`JSHandle:${String(decode(info))}`),
  };
  if(info.subtype==='node') {
    const frame=kind=>{const result=call('handleFrame',{kind});return result.frameId?helpers.frame([{id:result.frameId,deep:true}]):null;};
    const query=async(selector,all=false)=>{
      if(typeof selector!=='string')throw new TypeError('selector must be a string');
      const result=await object.evaluateHandle((node,{selector,all})=>{
        if(selector.startsWith('xpath=')){const iterator=node.ownerDocument.evaluate(selector.slice(6),node,null,XPathResult.ORDERED_NODE_ITERATOR_TYPE),nodes=[];for(let next=iterator.iterateNext();next;next=iterator.iterateNext())nodes.push(next);return all?nodes:nodes[0]??null;}
        const value=selector.startsWith('css=')?selector.slice(4):selector;
        return all?Array.from(node.querySelectorAll(value)):node.querySelector(value);
      },{selector,all});
      if(!all)return result.asElement();
      try{return [...(await result.getProperties())].filter(([key])=>/^\d+$/.test(key)).map(([,value])=>value.asElement()).filter(Boolean);}
      finally{await result.dispose();}
    };
    Object.assign(object,{
      click:input=>act('click',[],input),dblclick:input=>act('dblclick',[],input),hover:input=>act('hover',[],input),focus:input=>act('focus',[],input),
      fill:(text,input)=>act('fill',[text],input),type:(text,input)=>act('type',[text],input),pressSequentially:(text,input)=>act('type',[text],input),press:(key,input)=>act('press',[key],input),
      check:input=>act('check',[],input),uncheck:input=>act('uncheck',[],input),setChecked:(value,input)=>{if(typeof value!=='boolean')throw new TypeError('setChecked expects boolean');return act(value?'check':'uncheck',[],input);},
      selectOption:(value,input)=>act('selectOption',[value],input),selectText:input=>act('selectText',[],input),scrollIntoViewIfNeeded:input=>act('scroll',[],input),dispatchEvent:(type,event,input)=>act('dispatchEvent',[type,event],input),
      textContent:()=>act('textContent'),innerText:()=>act('innerText'),innerHTML:()=>act('innerHTML'),inputValue:()=>act('inputValue'),getAttribute:name=>act('getAttribute',[name]),boundingBox:()=>act('boundingBox'),
      isVisible:()=>act('isVisible'),isHidden:async()=>!await act('isVisible'),isEnabled:()=>act('isEnabled'),isDisabled:()=>act('isDisabled'),isChecked:()=>act('isChecked'),isEditable:()=>act('isEditable'),
      setInputFiles:(value,input)=>helpers.files.set({ref:ref(),frame:scope},value,input),
      ownerFrame:async()=>frame('owner'),contentFrame:async()=>frame('content'),
      $:selector=>query(selector),$$:selector=>query(selector,true),
      $eval:async(selector,source,arg)=>{const found=await query(selector);if(!found)throw new Error('locator_not_found');try{return await found.evaluate(source,arg);}finally{await found.dispose();}},
      $$eval:async(selector,source,arg)=>{const values=await object.evaluateHandle((node,selector)=>Array.from(node.querySelectorAll(selector)),selector);try{return await values.evaluate(source,arg);}finally{await values.dispose();}},
      screenshot:async input=>{const {path,...config}=options(input,['path','emit','timeout','timeoutMs','animations','caret','scale']);const bytes=await helpers.screenshot({...config,ref:ref(),frame:scope});if(path!==undefined)require('fs').writeFileSync(path,bytes);return bytes;},
      downloadMedia:input=>helpers.downloadMedia({ref:ref(),frame:scope,...options(input,['timeoutMs'])}),
      waitForElementState:async(stateName,input)=>{
        if(!['visible','hidden','stable','enabled','disabled','editable'].includes(stateName))throw new TypeError('invalid element state');
        const config=options(input,['timeout','timeoutMs']),timeout=config.timeoutMs??config.timeout??10000;
        if(!Number.isInteger(timeout)||timeout<0||timeout>30000)throw new TypeError('invalid timeout');
        const deadline=Date.now()+timeout;let previous;
        do {
          try {
            const value=stateName==='stable'?await act('boundingBox'):await act(({visible:'isVisible',hidden:'isVisible',enabled:'isEnabled',disabled:'isDisabled',editable:'isEditable'})[stateName]);
            if(stateName==='hidden'?!value:stateName==='stable'?value&&JSON.stringify(value)===previous:value)return;
            if(stateName==='stable')previous=JSON.stringify(value);
          }catch(error){if(stateName==='hidden'&&/stale_handle|stale_ref|frame_not_found/.test(String(error)))return;throw error;}
          await new Promise(resolve=>setTimeout(resolve,25));await helpers.pump();
        }while(Date.now()<deadline);throw new Error('wait_timeout');
      },
      waitForSelector:async(selector,input)=>{
        const config=options(input,['state','timeout','timeoutMs']),stateName=config.state??'visible',timeout=config.timeoutMs??config.timeout??10000;
        if(!['attached','detached','visible','hidden'].includes(stateName)||!Number.isInteger(timeout)||timeout<0||timeout>30000)throw new TypeError('invalid selector state/timeout');
        const deadline=Date.now()+timeout;
        do{const found=await query(selector);if(found){if(stateName==='attached'||stateName==='visible'&&await found.isVisible())return found;if(stateName==='hidden'&&!await found.isVisible()){await found.dispose();return null;}await found.dispose();}else if(stateName==='hidden'||stateName==='detached')return null;await new Promise(resolve=>setTimeout(resolve,25));await helpers.pump();}while(Date.now()<deadline);throw new Error('wait_timeout');
      },
    });
  }
  browserHandleSet(browserHandleMetadata,object,state);
  return freeze(Object.setPrototypeOf(object,null));
}
