// Top-level compatibility services: policy and IO stay behind the Rust engine.
function nativeServicesBindings(call,encode,write,helpers){
  const {options,emitOption,appTarget}=helpers,parse=JSON.parse,stringify=JSON.stringify,keys=Object.keys,freeze=Object.freeze;
  const clone=value=>parse(encode(value));
  const show=(value,config)=>{if(emitOption(config))write(stringify(value));return value;};
  const withoutEmit=config=>{const result={};for(const key of keys(config))if(key!=="emit")result[key]=config[key];return result;};
  const structured=(action,args)=>call("native.structured",{action,args});
  const workflow=(action,args={})=>call("native.saved_workflow",{action,...args});
  const menuExtras=(config={})=>{const args={kind:"menu_extras",includeMenus:config.includeMenus??false,limit:config.limit??200};if(config.app!==undefined)args.target=appTarget(config.app);return call("native.desktop.read",args);};
  const find=match=>{
    const query=options(match,["app","bundleId","pid","title","description","identifier"]);
    if((query.app!==undefined)+(query.bundleId!==undefined)+(query.pid!==undefined)>1)throw new TypeError("match takes one of app, bundleId or pid");
    const owner=query.pid!==undefined?`${query.pid}`:query.bundleId??query.app,list=menuExtras(owner===undefined?{}:{app:owner}),found=[];
    for(let i=0;i<list.items.length;i++){const row=list.items[i];let hit=true;for(const key of ["title","description","identifier"])if(query[key]!==undefined&&row[key]!==query[key])hit=false;if(query.bundleId!==undefined&&row.owner.bundleId!==query.bundleId)hit=false;if(query.pid!==undefined&&row.owner.pid!==query.pid)hit=false;if(hit)found.push(row);}
    if(found.length!==1)throw new Error(`ambiguous_menu_extra: expected one exact match; found ${found.length}`);
    return {listId:list.listId,itemId:found[0].itemId};
  };
  const services={
    async launch(identity,input){const config=options(input,["open","placement","onAgentDesk","summary"]);return call("native.start_app",{app:identity,...config});},
    async getActivity(input){const config=options(input,["limit","emit"]),result=call("native.activity",{limit:config.limit??50});return show(result,config);},
    keepDisplayAwake(display=true){if(typeof display!=="boolean")throw new TypeError("keepDisplayAwake takes a boolean");return call("native.keep_awake",{display});},
    async getLayout(input){const config=options(input,["emit","limit"]),layout=call("native.desktop.read",{kind:"topology",limit:config.limit??200});layout.placements=call("native.placement_status",{});return show(layout,config);},
    async waitFor(conditions,input){const config=options(input,["app","emit","mode","timeoutMs","recheckMs","observe","limit","depth","format"]),args={...withoutEmit(config),conditions:Array.isArray(conditions)?clone(conditions):[clone(conditions)]};return show(call("native.public_wait",args),config);},
    async agentDesk(input){const args=options(input,["action","app","windowId","width","height","hiDPI","force","summary"]);if(args.app!==undefined){args.target=appTarget(args.app);delete args.app;}delete args.summary;return call("native.agent_desk",args);},
    systemUI:freeze({
      async menuExtras(input){const config=options(input,["emit","disableDiffing","app","includeMenus","limit"]);return show(menuExtras(config),config);},
      async openMenuExtra(match,input){const config=options(input,["emit","disableDiffing","action"]);return show(call("native.desktop.action",{...find(match),operation:"open",action:config.action??"AXPress",route:"open_menu",path:[]}),config);},
      async selectMenuExtra(match,path,input){const config=options(input,["emit","disableDiffing","route"]);return show(call("native.desktop.action",{...find(match),operation:"select",action:"AXPress",route:config.route??"open_menu",path:clone(path)}),config);},
      async notifications(input){const config=options(input,["emit","disableDiffing","limit"]);return show(call("native.desktop.read",{kind:"notifications",limit:config.limit??20}),config);},
      async dock(input){const config=options(input,["emit","disableDiffing"]);return show(call("native.desktop.read",{kind:"dock"}),config);},
    }),
    shortcuts:freeze({
      async list(input){const config=options(input,["folders","emit"]);return show(structured("shortcuts",withoutEmit(config)),config);},
      async run(name,input){const config=options(input,["emit","text","json","files","outputPath","outputType","timeoutMs","maxOutputBytes","summary"]);return show(structured("shortcut_run",{name,...withoutEmit(config)}),config);},
      async appActions(app,input){const config=options(input,["emit","includeHidden"]),args=withoutEmit(config);if(app!==undefined)args.app=app;return show(structured("app_actions",args),config);},
    }),
    async runScript(app,script,input){const config=options(input,["emit","language","timeoutMs","maxOutputBytes","allowAutomationPrompt","summary"]),args={app,script,...withoutEmit(config)};let result;try{result=structured("script_run",args);}catch(error){if(!String(error).includes("app_not_running"))throw error;await services.launch(app);result=structured("script_run",args);}return show(result,config);},
    workflows:freeze({
      async record(name,input){const config=options(input,["description","keepValues","overwrite"]);return workflow("record",{name,...config});},
      async stop(input){return workflow("stop",options(input,["save","overwrite"]));},
      async cancel(){return workflow("cancel");},
      async status(){return workflow("status");},
      async list(){return workflow("list").workflows;},
      async get(name){return workflow("load",{name});},
      async remove(name){return workflow("delete",{name});},
      async run(name,params={},input){const config=options(input,["emit","saveCache","useCache","stepTimeoutMs","fromStep","summary"]);return show(workflow("run",{name,params:clone(params),...withoutEmit(config)}),config);},
      async demonstrate(app,name,input){return workflow("demonstrate",{app,name,...options(input,["timeoutMs","description","keepValues","overwrite","save","title","explanation","summary"])});},
    }),
    async teach(app,steps,input){const config=options(input,["capture","summary","emit"]),result=call("native.teach",{app,steps:clone(steps),...withoutEmit(config)});if(emitOption(config)){write(`Teach ${result.status}: ${result.completed}/${result.total} steps${result.exitedAtStep?`, the user exited at step ${result.exitedAtStep}`:""}.${result.state?`\n${result.state.text}`:""}`);try{helpers.deliverImages(result).commit();}catch(error){const failure=helpers.outputFailure(error,result);failure.details.teach=clone(result);throw failure;}}return result;},
  };
  return freeze(services);
}
