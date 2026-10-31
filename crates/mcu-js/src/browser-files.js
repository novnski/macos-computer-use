function makeBrowserFiles(request,helpers){
  const {options,freeze,page}=helpers;
  const prepare=(input,frame)=>{
    const files=Array.isArray(input)?input:[input],staged=[];
    if(files.length>100)throw new TypeError('file limit');
    try{return files.map(file=>{
      if(typeof file==='string')return file;
      if(!file||typeof file!=='object')throw new TypeError('file payload required');
      const {buffer,...value}=file,config=options(value,['name','mimeType','lastModified']);
      if(!(buffer instanceof Uint8Array)&&!(buffer instanceof ArrayBuffer))throw new TypeError('file payload requires bytes');
      const data=buffer instanceof Uint8Array?buffer:new Uint8Array(buffer),metadata=helpers.stageUpload({...config,mimeType:config.mimeType??'application/octet-stream',frame},data);
      staged.push(metadata.id);return {path:metadata.path,name:metadata.name,mimeType:metadata.mimeType,lastModified:metadata.lastModified};
    });}catch(error){if(staged.length)try{request('upload_discard',{ids:staged});}catch{}throw error;}
  };
  const set=async(target,input,config)=>{options(config,['timeout','timeoutMs','noWaitAfter']);const prepared=prepare(input,target.frame??[]);const result=await finishBrowserAction(request,request('locator',{method:'setInputFiles',...target,args:[prepared],defer:true}),{pump:helpers.pump,invalidate:helpers.invalidate});await helpers.pump();return result;};
  const arm=()=>request('locator',{method:'fileChooser',action:'arm'}),cancel=()=>request('locator',{method:'fileChooser',action:'cancel'});
  const chooser=data=>{
    const scope=data.frameId?[{id:data.frameId,deep:true}]:[],state=request('frame_tree',{frame:scope}).frame,target={backendNodeId:data.backendNodeId,loaderId:state.loaderId,frame:scope};
    return freeze({isMultiple:()=>data.mode==='selectMultiple',page,setFiles:(files,input)=>set(target,files,input),element:()=>helpers.element(target)});
  };
  return {set,arm,cancel,chooser};
}
