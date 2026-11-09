// Capture IDs and PIDs only from own bridge-owned data, never inherited getters.
function nativePublicationIdentity(){
  const descriptor=Object.getOwnPropertyDescriptor,hasOwn=Function.prototype.call.bind(Object.prototype.hasOwnProperty),integer=Number.isSafeInteger;
  const own=(object,key)=>{if(!object||typeof object!=="object")return undefined;const property=descriptor(object,key);return property&&hasOwn(property,"value")?property.value:undefined;};
  return observation=>{const id=own(observation,"observationId"),pid=own(own(observation,"app"),"pid");return typeof id==="string"&&integer(pid)&&pid>0&&pid<=2147483647?{id,pid}:undefined;};
}

// Track actual native image output; commit candidates after the producing call succeeds.
function nativeDeliveredImages(own,isArray,string,emitNativeImage,stage){
  const create=Object.create,define=Object.defineProperty;
  return result=>{
    let total=0,emitted=0,count=0;const records=create(null);
    const visit=(value,depth,emit,parentApp)=>{if(!value||typeof value!=="object"||depth>64)return;
      const app=own(value,"app")??parentApp;
      const handle=own(own(value,"screenshot"),"imageHandle");
      if(typeof handle==="string"){
        if(emit){emitted++;const witness=emitNativeImage(handle,emitted===total),id=own(value,"observationId"),pid=own(app,"pid");if(typeof id==="string")define(records,string(count++),{value:{observation:{observationId:id,app:{pid}},witness}});}
        else total++;
      }
      const steps=own(value,"steps");if(isArray(steps))for(let i=0;i<steps.length;i++)visit(own(steps,string(i)),depth+1,emit,app);
      visit(own(value,"capture"),depth+1,emit,app);visit(own(value,"finalCapture"),depth+1,emit,app);
    };
    visit(result,0,false);visit(result,0,true);
    return {count:emitted,commit(){for(let i=0;i<count;i++){const item=records[i];stage(item.observation,false,item.witness);}}};
  };
}

function nativePristineGuard(){
  // A hostile prototype can rewrite formatted app data before it reaches the output sink.
  // Continue serving the read, but never attest to that output as a published observation.
  const descriptors=Object.getOwnPropertyDescriptor,ownKeys=Reflect.ownKeys,proto=Object.getPrototypeOf,same=Object.is;
  const globalScope=globalThis,globalNames=["Object","Array","String","Number","Boolean","JSON","Math","Function","Promise"],globals=[Object,Array,String,Number,Boolean,JSON,Math,Function,Promise];
  const watched=[Object,Array,String,Number,Boolean,JSON,Math,Promise,Object.prototype,Array.prototype,String.prototype,Number.prototype,Boolean.prototype,Function.prototype,Promise.prototype];
  const baseline=[];for(let i=0;i<watched.length;i++){const object=watched[i],names=ownKeys(object),rows=[];for(let j=0;j<names.length;j++)rows[j]=descriptors(object,names[j]);baseline[i]={names,rows,parent:proto(object)};}
  const data=(object,key)=>{if(!object)return undefined;const d=descriptors(object,key);return d?d.value:undefined;};
  return ()=>{for(let i=0;i<globals.length;i++)if(data(descriptors(globalScope,globalNames[i]),"value")!==globals[i])return false;for(let i=0;i<watched.length;i++){const object=watched[i],before=baseline[i],names=ownKeys(object);if(proto(object)!==before.parent||names.length!==before.names.length)return false;for(let j=0;j<names.length;j++){if(names[j]!==before.names[j])return false;const a=descriptors(object,names[j]),b=before.rows[j];if(!a||!same(data(a,"value"),data(b,"value"))||!same(data(a,"get"),data(b,"get"))||!same(data(a,"set"),data(b,"set"))||!same(data(a,"writable"),data(b,"writable"))||!same(data(a,"enumerable"),data(b,"enumerable"))||!same(data(a,"configurable"),data(b,"configurable")))return false;}}return true;};
}

// Native observation, OCR, marks and images preserve one session's capture authority.
function nativePerceptionBindings(call,encode,capture,emitImage,write,context){
  const {stringify,keys,clone,options,own,integer,pristine}=context;
  const publication=state=>({observationId:own(state,"observationId"),app:{pid:own(own(state,"app"),"pid")}});
  const show=context.emitOption;
  const writeState=context.writeState;
  let lastImageOptions={},previous;
  const imageKeys=["scale","maxLongEdge","maxPixels","format","quality"];
  const imageOptions=config=>{const image={};for(const key of imageKeys)if(config[key]!==undefined)image[key]=config[key];return image;};
  const observe=config=>({target:context.appTarget(),limit:config.limit??500,maxDepth:config.maxDepth??config.depth??14,includeBlockers:config.includeBlockers??false,includeMenuBar:config.includeMenuBar??false,requestWebAccessibility:true});
  const request=(config,extra={})=>({observe:observe(config),image:imageOptions(config),includeScreenshot:true,captureAuthority:false,...extra,...(config.windowId===undefined?{}:{windowId:config.windowId})});
  const format=(state,config={})=>{
    let text=`${state.app.name} (${state.app.bundleId||state.app.pid}) · snapshot ${state.observationId}\n`;
    for(let index=0;index<state.elements.length;index++){const row=state.elements[index];text+=`${"  ".repeat(row.depth)}[${index}] @${state.observationId}:${row.id} ${row.role||"unknown"}`;
      for(const key of ["title","description","value"])if(row[key]!==null&&row[key]!==undefined&&row[key]!=="")text+=` ${key}=${stringify(row[key])}`;
      if(row.actions.length)text+=` actions=${row.actions.join(",")}`;if(row.focused)text+=" focused";if(row.enabled===false)text+=" disabled";text+="\n";
    }
    if(context.production()){
      const lines=text.trimEnd().split("\n").slice(1),stable=lines.map(line=>line.replace(/@[^ ]+ /,""));
      if(previous&&!config.disableDiffing){
        const removed=previous.lines.filter((_,index)=>!stable.includes(previous.stable[index])).map(line=>`- ${line}`),added=lines.filter((_,index)=>!previous.stable.includes(stable[index])).map(line=>`+ ${line}`);
        text=removed.length||added.length?`Accessibility changes for ${state.app.name} (snapshot ${state.observationId}):\n${removed.concat(added).join("\n")}\n`:`No accessibility changes for ${state.app.name}. Snapshot ${state.observationId}.\n`;
      }
      previous={lines,stable};
    }
    if(state.authorityMode==="retained_elements_only")text+="[Read-only image: retained semantic elements only; coordinates and drag paths disabled.]\n";
    if(state.truncated)text+="[Tree truncated; narrow the observation.]\n";
    if(state.intervention?.requiresRequery)text+="[User intervention: wait for quiet and observe again.]\n";
    return text;
  };
  const readOptions=config=>({limit:config.limit??500,max_depth:config.maxDepth??config.depth??14,includeBlockers:config.includeBlockers??false,includeMenuBar:config.includeMenuBar??false,...(config.windowId===undefined?{}:{windowId:config.windowId})});
  const pairedImage=result=>{
    const metadata=own(result,"metadata"),observation=own(metadata,"observation"),bytes=own(result,"bytes"),mimeType=own(result,"mimeType"),handle=own(metadata,"imageHandle");
    if(!observation||typeof own(observation,"observationId")!=="string"||!bytes||typeof mimeType!=="string"||typeof handle!=="string")throw new Error("invalid_image: paired image metadata is incomplete");
    return {metadata,observation,bytes,mimeType,handle};
  };
  const acceptImage=(image,authority,config={})=>{
    const {metadata,observation}=image;
    context.remember(observation,{...metadata,authority:authority?own(observation,"observationId"):undefined});context.setReadOptions(readOptions(config));
  };
  const screenshot=async(input,explicit)=>{
    const trusted=pristine(),config=options(input,["emit","windowId",...imageKeys]);context.clear();
    try{const image=pairedImage(capture({nativePerceive:request(config,{captureAuthority:true})})),candidate=publication(image.observation),emitting=show(config);context.settleSafe(image.bytes);let witness=-1;if(emitting)witness=context.emitNativeImage(image.handle,true);else context.acceptNativeImage(image.handle);acceptImage(image,true,config);lastImageOptions=imageOptions(config);if(explicit&&trusted&&pristine())context.stage(candidate,!emitting,witness);return image.bytes;}
    catch(error){context.clear();context.invalidateImage();context.requireRead({});throw error;}
  };
  const app={
    async getAXState(input){
      const trusted=pristine(),config=options(input,["emit","disableDiffing","limit","maxDepth","depth","includeBlockers","includeMenuBar","windowId"]);if(!trusted)previous=undefined;
      const args={app:context.identity,limit:config.limit??500,max_depth:config.maxDepth??config.depth??14,includeBlockers:config.includeBlockers??false,includeMenuBar:config.includeMenuBar??false};
      if(config.windowId!==undefined)args.windowId=config.windowId;
      context.clear();try{const state=call("native.observe",args),candidate=publication(state);context.remember(state);context.setReadOptions(args);const text=format(state,config),emitting=show(config),witness=emitting?writeState(text):-1;if(trusted&&pristine())context.stage(candidate,!emitting,witness);else previous=undefined;return text;}catch(error){previous=undefined;context.clear();context.requireRead({});throw error;}
    },
    async getScreenshot(input){
      return screenshot(input,true);
    },
    async getAXStateAndScreenshot(input){
      const trusted=pristine(),config=options(input,["emit","disableDiffing","windowId",...imageKeys]),prior=trusted?previous:undefined;if(!trusted)previous=undefined;context.clear();
      try{const image=pairedImage(capture({nativePerceive:request(config)})),candidate=publication(image.observation),state=format(image.observation,config),output=context.settleSafe({state,screenshot:image.bytes}),emitting=show(config);let textWitness=-1,imageWitness=-1;if(emitting){textWitness=writeState(state);imageWitness=context.emitNativeImage(image.handle,true);}else context.acceptNativeImage(image.handle);acceptImage(image,false,config);lastImageOptions=imageOptions(config);if(trusted&&pristine()){if(emitting)context.stage(candidate,false,textWitness>=0&&imageWitness>=0?textWitness:-1,imageWitness);else context.stage(candidate,true);}else previous=undefined;return output;}
      catch(error){previous=prior;context.clear();context.invalidateImage();context.requireRead({});if(!String(error).includes("screen_recording_permission_required"))throw error;const fallback={emit:show(config)};for(const key of ["disableDiffing","windowId"])if(config[key]!==undefined)fallback[key]=config[key];return context.settleSafe({state:await app.getAXState(fallback)});}
    },
    async getPixel(x,y){
      let image=context.image();
      if(own(image,"imageHandle")){
        if(!context.imageValid())throw new Error("screenshot_required: the retained action image is no longer valid");
        if(own(image,"mimeType")!=="image/png")throw new Error("png_required: the retained action image is not PNG");
      }else if(!image||!context.imageValid()||own(image,"mimeType")!=="image/png"){
        await screenshot({...lastImageOptions,format:"png",emit:false},false);image=context.image();
      }
      if(!integer(x)||!integer(y))throw new TypeError("getPixel takes integer pixel coordinates");
      const width=own(image,"pixelWidth"),height=own(image,"pixelHeight");
      if(!integer(width)||!integer(height))throw new Error("invalid_image: retained image dimensions are unavailable");
      if(x<0||y<0||x>=width||y>=height)throw new RangeError(`(${x}, ${y}) is outside the ${width}x${height} screenshot`);
      const handle=own(image,"imageHandle"),pixel=call("native.pixel",handle?{nativeImageHandle:handle,x,y}:{app:stringify(context.appTarget()),x,y});
      const r=own(pixel,"r"),g=own(pixel,"g"),b=own(pixel,"b"),byte=value=>value.toString(16).padStart(2,"0");return context.settleSafe({...pixel,hex:`#${byte(r)}${byte(g)}${byte(b)}`});
    },
    async readText(input){
      const allowed=["emit","disableDiffing","windowId","level","languages","languageCorrection","minConfidence","region","imageRegion","includeWords","structure","maxLines","maxChars","minTextHeight","timeoutMs"];
      const trusted=pristine(),config=options(input,allowed),text={};for(const key of keys(config))if(!["emit","disableDiffing","windowId","region"].includes(key))text[key]=config[key];
      if(config.region!==undefined){const region=clone(config.region);text.imageRegion=Array.isArray(region)?{x:region[0],y:region[1],width:region[2],height:region[3]}:region;}
      context.clear();try{const result=call("native.perceive",request({...config,...lastImageOptions},{text,includeScreenshot:false})),candidate=publication(own(result,"observation"));
      const geometry=result.ocr.capture,width=geometry.returnedPixelWidth??geometry.imageWidth??geometry.pixelWidth,height=geometry.returnedPixelHeight??geometry.imageHeight??geometry.pixelHeight,sx=width/geometry.bounds.width,sy=height/geometry.bounds.height;
      context.remember(result.observation,{...geometry,pixelWidth:width,pixelHeight:height,pixelsPerPoint:sx,pixelsPerPointY:sy,observation:result.observation,actedSince:false});
      context.setReadOptions(readOptions(config));
      const mapped=box=>{const bounds=[(box.x-geometry.bounds.x)*sx,(box.y-geometry.bounds.y)*sy,box.width*sx,box.height*sy];return {bounds,center:[bounds[0]+bounds[2]/2,bounds[1]+bounds[3]/2]};};
      const lines=result.ocr.lines.map(row=>({...row,...mapped(row.bounds),...(row.words?{words:row.words.map(word=>({...word,...mapped(word.bounds)}))}:{})}));
      const structure=value=>{if(Array.isArray(value))return value.map(structure);if(!value||typeof value!=="object")return value;const result={};for(const key of keys(value))result[key]=key==="bounds"&&value[key]&&typeof value[key].x==="number"?mapped(value[key]).bounds:structure(value[key]);return result;};
      const output={windowId:geometry.windowId,coordinateSpace:"screenshot-pixels",lines,truncated:result.ocr.truncated,blankCapture:result.ocr.blankCapture,structure:structure(result.ocr.structure),timings:result.ocr.timings??{elapsedMs:result.ocr.elapsedMs}};
      const emitting=show(config),witness=emitting?context.writeObserved(stringify(output)):-1;context.rememberVisuals(result.observation,lines);const returned=context.settleSafe(output);if(trusted&&pristine())context.stage(candidate,!emitting,witness);return returned;}catch(error){context.clear();context.invalidateImage();context.requireRead({});throw error;}
    },
    async getMarks(input){
      const trusted=pristine(),config=options(input,["emit","windowId","maxMarks","minSize","sources","annotate","level","timeoutMs",...imageKeys]);
      const marks={};for(const key of ["maxMarks","minSize","sources","annotate","level","timeoutMs"])if(config[key]!==undefined)marks[key]=config[key];
      context.clear();let paired,list,image,plainObservation;
      try{
        if(config.annotate===false){
          const paired=call("native.perceive",request(config,{marks,includeScreenshot:false}));list=paired.marks;image=list.capture;
          const width=image.returnedPixelWidth??image.imageWidth??image.pixelWidth,height=image.returnedPixelHeight??image.imageHeight??image.pixelHeight;
          image={...image,pixelWidth:width,pixelHeight:height,pixelsPerPoint:width/image.bounds.width,pixelsPerPointY:height/image.bounds.height,observation:paired.observation,actedSince:false};
          plainObservation=paired.observation;
        }else{
          paired=pairedImage(capture({nativePerceive:request(config,{marks})}));list=own(paired.metadata,"marks");image=paired.metadata;
        }
        const sx=image.pixelWidth/image.bounds.width,sy=image.pixelHeight/image.bounds.height;
        const map=row=>{const bounds=[(row.bounds.x-image.bounds.x)*sx,(row.bounds.y-image.bounds.y)*sy,row.bounds.width*sx,row.bounds.height*sy];return {...row,bounds,center:[bounds[0]+bounds[2]/2,bounds[1]+bounds[3]/2]};};
        const mappedMarks=(list.marks??list.items).map(map),items=(list.items??list.marks).map(map);
        const output={...list,marks:mappedMarks,items,count:list.count??items.length,windowId:image.windowId,coordinateSpace:"screenshot-pixels"},returned=context.settleSafe(clone(output));
        const candidate=publication(paired?paired.observation:plainObservation),emitting=show(config);let textWitness=-1,imageWitness=-1;if(emitting){textWitness=context.writeObserved(stringify(output));if(paired)imageWitness=context.emitNativeImage(paired.handle,true);}else if(paired)context.acceptNativeImage(paired.handle);
        if(paired){const remembered={...image,mimeType:undefined};delete remembered.imageHandle;context.remember(paired.observation,remembered);context.setReadOptions(readOptions(config));}
        else {context.remember(plainObservation,image);context.setReadOptions(readOptions(config));}
        context.rememberVisuals(paired?paired.observation:plainObservation,returned.marks??returned.items);
        lastImageOptions=imageOptions(config);if(trusted&&pristine()){if(emitting){if(paired){if(textWitness>=0&&imageWitness>=0)context.stage(candidate,false,textWitness,imageWitness);}else context.stage(candidate,false,textWitness);}else context.stage(candidate,true);}return returned;
      }catch(error){context.clear();context.invalidateImage();context.requireRead({});throw error;}
    },
    async zoom(region,input){
      const config=options(input,["emit","windowId",...imageKeys]);
      region=clone(region);if(!Array.isArray(region)||region.length!==4||!region.every(Number.isFinite))throw new TypeError("zoom requires [x,y,width,height] in screenshot pixels");
      const image=context.image();if(!image)throw new Error("screenshot_required: capture before zoom");
      const args={imageRegion:{x:region[0],y:region[1],width:region[2],height:region[3]},imageSize:{width:image.pixelWidth,height:image.pixelHeight},windowId:config.windowId??image.windowId,image:imageOptions(config)};
      const result=capture({nativeZoom:args}),bytes=own(result,"bytes"),handle=own(own(result,"metadata"),"imageHandle");if(!bytes||typeof handle!=="string")throw new Error("invalid_image: zoom image metadata is incomplete");context.settleSafe(bytes);if(show(config))context.emitNativeImage(handle,true);else context.acceptNativeImage(handle);return bytes;
    },
  };
  return app;
}
