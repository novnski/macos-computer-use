function makeBrowserFiles(request,helpers){
  const {options,freeze,page}=helpers;
  const base64=bytes=>{const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';let result='';for(let index=0;index<bytes.length;index+=3){const value=(bytes[index]<<16)|((bytes[index+1]??0)<<8)|(bytes[index+2]??0);result+=alphabet[(value>>18)&63]+alphabet[(value>>12)&63]+(index+1<bytes.length?alphabet[(value>>6)&63]:'=')+(index+2<bytes.length?alphabet[value&63]:'=');}return result;};
  const prepare=input=>{
    const files=Array.isArray(input)?input:[input];
    if(files.length>100)throw new TypeError('file limit');
    return files.map(file=>{if(typeof file==='string')return file;if(!file||typeof file!=='object')throw new TypeError('file payload required');const {buffer,...value}=file;const config=options(value,['name','mimeType','lastModified']);if(!(buffer instanceof Uint8Array)&&!(buffer instanceof ArrayBuffer))throw new TypeError('file payload requires bytes');const data=buffer instanceof Uint8Array?buffer:new Uint8Array(buffer);if(data.length>500000)throw new TypeError('file payload exceeds bridge budget; pass a local path');return {...config,mimeType:config.mimeType??'application/octet-stream',base64:base64(data)};});
  };
  const set=async(target,input,config)=>{options(config,['timeout','timeoutMs','noWaitAfter']);const result=request('locator',{method:'setInputFiles',...target,args:[prepare(input)]});await helpers.pump();return result;};
  const arm=()=>request('locator',{method:'fileChooser',action:'arm'});
  const cancel=()=>request('locator',{method:'fileChooser',action:'cancel'});
  const chooser=data=>{
    const scope=data.frameId?[{id:data.frameId,deep:true}]:[];
    const state=request('frame_tree',{frame:scope}).frame;
    const target={backendNodeId:data.backendNodeId,loaderId:state.loaderId,frame:scope};
    return freeze({isMultiple:()=>data.mode==='selectMultiple',page,setFiles:(files,input)=>set(target,files,input),element:()=>helpers.element(target)});
  };
  return {set,arm,cancel,chooser};
}
