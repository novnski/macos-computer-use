// Native observation, OCR, marks and images preserve one session's capture authority.
function nativePerceptionBindings(call,encode,capture,emitImage,write,context){
  const stringify=JSON.stringify,keys=Object.keys,clone=context.clone,options=context.options;
  const show=context.emitOption;
  const writeState=write.state??write;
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
    if(state.truncated)text+="[Tree truncated; narrow the observation.]\n";
    if(state.intervention?.requiresRequery)text+="[User intervention: wait for quiet and observe again.]\n";
    return text;
  };
  const readOptions=config=>({limit:config.limit??500,max_depth:config.maxDepth??config.depth??14,includeBlockers:config.includeBlockers??false,includeMenuBar:config.includeMenuBar??false,...(config.windowId===undefined?{}:{windowId:config.windowId})});
  const acceptImage=(result,authority,config={})=>{
    const metadata=result.metadata;
    if(metadata.observation){context.remember(metadata.observation,{...metadata,authority:authority?metadata.observation.observationId:undefined});context.setReadOptions(readOptions(config));}
    return result;
  };
  const app={
    async getAXState(input){
      const config=options(input,["emit","disableDiffing","limit","maxDepth","depth","includeBlockers","includeMenuBar","windowId"]);
      const args={app:context.identity,limit:config.limit??500,max_depth:config.maxDepth??config.depth??14,includeBlockers:config.includeBlockers??false,includeMenuBar:config.includeMenuBar??false};
      if(config.windowId!==undefined)args.windowId=config.windowId;
      context.clear();const state=call("native.observe",args);context.remember(state);context.setReadOptions(args);const text=format(state,config);if(show(config))writeState(text);return text;
    },
    async getScreenshot(input){
      const config=options(input,["emit","windowId",...imageKeys]);context.clear();
      let result;try{result=acceptImage(capture({nativePerceive:request(config,{captureAuthority:true})}),true,config);}catch(error){context.invalidateImage();throw error;}
      lastImageOptions=imageOptions(config);
      if(show(config))emitImage(result.bytes,result.mimeType);return result.bytes;
    },
    async getAXStateAndScreenshot(input){
      const config=options(input,["emit","disableDiffing","windowId",...imageKeys]);context.clear();
      try{const result=acceptImage(capture({nativePerceive:request(config)}),false,config),state=format(result.metadata.observation,config);lastImageOptions=imageOptions(config);if(show(config)){writeState(state);emitImage(result.bytes,result.mimeType);}return {state,screenshot:result.bytes};}
      catch(error){context.invalidateImage();if(!String(error).includes("screen_recording_permission_required"))throw error;const fallback={emit:show(config)};for(const key of ["disableDiffing","windowId"])if(config[key]!==undefined)fallback[key]=config[key];return {state:await app.getAXState(fallback)};}
    },
    async getPixel(x,y){
      let image=context.image();if(!image||!context.imageValid()||image.mimeType!=="image/png"){await app.getScreenshot({...lastImageOptions,format:"png",emit:false});image=context.image();}
      if(!Number.isSafeInteger(x)||!Number.isSafeInteger(y))throw new TypeError("getPixel takes integer pixel coordinates");
      if(x<0||y<0||x>=image.pixelWidth||y>=image.pixelHeight)throw new RangeError(`(${x}, ${y}) is outside the ${image.pixelWidth}x${image.pixelHeight} screenshot`);
      const pixel=call("native.pixel",{app:stringify(context.appTarget()),x,y});
      const byte=value=>value.toString(16).padStart(2,"0");return {...pixel,hex:`#${byte(pixel.r)}${byte(pixel.g)}${byte(pixel.b)}`};
    },
    async readText(input){
      const allowed=["emit","disableDiffing","windowId","level","languages","languageCorrection","minConfidence","region","imageRegion","includeWords","structure","maxLines","maxChars","minTextHeight","timeoutMs"];
      const config=options(input,allowed),text={};for(const key of keys(config))if(!["emit","disableDiffing","windowId","region"].includes(key))text[key]=config[key];
      if(config.region!==undefined){const region=clone(config.region);text.imageRegion=Array.isArray(region)?{x:region[0],y:region[1],width:region[2],height:region[3]}:region;}
      context.clear();let result;try{result=call("native.perceive",request({...config,...lastImageOptions},{text,includeScreenshot:false}));}catch(error){context.invalidateImage();throw error;}
      const geometry=result.ocr.capture,width=geometry.returnedPixelWidth??geometry.imageWidth??geometry.pixelWidth,height=geometry.returnedPixelHeight??geometry.imageHeight??geometry.pixelHeight,sx=width/geometry.bounds.width,sy=height/geometry.bounds.height;
      context.remember(result.observation,{...geometry,pixelWidth:width,pixelHeight:height,pixelsPerPoint:sx,pixelsPerPointY:sy,observation:result.observation,actedSince:false});
      context.setReadOptions(readOptions(config));
      const mapped=box=>{const bounds=[(box.x-geometry.bounds.x)*sx,(box.y-geometry.bounds.y)*sy,box.width*sx,box.height*sy];return {bounds,center:[bounds[0]+bounds[2]/2,bounds[1]+bounds[3]/2]};};
      const lines=result.ocr.lines.map(row=>({...row,...mapped(row.bounds),...(row.words?{words:row.words.map(word=>({...word,...mapped(word.bounds)}))}:{})}));
      const structure=value=>{if(Array.isArray(value))return value.map(structure);if(!value||typeof value!=="object")return value;const result={};for(const key of keys(value))result[key]=key==="bounds"&&value[key]&&typeof value[key].x==="number"?mapped(value[key]).bounds:structure(value[key]);return result;};
      const output={windowId:geometry.windowId,coordinateSpace:"screenshot-pixels",lines,truncated:result.ocr.truncated,blankCapture:result.ocr.blankCapture,structure:structure(result.ocr.structure),timings:result.ocr.timings??{elapsedMs:result.ocr.elapsedMs}};
      if(show(config))write(stringify(output));return output;
    },
    async getMarks(input){
      const config=options(input,["emit","windowId","maxMarks","minSize","sources","annotate","level","timeoutMs",...imageKeys]);
      const marks={};for(const key of ["maxMarks","minSize","sources","annotate","level","timeoutMs"])if(config[key]!==undefined)marks[key]=config[key];
      context.clear();let result,list,image;
      try{
        if(config.annotate===false){
          const paired=call("native.perceive",request(config,{marks,includeScreenshot:false}));list=paired.marks;image=list.capture;
          const width=image.returnedPixelWidth??image.imageWidth??image.pixelWidth,height=image.returnedPixelHeight??image.imageHeight??image.pixelHeight;
          image={...image,pixelWidth:width,pixelHeight:height,pixelsPerPoint:width/image.bounds.width,pixelsPerPointY:height/image.bounds.height,observation:paired.observation,actedSince:false};
          context.remember(paired.observation,image);context.setReadOptions(readOptions(config));
        }else{
          result=acceptImage(capture({nativePerceive:request(config,{marks})}),false,config);list=result.metadata.marks;image=result.metadata;
          context.remember(image.observation,{...image,mimeType:undefined});
        }
      }catch(error){context.invalidateImage();throw error;}
      lastImageOptions=imageOptions(config);
      const sx=image.pixelWidth/image.bounds.width,sy=image.pixelHeight/image.bounds.height;
      const map=row=>{const bounds=[(row.bounds.x-image.bounds.x)*sx,(row.bounds.y-image.bounds.y)*sy,row.bounds.width*sx,row.bounds.height*sy];return {...row,bounds,center:[bounds[0]+bounds[2]/2,bounds[1]+bounds[3]/2]};};
      const mappedMarks=(list.marks??list.items).map(map),items=(list.items??list.marks).map(map);
      const output={...list,marks:mappedMarks,items,count:list.count??items.length,windowId:image.windowId,coordinateSpace:"screenshot-pixels"};
      if(show(config)){write(stringify(output));if(result)emitImage(result.bytes,result.mimeType);}return clone(output);
    },
    async zoom(region,input){
      const config=options(input,["emit","windowId",...imageKeys]);
      region=clone(region);if(!Array.isArray(region)||region.length!==4||!region.every(Number.isFinite))throw new TypeError("zoom requires [x,y,width,height] in screenshot pixels");
      const image=context.image();if(!image)throw new Error("screenshot_required: capture before zoom");
      const args={imageRegion:{x:region[0],y:region[1],width:region[2],height:region[3]},imageSize:{width:image.pixelWidth,height:image.pixelHeight},windowId:config.windowId??image.windowId,image:imageOptions(config)};
      const result=capture({nativeZoom:args});if(show(config))emitImage(result.bytes,result.mimeType);return result.bytes;
    },
  };
  return app;
}
