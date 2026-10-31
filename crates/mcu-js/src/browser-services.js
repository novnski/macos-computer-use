function makeBrowserServices(request, info, tab, helpers) {
  const {options,freeze,setPrototype}=helpers;
  const api=value=>freeze(setPrototype(value,null));
  const effect=(operation,input,fields)=>request(operation,options(input,fields));
  const trace=api({start:async input=>effect("trace_start",input,["maxDurationMs","maxBytes","categories"]),stop:async()=>request("trace_stop"),status:async()=>request("trace_status")});
  const network=api({start:async input=>effect("network_start",input,["maxRequests"]),summary:async input=>effect("network_summary",input,["slowest","failed"]),stop:async input=>effect("network_stop",input,["slowest","failed"])});
  tab.dev={...tab.dev,trace,network};
  tab.recording=api({start:async input=>effect("recording_start",input,["maxDurationMs","fps","maxWidth"]),stop:async input=>effect("recording_stop",input,["keepFrames"]),status:async()=>request("recording_status")});
  const validate=items=>{if(!Array.isArray(items)||items.length>16)throw new TypeError("clipboard expects at most 16 items");for(const item of items){if(!item||!Array.isArray(item.entries)||!item.entries.length)throw new TypeError("clipboard entries required");const types=[];for(const entry of item.entries){if(!entry||typeof entry.mimeType!=="string"||!/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(entry.mimeType)||types.includes(entry.mimeType)||(typeof entry.text==="string")===(typeof entry.base64==="string"))throw new TypeError("distinct typed clipboard representations required");types.push(entry.mimeType);}}if(JSON.stringify(items).length>12*1024*1024)throw new TypeError("clipboard payload too large");return items;};
  tab.clipboard=api({...tab.clipboard,read:async()=>request("clipboard_read_items").items,write:async items=>request("clipboard_write_items",{items:validate(items)})});
  tab.content=api({exportGsuite:async type=>request("content_export",{kind:"gsuite",type}),exportYouTubeTranscript:async()=>request("content_export",{kind:"youtube"})});
  const downloadMedia=async input=>effect("download_media",input,["ref","x","y","node_id","timeoutMs","selector","frame"]);
  const download=async input=>effect("download",input,["ref","timeoutMs"]);
  return {downloadMedia,download};
}
