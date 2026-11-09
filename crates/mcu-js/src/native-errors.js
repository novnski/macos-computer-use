// Private facade helpers. The facade captures these before user code executes.
function nativeNormalizeError(error,own,bridgeCall){
    const code=own(own(error,"details"),"nativeCode");
    if(typeof code==="string"){
      let production=false;try{production=bridgeCall("native.configuration",{}).productionCompatibility===true;}catch{}
      const aliases={accessibility_not_allowed:"accessibility_permission_required",screen_recording_not_allowed:"screen_recording_permission_required",application_not_found:"app_not_running",application_ambiguous:"ambiguous_app",worker_ui_protected:"consent_denied"};
      error.code=production?(own(aliases,code)??code):code;
    }
    return error;

}
function nativeOutputFailure(own,put,string,ErrorType){
  return (failure,result)=>{
    const dispatched=own(result,"dispatched"),effect=own(result,"effect"),delivery=dispatched===true?"delivered_unverified":dispatched===false?"not_delivered":"unknown";
    const original=failure&&typeof failure==="object"?failure:new ErrorType(string(failure));
    const details=own(original,"details"),message=own(original,"message");
    put(original,"details",{...(details??{}),delivery,replay:false,requiresObservation:true,imageOutputFailed:true,...(typeof dispatched==="boolean"?{dispatched}:{}),...(effect===undefined?{}:{effect})});
    put(original,"message",`${typeof message==="string"?message:"image output failed"}; delivery=${delivery}; requiresObservation=true; replay=false; observe before deciding what to do`);
    return original;
  };
}

// Diagnose the existing signature refusal without logging any AX field value or changing authority.
function nativeCheckScreenshot(image,state,signature,parse,keys,own,error) {
  const prior=own(image,"observation");
  if(!prior)return;
  const acted=own(image,"actedSince")===true;
  const beforeSignature=signature(prior,acted),afterSignature=signature(state,acted);
  if(beforeSignature===afterSignature)return;
  let diagnostic="";
  try {
    const before=parse(beforeSignature),after=parse(afterSignature);
    const equal=(a,b,depth=0)=>{
      if(a===b)return true;
      if(depth>5||!a||!b||typeof a!=="object"||typeof b!=="object")return false;
      const names=keys(a);
      if(names.length!==keys(b).length)return false;
      for(let i=0;i<names.length;i++)if(!equal(own(a,names[i]),own(b,names[i]),depth+1))return false;
      return true;
    };
    const beforeRows=own(before,"2"),afterRows=own(after,"2");
    const countBefore=own(beforeRows,"length"),countAfter=own(afterRows,"length");
    const fields=["role","subrole","identifier","title","description","frame","value","focused"];
    let row=-1,changes="none";
    for(let i=0;i<countBefore&&i<countAfter;i++){
      const old=own(beforeRows,`${i}`),current=own(afterRows,`${i}`);
      if(equal(old,current))continue;
      row=i;changes="";
      for(let j=0;j<fields.length;j++)if(!equal(own(old,`${j}`),own(current,`${j}`)))changes+=`${changes?",":""}${fields[j]}`;
      break;
    }
    diagnostic=` (actedSince=${acted}, rows=${countBefore}/${countAfter}, firstRow=${row}, fields=${changes}, windowsChanged=${!equal(own(before,"1"),own(after,"1"))})`;
  } catch {}
  error(`screenshot_stale: app state changed; recapture before coordinate input; nothing sent${diagnostic}`);
}
