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
  if(scope.length)object.page=()=>helpers.page();
  object.frameElement=async()=>object.owner().elementHandle();
  object.$=async selector=>{const found=query('css',selector);return (await found.count())?found.first().elementHandle():null;};
  object.$$=async selector=>query('css',selector).elementHandles();
  object.ariaSnapshot=input=>query('css','body').ariaSnapshot(input);
  object.domSnapshot=async()=>{
    const parts=[],visit=async(current,root)=>{let text;try{text=await current.ariaSnapshot();}catch(error){text=`[unavailable: ${String(error?.message??error).slice(0,120)}]`;}parts.push(root?text:`Frame ${current.url()}:\n${text}`);for(const child of current.childFrames())await visit(child,false);};
    await visit(object,true);return parts.join('\n');
  };
  object.setContent=async(html,input)=>{
    if(typeof html!=='string')throw new TypeError('setContent expects HTML text');const config=options(input,['timeout','timeoutMs','waitUntil']);helpers.invalidate?.();
    await object.evaluate(value=>{document.open();document.write(value);document.close();},html);
    await object.waitForLoadState(config.waitUntil??'load',config.timeoutMs!==undefined?{timeoutMs:config.timeoutMs}:config.timeout!==undefined?{timeout:config.timeout}:undefined);
  };
  const addTag=(kind,fields)=>async input=>{
    const config=options(input,fields);if((typeof config.content==='string')===(typeof config.url==='string'))throw new TypeError(`${kind} tag expects exactly one of content or url`);
    const added=await object.evaluateHandle(({kind,content,url,type,id})=>new Promise((resolve,reject)=>{const external=typeof url==='string',tag=document.createElement(kind==='script'?'script':external?'link':'style');if(id)tag.id=id;if(kind==='script'&&type)tag.type=type;if(external){tag.onload=()=>resolve(tag);tag.onerror=()=>reject(new Error(`${kind}_tag_load_failed`));if(kind==='script')tag.src=url;else{tag.rel='stylesheet';tag.href=url;}}else tag.textContent=content;(document.head??document.documentElement).append(tag);if(!external)resolve(tag);}),{kind,content:config.content,url:config.url,type:config.type,id:config.id});
    return added.asElement();
  };
  object.addScriptTag=addTag('script',['content','url','type','id']);
  object.addStyleTag=addTag('style',['content','url']);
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
    const result=await finishBrowserAction(request,request(operation,{...(url!==undefined?{url}:{}),...(scope.length?{frame:scope}:{}),defer:true}),{pump,invalidate:helpers.invalidate});
    if(result.delivery==='not_delivered')return null;
    do{await sleep(25);await pump();const current=request('frame_tree',{frame:scope}).frame;if(current.loaderId!==before.loaderId||current.url!==before.url||result.loaderId===null){await object.waitForLoadState(config.waitUntil??'domcontentloaded',{timeout:Math.max(1,end-Date.now())});return helpers.navigationResponse?.(current.url)??null;}}while(Date.now()<end);
    throw new Error('navigation_timeout: observe before continuing; do not replay');
  };
  object.goto=(url,input)=>{if(typeof url!=='string')throw new TypeError('goto expects URL');return navigate('goto',url,input);};
  if(!scope.length){object.goBack=input=>navigate('back',undefined,input);object.goForward=input=>navigate('forward',undefined,input);object.reload=input=>navigate('reload',undefined,input);}
  object.expectNavigation=async(action,input)=>{if(typeof action!=='function')throw new TypeError('expectNavigation requires action');const config=options(input,['timeout','timeoutMs','url','waitUntil']);const waiting=config.url?object.waitForURL(config.url,config):object.waitForNavigation(config);try{const [result]=await Promise.all([action(),waiting]);return result;}catch(error){void waiting.catch(()=>{});throw error;}};
}

async function finishBrowserAction(request,result,helpers={}){
  if(!result?.jobId)return result;const jobId=result.jobId;
  try{for(;;){await new Promise(resolve=>setTimeout(resolve,10));await helpers.pump?.();
    if(helpers.dialog!==false){const site=request('sensitive_site');if(!site.sensitive&&request('dialog').dialog){const error=new Error('dialog_pending: resolve the JavaScript dialog; do not replay the triggering input');error.details={delivery:'unknown',requiresObservation:true};throw error;}}
    result=request('action_poll',{jobId});if(!result.pending){
      // A native click returns before the page's handler opens its dialog, so look briefly after
      // completion too; otherwise the opened dialog would be reported as a plain success.
      if(helpers.dialog!==false&&result.requiresObservation)for(let look=0;look<4;look++){if(look)await new Promise(resolve=>setTimeout(resolve,40));if(!request('sensitive_site').sensitive&&request('dialog').dialog){const error=new Error('dialog_pending: resolve the JavaScript dialog; do not replay the triggering input');error.details={delivery:'delivered',requiresObservation:true};throw error;}}
      return result;
    }
  }}catch(error){helpers.invalidate?.();if(error&&typeof error==='object')error.details={...(error.details??{}),delivery:'unknown',requiresObservation:true};throw error;}
}

function browserHeaderValue(headers,name){const wanted=String(name).toLowerCase();for(const key of Object.keys(headers))if(key.toLowerCase()===wanted)return String(headers[key]);return null;}
function browserHeaderArray(headers){return Object.keys(headers).flatMap(name=>String(headers[name]).split('\n').map(value=>({name,value})));}
function browserUtf8Bytes(text){return new TextEncoder().encode(text);}
function browserDecode64(value){const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/',result=[];let buffer=0,bits=0;for(const char of value){if(char==='=')break;const n=alphabet.indexOf(char);if(n<0)continue;buffer=(buffer<<6)|n;bits+=6;if(bits>=8){bits-=8;result.push((buffer>>bits)&255);}}return new Uint8Array(result);}
function browserEncode64(value){const data=typeof value==='string'?browserUtf8Bytes(value):value,alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';let result='';for(let i=0;i<data.length;i+=3){const n=(data[i]<<16)|((data[i+1]??0)<<8)|(data[i+2]??0);result+=alphabet[(n>>18)&63]+alphabet[(n>>12)&63]+(i+1<data.length?alphabet[(n>>6)&63]:'=')+(i+2<data.length?alphabet[n&63]:'=');}return result;}
