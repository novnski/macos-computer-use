// The registry supplied by browserBindings contains actual task-selected/created Page objects.
// It never represents all pages or cookies in the user's Chrome profile as task-owned state.
function makeBrowserContext(helpers) {
  const {freeze,guardCallback,options}=helpers;
  const listeners=new Map(),waiters=new Set(),announced=new WeakSet();
  let closed=false,defaultTimeout=10000,defaultNavigationTimeout=10000;
  const check=()=>{if(closed)throw new Error('browser_context_closed');helpers.check();};
  const matches=(name)=>{if(!['page','close'].includes(name))throw new TypeError('unsupported context event');};
  const remove=(name,callback)=>{listeners.set(name,(listeners.get(name)??[]).filter(entry=>entry.original!==callback));return context;};
  const add=(name,callback,once=false)=>{check();matches(name);if(typeof callback!=='function')throw new TypeError('context listener requires callback');const entries=listeners.get(name)??[];entries.push({original:callback,callback:guardCallback(callback),once});listeners.set(name,entries);return context;};
  const emit=async(name,value)=>{
    for(const entry of [...(listeners.get(name)??[])]) {
      if(entry.once)remove(name,entry.original);
      try{await entry.callback(value);}catch(error){if(/background_work_refused/.test(String(error))){remove(name,entry.original);continue;}throw error;}
    }
    for(const waiter of [...waiters])if(waiter.name===name&&(!waiter.predicate||await waiter.predicate(value))){waiters.delete(waiter);waiter.done(value);}
  };
  const created=async page=>{
    if(announced.has(page))return;
    announced.add(page);page.setDefaultTimeout(defaultTimeout);page.setDefaultNavigationTimeout(defaultNavigationTimeout);
    await emit('page',page);
  };
  const waitForEvent=async(name,input={})=>{
    check();matches(name);const config=typeof input==='function'?{predicate:input}:input;
    options({...config,predicate:undefined},['timeout','timeoutMs']);
    const timeout=config.timeoutMs??config.timeout??defaultTimeout;
    if(!Number.isInteger(timeout)||timeout<0||timeout>30000)throw new TypeError('invalid context event timeout');
    let finished=false,result;
    const waiter={name,predicate:config.predicate?guardCallback(config.predicate):undefined,done:value=>{result=value;finished=true;}};waiters.add(waiter);
    const deadline=timeout===0?Infinity:Date.now()+timeout;
    try{while(!finished&&Date.now()<=deadline){await new Promise(resolve=>setTimeout(resolve,20));helpers.check();}if(!finished)throw new Error('wait_timeout');return result;}
    finally{waiters.delete(waiter);}
  };
  const context={
    pages:()=>{check();return helpers.pages().slice();},
    newPage:async()=>{check();const page=await helpers.newPage();await created(page);return page;},
    browser:()=>{check();return helpers.browser();},
    close:async input=>{if(closed)return;options(input,['reason']);check();await helpers.close();closed=true;await emit('close',context);listeners.clear();},
    on:(name,callback)=>add(name,callback),once:(name,callback)=>add(name,callback,true),addListener:(name,callback)=>add(name,callback),off:remove,removeListener:remove,
    removeAllListeners:async name=>{check();if(name===undefined)listeners.clear();else listeners.delete(name);},waitForEvent,
    setDefaultTimeout:value=>{check();if(!Number.isInteger(value)||value<0||value>30000)throw new TypeError('invalid timeout');defaultTimeout=value;for(const page of helpers.pages())page.setDefaultTimeout(value);},
    setDefaultNavigationTimeout:value=>{check();if(!Number.isInteger(value)||value<0||value>30000)throw new TypeError('invalid timeout');defaultNavigationTimeout=value;for(const page of helpers.pages())page.setDefaultNavigationTimeout(value);},
  };
  return {context:freeze(Object.setPrototypeOf(context,null)),created};
}
