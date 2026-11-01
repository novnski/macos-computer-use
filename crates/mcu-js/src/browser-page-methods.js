// Page/frame convenience methods share the same frame plan and bounded bridge as locators.
function addBrowserPageMethods(object,request,scope,helpers){
  const {options,query,frame,screenshot}=helpers;
  const info=()=>request('frame_tree',{frame:scope}).frame;
  object.url=()=>info().url;
  object.name=()=>info().name??'';
  object.isDetached=()=>{try{info();return false;}catch{return true;}};
  object.parentFrame=()=>{const current=info();return current.parentId?frame([{id:current.parentId,deep:true}]):null;};
  object.childFrames=()=>{const tree=request('frame_tree').tree,queue=[tree];while(queue.length){const current=queue.shift();if(current.frame.id===info().id)return (current.childFrames??[]).map(child=>frame([{id:child.frame.id,deep:true}]));queue.push(...(current.childFrames??[]));}return [];};
  object.first=()=>frame([...scope.slice(0,-1),{...scope.at(-1),index:0}]);
  object.last=()=>frame([...scope.slice(0,-1),{...scope.at(-1),index:-1}]);
  object.nth=index=>{if(!Number.isInteger(index)||index<0)throw new TypeError('nth expects nonnegative integer');return frame([...scope.slice(0,-1),{...scope.at(-1),index}]);};
  object.owner=()=>{if(!scope.length)throw new Error('main_frame_has_no_owner');const parent=scope.slice(0,-1),last=scope.at(-1),locators=helpers.locators(parent);if(last.owner)return locators.build(last.owner);const owner=locators.query('css',last.selector??'iframe');return last.index===-1?owner.last():owner.nth(last.index??0);};
  object.elementInfo=async input=>{const {x,y,...config}=options(input,['x','y','includeNonInteractable']);return request('locator',{method:'elementInfo',point:{x,y},args:[config],frame:scope}).value;};
  object.elementScreenshot=async input=>{const {x,y,...config}=options(input,['x','y','includeNonInteractable']);request('locator',{method:'probeOverlay',point:{x,y},args:[config],frame:scope});try{return await screenshot({emit:false});}finally{request('locator',{method:'probeOverlay',action:'remove',frame:scope});}};
  object.waitForNavigation=async input=>{const config=options(input,['timeout','timeoutMs','waitUntil','url']);const target=await helpers.waitForEvent('framenavigated',{timeout:config.timeoutMs??config.timeout,predicate:current=>!config.url||current.url()===config.url});await helpers.waitForLoadState(config.waitUntil??'load',config.timeoutMs!==undefined?{timeoutMs:config.timeoutMs}:config.timeout!==undefined?{timeout:config.timeout}:undefined);return target;};
  object.selectText=(selector,input)=>query('css',selector).selectText(input);
  object.dragAndDrop=(source,target,input)=>query('css',source).dragTo(query('css',target),input);
  object.$eval=(selector,source,arg)=>query('css',selector).evaluate(source,arg);
  object.$$eval=(selector,source,arg)=>query('css',selector).evaluateAll(source,arg);
  return object;
}

function installBrowserPageWaits(object,request,scope,helpers){
  const {options,pump,sleep,ensure,matches}=helpers;
  const deadline=config=>Date.now()+(config.timeoutMs??config.timeout??helpers.timeout());
  object.waitForLoadState=async(state='load',input)=>{
    const config=typeof state==='object'&&state!==null?options(state,['state','timeout','timeoutMs']):options(input,['timeout','timeoutMs']);
    state=typeof state==='object'&&state!==null?config.state??'load':state;
    if(!['load','domcontentloaded','networkidle','commit'].includes(state))throw new TypeError('invalid load state');
    const end=deadline(config);ensure();
    do{await pump();const readiness=request('frame_tree',{frame:scope}).readyState;if(state==='commit'||(state==='domcontentloaded'?readiness!=='loading':readiness==='complete')&&(state!=='networkidle'||helpers.networkIdle()))return;await sleep(25);}while(Date.now()<end);
    throw new Error('wait_timeout');
  };
  object.waitForURL=async(matcher,input)=>{const config=options(input,['timeout','timeoutMs','waitUntil']),end=deadline(config);ensure();do{await pump();if(matches({url:()=>request('frame_tree',{frame:scope}).frame.url},matcher)){await object.waitForLoadState(config.waitUntil??'load',{timeout:Math.max(1,end-Date.now())});return;}await sleep(25);}while(Date.now()<end);throw new Error('wait_timeout');};
  const navigate=async(operation,url,input)=>{
    const config=options(input,['timeout','timeoutMs','waitUntil','referer']),before=request('frame_tree',{frame:scope}).frame,end=deadline(config);ensure();
    if(config.referer!==undefined)throw new Error('navigation_referer_requires_context_headers');
    const result=request(operation,{...(url!==undefined?{url}:{}),...(scope.length?{frame:scope}:{})});
    if(result.delivery==='not_delivered')return null;
    do{await sleep(25);await pump();const current=request('frame_tree',{frame:scope}).frame;if(current.loaderId!==before.loaderId||current.url!==before.url||result.loaderId===null){await object.waitForLoadState(config.waitUntil??'domcontentloaded',{timeout:Math.max(1,end-Date.now())});return helpers.navigationResponse?.(current.url)??null;}}while(Date.now()<end);
    throw new Error('navigation_timeout: observe before continuing; do not replay');
  };
  object.goto=(url,input)=>{if(typeof url!=='string')throw new TypeError('goto expects URL');return navigate('goto',url,input);};
  if(!scope.length){object.goBack=input=>navigate('back',undefined,input);object.goForward=input=>navigate('forward',undefined,input);object.reload=input=>navigate('reload',undefined,input);}
  object.expectNavigation=async(action,input)=>{if(typeof action!=='function')throw new TypeError('expectNavigation requires action');const config=options(input,['timeout','timeoutMs','url','waitUntil']);const waiting=config.url?object.waitForURL(config.url,config):object.waitForNavigation(config);try{const [result]=await Promise.all([action(),waiting]);return result;}catch(error){void waiting.catch(()=>{});throw error;}};
}
