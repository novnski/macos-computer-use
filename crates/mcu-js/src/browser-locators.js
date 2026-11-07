// Locator plans contain data only; every read/action resolves again in the selected frame.
function makeBrowserLocator(request,frame,helpers){
  const {options,freeze,plans,evaluate,pump,downloadMedia,screenshot,createFrame,files}=helpers;
  const text=value=>{
    if(typeof value==='string'){if(value.length>2000)throw new TypeError('selector is too long');return value;}
    if(value instanceof RegExp)return {source:value.source,flags:value.flags.replace(/[gy]/g,'')};
    throw new TypeError('selector expects text or RegExp');
  };
  const config=input=>options(input,['timeout','timeoutMs','force','trial','position','button','clickCount','delay','noWaitAfter','modifiers']);
  const metadata=value=>{const found=plans.get(value);if(!found||JSON.stringify(found.frame)!==JSON.stringify(frame))throw new TypeError('expected a locator in the same frame');return found.plan;};
  const build=plan=>{
    const read=(method,args=[])=>request('locator',{plan,frame,method,args}).value;
    const act=async(method,args=[],input)=>{
      const setting=config(input),timeout=setting.timeoutMs??setting.timeout??helpers.timeout?.()??10000;
      if(!Number.isInteger(timeout)||timeout<0||timeout>30000)throw new TypeError('invalid locator timeout');
      if(!['scroll','scrollBy'].includes(method)){const site=request('sensitive_site');if(site.sensitive)throw new Error('site_blocked_by_user: input is refused by the legacy sensitive-site file');}
      const deadline=timeout===0?Infinity:Date.now()+timeout;let reason='locator_not_found';
      for(;;){await pump();const data=request('query',{plan,frame,limit:2,actionability:true}),rows=data.elements;if(rows.length>1)throw new Error('strict_mode_violation: locator matches multiple elements');const row=rows[0];
        if(data.intervention?.requiresObservation)throw new Error('user_intervention_requires_observation');
        if(row?.secure)throw new Error('secure_field');
        reason=!row?'locator_not_found':row.disabled?'element_not_actionable':!row.visible?'element_not_actionable':row.inViewport&&!row.hitTarget?'element_occluded':['fill','type','pasteHTML'].includes(method)&&!row.editable?'element_not_editable':'';
        if(!reason)break;if(Date.now()>=deadline)throw new Error(`${reason}: wait_timeout before dispatch`);await new Promise(resolve=>setTimeout(resolve,50));
      }
      const result=await finishBrowserAction(request,request('locator',{plan,frame,method,args,options:setting,defer:true}),{pump,invalidate:helpers.invalidate,dialog:!['scroll','scrollBy'].includes(method)});await pump();return result.value;
    };
    const chain=(kind,value,input)=>{const raw={...input};if(raw.name!==undefined)raw.name=text(raw.name);const setting=options(input===undefined?undefined:raw,kind==='role'?['name','exact','checked','disabled','expanded','selected','pressed','level','includeHidden']:['exact']);return build({kind:'chain',base:plan,selector:{kind,value:text(value),...setting}});};
    const object={
      count:async()=>read('count'),allTextContents:async()=>read('allTextContents'),allInnerTexts:async()=>read('allInnerTexts'),
      textContent:async()=>read('textContent'),innerText:async()=>read('innerText'),innerHTML:async()=>read('innerHTML'),inputValue:async()=>read('inputValue'),
      getAttribute:async(name)=>read('getAttribute',[name]),boundingBox:async()=>read('boundingBox'),
      isVisible:async()=>read('isVisible'),isHidden:async()=>read('isHidden'),isEnabled:async()=>read('isEnabled'),isDisabled:async()=>read('isDisabled'),isEditable:async()=>read('isEditable'),isChecked:async()=>read('isChecked'),
      click:input=>act('click',[],input),dblclick:input=>act('dblclick',[],input),tap:input=>act('click',[],input),hover:input=>act('hover',[],input),focus:input=>act('focus',[],input),blur:input=>act('blur',[],input),
      fill:(value,input)=>{if(typeof value!=='string')throw new TypeError('fill expects text');return act('fill',[value],input);},
      clear:input=>act('fill',[''],input),type:(value,input)=>act('type',[value],input),pressSequentially:(value,input)=>act('type',[value],input),press:(key,input)=>act('press',[key],input),
      check:input=>act('check',[],input),uncheck:input=>act('uncheck',[],input),setChecked:(value,input)=>{if(typeof value!=='boolean')throw new TypeError('setChecked expects boolean');return act(value?'check':'uncheck',[],input);},
      setInputFiles:(value,input)=>files.set({plan,frame},value,input),
      selectOption:(value,input)=>act('selectOption',[value],input),scrollIntoViewIfNeeded:input=>act('scroll',[],input),
      dispatchEvent:(type,event,input)=>act('dispatchEvent',[type,event],input),selectText:input=>act('selectText',[],input),
      evaluate:(source,arg,input)=>{options(input,['timeout']);return evaluate(source,arg,{plan,frame});},evaluateAll:(source,arg)=>evaluate(source,arg,{plan,frame,all:true}),evaluateHandle:(source,arg)=>evaluate(source,arg,{plan,frame,asHandle:true}),
      screenshot:input=>screenshot({...options(input,['emit','timeout','animations','caret','scale']),locator:plan,frame}),
      download:async input=>{const row=request('locator',{plan,frame,method:'resolve'});return request('download',{ref:row.ref,...options(input,['timeoutMs'])});},
      downloadMedia:async input=>{const row=request('locator',{plan,frame,method:'resolve'});return downloadMedia({ref:row.ref,frame,...options(input,['timeoutMs'])});},
      dragTo:async(target,input)=>{const other=metadata(target);const start=read('boundingBox'),end=request('locator',{plan:other,frame,method:'boundingBox'}).value;if(!start||!end)throw new Error('element_not_visible');return request('input',{kind:'drag',path:[{x:start.x+start.width/2,y:start.y+start.height/2},{x:end.x+end.width/2,y:end.y+end.height/2}],frame,...options(input,['force','timeout','timeoutMs'])});},
      contentFrame:()=>createFrame([...frame,{owner:plan}]),
      frameLocator:selector=>chain('css',selector).contentFrame(),
      page:()=>helpers.page(),describe:()=>object,
      elementHandle:async input=>{const setting=options(input,['timeout','timeoutMs']);await object.waitFor({state:'attached',...setting});const found=await evaluate(element=>element,undefined,{plan,frame,asHandle:true});return found.asElement();},
      elementHandles:async()=>{const length=read('count'),found=[];for(let index=0;index<length;index++)found.push(await build({kind:'nth',base:plan,index}).elementHandle());return found;},
      ariaSnapshot:async input=>{options(input,['timeout','timeoutMs']);return read('ariaSnapshot');},
      first:()=>build({kind:'nth',base:plan,index:0}),last:()=>build({kind:'nth',base:plan,index:-1}),nth:index=>{if(!Number.isInteger(index)||index<0)throw new TypeError('nth expects a nonnegative integer');return build({kind:'nth',base:plan,index});},
      all:async()=>{const length=read('count');return Array.from({length},(_,index)=>build({kind:'nth',base:plan,index}));},
      filter:input=>{const value=optionsWithLocators(input);return build({kind:'filter',base:plan,...value});},
      and:other=>build({kind:'and',base:plan,other:metadata(other)}),or:other=>build({kind:'or',base:plan,other:metadata(other)}),
      locator:(selector,input)=>{const result=chain('css',selector);return input===undefined?result:result.filter(input);},
      getByRole:(value,input)=>chain('role',value,input),getByText:(value,input)=>chain('text',value,input),getByLabel:(value,input)=>chain('label',value,input),getByPlaceholder:(value,input)=>chain('placeholder',value,input),getByAltText:(value,input)=>chain('alt',value,input),getByTitle:(value,input)=>chain('title',value,input),getByTestId:value=>chain('testId',value),
      waitFor:async input=>{
        const config=options(input,['state','timeout','timeoutMs']),state=config.state??'visible',timeout=config.timeoutMs??config.timeout??10000;
        if(!['visible','hidden','attached','detached'].includes(state)||!Number.isInteger(timeout)||timeout<0||timeout>30000)throw new TypeError('invalid wait state/timeout');
        const deadline=timeout===0?Infinity:Date.now()+timeout;
        do{await pump();const count=read('count');if(count>1)throw new Error('strict_mode_violation');const visible=count===1&&read('isVisible');if(state==='attached'?count===1:state==='detached'?count===0:state==='visible'?visible:!visible)return;await new Promise(resolve=>setTimeout(resolve,50));}while(Date.now()<deadline);
        throw new Error('wait_timeout');
      },
    };
    plans.set(object,{plan,frame});return freeze(Object.setPrototypeOf(object,null));
  };
  const optionsWithLocators=input=>{
    if(!input||typeof input!=='object'||Array.isArray(input))throw new TypeError('filter expects options');
    const result={};for(const key of Object.keys(input)){
      if(['has','hasNot'].includes(key))result[key]=metadata(input[key]);
      else if(['hasText','hasNotText'].includes(key))result[key]=text(input[key]);
      else if(key==='visible'&&typeof input[key]==='boolean')result[key]=input[key];
      else throw new TypeError(`unsupported filter option: ${key}`);
    }return result;
  };
  const query=(kind,value,input)=>{
    // Preserve RegExp values until after they have been converted to data.
    const setting={};if(input!==undefined){if(!input||typeof input!=='object'||Array.isArray(input))throw new TypeError('invalid selector options');for(const key of Object.keys(input)){if(key==='name'&&kind==='role')setting.name=text(input.name);else setting[key]=input[key];}}
    const checked=options(setting,kind==='role'?['name','exact','checked','disabled','expanded','selected','pressed','level','includeHidden']:['exact']);
    let selectorKind=kind,selectorValue=value;
    if(kind==='css'&&typeof value==='string'){
      if(value.startsWith('xpath=')){selectorKind='xpath';selectorValue=value.slice(6);}else if(value.startsWith('//'))selectorKind='xpath';
      else if(value.startsWith('text=')){selectorKind='text';selectorValue=value.slice(5);}else if(value.startsWith('css='))selectorValue=value.slice(4);
    }
    return build({kind:'selector',selector:{kind:selectorKind,value:text(selectorValue),...checked}});
  };
  return {query,build,metadata};
}
