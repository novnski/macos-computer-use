// A settled action's engine-issued successor may name the source of this cell's next hidden
// refresh. It stays private: never published, never a substitute for refs, gone with the cell.
// The engine still validates its exact owner, freshness and intervention state on refresh.
function nativeCellSuccessor(context){
  const {own,integer}=context;let held,cell;
  const forget=()=>{held=undefined;cell=undefined;};
  return {
    // A later read or action on this binding replaces the last result, so this ID no longer applies.
    take(trusted){const id=held,owner=cell;forget();return id!==undefined&&trusted&&owner===context.cellEpoch()&&own(context.last(),"observationId")===id?id:undefined;},
    adopt(result){
      forget();
      const id=own(result,"observationId"),pid=own(own(result,"app"),"pid"),read=own(result,"intervention"),lease=own(result,"foregroundLease");
      if(typeof id!=="string"||!id||!integer(pid)||own(result,"dispatched")!==true||own(result,"requiresObservation")!==false||own(result,"truncated")!==false)return;
      if(own(read,"pid")!==pid||own(read,"available")!==true||own(read,"requiresRequery")!==false||own(read,"quietRemainingMs")!==0)return;
      if(own(result,"postReadError")!=null||own(result,"lateAction")!=null||own(result,"screenshot")!=null)return;
      if(own(own(result,"typing"),"verified")===false||own(own(result,"paste"),"verified")===false)return;
      if(lease!=null&&(own(lease,"restored")!==true||own(lease,"keyWindowRestored")===false||own(lease,"spaceRestored")===false))return;
      held=id;cell=context.cellEpoch();
    },
  };
}

// App mutations share the engine's observation, policy and no-replay boundary.
function nativeActionBindings(call,encode,capture,emitImage,write,context){
  const {options,clone}=context,isArray=Array.isArray,finite=Number.isFinite,round=Math.round,max=Math.max;
  const common=["summary","expect","settleMs","effect","includeScreenshot","foreground","leaseIdleMs","leaseTimeoutMs","waitForInputMs"];
  const clickOptions=[...common,"mouseButton","clickCount","durationMs","key","pointerRoute","backgroundModifier"];
  const delivery=config=>{if(config.foreground!==undefined&&config.foreground!=="lease")throw new TypeError("foreground must be lease");return config.foreground==="lease"?"foreground_lease":"background";};
  const act=(target,operation,config)=>context.act("native.compatibility_action",{target,operation},config);
  const direct=(method,target,fields,config)=>context.act(method,{elementId:context.element(target),...fields},config);
  const point=value=>{
    const target=context.target(value);if(target.kind==="point")return {x:target.x,y:target.y};
    if(target.kind==="capture_point")return {x:target.x,y:target.y};
    if(target.kind==="element"){const state=context.current();for(let i=0;i<state.elements.length;i++){const row=state.elements[i];if(row.id===target.elementId&&row.frame){const point={x:row.frame.x+row.frame.width/2,y:row.frame.y+row.frame.height/2},image=context.image();return image?.authority===state.observationId?{x:(point.x-image.bounds.x)*image.pixelsPerPoint,y:(point.y-image.bounds.y)*(image.pixelsPerPointY??image.pixelsPerPoint)}:point;}}}
    throw new TypeError("drag endpoints need an observed element or screenshot coordinates");
  };
  const precise=(target,fields,config)=>direct("native.precise_scroll",target,fields,config);
  const app={
    async press(target,input){const config=options(input,common);return direct("native.action",target,{operation:"press"},config);},
    async click(target,input){const config=options(input,clickOptions);
      const button=config.mouseButton==="primary"?"left":config.mouseButton==="secondary"?"right":config.mouseButton??"left";
      const operation={kind:"click",button,count:config.clickCount??1,durationMs:config.durationMs??0,delivery:delivery(config),pointerRoute:config.pointerRoute??"auto"};
      const optional=["key","backgroundModifier"];for(let i=0;i<optional.length;i++){const key=optional[i];if(config[key]!==undefined)operation[key]=config[key];}
      return act(context.target(target),operation,config);
    },
    async hover(target,input){const config=options(input,[...common,"durationMs","pointerRoute"]);return act(context.target(target),{kind:"hover",durationMs:config.durationMs??1000,delivery:delivery(config),pointerRoute:config.pointerRoute??"auto"},config);},
    async scroll(target,direction,pages=1,input){
      const config=options(input,common),aliases={top:"up",bottom:"down"};direction=aliases[direction]??direction;
      if(!["up","down","left","right"].includes(direction)||!finite(pages)||pages<=0)throw new TypeError("scroll requires a direction and positive page count");
      const selected=context.target(target),state=context.current();let dimension=500;
      if(selected.kind==="element")for(let i=0;i<state.elements.length;i++){const row=state.elements[i];if(row.id===selected.elementId&&row.frame)dimension=direction==="up"||direction==="down"?row.frame.height:row.frame.width;}
      return act(selected,{kind:"scroll",direction,amount:max(1,round(dimension*pages)),delivery:delivery(config),pointerRoute:"auto"},config);
    },
    async drag(from,to,input){const config=options(input,[...common,"pointerRoute","backgroundModifier"]),points=to===undefined&&Array.isArray(from)&&Array.isArray(from[0])?from.map(point):[point(from),point(to)],captureSpace=context.image()?.authority===context.current().observationId;return act({kind:captureSpace?"capture_point":"point",x:points[0].x,y:points[0].y},{kind:"drag",points,delivery:delivery(config),pointerRoute:config.pointerRoute??"auto",backgroundModifier:config.backgroundModifier??"auto"},config);},
    async contextMenu(target,input){const config=options(input,["path","method","summary","waitForInputMs"]),args={target:context.target(target),menuMethod:config.method??"auto"};if(config.path!==undefined)args.path=typeof config.path==="string"?config.path.split(" > "):clone(config.path);return context.act("native.context_menu",args,config);},
    async setValue(target,value,input){const config=options(input,common);if(typeof value!=="string"&&!(typeof value==="number"&&finite(value)))throw new TypeError("value must be string or finite number");return direct("native.action",target,{operation:"set_value",text:String(value)},config);},
    async selectText(target,text,input){const config=options(input,[...common,"prefix","suffix","selectionType"]),fields={operation:"select_text",text,selection:config.selectionType??"text"};for(const key of ["prefix","suffix"])if(config[key]!==undefined)fields[key]=config[key];return direct("native.action",target,fields,config);},
    async insertText(target,text,input){return direct("native.action",target,{operation:"insert_text",text},options(input,common));},
    async performSecondaryAction(target,action,input){return direct("native.secondary_action",target,{action},options(input,common));},
    async typeText(text,input){const config=options(input,[...common,"mode","overwrite","disableSubstitutions","textRoute"]);return act({kind:"focused"},{kind:"type_text",text,mode:config.mode??"insert",overwrite:config.overwrite??false,disableSubstitutions:config.disableSubstitutions??false,textRoute:config.textRoute??"auto",delivery:delivery(config)},config);},
    async pressKey(key,input){const config=options(input,[...common,"durationMs"]);return act({kind:"focused"},{kind:"key",key,durationMs:config.durationMs??0,delivery:delivery(config)},config);},
    async paste(content,input){const config=options(input,[...common,"format"]),operation={kind:"paste",format:config.format??"text",text:content,delivery:delivery(config)};return act({kind:"focused"},operation,config);},
    async scrollIntoView(target,input){const config=options(input,["strategy","summary"]);return precise(target,{mode:"reveal",strategy:config.strategy??"auto"},config);},
    async scrollTo(target,input){const config=options(input,["vertical","horizontal","summary"]),fields={mode:"position",strategy:"auto"};for(const key of ["vertical","horizontal"])if(config[key]!==undefined)fields[key]=config[key];return precise(target,fields,config);},
    async scrollPage(target,direction,pages=1,input){const config=options(input,["summary"]);return precise(target,{mode:"page",direction,pages,strategy:"auto"},config);},
    async waitFor(condition,input){const config=options(input,["emit","timeoutMs","mode","recheckMs","observe","limit","depth"]),args={app:context.identity,conditions:Array.isArray(condition)?clone(condition):[clone(condition)]};for(const key of Object.keys(config))if(key!=="emit")args[key]=config[key];context.clear();const result=call("native.public_wait",args);if(result.observation){context.remember(result.observation);result.observationId??=result.observation.observationId;}if(context.emitOption(config))write(JSON.stringify(result));return result;},
    getLastLease(){const result=context.last();return result?.lease;},
    async record(action,input){const config=options(input,["windowId","recordingId","directory","maxDurationMs","maxBytes","fps","engine","summary","label"]);return call("native.record",{action,app:context.identity,...config});},
  };
  const apply=context.apply,successor=nativeCellSuccessor(context);
  for(const key of context.keys(app)){
    if(["getLastLease","waitFor","record"].includes(key))continue;
    const original=app[key];app[key]=async(...args)=>{let result;const trusted=context.pristine();try{let visualHint=key==="click"||key==="hover"||key==="scroll"||key==="contextMenu"?args[0]:undefined;if(key==="drag")context.requireCoordinateAuthority();if(key==="drag")visualHint=isArray(args[0])?args[0]:args[1];context.refresh(visualHint,successor.take(trusted));result=await apply(original,app,args);const emitted=context.deliverImages(result);if(emitted.count>0)context.finish(result,true);else if(context.screenshotFailure(result)){context.invalidateImage();context.requireRead({});}else if(trusted&&context.pristine())successor.adopt(result);if(trusted&&context.pristine())emitted.commit();return result;}catch(error){if(result!==undefined){context.outputFailed(result);error=context.outputFailure(error,result);}context.requireRead(error);throw error;}};
  }
  return app;
}
