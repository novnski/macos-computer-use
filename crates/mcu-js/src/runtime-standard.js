function makeRuntimeStandard({Buffer,guard,process,inspect}) {
  class EventEmitter {
    constructor() { this.events=new Map();this.maximum=10; }
    on(event,callback) { const entries=this.events.get(event)||[];entries.push({callback,run:guard(callback),once:false});this.events.set(event,entries);return this; }
    addListener(event,callback) { return this.on(event,callback); }
    once(event,callback) { this.on(event,callback);this.events.get(event).at(-1).once=true;return this; }
    prependListener(event,callback) { this.on(event,callback);this.events.get(event).unshift(this.events.get(event).pop());return this; }
    prependOnceListener(event,callback) { this.prependListener(event,callback);this.events.get(event)[0].once=true;return this; }
    emit(event,...args) { const entries=(this.events.get(event)||[]).slice();if(event==="error"&&!entries.length)throw args[0];for(const entry of entries){if(entry.once)this.off(event,entry.callback);entry.run.apply(this,args);}return !!entries.length; }
    off(event,callback) { const entries=this.events.get(event)||[];const index=entries.findLastIndex(entry=>entry.callback===callback);if(index>=0)entries.splice(index,1);if(!entries.length)this.events.delete(event);return this; }
    removeListener(event,callback) { return this.off(event,callback); }
    removeAllListeners(event) { if(arguments.length)this.events.delete(event);else this.events.clear();return this; }
    listeners(event) { return (this.events.get(event)||[]).map(entry=>entry.callback); }
    rawListeners(event) { return (this.events.get(event)||[]).map(entry=>entry.run); }
    listenerCount(event,callback) { return (this.events.get(event)||[]).filter(entry=>!callback||entry.callback===callback).length; }
    eventNames() { return [...this.events.keys()]; }
    setMaxListeners(value) { this.maximum=value;return this; }
    getMaxListeners() { return this.maximum; }
  }
  EventEmitter.EventEmitter=EventEmitter;EventEmitter.defaultMaxListeners=10;
  EventEmitter.listenerCount=(emitter,event)=>emitter.listenerCount(event);
  EventEmitter.once=(emitter,event)=>new Promise((done,fail)=>{emitter.once(event,(...args)=>{emitter.off("error",fail);done(args);});if(event!=="error")emitter.once("error",fail);});
  const equal=(a,b,seen=new Map())=>{
    if(Object.is(a,b))return true;if(a===null||b===null||typeof a!=="object"||typeof b!=="object")return false;
    if(Object.getPrototypeOf(a)!==Object.getPrototypeOf(b))return false;
    if(a instanceof Date)return a.getTime()===b.getTime();if(a instanceof RegExp)return String(a)===String(b);
    if(seen.get(a)===b)return true;seen.set(a,b);
    if(a instanceof Map)return a.size===b.size&&[...a].every(([key,value])=>b.has(key)&&equal(value,b.get(key),seen));
    if(a instanceof Set)return a.size===b.size&&[...a].every(value=>b.has(value));
    const keys=Reflect.ownKeys(a);return keys.length===Reflect.ownKeys(b).length&&keys.every(key=>Object.hasOwn(b,key)&&equal(a[key],b[key],seen));
  };
  class AssertionError extends Error { constructor({message="Assertion failed",actual,expected,operator="ok"}={}) { super(message);this.name="AssertionError";this.code="ERR_ASSERTION";this.actual=actual;this.expected=expected;this.operator=operator; } }
  const fail=(message,actual,expected,operator)=>{throw new AssertionError({message:message||`${inspect(actual)} ${operator} ${inspect(expected)}`,actual,expected,operator});};
  const assert=(value,message)=>{if(!value)fail(message,value,true,"==");};
  Object.assign(assert,{ok:assert,AssertionError,fail:message=>fail(message),strictEqual:(a,b,message)=>{if(!Object.is(a,b))fail(message,a,b,"strictEqual");},notStrictEqual:(a,b,message)=>{if(Object.is(a,b))fail(message,a,b,"notStrictEqual");},equal:(a,b,message)=>{if(a!=b)fail(message,a,b,"equal");},notEqual:(a,b,message)=>{if(a==b)fail(message,a,b,"notEqual");},deepStrictEqual:(a,b,message)=>{if(!equal(a,b))fail(message,a,b,"deepStrictEqual");},notDeepStrictEqual:(a,b,message)=>{if(equal(a,b))fail(message,a,b,"notDeepStrictEqual");},match:(value,regexp,message)=>assert(regexp.test(value),message),doesNotMatch:(value,regexp,message)=>assert(!regexp.test(value),message),ifError:error=>{if(error)throw error;}});
  assert.deepEqual=assert.deepStrictEqual;assert.notDeepEqual=assert.notDeepStrictEqual;
  const matches=(error,expected)=>expected===undefined||expected instanceof RegExp&&expected.test(String(error))||typeof expected==="function"&&(error instanceof expected||expected(error)===true)||expected&&typeof expected==="object"&&Object.keys(expected).every(key=>expected[key] instanceof RegExp?expected[key].test(String(error[key])):equal(error[key],expected[key]));
  assert.throws=(callback,expected,message)=>{try{callback();}catch(error){if(matches(error,expected))return error;throw error;}fail(message||"Missing expected exception");};
  assert.doesNotThrow=(callback)=>callback();
  assert.rejects=async(callback,expected,message)=>{try{await(typeof callback==="function"?callback():callback);}catch(error){if(matches(error,expected))return;throw error;}fail(message||"Missing expected rejection");};
  assert.doesNotReject=async(callback)=>await(typeof callback==="function"?callback():callback);
  assert.strict=Object.assign((value,message)=>assert(value,message),assert,{equal:assert.strictEqual,notEqual:assert.notStrictEqual,deepEqual:assert.deepStrictEqual,notDeepEqual:assert.notDeepStrictEqual});
  const timers={setTimeout:(...args)=>setTimeout(...args),setInterval:(...args)=>setInterval(...args),setImmediate:(...args)=>setImmediate(...args),clearTimeout:handle=>clearTimeout(handle),clearInterval:handle=>clearInterval(handle),clearImmediate:handle=>clearImmediate(handle)};
  const timeout=(ms,value,options={})=>new Promise((done,fail)=>{
    if(options.signal?.aborted){const error=new Error("The operation was aborted");error.name="AbortError";fail(error);return;}
    const handle=setTimeout(()=>{options.signal?.removeEventListener("abort",abort);done(value);},ms);
    const abort=guard(()=>{clearTimeout(handle);const error=new Error("The operation was aborted");error.name="AbortError";fail(error);});options.signal?.addEventListener("abort",abort,{once:true});
  });
  const promises={setTimeout:timeout,setImmediate:(value,options)=>timeout(0,value,options),scheduler:{wait:(ms,options)=>timeout(ms,undefined,options),yield:()=>timeout(0)}};
  const querystring={stringify:(value,sep="&",eq="=")=>Object.entries(value).flatMap(([key,value])=>(Array.isArray(value)?value:[value]).map(item=>`${encodeURIComponent(key)}${eq}${encodeURIComponent(item)}`)).join(sep),parse:(value,sep="&",eq="=")=>{const result=Object.create(null);for(const pair of value.split(sep)){const index=pair.indexOf(eq),key=decodeURIComponent((index<0?pair:pair.slice(0,index)).replace(/\+/g," ")),item=decodeURIComponent((index<0?"":pair.slice(index+eq.length)).replace(/\+/g," "));if(Object.hasOwn(result,key))result[key]=[].concat(result[key],item);else result[key]=item;}return result;},escape:encodeURIComponent,unescape:decodeURIComponent};
  const result={events:EventEmitter,assert,"assert/strict":assert.strict,timers,"timers/promises":promises,querystring,"string_decoder":{StringDecoder:class {constructor(encoding="utf8"){this.encoding=encoding;}write(value){return Buffer.from(value).toString(this.encoding);}end(value){return value?this.write(value):"";}}}};
  Object.setPrototypeOf(process,new EventEmitter());
  return {builtins:result,isDeepStrictEqual:equal};
}
