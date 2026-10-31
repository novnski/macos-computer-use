function browserBindings(call, encode, capture, emitImage, write) {
  const parse=JSON.parse,stringify=JSON.stringify,freeze=Object.freeze,setPrototype=Object.setPrototypeOf;
  const keys=Object.keys,isArray=Array.isArray,integer=Number.isSafeInteger;
  const includes=Function.prototype.call.bind(Array.prototype.includes);
  const lower=Function.prototype.call.bind(String.prototype.toLowerCase);
  const contains=Function.prototype.call.bind(String.prototype.includes);
  const InputError=TypeError,ErrorType=Error;
  const options=(value,allowed)=>{
    const result=value===undefined?{}:parse(encode(value));
    if(!result||typeof result!=="object"||isArray(result))throw new InputError("options must be an object");
    const names=keys(result);for(let i=0;i<names.length;i++)if(!includes(allowed,names[i]))throw new InputError(`unsupported browser option: ${names[i]}`);
    return setPrototype(result,null);
  };
  const emit=(config)=>{if(config.emit!==undefined&&typeof config.emit!=="boolean")throw new InputError("emit must be boolean");return config.emit!==false;};
  const request=(handle,operation,params={})=>call("browser.request",{handle,operation,params});
  const capabilities=freeze({
    supported:freeze(["tabs","navigation","snapshot","find","locators","downloads","keyboard","clipboard","history","refActions","pngScreenshot","dialogs","logs","markDeliverable","nameSession"]),
    unavailable:freeze(["fullPlaywright","coordinates","recording","isolatedProfiles","crossOriginFrames"]),
  });
  const makeTab=info=>{
    let refs=[];
    let focusedRef;
    const target=value=>{
      const ref=typeof value==="number"&&integer(value)?refs[value]:value;
      if(typeof ref!=="string"||!includes(refs,ref))throw new ErrorType("stale_ref: snapshot this tab and use one of its current refs");
      return ref;
    };
    const action=(operation,value,params={})=>{
      const ref=target(value);refs=[];
      return request(info.handle,operation,{...params,ref});
    };
    const snapshot=config=>{
      const params={};if(config.limit!==undefined)params.limit=config.limit;
      const data=request(info.handle,"snapshot",params);
      refs=[];focusedRef=undefined;let text=`${data.title} · ${data.url}\nSnapshot ${data.snapshotId}\n`;
      for(let index=0;index<data.elements.length;index++){
        const row=data.elements[index];refs.push(row.ref);
        if(row.focused)focusedRef=row.ref;
        text+=`[${index}] ${row.ref} ${row.role} ${stringify(row.name)}${row.secure?" secure":row.value!==undefined?` value=${stringify(row.value)}`:""}${row.disabled?" disabled":""}${row.focused?" focused":""}\n`;
      }
      if(data.truncated)text+="[Partial snapshot: narrow the page or inspect another region.]\n";
      if(data.intervention?.requiresObservation)text+="[User input: wait for quiet and snapshot again before acting.]\n";
      return {...data,text};
    };
    const locator=(selector,index,filter)=>{
      const rows=()=>{const data=request(info.handle,"query",{selector,limit:1000});if(data.truncated)throw new ErrorType("locator_incomplete: narrow the selector");let matches=data.elements;if(filter!==undefined){const selected=[];for(let i=0;i<matches.length;i++)if(contains(matches[i].text,filter))selected.push(matches[i]);matches=selected;}if(index!==undefined){const chosen=index<0?matches.length+index:index;matches=matches[chosen]?[matches[chosen]]:[];}return matches;};
      const one=()=>{const matches=rows();if(matches.length!==1)throw new ErrorType(matches.length?"strict_mode_violation: locator matches multiple elements":"locator_not_found");return matches[0];};
      const mutate=(operation,params={})=>{const row=one();refs=[];return request(info.handle,operation,{ref:row.ref,...params});};
      const object={
        count:async()=>rows().length,
        allTextContents:async()=>rows().map(row=>row.text),
        textContent:async()=>one().text,innerText:async()=>one().text,inputValue:async()=>{const row=one();if(row.secure)throw new ErrorType("secure_field");return row.value??"";},
        isVisible:async()=>{const found=rows();if(found.length>1)throw new ErrorType("strict_mode_violation");return found.length===1&&found[0].visible;},
        isEnabled:async()=>!one().disabled,
        click:async input=>{options(input,[]);return mutate("click");},
        fill:async(text,input)=>{options(input,[]);if(typeof text!=="string")throw new InputError("fill expects text");return mutate("fill",{text});},
        type:async(text,input)=>{options(input,[]);if(typeof text!=="string")throw new InputError("type expects text");return mutate("type",{text});},
        press:async(key,input)=>{options(input,[]);return mutate("keypress",{key});},
        check:async()=>mutate("check"),uncheck:async()=>mutate("uncheck"),
        selectOption:async value=>{if(typeof value!=="string")throw new InputError("selectOption expects a value string");return mutate("select",{text:value});},
        scrollIntoViewIfNeeded:async()=>mutate("scroll"),
        download:async input=>{const config=options(input,["timeoutMs"]);return mutate("download",config);},
        first:()=>locator(selector,0,filter),last:()=>locator(selector,-1,filter),nth:value=>{if(!integer(value)||value<0)throw new InputError("nth expects a nonnegative integer");return locator(selector,value,filter);},
        filter:input=>{const config=options(input,["hasText"]);if(typeof config.hasText!=="string")throw new InputError("filter expects hasText string");return locator(selector,index,config.hasText);},
        waitFor:async input=>{const config=options(input,["state","timeout"]),state=config.state??"visible",timeout=config.timeout??10000;
          if(!includes(["visible","hidden","attached","detached"],state)||!integer(timeout)||timeout<1||timeout>30000)throw new InputError("invalid wait state/timeout");
          const started=Date.now();while(true){const found=rows();if(found.length>1)throw new ErrorType("strict_mode_violation");const present=found.length===1,visible=present&&found[0].visible;
            if(state==="attached"?present:state==="detached"?!present:state==="visible"?visible:!visible)return;
            if(Date.now()-started>=timeout)throw new ErrorType("wait_timeout");await new Promise(resolve=>setTimeout(resolve,100));}
        },
      };return freeze(setPrototype(object,null));
    };
    const query=(kind,value,input)=>{if(typeof value!=="string"||value.length>2000)throw new InputError("selector expects a bounded string");const config=options(input,kind==="role"?["name","exact"]:["exact"]);if(config.name!==undefined&&typeof config.name!=="string"||config.exact!==undefined&&typeof config.exact!=="boolean")throw new InputError("invalid selector options");return locator({kind,value,...config});};
    const tab={
      id:info.id,browserId:info.browserId,providerTabId:info.providerTabId,capabilities,
      async snapshot(input){const config=options(input,["emit","limit"]);const data=snapshot(config);if(emit(config))write(data.text);return data;},
      async getAXState(input){const config=options(input,["emit","limit","disableDiffing"]);const data=snapshot(config);if(emit(config))write(data.text);return data.text;},
      async find(query,input){
        if(typeof query!=="string"||query.length>500)throw new InputError("find expects a short text query");
        const config=options(input,["emit","limit"]),data=snapshot({limit:config.limit??500});const matches=[];
        for(let index=0;index<data.elements.length;index++){const row=data.elements[index];if(contains(lower(`${row.name} ${row.role}`),lower(query)))matches.push(row);}
        const result={matches,truncated:data.truncated,snapshotId:data.snapshotId};if(emit(config))write(stringify(result));return result;
      },
      async click(value){action("click",value);},
      async setValue(value,text){if(typeof text!=="string")throw new InputError("setValue expects text");action("fill",value,{text});},
      async fill(value,text){return tab.setValue(value,text);},
      async typeText(targetOrText,textOrInput){
        if(typeof textOrInput === "string")return action("type",targetOrText??focusedRef,{text:textOrInput});
        const config=options(textOrInput,["target"]);if(typeof targetOrText!=="string")throw new InputError("typeText expects text");return action("type",config.target??focusedRef,{text:targetOrText});
      },
      async pressKey(key,input){const config=options(input,["target"]);return action("keypress",config.target??focusedRef,{key});},
      async download(value,input){const config=options(input,["timeoutMs"]);return action("download",value,config);},
      async getAXStateAndScreenshot(input){const config=options(input,["emit"]);return {state:await tab.getAXState(config),screenshot:await tab.getScreenshot(config),atomic:false};},
      clipboard:freeze({readText:async()=>request(info.handle,"clipboard_read").text,writeText:async text=>request(info.handle,"clipboard_write",{text})}),
      async selectOption(value,text){if(typeof text!=="string")throw new InputError("selectOption expects an option value");action("select",value,{text});},
      async check(value){action("check",value);},async uncheck(value){action("uncheck",value);},
      async scrollIntoView(value){action("scroll",value);},
      async goto(url){if(typeof url!=="string")throw new InputError("goto expects a URL");refs=[];return request(info.handle,"goto",{url});},
      async back(){refs=[];return request(info.handle,"back");},async forward(){refs=[];return request(info.handle,"forward");},
      async reload(){refs=[];return request(info.handle,"reload");},async close(){refs=[];return request(info.handle,"close");},
      async title(){return request(info.handle,"info").tab.title??"";},async url(){return request(info.handle,"info").tab.url??"";},
      async markDeliverable(){return request(info.handle,"mark",{mode:"deliverable"});},async markHandoff(){return request(info.handle,"mark",{mode:"handoff"});},
      async getJsDialog(){return request(info.handle,"dialog").dialog;},
      async resolveDialog(id,accept,text){const params={id,accept};if(text!==undefined)params.text=text;return request(info.handle,"resolve_dialog",params);},
      async getScreenshot(input){const config=options(input,["emit"]);const image=capture({browserHandle:info.handle});if(emit(config))emitImage(image.bytes,"image/png");return image.bytes;},
      async screenshot(input){return tab.getScreenshot(input);},
      dev:freeze({logs:async()=>request(info.handle,"logs")}),
    };
    tab.playwright=freeze({locator:css=>query("css",css),getByRole:(role,input)=>query("role",role,input),getByText:(text,input)=>query("text",text,input),getByLabel:(text,input)=>query("label",text,input),getByPlaceholder:(text,input)=>query("placeholder",text,input),getByTestId:id=>query("testId",id),
      domSnapshot:()=>tab.getAXState({emit:false}),title:tab.title,url:tab.url,goto:tab.goto,goBack:tab.back,goForward:tab.forward,reload:tab.reload,close:tab.close,screenshot:tab.screenshot,
    });
    tab.dom_cua=freeze({get_visible_dom:()=>tab.snapshot({emit:false}),click:ref=>tab.click(ref),type:(ref,text)=>tab.setValue(ref,text),keypress:(ref,key)=>tab.pressKey(key,{target:ref}),scroll:ref=>tab.scrollIntoView(ref)});
    return freeze(setPrototype(tab,null));
  };
  const makeBrowser=info=>{
    const list=input=>{
      const config=options(input,["limit","offset"]);const data=request(info.handle,"list_tabs",config);
      const tabs=[];for(let index=0;index<data.tabs.length;index++){const tab=data.tabs[index];tabs.push({id:`${info.id}:${tab.id}`,providerTabId:String(tab.id),browserId:info.id,title:tab.title,url:tab.url,active:tab.active});}
      return {tabs,total:data.total,truncated:data.truncated};
    };
    const browser={id:info.id,name:info.name,capabilities,
      tabs:freeze({
        list:async input=>list(input).tabs,
        listPage:async input=>list(input),
        get:async id=>makeTab(call("browser.tab",{browser:info.handle,tabId:String(id)})),
        new:async input=>{
          const config=typeof input==="string"?{url:input}:options(input,["url"]);
          const result=request(info.handle,"new_tab",{url:config.url??"about:blank"});
          return makeTab(call("browser.tab",{browser:info.handle,tabId:String(result.tab.id)}));
        },
        selected:async()=>{const tabs=list().tabs;let active;for(let i=0;i<tabs.length;i++)if(tabs[i].active){if(active)throw new ErrorType("ambiguous_tab: choose an explicit tab id");active=tabs[i];}
          if(!active)throw new ErrorType("tab_not_found");return makeTab(call("browser.tab",{browser:info.handle,tabId:active.id}));},
      }),
      user:freeze({openTabs:async()=>list().tabs}),
      history:freeze({search:async input=>request(info.handle,"history",options(input,["queries","from","to","limit"]))}),
      async nameSession(name){return request(info.handle,"name_session",{name});},
    };
    return freeze(setPrototype(browser,null));
  };
  const getBrowser=async input=>{const args=typeof input==="string"?{id:input}:options(input,["id"]);return makeBrowser(call("browser.get",args));};
  return freeze({
    getBrowser,
    async listBrowsers(input){const config=options(input,["emit"]);const data=call("browser.list",{});if(emit(config))write(stringify(data));return data;},
    async listTabs(input){const config=options(input,["browser","emit","limit","offset"]);const browser=await getBrowser(config.browser);const args={};if(config.limit!==undefined)args.limit=config.limit;if(config.offset!==undefined)args.offset=config.offset;const data=await browser.tabs.list(args);if(emit(config))write(stringify(data));return data;},
    async getTab(id){if(typeof id!=="string")throw new InputError("getTab expects a listed tab id");const colon=id.lastIndexOf(":");const browser=await getBrowser(colon<0?undefined:{id:id.slice(0,colon)});return browser.tabs.get(id);},
    async createBrowserTab(input){const config=options(input,["browser","url"]);const browser=await getBrowser(config.browser);return browser.tabs.new({url:config.url??"about:blank"});},
    browsers:freeze({list:async()=>call("browser.list",{}),get:getBrowser,getDefault:()=>getBrowser()}),
  });
}
