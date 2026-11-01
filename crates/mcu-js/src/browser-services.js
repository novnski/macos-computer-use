function makeBrowserServices(request, info, tab, helpers) {
  const {options,freeze,setPrototype}=helpers;
  const api=value=>freeze(setPrototype(value,null));
  const effect=(operation,input,fields)=>request(operation,options(input,fields));
  const trace=api({start:async input=>effect("trace_start",input,["maxDurationMs","maxBytes","categories"]),stop:async()=>request("trace_stop"),status:async()=>request("trace_status")});
  const network=api({start:async input=>effect("network_start",input,["maxRequests"]),summary:async input=>effect("network_summary",input,["slowest","failed"]),stop:async input=>effect("network_stop",input,["slowest","failed"])});
  tab.dev={...tab.dev,trace,network};
  tab.recording=api({start:async input=>effect("recording_start",input,["maxDurationMs","fps","maxWidth"]),stop:async input=>effect("recording_stop",input,["keepFrames"]),status:async()=>request("recording_status")});
  const validate=items=>{if(!Array.isArray(items)||items.length>16)throw new TypeError("clipboard expects at most 16 items");for(const item of items){if(!item||!Array.isArray(item.entries)||!item.entries.length)throw new TypeError("clipboard entries required");const types=[];for(const entry of item.entries){if(!entry||typeof entry.mimeType!=="string"||!/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(entry.mimeType)||types.includes(entry.mimeType)||(typeof entry.text==="string")===(typeof entry.base64==="string"))throw new TypeError("distinct typed clipboard representations required");types.push(entry.mimeType);}}if(JSON.stringify(items).length>12*1024*1024)throw new TypeError("clipboard payload too large");return items;};
  tab.clipboard=api({read:async()=>request("clipboard_read_items").items,write:async items=>request("clipboard_write_items",{items:validate(items)}),readText:async()=>{const items=request("clipboard_read_items").items;for(const item of items)for(const entry of item.entries)if(entry.mimeType==="text/plain"&&typeof entry.text==="string")return entry.text;return "";},writeText:async text=>{if(typeof text!=="string")throw new TypeError("clipboard text must be a string");return request("clipboard_write_items",{items:validate([{entries:[{mimeType:"text/plain",text}]}])});}});
  tab.content=api({exportGsuite:async type=>request("content_export",{kind:"gsuite",type}),exportYouTubeTranscript:async()=>request("content_export",{kind:"youtube"})});
  const downloadMedia=async input=>effect("download_media",input,["ref","x","y","node_id","timeoutMs","selector","frame"]);
  const download=async input=>effect("download",input,["ref","timeoutMs"]);
  const waitForDownload=async input=>{
    const config=options(input,["timeout","timeoutMs"]),timeout=config.timeoutMs??config.timeout??30000;
    if(!Number.isInteger(timeout)||timeout<1||timeout>120000)throw new TypeError("download timeout must be 1..120000ms");
    const armed=request("download_arm",{timeoutMs:timeout});let id=armed.id;const started=Date.now();
    try{for(;;){await new Promise(resolve=>setTimeout(resolve,25));const result=request("download_poll",{id});if(result.pending){if(Date.now()-started>=timeout)throw new Error("download_timeout: observe before deciding what happened; do not replay");continue;}id=undefined;let deleted=false;
      const objectAction=(action,params={})=>request("download_artifact",{id:result.artifactId,action,...params});
      const saved=api({url:()=>result.url,suggestedFilename:()=>result.filename,page:()=>tab.playwright,
        path:async()=>{if(deleted)throw new Error("download_deleted");return objectAction("status").path;},failure:async()=>{objectAction("status");return null;},cancel:async()=>{objectAction("status");},
        delete:async()=>{if(!deleted)objectAction("delete");deleted=true;},saveAs:async path=>{if(deleted)throw new Error("download_deleted");if(typeof path!=="string")throw new TypeError("saveAs expects a path");return objectAction("save_as",{path});},
        createReadStream:async()=>{if(deleted)throw new Error("download_deleted");let offset=0,closed=false;const stream={destroy(){closed=true;return stream;},async *[Symbol.asyncIterator](){while(!closed){const part=objectAction("read",{offset,length:65536});offset+=part.bytes.length;if(part.bytes.length)yield new Uint8Array(part.bytes);if(part.eof){closed=true;break;}}}};return stream;}
      });return saved;
    }}finally{if(id!==undefined)try{request("download_cancel",{id});}catch{}}
  };
  return {downloadMedia,download,waitForDownload};
}
