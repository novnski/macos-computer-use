// Construct the facade before user code; state and authority remain closure-owned.
function nativeBindings(call, encode, capture, emitImage, write, documentation, emitNativeImage, acceptNativeImage,stage,writeObserved,cellEpoch) {
  const bridgeCall=call;
  const normalizeError=error=>{
    const code=own(own(error,"details"),"nativeCode");
    if(typeof code==="string"){
      let production=false;try{production=bridgeCall("native.configuration",{}).productionCompatibility===true;}catch{}
      const aliases={accessibility_not_allowed:"accessibility_permission_required",screen_recording_not_allowed:"screen_recording_permission_required",application_not_found:"app_not_running",application_ambiguous:"ambiguous_app",worker_ui_protected:"consent_denied"};
      error.code=production?(own(aliases,code)??code):code;
    }
    return error;
  };
  call=(method,args)=>{try{return bridgeCall(method,args);}catch(error){throw normalizeError(error);}};
  const binaryCapture=capture;
  capture=args=>{try{return binaryCapture(args);}catch(error){throw normalizeError(error);}};
  const parse=JSON.parse,stringify=JSON.stringify,freeze=Object.freeze,setPrototype=Object.setPrototypeOf;
  const descriptor=Object.getOwnPropertyDescriptor,define=Object.defineProperty,create=Object.create,hasOwn=Function.prototype.call.bind(Object.prototype.hasOwnProperty);
  const keys=Object.keys,isArray=Array.isArray,integer=Number.isSafeInteger,finite=Number.isFinite,string=String,apply=Reflect.apply;
  const includes=Function.prototype.call.bind(Array.prototype.includes);
  const get=Function.prototype.call.bind(Map.prototype.get),set=Function.prototype.call.bind(Map.prototype.set);
  const trim=Function.prototype.call.bind(String.prototype.trim),lower=Function.prototype.call.bind(String.prototype.toLowerCase);
  const extendActions=nativeActionBindings,extendPerception=nativePerceptionBindings,makeServices=nativeServicesBindings;
  const entries=new Map();let count=0;
  const clone=value=>parse(encode(value));
  const ErrorType=Error;
  const error=(message,details)=>{const failure=new ErrorType(message),prefix=message.split(":",1)[0];if(/^[a-z][a-z0-9_]+$/.test(prefix))failure.code=prefix;if(details!==undefined)failure.details=clone(details);throw failure;};
  const own=(object,key)=>{if(!object||typeof object!=="object")return undefined;const property=descriptor(object,key);return property&&hasOwn(property,"value")?property.value:undefined;};
  const put=(object,key,value)=>{if(descriptor(object,key))define(object,key,{value});else define(object,key,{value,writable:true,configurable:true,enumerable:true});};
  // Do not inherit a thenable getter after acknowledging an image.
  const settleSafe=value=>{if(value&&typeof value==="object"&&!descriptor(value,"then"))define(value,"then",{value:undefined,configurable:true});return value;};
  const safeDataClone=value=>settleSafe(clone(value));
  const deliverImages=nativeDeliveredImages(own,isArray,string,emitNativeImage,stage),pristine=nativePristineGuard(),writeState=write.state??write;
  const outputFailure=(failure,result)=>{
    const dispatched=own(result,"dispatched"),effect=own(result,"effect"),delivery=dispatched===true?"delivered_unverified":dispatched===false?"not_delivered":"unknown";
    const original=failure&&typeof failure==="object"?failure:new ErrorType(string(failure));
    const details=own(original,"details"),message=own(original,"message");
    put(original,"details",{...(details??{}),delivery,replay:false,requiresObservation:true,imageOutputFailed:true,...(typeof dispatched==="boolean"?{dispatched}:{}),...(effect===undefined?{}:{effect})});
    put(original,"message",`${typeof message==="string"?message:"image output failed"}; delivery=${delivery}; requiresObservation=true; replay=false; observe before deciding what to do`);
    return original;
  };
  const options=(input,allowed)=>{
    const value=input===undefined?{}:clone(input);
    if(!value||typeof value!=="object"||isArray(value))throw new TypeError("options must be an object");
    const names=keys(value);for(let i=0;i<names.length;i++)if(!includes(allowed,names[i]))throw new TypeError(`unsupported option: ${names[i]}`);
    return setPrototype(value,null);
  };
  const emitOption=value=>{if(value.emit!==undefined&&typeof value.emit!=="boolean")throw new TypeError("emit must be boolean");return value.emit!==false;};
  const appTarget=identity=>{
    if(lower(identity)==="frontmost")return {kind:"frontmost"};
    const pid=Number(identity);return integer(pid)&&pid>0&&pid<=2147483647&&string(pid)===identity?{kind:"pid",pid}:{kind:"query",query:identity};
  };
  const services=makeServices(call,encode,write,{options,emitOption,appTarget});
  const makeApp=identity=>{
    const trustedBinding=pristine();
    let observed,lastResult,windows,screenshot,reference,refreshedFrom,visualTargets,requiresExplicitRead=false,production,imageInvalid=false,foregroundMode=false;
    let readOptions={limit:500,max_depth:14,includeBlockers:false,includeMenuBar:false};
    const sameControl=(left,right)=>{
      const identity=row=>stringify([row.role,row.subrole,row.identifier,row.title,row.description,row.value]);
      if(identity(left)!==identity(right))return false;
      if(!left.frame||!right.frame)return left.id===right.id&&!left.frame&&!right.frame;
      return ["x","y","width","height"].every(key=>finite(left.frame[key])&&finite(right.frame[key])&&Math.abs(left.frame[key]-right.frame[key])<=1);
    };
    const signature=(state,values)=>stringify([state.app.pid,state.windows.map(row=>[row.windowId,row.bounds]),state.elements.map(row=>[row.role,row.subrole,row.identifier,row.title,row.description,row.frame,...(values?[row.value,row.focused]:[])])]);
    const context={identity,cellEpoch,options,emitOption,clone,own,stringify,keys,integer,apply,settleSafe,emitNativeImage,acceptNativeImage,deliverImages,stage,writeObserved,writeState,pristine:()=>trustedBinding&&pristine(),outputFailure,screenshotFailure:result=>own(own(result,"screenshot"),"error")!==undefined,appTarget:()=>appTarget(identity),
      current(){if(!observed)error("observation_required: read fresh state before acting; the previous authority was consumed");return observed;},
      production(){if(production===undefined)production=call("native.configuration",{}).productionCompatibility===true;return production;},
      remember(state,image){observed=state;reference=state;refreshedFrom=undefined;visualTargets=undefined;requiresExplicitRead=false;if(image!==undefined){screenshot=image;imageInvalid=false;}},
      rememberVisuals(state,rows){
        if(state!==observed||!isArray(rows))return;
        const ids=create(null),add=row=>{const id=own(row,"id");if(typeof id==="string"&&id)put(ids,id,true);};
        for(let i=0;i<rows.length;i++){const row=rows[i];add(row);const words=own(row,"words");if(isArray(words))for(let j=0;j<words.length;j++)add(words[j]);}
        visualTargets=ids;
      },
      setReadOptions(value){readOptions=clone(value);delete readOptions.app;},
      refresh(targetHint,successor){
        if(production===undefined)production=call("native.configuration",{}).productionCompatibility===true;
        if(!production)return;
        if(requiresExplicitRead)error("observation_required: the previous outcome is uncertain; explicitly read fresh state before continuing");
        const before=observed??reference;
        if(typeof targetHint==="string"&&targetHint[0]!=="@"){
          let element=false;const rows=before?.elements;
          if(isArray(rows))for(let i=0;i<rows.length;i++)if(own(rows[i],"id")===targetHint){element=true;break;}
          if(!element){
            if(observed&&visualTargets&&own(visualTargets,targetHint)===true)return;
            error("visual_target_not_observed: "+(targetHint[0]==="t"?"Unknown text id":"this visual ID")+" is not in the current paired read; observe again; no action sent");
          }
        }
        visualTargets=undefined;
        const source=successor??before?.observationId;
        const fresh=call("native.refresh",{app:identity,...readOptions,...(source?{observationId:source}:{})});
        if(before&&before.app.pid!==fresh.app.pid)error("app_changed: explicitly read state before continuing");
        observed=fresh;reference=fresh;refreshedFrom=before;
      },
      image(){return screenshot;},
      imageValid(){return !imageInvalid;},
      invalidateImage(){imageInvalid=screenshot!==undefined;},
      last(){return lastResult===undefined?undefined:safeDataClone(lastResult);},
      finish(result,imageDelivered=false){settleSafe(result);lastResult=clone(result);const shot=own(lastResult,"screenshot"),app=own(lastResult,"app"),observationId=own(lastResult,"observationId"),elements=own(lastResult,"elements"),windows=own(lastResult,"windows");if(imageDelivered&&own(shot,"imageHandle")&&typeof observationId==="string"&&integer(own(app,"pid"))&&isArray(elements)&&isArray(windows)){
        const paired={observationId,app,windows,elements,observedAt:own(lastResult,"observedAt"),intervention:own(lastResult,"intervention"),truncated:own(lastResult,"truncated")};
        observed=paired;reference=paired;refreshedFrom=undefined;requiresExplicitRead=false;
        screenshot={...shot,observation:paired,actedSince:false};imageInvalid=false;
      }return result;},
      consume(){const state=context.current();observed=undefined;visualTargets=undefined;lastResult=undefined;return state;},
      clear(){observed=undefined;visualTargets=undefined;windows=undefined;lastResult=undefined;},
      requireRead(failure){const details=own(failure,"details");requiresExplicitRead=own(details,"imageOutputFailed")===true||own(details,"delivery")!=="not_delivered";},
      requireFresh(){if(requiresExplicitRead)error("observation_required: the previous outcome is uncertain; explicitly read fresh state before continuing");},
      outputFailed(result){lastResult=clone(result);delete lastResult.observationId;delete lastResult.expiresInMs;delete lastResult.elements;delete lastResult.windows;delete lastResult.observedAt;put(lastResult,"requiresObservation",true);if(own(lastResult,"screenshot"))put(lastResult,"screenshot",{error:{code:"image_output_failed",replay:false}});observed=undefined;visualTargets=undefined;context.invalidateImage();},
      target(value){
        const state=context.current();
        if(typeof value==="number"){
          const previous=(refreshedFrom??state).elements[value];
          if(!integer(value)||value<0||!previous)throw new TypeError("element index is not in the preceding observation");
          if(!refreshedFrom)return {kind:"element",elementId:previous.id};
          const found=[];for(let i=0;i<state.elements.length;i++)if(sameControl(previous,state.elements[i]))found.push(state.elements[i]);
          if(found.length!==1)error("element_changed: read state and choose a fresh index; no action sent");
          return {kind:"element",elementId:found[0].id};
        }
        if(isArray(value)){
          if(imageInvalid)error("screenshot_required: the previous capture failed; take a fresh screenshot before coordinate input");
          if(value.length!==2||!finite(value[0])||!finite(value[1]))throw new TypeError("coordinates must be [finite x, finite y]");
          if(screenshot?.observation&&signature(screenshot.observation,screenshot.actedSince===true)!==signature(state,screenshot.actedSince===true))error("screenshot_stale: app state changed; recapture before coordinate input; nothing sent");
          if(screenshot?.authority===state.observationId)return {kind:"capture_point",x:value[0],y:value[1]};
          if(screenshot)return {kind:"point",x:screenshot.bounds.x+value[0]/screenshot.pixelsPerPoint,y:screenshot.bounds.y+value[1]/(screenshot.pixelsPerPointY??screenshot.pixelsPerPoint)};
          const frame=state.windows[0]?.bounds;if(!frame)error("screenshot_required: capture before coordinate input");
          return {kind:"point",x:frame.X+value[0],y:frame.Y+value[1]};
        }
        if(value&&typeof value==="object"&&clone(value).focused===true)return {kind:"focused"};
        if(typeof value!=="string")throw new TypeError("use an observed element index/ref, text/mark id, [x,y], or {focused:true}");
        if(refreshedFrom){
          const previous=refreshedFrom.elements.find(row=>value===`@${refreshedFrom.observationId}:${row.id}`||value===row.id);
          if(previous){
            const found=state.elements.filter(row=>sameControl(previous,row));
            if(found.length!==1)error("element_changed: read state and choose a fresh ref; no action sent");
            return {kind:"element",elementId:found[0].id};
          }
        }
        for(let i=0;i<state.elements.length;i++){const row=state.elements[i];if(value===`@${state.observationId}:${row.id}`||value===row.id)return {kind:"element",elementId:row.id};}
        if(value.startsWith("@"))error("stale_ref: the ref belongs to another observation");
        return {kind:"visual",visualId:value};
      },
      element(value){const target=context.target(value);if(target.kind!=="element")throw new TypeError("this operation requires an observed element");return target.elementId;},
      act(method,fields,config={}){
        const state=context.current(),args={observationId:state.observationId,...fields};
        if(foregroundMode&&config.foreground!=="lease")args.foregroundAuto=true;
        const shared=["expect","settleMs","effect","includeScreenshot","summary","leaseIdleMs","leaseTimeoutMs","waitForInputMs"];for(let i=0;i<shared.length;i++){const key=shared[i];if(config[key]!==undefined)args[key]=config[key];}
        encode(args);context.consume();if(screenshot)screenshot.actedSince=true;
        try{return context.finish(call(method,args));}catch(failure){context.requireRead(failure);throw failure;}
      },
      windowAction(kind,input,extra={}){
        context.requireFresh();
        const config=options(input,["windowId","summary","allowSpaceSwitch","displayId"]);
        windows=call("native.system.read",{kind:"app",target:appTarget(identity)});
        if(!windows.observationId)error("observation_required: wait for quiet and getWindows again");
        const args={action:kind,observationId:windows.observationId,...extra};
        if(!includes(["activate","quit"],kind)){
          const found=[];for(let i=0;i<windows.windows.length;i++){const row=windows.windows[i];if(config.windowId===undefined||row.id===string(config.windowId)||row.windowId===config.windowId)found.push(row);}
          if(found.length!==1)error(`${config.windowId===undefined?"window_required":"window_not_found"}: choose one exact windowId from getWindows`);
          if(!found[0].actionable)error("ambiguous_window: window authority is incomplete; read the window again");args.windowId=found[0].id;
        }
        if(config.allowSpaceSwitch!==undefined)args.allowSpaceSwitch=config.allowSpaceSwitch;
        if(config.displayId!==undefined)args.displayId=config.displayId;
        if(config.summary!==undefined)args.summary=config.summary;
        context.clear();return context.finish(call("native.system.action",args));
      },
    };
    const app={};
    const perception=extendPerception(call,encode,capture,emitImage,write,context);
    const actions=extendActions(call,encode,capture,emitImage,write,context);
    for(const fragment of [perception,actions])for(const key of keys(fragment))app[key]=fragment[key];
    app.getLastResult=async()=>context.last();
    app.getMenu=async input=>{
      const config=options(input,["menu","depth","emit"]),args={app:identity};for(const key of ["menu","depth"])if(config[key]!==undefined)args[key]=config[key];
      const result=call("native.menu.list",args);let text="";for(let i=0;i<result.items.length;i++){const row=result.items[i];text+=`${row.path.join(" > ")}${row.enabled?"":" disabled"}${row.checked?" checked":""}\n`;}
      if(emitOption(config))write(text);return text;
    };
    app.invokeMenu=async(path,input)=>{const trusted=context.pristine(),config=options(input,["summary","expect","settleMs","effect","includeScreenshot"]);context.requireFresh();context.clear();let result;try{result=call("native.menu.invoke",{app:identity,path:typeof path==="string"?path.split(" > "):clone(path),...config});settleSafe(result);const emitted=deliverImages(result);if(context.screenshotFailure(result)){context.invalidateImage();context.requireRead({});}const finished=context.finish(result,emitted.count>0);if(trusted&&context.pristine())emitted.commit();return finished;}catch(failure){if(result!==undefined){context.outputFailed(result);failure=outputFailure(failure,result);}context.requireRead(failure);throw failure;}};
    app.getBlockers=async input=>{const config=options(input,["emit"]),result=call("native.blockers",{app:identity});if(emitOption(config))write(stringify(result));return result.blockers;};
    app.getWindows=async input=>{const config=options(input,["emit","disableDiffing"]);windows=call("native.system.read",{kind:"app",target:appTarget(identity)});if(emitOption(config))write(stringify(windows));return clone(windows.windows);};
    app.activate=async input=>{const result=context.windowAction("activate",input);if(result.confirmed===false)error("foreground_activation_failed: activation was not confirmed; observe before deciding what to do",result);foregroundMode=true;};
    app.background=()=>{foregroundMode=false;};
    app.quit=async input=>{const config=options(input,["force","timeoutMs","summary"]);context.requireFresh();context.clear();return context.finish(call("native.quit_app",{app:identity,...config}));};
    app.raiseWindow=async input=>context.windowAction("raise",input);
    app.closeWindow=async input=>context.windowAction("close",input);
    app.minimizeWindow=async input=>context.windowAction("minimize",input);
    app.unminimizeWindow=async input=>context.windowAction("unminimize",input);
    app.enterFullScreen=async input=>context.windowAction("fullscreen",input,{enabled:true});
    app.exitFullScreen=async input=>context.windowAction("fullscreen",input,{enabled:false});
    app.setWindowFrame=async(frame,input)=>context.windowAction("set_frame",input,options(frame,["x","y","width","height"]));
    app.moveWindowToDisplay=async(displayId,input)=>context.windowAction("move_to_display",input,{displayId});
    app.moveWindowToAgentDisplay=async input=>context.windowAction("move_to_agent_display",input);
    app.capabilities=freeze(keys(app));return freeze(setPrototype(app,null));
  };
  return freeze({services,documentation,
    rawCall(method,args){if(method==="native.refresh")error("unsupported_api:");const result=settleSafe(bridgeCall(method,args));try{const images=deliverImages(result);if(method==="native.observe")stage(result,true);else if(method==="native.perceive")stage(own(result,"observation"),true);images.commit();return result;}catch(failure){if(includes(["native.action","native.compatibility_action","native.public_batch","native.precise_scroll","native.secondary_action","native.context_menu","native.menu.invoke","native.system.action"],method))throw outputFailure(failure,result);throw failure;}},
    getActivity:services.getActivity,
    computer:freeze({target:"mac",async launch_app(input){const config=options(input,["app"]);return services.launch(config.app);}}),
    async getApp(identity){
      if(typeof identity!=="string"||!trim(identity)||identity.length>4096)throw new TypeError("getApp expects an app name, bundle ID, PID or path");
      documentation();
      let app=get(entries,identity);if(!app){if(count>=64)error("app_limit: reset before creating more app bindings");app=makeApp(identity);set(entries,identity,app);count++;}
      try{await app.getAXState({disableDiffing:true});}catch(error){if(!string(error).includes("app_not_running"))throw error;await services.launch(identity);await app.getAXState({disableDiffing:true});}
      return app;
    },
  });
}
