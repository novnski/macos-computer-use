// Constructed before user code; app state and refs stay in closure-owned maps.
function nativeBindings(call, encode, capture, emitImage, write) {
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  const freeze = Object.freeze;
  const setPrototype = Object.setPrototypeOf;
  const own = Object.hasOwn;
  const keys = Object.keys;
  const isArray = Array.isArray;
  const finite = Number.isFinite;
  const integer = Number.isSafeInteger;
  const string = String;
  const ErrorType = Error;
  const InputError = TypeError;
  const get = Function.prototype.call.bind(Map.prototype.get);
  const set = Function.prototype.call.bind(Map.prototype.set);
  const includes = Function.prototype.call.bind(Array.prototype.includes);
  const join = Function.prototype.call.bind(Array.prototype.join);
  const repeat = Function.prototype.call.bind(String.prototype.repeat);
  const trim = Function.prototype.call.bind(String.prototype.trim);
  const lower = Function.prototype.call.bind(String.prototype.toLowerCase);
  const maximum=Math.max,round=Math.round;
  const entries = new Map();
  let count = 0;
  const clone = value => parse(encode(value));
  const error = message => { throw new ErrorType(message); };
  const options = (input, allowed) => {
    const value = input === undefined ? {} : parse(encode(input));
    if (!value || typeof value !== "object" || isArray(value)) throw new InputError("options must be an object");
    const names = keys(value);
    for (let index = 0; index < names.length; index++) {
      const key = names[index];
      if (!includes(allowed, key)) throw new InputError(`unsupported option: ${key}`);
    }
    return setPrototype(value, null);
  };
  const emitOption = value => {
    if (value.emit !== undefined && typeof value.emit !== "boolean") throw new InputError("emit must be boolean");
    return value.emit !== false;
  };
  const delivery = value => {
    if (value.foreground !== undefined && value.foreground !== "lease")
      throw new InputError("foreground must be 'lease'; background is the default");
    return value.foreground === "lease" ? "foreground_lease" : "background";
  };
  const supported = freeze([
    "getAXState", "getScreenshot", "click", "press", "setValue", "selectText",
    "insertText", "typeText", "pressKey", "performSecondaryAction", "getLastResult",
    "drag", "contextMenu", "waitFor", "getAXStateAndScreenshot", "background", "hover", "scroll", "getMenu", "invokeMenu", "getBlockers", "getWindows", "setWindowFrame", "raiseWindow", "activate", "quit",
  ]);
  const makeApp = identity => {
    let observed;
    let lastResult;
    let windows;
    const appTarget=()=>{
      if(lower(identity)==="frontmost")return {kind:"frontmost"};
      const pid=Number(identity);
      if(integer(pid)&&pid>0&&pid<=2147483647&&string(pid)===identity)return {kind:"pid",pid};
      return {kind:"query",query:identity};
    };
    const readWindows=()=>{windows=call("native.system.read",{kind:"app",target:appTarget()});return windows;};
    const systemAction=(kind,fields={})=>{
      if(!windows?.observationId)error("observation_required: call getWindows() and wait for quiet before a window action");
      const observationId=windows.observationId;windows=undefined;observed=undefined;lastResult=undefined;
      const result=call("native.system.action",{action:kind,observationId,...fields});lastResult=clone(result);return result;
    };
    const windowTarget=config=>{
      if(!windows?.observationId)error("observation_required: call getWindows() before a window action");
      const found=[];for(let i=0;i<windows.windows.length;i++){
        const row=windows.windows[i];if(config.windowId===undefined||row.id===string(config.windowId)||row.windowId===config.windowId)found.push(row);
      }
      if(found.length!==1||!found[0].actionable)error("ambiguous_window: choose one actionable window from getWindows()");
      return found[0];
    };
    const requireObservation = () => {
      if (!observed) error("observation_required: call getAXState() before acting; actions consume the preceding observation");
      return observed;
    };
    const targetId = target => {
      const state = requireObservation();
      if (typeof target === "number") {
        if (!integer(target) || target < 0 || !state.elements[target]) throw new InputError("element index is not in the current observation");
        return state.elements[target].id;
      }
      if (typeof target !== "string") throw new InputError("use an observed element index or qualified ref; coordinate/focused clicks are not implemented here");
      for (let index = 0; index < state.elements.length; index++) {
        const element = state.elements[index];
        if (target === `@${state.observationId}:${element.id}` || target === element.id) return element.id;
      }
      error("stale_ref: the ref does not belong to this app's current observation");
    };
    const action = (operation, fields, configuration) => {
      const state = requireObservation();
      const args = {operation, observationId: state.observationId, ...fields};
      if (configuration.waitForInputMs !== undefined) args.waitForInputMs = configuration.waitForInputMs;
      // Invalid input is checked before authority is retired. Any dispatched attempt,
      // including a refused/uncertain one, then requires an explicit new observation.
      encode(args);
      observed = undefined;
      lastResult = undefined;
      const result = call("native.action", args);
      lastResult = clone(result);
      // A successor is exposed for inspection, never silently substituted for the refs
      // the agent saw before this action. The next action requires getAXState again.
      return result;
    };
    const app = {
      capabilities: supported,
      async getAXState(input) {
        const config = options(input, ["emit", "disableDiffing", "limit", "maxDepth", "includeBlockers"]);
        const emit = emitOption(config);
        if (config.disableDiffing !== undefined && typeof config.disableDiffing !== "boolean") throw new InputError("disableDiffing must be boolean");
        observed = undefined;
        const args = {app: identity};
        if (config.limit !== undefined) args.limit = config.limit;
        if (config.maxDepth !== undefined) args.max_depth = config.maxDepth;
        if (config.includeBlockers !== undefined) args.includeBlockers = config.includeBlockers;
        const state = call("native.observe", args);
        let text = `${state.app.name} (${state.app.bundleId || state.app.pid}) · snapshot ${state.observationId}\n`;
        for (let index = 0; index < state.elements.length; index++) {
          const element = state.elements[index];
          text += `${repeat("  ", element.depth)}[${index}] @${state.observationId}:${element.id} ${element.role || "unknown"}`;
          if (element.title) text += ` ${stringify(element.title)}`;
          if (element.description) text += ` description=${stringify(element.description)}`;
          if (element.value !== null && element.value !== undefined) text += ` value=${stringify(element.value)}`;
          if (element.actions.length) text += ` actions=${join(element.actions, ",")}`;
          if (element.focused) text += " focused";
          if (element.enabled === false) text += " disabled";
          text += "\n";
        }
        if (state.truncated) text += "[Tree truncated; use a narrower observation.]\n";
        if (state.intervention?.requiresRequery) text += "[User intervention: wait for quiet and observe again before acting.]\n";
        if (emit) write(text);
        observed = state;
        return text;
      },
      async getScreenshot(input) {
        const config = options(input, ["emit", "windowId"]);
        const emit = emitOption(config);
        const args = {app: identity};
        if (config.windowId !== undefined) args.windowId = config.windowId;
        const image = capture(args);
        if (emit) emitImage(image.bytes, "image/png");
        return image.bytes;
      },
      async getAXStateAndScreenshot(input) {
        const config=options(input,["emit","windowId"]), show=emitOption(config);
        const state=await app.getAXState({emit:show});
        const screenshot=await app.getScreenshot(config);
        return {state,screenshot,atomic:false};
      },
      background(){},
      async contextMenu(target,input){const config=options(input,["foreground","waitForInputMs"]);return action("click",{elementId:targetId(target),button:"right",count:1,durationMs:0,delivery:delivery(config)},config);},
      async drag(from,to,input){
        const config=options(input,["foreground","waitForInputMs"]),state=requireObservation();
        const point=target=>{const id=targetId(target);for(let i=0;i<state.elements.length;i++){const row=state.elements[i];if(row.id===id&&row.frame)return {x:row.frame.x+row.frame.width/2,y:row.frame.y+row.frame.height/2};}error("pointer_frame_unavailable");};
        return action("drag",{points:[point(from),point(to)],delivery:delivery(config)},config);
      },
      async waitFor(condition,input){
        const config=options(input,["emit","timeoutMs"]),value=options(condition,["kind","state","match"]),match=options(value.match,["identifier","value","exact"]);
        if(value.kind!=="element"||typeof match.identifier!=="string"||!match.identifier||match.exact===false||!includes(["appears","disappears"],value.state))throw new InputError("waitFor currently requires an exact element identifier and appears/disappears");
        let requested=value.state==="disappears"?{kind:"element_absent",identifier:match.identifier}:match.value!==undefined?{kind:"element_value",identifier:match.identifier,equals:match.value}:{kind:"element_exists",identifier:match.identifier};
        const result=call("native.wait",{target:appTarget(),condition:requested,timeoutMs:config.timeoutMs??10000});
        observed=undefined;if(result.met)await app.getAXState({emit:false});if(emitOption(config))write(stringify(result));return {...result,matched:result.met};
      },
      async press(target, input) {
        const config = options(input, ["waitForInputMs"]);
        action("press", {elementId: targetId(target)}, config);
      },
      async click(target, input) {
        const config = options(input, ["foreground", "waitForInputMs", "mouseButton", "clickCount", "durationMs"]);
        const button = config.mouseButton === "primary" ? "left" : config.mouseButton === "secondary" ? "right" : config.mouseButton ?? "left";
        action("click", {elementId: targetId(target), button, count: config.clickCount ?? 1,
          durationMs: config.durationMs ?? 0, delivery: delivery(config)}, config);
      },
      async hover(target,input){const config=options(input,["foreground","waitForInputMs","durationMs"]);return action("hover",{elementId:targetId(target),durationMs:config.durationMs??0,delivery:delivery(config)},config);},
      async scroll(target,direction,pages=1,input){
        const config=options(input,["foreground","waitForInputMs"]);
        if(!includes(["up","down","left","right"],direction)||typeof pages!=="number"||!finite(pages)||pages<=0||pages>10)throw new InputError("scroll requires a direction and 0 < pages <= 10");
        const id=targetId(target);let dimension=500;
        const elements=requireObservation().elements;
        for(let i=0;i<elements.length;i++)if(elements[i].id===id&&elements[i].frame){dimension=(direction==="up"||direction==="down")?elements[i].frame.height:elements[i].frame.width;break;}
        return action("scroll",{elementId:id,direction,amount:maximum(1,round(dimension*pages)),delivery:delivery(config)},config);
      },
      async setValue(target, value, input) {
        const config = options(input, ["waitForInputMs"]);
        if (typeof value !== "string" && !(typeof value === "number" && finite(value))) throw new InputError("value must be a string or finite number");
        action("set_value", {elementId: targetId(target), text: string(value)}, config);
      },
      async selectText(target, text, input) {
        const config = options(input, ["waitForInputMs", "prefix", "suffix", "selectionType"]);
        const args = {elementId: targetId(target), text, selection: config.selectionType ?? "text"};
        if (config.prefix !== undefined) args.prefix = config.prefix;
        if (config.suffix !== undefined) args.suffix = config.suffix;
        action("select_text", args, config);
      },
      async insertText(target, text, input) {
        const config = options(input, ["waitForInputMs"]);
        action("insert_text", {elementId: targetId(target), text}, config);
      },
      async performSecondaryAction(target, name, input) {
        const config = options(input, ["waitForInputMs"]);
        const mapped = {AXPress: "press", AXIncrement: "increment", AXDecrement: "decrement"};
        if (typeof name !== "string" || !own(mapped, name)) throw new InputError("only AXPress/AXIncrement/AXDecrement are implemented");
        action("ax_action", {elementId: targetId(target), action: mapped[name]}, config);
      },
      async pressKey(key, input) {
        const config = options(input, ["foreground", "waitForInputMs", "durationMs"]);
        action("press_key", {key, durationMs: config.durationMs ?? 0, delivery: delivery(config)}, config);
      },
      async typeText(text, input) {
        const config = options(input, ["foreground", "waitForInputMs", "mode", "overwrite", "textRoute", "disableSubstitutions"]);
        const result = action("type_text", {text, mode: config.mode ?? "insert", overwrite: config.overwrite ?? false,
          textRoute: config.textRoute ?? "auto", disableSubstitutions: config.disableSubstitutions ?? false,
          delivery: delivery(config)}, config);
        return clone({typing: result.typing ?? null, substitutions: result.substitutions ?? null});
      },
      getLastResult() { return lastResult === undefined ? undefined : clone(lastResult); },
      async getMenu(input){
        const config=options(input,["menu","depth","emit"]);const args={app:identity};if(config.menu!==undefined)args.menu=config.menu;if(config.depth!==undefined)args.depth=config.depth;
        const result=call("native.menu.list",args);let text="";
        for(let i=0;i<result.items.length;i++){const item=result.items[i];text+=`${join(item.path," > ")}${item.enabled?"":" disabled"}${item.checked?" checked":""}\n`;}
        if(result.truncated)text+="[Menu list truncated.]\n";if(emitOption(config))write(text);return text;
      },
      async invokeMenu(path){
        const parts=typeof path==="string"?path.split(" > "):clone(path);
        if(!isArray(parts)||!parts.length)throw new InputError("invokeMenu requires an exact title path");
        observed=undefined;windows=undefined;lastResult=undefined;
        const result=call("native.menu.invoke",{app:identity,path:parts});lastResult=clone(result);return result;
      },
      async getBlockers(input){const config=options(input,["emit"]);const result=call("native.blockers",{app:identity});if(emitOption(config))write(stringify(result));return result.blockers;},
      async getWindows(input){const config=options(input,["emit"]);const result=readWindows();if(emitOption(config))write(stringify(result));return clone(result.windows);},
      async raiseWindow(input){const config=options(input,["windowId"]);const selected=windowTarget(config);return systemAction("raise",{windowId:selected.id});},
      async setWindowFrame(input,target){
        const frame=options(input,["x","y","width","height"]),config=options(target,["windowId"]),names=keys(frame);
        if(!names.length)throw new InputError("setWindowFrame requires position or size");
        for(let i=0;i<names.length;i++){const key=names[i];if(typeof frame[key]!=="number"||!finite(frame[key])||((key==="width"||key==="height")&&frame[key]<=0))throw new InputError("window frame values must be finite, with positive size");}
        let selected=windowTarget(config);const results=[];
        if(frame.x!==undefined||frame.y!==undefined)results.push(systemAction("move",{windowId:selected.id,x:frame.x??selected.bounds.X,y:frame.y??selected.bounds.Y}));
        if(frame.width!==undefined||frame.height!==undefined){
          if(!windows){if(results[0].confirmed!==true)error("window_move_unconfirmed: inspect the window before deciding whether to resize; the move is not replayed");const previous=selected;readWindows();selected=windowTarget({windowId:previous.id});if(selected.title!==previous.title)error("window_changed: observe before continuing; the move is not replayed");}
          results.push(systemAction("resize",{windowId:selected.id,width:frame.width??selected.bounds.Width,height:frame.height??selected.bounds.Height}));
        }
        return {results,requiresObservation:true};
      },
      async activate(){readWindows();return systemAction("activate");},
      async quit(input){const config=options(input,["force"]);if(config.force)throw new InputError("force quit is not supported");readWindows();return systemAction("quit");},
    };
    return freeze(setPrototype(app, null));
  };
  return freeze({
    async getActivity(input){const config=options(input,["limit"]);if(config.limit!==undefined&&(!integer(config.limit)||config.limit<1||config.limit>200))throw new InputError("activity limit must be 1 through 200");return call("native.activity",config);},
    computer:freeze({target:"mac",async launch_app(input){
      const config=options(input,["app"]);if(typeof config.app!=="string"||!config.app.startsWith("/")||!config.app.endsWith(".app"))throw new InputError("launch_app currently requires an absolute .app bundle path");
      const plan=call("native.system.read",{kind:"launch",bundlePath:config.app});if(!plan.observationId)error("launch_not_ready: inspect app state before retrying");
      return call("native.system.action",{action:"start",observationId:plan.observationId});
    }}),
    async getApp(identity) {
      if (typeof identity !== "string" || !trim(identity) || identity.length > 4096) throw new InputError("getApp expects an app name, bundle ID or pid");
      let app = get(entries, identity);
      if (!app) {
        if (count >= 64) error("app_limit: reset the JavaScript session before opening more app bindings");
        app = makeApp(identity);
        set(entries, identity, app);
        count++;
      }
      await app.getAXState();
      return app;
    },
  });
}
