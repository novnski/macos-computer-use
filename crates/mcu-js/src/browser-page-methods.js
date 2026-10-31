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
