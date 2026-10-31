function makeBrowserPlaywright(request,tab,helpers){
  const {options,freeze,guardCallback,plans,screenshot,downloadMedia}=helpers;
  const activeRequests=new Set();let lastNetworkChange=Date.now();
  const bindings=new Map(),listeners=new Map(),waiters=new Set(),routes=[],seenRoutes=new Set(),requests=new Map();
  let cursor,enabled=false,pumping=false,skippedEvents=false,page,defaultTimeout=10000,defaultNavigationTimeout=10000;
  const files=makeBrowserFiles(request,{options,freeze,stageUpload:helpers.stageUpload,invalidate:helpers.invalidate,page:()=>page,pump:()=>pump(),element:target=>handle(request('evaluate',{method:'backendHandle',...target}).handle,target.frame??[])});
  const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const pattern=value=>typeof value==='string'?{text:value}:value instanceof RegExp?{source:value.source,flags:value.flags.replace(/[gy]/g,'')}:undefined;
  const matches=(value,matcher)=>{
    if(typeof matcher==='function')return matcher(value);
    if(matcher instanceof RegExp)return matcher.test(value.url());
    if(typeof matcher==='string'){const expression=matcher.split('**').map(part=>part.split('*').map(token=>token.replace(/[.+?^${}()|[\]\\]/g,'\\$&')).join('[^/]*')).join('.*');return new RegExp('^'+expression+'$').test(value.url());}
    return true;
  };
  const ensure=(navigationRead=false)=>{if(request('sensitive_site').sensitive){if(navigationRead)return;throw new Error('site_blocked_by_user: event callbacks are unavailable on the legacy-sensitive page');}if(!enabled){const result=request('events',{enable:true});cursor=result.cursor;enabled=true;}};
  const origin=()=>{const value=request('info').tab.url;return new URL(value).origin;};
  const cdp=(method,params={})=>request('cdp',{method,params,origin:origin()});
  const bytes=browserUtf8Bytes,decode64=browserDecode64,encode64=browserEncode64;
  const requestObject=(id,data={})=>{
    let value=requests.get(id);if(value)return value;
    const headers=data.headers??{};
    value=freeze({url:()=>data.url??'',method:()=>data.method??'GET',headers:()=>({...headers}),allHeaders:async()=>({...headers}),postData:()=>data.postData??null,postDataJSON:()=>data.postData?JSON.parse(data.postData):null,resourceType:()=>String(data.resourceType??'other').toLowerCase(),isNavigationRequest:()=>data.resourceType==='Document',failure:()=>data.failure??null,frame:()=>frame([{id:data.frameId,deep:true}]),response:async()=>data.response??null,_data:data});
    if(requests.size>=500)requests.delete(requests.keys().next().value);requests.set(id,value);return value;
  };
  const responseObject=(id,data,req)=>{
    const body=async()=>{const result=cdp('Network.getResponseBody',{requestId:id});return result.base64Encoded?decode64(result.body):bytes(result.body);};
    return freeze({url:()=>data.url,status:()=>data.status,statusText:()=>data.statusText,ok:()=>data.status>=200&&data.status<300,headers:()=>({...data.headers}),allHeaders:async()=>({...data.headers}),request:()=>req,frame:()=>req.frame(),body,text:async()=>new TextDecoder().decode(await body()),json:async()=>JSON.parse(new TextDecoder().decode(await body())),finished:async()=>null,fromServiceWorker:()=>data.fromServiceWorker===true});
  };
  const emit=async(name,value)=>{
    for(const entry of [...(listeners.get(name)??[])]){if(entry.once)remove(name,entry.original);await entry.callback(value);}
    for(const waiter of [...waiters])if(waiter.name===name&&(!waiter.predicate||await waiter.predicate(value))){waiters.delete(waiter);waiter.resolve(value);}
  };
  const pump=async()=>{
    if(pumping)return;pumping=true;
    try {
      if((routes.length||enabled)&&request('sensitive_site').sensitive){skippedEvents=true;return;}if(skippedEvents&&enabled){cursor=request('events').cursor;skippedEvents=false;}
      if(routes.length) {
        const pending=request('route',{action:'poll'}).requests;
        for(const packet of pending){if(seenRoutes.has(packet.requestId))continue;seenRoutes.add(packet.requestId);const req=requestObject(packet.networkId??packet.requestId,{...packet.request,resourceType:packet.resourceType,frameId:packet.frameId});
          let done=false;
          const send=(action,data={})=>{if(done)throw new Error('route_already_handled');done=true;return request('route',{action,requestId:packet.requestId,...data});};
          const headers=value=>Object.entries(value??{}).map(([name,value])=>({name,value:String(value)}));
          const route=freeze({request:()=>req,abort:async reason=>send('abort',{errorReason:({aborted:'Aborted',accessdenied:'AccessDenied',addressunreachable:'AddressUnreachable',blockedbyclient:'BlockedByClient',connectionfailed:'ConnectionFailed',failed:'Failed',timedout:'TimedOut'}[reason??'failed']??reason)}),continue:async input=>{const config=options(input,['url','method','headers','postData']);if(config.headers)config.headers=headers(config.headers);if(config.postData!==undefined)config.postData=encode64(config.postData);return send('continue',config);},fallback:async()=>{},fulfill:async input=>{const config=options(input,['status','headers','contentType','body','json']);const values={...config.headers};if(config.contentType)values['content-type']=config.contentType;let body=config.body??'';if(config.json!==undefined){body=JSON.stringify(config.json);values['content-type']??='application/json';}return send('fulfill',{status:config.status??200,headers:headers(values),body:encode64(body)});}});
          try{for(const registered of [...routes].reverse())if(matches(req,registered.matcher)){await registered.callback(route,req);if(registered.times!==undefined&&--registered.times===0)routes.splice(routes.indexOf(registered),1);if(done)break;}if(!done)send('continue');}catch(error){if(!done)send('abort',{errorReason:'Aborted'});throw error;}
        }
        if(seenRoutes.size>1000)seenRoutes.clear();
      }
      if(enabled){const batch=request('events',{afterSequence:cursor,limit:500});cursor=batch.cursor;if(batch.truncated)throw new Error('browser_event_loss: observe again');
        for(const event of batch.events){const data=event.params??{},id=data.requestId;
          if(event.method==='Runtime.bindingCalled'){
            const binding=bindings.get(data.name);if(!binding)continue;let payload;try{payload=JSON.parse(data.payload);}catch{throw new Error('invalid_binding_payload');}
            try{const result=await binding.callback(...(binding.functionOnly?payload.args:[{page,frame:frame([{id:data.frameId,deep:true}]),context:null},...payload.args]));request('binding',{action:'resolve',id:binding.id,contextId:data.executionContextId,sequence:payload.sequence,value:result??null});}catch(error){request('binding',{action:'resolve',id:binding.id,contextId:data.executionContextId,sequence:payload.sequence,error:String(error)});}
          }
          else if(event.method==='Network.requestWillBeSent'){activeRequests.add(id);lastNetworkChange=Date.now();const req=requestObject(id,{...data.request,resourceType:data.type,frameId:data.frameId});await emit('request',req);}
          else if(event.method==='Network.responseReceived'){const req=requestObject(id,{url:data.response.url,resourceType:data.type,frameId:data.frameId});const response=responseObject(id,data.response,req);req._data.response=response;await emit('response',response);}
          else if(event.method==='Network.loadingFinished'){activeRequests.delete(id);lastNetworkChange=Date.now();await emit('requestfinished',requestObject(id));}
          else if(event.method==='Network.loadingFailed'){activeRequests.delete(id);lastNetworkChange=Date.now();const req=requestObject(id);req._data.failure={errorText:data.errorText};await emit('requestfailed',req);}
          else if(event.method==='Page.fileChooserOpened')await emit('filechooser',files.chooser(data));
          else if(event.method==='Page.loadEventFired')await emit('load',page);
          else if(event.method==='Page.domContentEventFired')await emit('domcontentloaded',page);
          else if(event.method==='Page.frameNavigated')await emit('framenavigated',frame([{id:data.frame.id,deep:true}]));
          else if(event.method==='Runtime.consoleAPICalled')await emit('console',freeze({type:()=>data.type,text:()=>data.args.map(arg=>arg.value===undefined?arg.description:String(arg.value)).join(' '),args:()=>data.args.map(arg=>freeze({jsonValue:async()=>arg.value})),location:()=>({url:data.stackTrace?.callFrames?.[0]?.url??'',lineNumber:data.stackTrace?.callFrames?.[0]?.lineNumber??0,columnNumber:0})}));
          else if(event.method==='Runtime.exceptionThrown')await emit('pageerror',new Error(data.exceptionDetails?.text??'page error'));
          else if(event.method==='Page.javascriptDialogOpening'){const dialog=await tab.getJsDialog();if(dialog)await emit('dialog',freeze({type:()=>dialog.type,message:()=>dialog.message,defaultValue:()=>dialog.defaultValue,accept:dialog.accept,dismiss:dialog.dismiss,page:()=>page}));}
        }
      }
    } finally{pumping=false;}
  };
  const remove=(name,callback)=>{const entries=listeners.get(name)??[];listeners.set(name,entries.filter(entry=>entry.original!==callback));return page;};
  const on=(name,callback,once=false)=>{if(name==='filechooser')files.arm();if(typeof callback!=='function')throw new TypeError('listener expects callback');ensure();const entries=listeners.get(name)??[];entries.push({original:callback,callback:guardCallback(callback),once});listeners.set(name,entries);return page;};
  const waitForEvent=async(name,input={})=>{
    if(name==='download'&&helpers.waitForDownload)return helpers.waitForDownload(input);
    if(name==='filechooser')files.arm();
    const setting=typeof input==='function'?{predicate:input}:input;
    const timeout=setting.timeoutMs??setting.timeout??defaultTimeout;if(!Number.isInteger(timeout)||timeout<0||timeout>30000)throw new TypeError('invalid timeout');
    ensure();let value,error,finished=false;const waiter={name,predicate:setting.predicate?guardCallback(setting.predicate):undefined,resolve:result=>{value=result;finished=true;}};waiters.add(waiter);
    const deadline=Date.now()+timeout;
    try{while(!finished&&Date.now()<=deadline){await sleep(25);await pump();}if(!finished)throw new Error('wait_timeout');return value;}finally{waiters.delete(waiter);if(name==='filechooser'&&!finished)files.cancel();}
  };
  const complete=async(result,scope=[])=>{if(!result.jobId)return result;const id=result.jobId,deadline=Date.now()+30000;do{await sleep(10);await pump();result=request('evaluate',{method:'poll',jobId:id,frame:scope});if(!result.pending)return result;}while(Date.now()<deadline);throw new Error('evaluation_timeout');};
  const evaluate=async(source,arg,extra={})=>{
    if(typeof source!=='function'&&typeof source!=='string')throw new TypeError('evaluate expects function or source');
    const encoded=encodeBrowserHandleArgument(arg);const result=await complete(request('evaluate',{handles:encoded.handles,arg:encoded.arg,source:typeof source==='function'?Function.prototype.toString.call(source):source,...extra}),extra.frame??[]);await pump();
    return extra.asHandle?handle(result.handle,extra.frame??[]):decode(result);
  };
  const decode=result=>result.unserializableValue==='NaN'?NaN:result.unserializableValue==='Infinity'?Infinity:result.unserializableValue==='-Infinity'?-Infinity:result.unserializableValue==='-0'?-0:/^-?\d+n$/.test(result.unserializableValue??'')?BigInt(result.unserializableValue.slice(0,-1)):result.value;
  const handle=(info,scope)=>makeBrowserHandle(request,info,scope,{freeze,decode,complete,evaluate,options,pump,files,frame:scope=>scope[0]?.id===request('frame_tree').tree.frame.id?page:frame(scope),screenshot,downloadMedia,invalidate:helpers.invalidate});
  const isModifier=value=>['Control','Meta','Alt','Shift'].includes(value);
  const held=new Set(),keyName=value=>({CTRL:'Control',CONTROL:'Control',META:'Meta',CMD:'Meta',COMMAND:'Meta',ALT:'Alt',OPTION:'Alt',SHIFT:'Shift'}[String(value).toUpperCase()]??value);
  const input=async(kind,params)=>{const result=await finishBrowserAction(request,request('input',{kind,keys:kind==='insertText'?[]:[...held],...params,defer:true}),{pump,invalidate:helpers.invalidate});await pump();return result;};
  const keyboard=freeze({press:(key,inputOptions)=>input('keypress',{key,...options(inputOptions,['delay'])}),insertText:text=>input('insertText',{text}),type:async(text,inputOptions)=>{const config=options(inputOptions,['delay']);if(!config.delay)return input('insertText',{text});for(const key of text){await input('keypress',{key});await sleep(config.delay);}},down:async key=>{if(isModifier(keyName(key)))held.add(keyName(key));try{return await input('down',{key});}catch(error){held.delete(keyName(key));throw error;}},up:async key=>{held.delete(keyName(key));return input('up',{key});}});
  let pointer={x:0,y:0};
  const mouse=freeze({click:(x,y,config)=>{pointer={x,y};return input('click',{x,y,...options(config,['button','clickCount','delay'])});},dblclick:(x,y,config)=>{pointer={x,y};return input('click',{x,y,...options(config,['button','delay']),clickCount:2});},move:async(x,y,config)=>{const setting=options(config,['steps']),steps=setting.steps??1;if(!Number.isInteger(steps)||steps<1||steps>1000)throw new TypeError('steps must be 1..1000');const start=pointer,path=Array.from({length:steps},(_,index)=>({x:start.x+(x-start.x)*(index+1)/steps,y:start.y+(y-start.y)*(index+1)/steps}));pointer={x,y};return input('move',{x,y,path});},down:config=>input('mouseDown',{...pointer,...options(config,['button','clickCount'])}),up:config=>input('mouseUp',{...pointer,...options(config,['button','clickCount'])}),wheel:(deltaX,deltaY)=>input('wheel',{...pointer,deltaX,deltaY})});
  const frame=scope=>{if(scope.length===1&&scope[0].id&&scope[0].deep&&scope[0].id===request('frame_tree').tree.frame.id)return page;
    const locators=makeBrowserLocator(request,scope,{options,freeze,plans,evaluate,pump,downloadMedia,screenshot,createFrame:frame,files,timeout:()=>defaultTimeout,invalidate:helpers.invalidate});
    const query=(kind,value,input)=>locators.query(kind,value,input);
    const object={locator:(value,input)=>{const loc=query('css',value);return input===undefined?loc:loc.filter(input);},getByRole:(value,input)=>query('role',value,input),getByText:(value,input)=>query('text',value,input),getByLabel:(value,input)=>query('label',value,input),getByPlaceholder:(value,input)=>query('placeholder',value,input),getByTestId:value=>query('testId',value),getByAltText:(value,input)=>query('alt',value,input),getByTitle:(value,input)=>query('title',value,input),
      evaluate:(source,arg)=>evaluate(source,arg,{frame:scope}),evaluateHandle:(source,arg)=>evaluate(source,arg,{frame:scope,asHandle:true}),
      frameLocator:selector=>frame([...scope,{selector}]),
      waitForSelector:async(selector,input)=>{const loc=query('css',selector);await loc.waitFor(input);return loc;},
      waitForFunction:async(source,arg,input)=>{const config=options(input,['timeout','timeoutMs','polling']),deadline=Date.now()+(config.timeoutMs??config.timeout??defaultTimeout);do{if(await evaluate(source,arg,{frame:scope}))return;await sleep(typeof config.polling==='number'?config.polling:50);}while(Date.now()<deadline);throw new Error('wait_timeout');},
      content:()=>evaluate('document.documentElement.outerHTML',undefined,{frame:scope}),
    };
    for(const name of ['click','dblclick','fill','type','press','check','uncheck','selectOption','hover','focus','dispatchEvent','textContent','innerText','innerHTML','inputValue','getAttribute','setInputFiles','isVisible','isHidden','isChecked','isDisabled','isEnabled','isEditable'])object[name]=(selector,...args)=>query('css',selector)[name](...args);
    installBrowserPageWaits(object,request,scope,{options,pump,sleep,ensure:()=>ensure(true),matches,invalidate:helpers.invalidate,timeout:()=>defaultNavigationTimeout,networkIdle:()=>activeRequests.size===0&&Date.now()-lastNetworkChange>=500,navigationResponse:url=>[...requests.values()].find(value=>value.url()===url)?._data.response});
    const extended=addBrowserPageMethods(object,request,scope,{options,query,frame,screenshot,pump,waitForEvent,waitForLoadState:(...args)=>page.waitForLoadState(...args),locators:at=>makeBrowserLocator(request,at,{options,freeze,plans,evaluate,pump,downloadMedia,screenshot,createFrame:frame,files,timeout:()=>defaultTimeout,invalidate:helpers.invalidate})});return scope.length?freeze(extended):extended;
  };
  page=frame([]);
  Object.assign(page,{context:helpers.context,keyboard,mouse,title:tab.title,url:()=>request('info').tab.url,close:tab.close,screenshot,domSnapshot:()=>tab.getAXState({emit:false}),
    frame:selector=>frame([{...(typeof selector==='string'?{name:selector}:{...selector,url:selector.url instanceof RegExp?pattern(selector.url):selector.url}),deep:true}]),mainFrame:()=>page,frames:()=>{const tree=request('frame_tree').tree,all=[page];const walk=node=>{for(const child of node.childFrames??[]){all.push(frame([{id:child.frame.id,deep:true}]));walk(child);}};walk(tree);return all;},
    exposeBinding:async(name,callback,input)=>{options(input,['handle']);if(input?.handle)throw new Error('binding_handle_arguments_unavailable');if(typeof callback!=='function')throw new TypeError('exposeBinding expects callback');ensure();const result=request('binding',{action:'register',name});bindings.set(result.internal,{...result,callback:guardCallback(callback),functionOnly:false});},
    exposeFunction:async(name,callback)=>{if(typeof callback!=='function')throw new TypeError('exposeFunction expects callback');ensure();const result=request('binding',{action:'register',name});bindings.set(result.internal,{...result,callback:guardCallback(callback),functionOnly:true});},
    on:(name,callback)=>on(name,callback),once:(name,callback)=>on(name,callback,true),addListener:(name,callback)=>on(name,callback),off:remove,removeListener:remove,removeAllListeners:async(name)=>{if(name===undefined)listeners.clear();else listeners.delete(name);},waitForEvent,
    waitForRequest:(matcher,input)=>waitForEvent('request',{...input,predicate:request=>matches(request,matcher)}),waitForResponse:(matcher,input)=>waitForEvent('response',{...input,predicate:response=>matches(response,matcher)}),
    waitForTimeout:async ms=>{if(!Number.isFinite(ms)||ms<0||ms>30000)throw new TypeError('invalid timeout');const end=Date.now()+ms;do{await sleep(Math.min(50,Math.max(0,end-Date.now())));await pump();}while(Date.now()<end);},
    route:async(matcher,callback,input)=>{if(typeof callback!=='function'||!pattern(matcher))throw new TypeError('route expects URL pattern and callback');const config=options(input,['times']);if(config.times!==undefined&&(!Number.isInteger(config.times)||config.times<1))throw new TypeError('invalid route times');request('route',{action:'enable'});routes.push({matcher,callback:guardCallback(callback),original:callback,times:config.times});ensure();},
    unroute:async(matcher,callback)=>{for(let index=routes.length-1;index>=0;index--)if(String(routes[index].matcher)===String(matcher)&&(!callback||routes[index].original===callback))routes.splice(index,1);if(!routes.length)request('route',{action:'disable'});},unrouteAll:async()=>{routes.length=0;request('route',{action:'disable'});},
    setDefaultTimeout:timeout=>{if(!Number.isInteger(timeout)||timeout<0||timeout>30000)throw new TypeError('invalid timeout');defaultTimeout=timeout;},setDefaultNavigationTimeout:timeout=>{if(!Number.isInteger(timeout)||timeout<0||timeout>30000)throw new TypeError('invalid timeout');defaultNavigationTimeout=timeout;},
  });
  return {page:freeze(Object.setPrototypeOf(page,null)),pump,evaluate,frame,cdp,closed:()=>emit('close',page)};
}
