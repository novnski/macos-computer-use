// Request and Response views over captured CDP metadata. Each redirect hop is its own Request.
function makeBrowserNetworkObjects({requests,freeze,cdp,bytes,decode64,frame}){
  const requestObject=(id,data={})=>{
    let value=requests.get(id);if(value&&(data.method===undefined||value.url()===data.url))return value;const previous=value;if(previous)data.redirectedFrom=previous;
    const headers=data.headers??{};
    value=freeze({url:()=>data.url??'',method:()=>data.method??'GET',headers:()=>({...headers}),allHeaders:async()=>({...headers}),postData:()=>data.postData??null,postDataJSON:()=>data.postData?JSON.parse(data.postData):null,resourceType:()=>String(data.resourceType??'other').toLowerCase(),isNavigationRequest:()=>data.resourceType==='Document',failure:()=>data.failure??null,frame:()=>frame([{id:data.frameId,deep:true}]),response:async()=>data.response??null,existingResponse:()=>data.response??null,headerValue:async name=>browserHeaderValue(headers,name),headersArray:async()=>browserHeaderArray(headers),postDataBuffer:()=>typeof data.postData==='string'?bytes(data.postData):null,redirectedFrom:()=>data.redirectedFrom??null,redirectedTo:()=>data.redirectedTo??null,serviceWorker:()=>null,_data:data});if(previous)previous._data.redirectedTo=value;
    if(requests.size>=500)requests.delete(requests.keys().next().value);requests.set(id,value);return value;
  };
  const responseObject=(id,data,req)=>{
    const body=async()=>{if(data.redirectHop)throw new Error('response_body_unavailable: a redirect response has no retained body');const result=cdp('Network.getResponseBody',{requestId:id});return result.base64Encoded?decode64(result.body):bytes(result.body);};
    return freeze({url:()=>data.url,status:()=>data.status,statusText:()=>data.statusText,ok:()=>data.status>=200&&data.status<300,headers:()=>({...data.headers}),allHeaders:async()=>({...data.headers}),request:()=>req,frame:()=>req.frame(),body,text:async()=>new TextDecoder().decode(await body()),json:async()=>JSON.parse(new TextDecoder().decode(await body())),finished:async()=>null,fromServiceWorker:()=>data.fromServiceWorker===true,headerValue:async name=>browserHeaderValue(data.headers??{},name),headerValues:async name=>{const found=browserHeaderValue(data.headers??{},name);return found===null?[]:found.split('\n');},headersArray:async()=>browserHeaderArray(data.headers??{})});
  };
  return {requestObject,responseObject};
}
