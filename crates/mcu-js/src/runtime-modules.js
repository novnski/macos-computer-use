function makeRuntimeModules(io, info, bytes, guard, inspect) {
  const { Buffer, TextEncoder, TextDecoder } = bytes;
  const stringify = JSON.stringify;
  const jsonParse = JSON.parse;
  const FunctionType = Function;
  const cwd = () => io("cwd", []);
  const normalize = value => {
    if (typeof value !== "string") throw new TypeError("path must be a string");
    const absolute = value.startsWith("/"); const stack = [];
    for (const item of value.split("/")) {
      if (!item || item === ".") continue;
      if (item === ".." && stack.length && stack[stack.length-1] !== "..") stack.pop();
      else if (item !== ".." || !absolute) stack.push(item);
    }
    const result = (absolute ? "/" : "") + stack.join("/");
    return (result || (absolute ? "/" : ".")) + (value.endsWith("/") && result && result !== "/" ? "/" : "");
  };
  const resolve = (...values) => {
    let result = "";
    for (let i = values.length-1; i >= -1; i--) { const value = i < 0 ? cwd() : values[i]; if (typeof value !== "string") throw new TypeError("path must be a string"); if (!value) continue; result = value + "/" + result; if (value.startsWith("/")) break; }
    return normalize(result).replace(/\/$/, "") || "/";
  };
  const path = {
    normalize, resolve, sep:"/", delimiter:":", isAbsolute:value=>value.startsWith("/"),
    join:(...values)=>normalize(values.filter(value=>value!=="").join("/")),
    dirname(value) { value=value.replace(/\/+$/,""); const index=value.lastIndexOf("/");return index<0?".":index===0?"/":value.slice(0,index); },
    basename(value,suffix="") { const name=value.replace(/\/+$/,"").split("/").pop();return suffix&&name.endsWith(suffix)?name.slice(0,-suffix.length):name; },
    extname(value) { const name=this.basename(value); const index=name.lastIndexOf(".");return index<=0?"":name.slice(index); },
    relative(from,to) { const a=resolve(from).split("/").filter(Boolean),b=resolve(to).split("/").filter(Boolean);let i=0;while(i<Math.min(a.length,b.length)&&a[i]===b[i])i++;return [...a.slice(i).map(()=>".."),...b.slice(i)].join("/"); },
    parse(value) { const dir=this.dirname(value),base=this.basename(value),ext=this.extname(value);return {root:value.startsWith("/")?"/":"",dir:dir==="."?"":dir,base,ext,name:base.slice(0,base.length-ext.length)}; },
    format(value) { const base=value.base||`${value.name||""}${value.ext?.startsWith(".")?value.ext:value.ext?`.${value.ext}`:""}`;return value.dir?this.join(value.dir,base):(value.root||"")+base; },
    toNamespacedPath:value=>value,
  };
  path.posix=path;
  class URLSearchParams {
    constructor(value="") { this.pairs=typeof value==="string"?io("url.searchParse",[value.replace(/^\?/,"")]):Array.isArray(value)?value.map(([key,item])=>[String(key),String(item)]):value instanceof URLSearchParams?value.pairs.map(pair=>pair.slice()):Object.entries(value).map(([key,item])=>[key,String(item)]); }
    append(key,value) { this.pairs.push([String(key),String(value)]);this.changed?.(); }
    delete(key,value) { this.pairs=this.pairs.filter(pair=>pair[0]!==String(key)||value!==undefined&&pair[1]!==String(value));this.changed?.(); }
    get(key) { return this.pairs.find(pair=>pair[0]===String(key))?.[1]??null; }
    getAll(key) { return this.pairs.filter(pair=>pair[0]===String(key)).map(pair=>pair[1]); }
    has(key,value) { return this.pairs.some(pair=>pair[0]===String(key)&&(value===undefined||pair[1]===String(value))); }
    set(key,value) { key=String(key);value=String(value);const index=this.pairs.findIndex(pair=>pair[0]===key);this.pairs=this.pairs.filter((pair,i)=>pair[0]!==key||i===index);if(index<0)this.pairs.push([key,value]);else this.pairs[index]=[key,value];this.changed?.(); }
    sort() { this.pairs.sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);this.changed?.(); }
    get size() { return this.pairs.length; }
    toString() { return io("url.searchEncode",[this.pairs]); }
    *entries() { yield* this.pairs.map(pair=>pair.slice()); }
    *keys() { for(const pair of this.pairs)yield pair[0]; }
    *values() { for(const pair of this.pairs)yield pair[1]; }
    [Symbol.iterator]() { return this.entries(); }
    forEach(callback,thisArg) { for(const [key,value] of this.pairs)callback.call(thisArg,value,key,this); }
  }
  class URL {
    constructor(value,base) { this.parts=io("url.parse",[String(value),base===undefined?null:String(base)]); }
    toString() { return this.href; }
    toJSON() { return this.href; }
    get searchParams() { const params=new URLSearchParams(this.search);params.changed=()=>{this.search=params.toString();};return params; }
    static canParse(value,base) { try { new URL(value,base);return true; }catch{return false;} }
    static parse(value,base) { try{return new URL(value,base);}catch{return null;} }
  }
  for(const key of ["href","origin","protocol","username","password","host","hostname","port","pathname","search","hash"])Object.defineProperty(URL.prototype,key,{
    get(){return this.parts[key];},set(value){
      const p={...this.parts,[key]:String(value)};
      if(key==="href"){this.parts=io("url.parse",[String(value)]);return;}
      if(key==="host"){const split=p.host.lastIndexOf(":");p.hostname=split>0?p.host.slice(0,split):p.host;p.port=split>0?p.host.slice(split+1):"";}
      const credentials=p.username||p.password?`${p.username}${p.password?`:${p.password}`:""}@`:"";
      this.parts=io("url.parse",[`${p.protocol}//${credentials}${p.hostname}${p.port?`:${p.port}`:""}${p.pathname}${p.search&&!p.search.startsWith("?")?"?":""}${p.search}${p.hash&&!p.hash.startsWith("#")?"#":""}${p.hash}`]);
    },enumerable:true,
  });
  const url = {URL,URLSearchParams,pathToFileURL:value=>new URL(io("url.fromPath",[resolve(value)])),fileURLToPath:value=>io("url.toPath",[String(value)]),domainToASCII:value=>new URL(`https://${value}`).hostname,format:value=>String(value),resolve:(base,value)=>new URL(value,base).href};
  const filePath = value => value instanceof URL ? url.fileURLToPath(value) : Buffer.isBuffer(value)?value.toString():value;
  const options = value => typeof value === "string"?{encoding:value}:value||{};
  const decoded = (data,option) => option.encoding&&option.encoding!=="buffer"?Buffer.from(data).toString(option.encoding):Buffer.from(data);
  const stats = value => ({...value,atime:new Date(value.atimeMs),mtime:new Date(value.mtimeMs),ctime:new Date(value.ctimeMs),birthtime:new Date(value.birthtimeMs),isFile:()=>value.file,isDirectory:()=>value.directory,isSymbolicLink:()=>value.symlink,isBlockDevice:()=>false,isCharacterDevice:()=>false,isFIFO:()=>false,isSocket:()=>false});
  const fs = {
    readFileSync(value,option) { option=options(option);return decoded(io("read",[filePath(value)]),option); },
    writeFileSync(value,data,option) { option=options(option);io("write",[filePath(value),option],typeof data==="string"?Buffer.from(data,option.encoding):new Uint8Array(data.buffer,data.byteOffset,data.byteLength)); },
    appendFileSync(value,data,option) { option=options(option);io("append",[filePath(value),option],typeof data==="string"?Buffer.from(data,option.encoding):new Uint8Array(data.buffer,data.byteOffset,data.byteLength)); },
    existsSync(value) { try{return io("exists",[filePath(value)]);}catch{return false;} },
    statSync:(value)=>stats(io("stat",[filePath(value)])),lstatSync:(value)=>stats(io("lstat",[filePath(value)])),
    readdirSync(value,option) { option=options(option);const result=io("readdir",[filePath(value),option]);return option.withFileTypes?result.map(entry=>({...stats(entry),name:entry.name,parentPath:filePath(value)})):result; },
    readlinkSync:(value)=>io("readlink",[filePath(value)]),realpathSync:(value)=>io("realpath",[filePath(value)]),
    accessSync:(value,mode)=>io("access",[filePath(value),mode]),
    mkdirSync(value,option) {io("mkdir",[filePath(value),options(option)]);},
    rmSync(value,option) {io("rm",[filePath(value),options(option)]);},rmdirSync(value) {io("rmdir",[filePath(value)]);},unlinkSync(value) {io("unlink",[filePath(value)]);},
    renameSync(source,target) {io("rename",[filePath(source),filePath(target)]);},copyFileSync(source,target) {io("copy",[filePath(source),filePath(target)]);},
    symlinkSync(source,target) {io("symlink",[filePath(source),filePath(target)]);},chmodSync(value,mode) {io("chmod",[filePath(value),mode]);},truncateSync(value,length=0) {io("truncate",[filePath(value),length]);},
    constants:{F_OK:0,R_OK:4,W_OK:2,X_OK:1,COPYFILE_EXCL:1},
  };
  const promises={};
  for(const key of Object.keys(fs))if(key.endsWith("Sync")&&key!=="existsSync") {
    const name=key.slice(0,-4),fn=fs[key];
    promises[name]=async(...args)=>fn(...args);
    fs[name]=(...args)=>{const callback=guard(args.pop());queueMicrotask(guard(()=>{let value;try{value=fn(...args);}catch(error){callback(error);return;}callback(null,value);}));};
  }
  fs.promises=promises;
  const os={homedir:()=>info.homeDir,tmpdir:()=>info.tmpDir,platform:()=>info.platform==="macos"?"darwin":info.platform,arch:()=>info.arch==="aarch64"?"arm64":info.arch==="x86_64"?"x64":info.arch,hostname:()=>info.hostname,type:()=>"Darwin",EOL:"\n",endianness:()=>"LE"};
  const process={env:{...info.processEnv},pid:info.pid,ppid:info.ppid,execPath:info.execPath,argv:[info.execPath],execArgv:[],platform:os.platform(),arch:os.arch(),versions:Object.freeze({quickjs:"rquickjs-0.14.0"}),cwd,chdir:value=>io("chdir",[filePath(value)]),nextTick:(callback,...args)=>queueMicrotask(guard(()=>callback(...args))),uptime:()=>performance.now()/1000};
  const util={inspect:value=>inspect(value),TextEncoder,TextDecoder,format:(...values)=>values.map(value=>inspect(value)).join(" "),promisify:fn=>(...args)=>new Promise((done,fail)=>fn(...args,(error,value)=>error?fail(error):done(value))),callbackify:fn=>(...args)=>{const callback=guard(args.pop());Promise.resolve(fn(...args)).then(value=>callback(null,value),callback);},types:{isAnyArrayBuffer:value=>value instanceof ArrayBuffer,isTypedArray:value=>ArrayBuffer.isView(value)&&!(value instanceof DataView),isUint8Array:value=>value instanceof Uint8Array,isPromise:value=>value instanceof Promise}};
  const builtins=Object.assign(Object.create(null),{fs,"fs/promises":promises,path,"path/posix":path,os,url,util,"util/types":util.types,buffer:{Buffer,SlowBuffer:Buffer,kMaxLength:16*1024*1024,constants:{MAX_LENGTH:16*1024*1024}},process});
  const standard=makeRuntimeStandard({Buffer,guard,process,inspect});
  Object.assign(builtins,standard.builtins);util.isDeepStrictEqual=standard.isDeepStrictEqual;
  util.inherits=(child,parent)=>{child.super_=parent;Object.setPrototypeOf(child.prototype,parent.prototype);};
  const cache=Object.create(null);
  const builtinName = name => name.startsWith("node:")?name.slice(5):name;
  function resolveModule(name,parent) {
    if(typeof name!=="string")throw new TypeError("module name must be a string");
    const builtin=builtinName(name);if(Object.hasOwn(builtins,builtin))return `node:${builtin}`;
    const file = value => { for(const suffix of ["",".js",".json",".cjs"])try{const candidate=value+suffix;if(fs.statSync(candidate).isFile())return fs.realpathSync(candidate);}catch{} };
    const directory = (value,seen=new Set()) => {
      if(seen.has(value))return;seen.add(value);
      try{const manifest=jsonParse(fs.readFileSync(path.join(value,"package.json"),"utf8"));if(typeof manifest.main==="string"){const entry=path.resolve(value,manifest.main);const result=file(entry)||directory(entry,seen);if(result)return result;}}catch{}
      return file(path.join(value,"index"));
    };
    const candidate = value=>file(value)||directory(value);
    if(name.startsWith(".")||name.startsWith("/")){const result=candidate(path.resolve(path.dirname(parent),name));if(result)return result;}
    else { let current=path.dirname(parent);while(true){const result=candidate(path.join(current,"node_modules",name));if(result)return result;const next=path.dirname(current);if(next===current)break;current=next;} }
    const error=new Error("Cannot find module");error.code="MODULE_NOT_FOUND";throw error;
  }
  function createRequire(parent) {
    parent=parent instanceof URL?url.fileURLToPath(parent):parent;
    const require = name => {
      const filename=resolveModule(name,parent);
      if(filename.startsWith("node:"))return builtins[filename.slice(5)];
      if(Object.hasOwn(cache,filename))return cache[filename].exports;
      const module={id:filename,filename,path:path.dirname(filename),exports:{},loaded:false,children:[],paths:[],require:createRequire(filename)};
      cache[filename]=module;
      try {
        const source=fs.readFileSync(filename,"utf8").replace(/^#![^\n]*/,"");
        if(filename.endsWith(".json"))module.exports=jsonParse(source);
        else if(filename.endsWith(".node")){const error=new Error("native Node addons require a Node ABI and cannot run in QuickJS");error.code="ERR_DLOPEN_FAILED";throw error;}
        else FunctionType("exports","require","module","__filename","__dirname",source)(module.exports,module.require,module,filename,module.path);
        module.loaded=true;return module.exports;
      }catch(error){delete cache[filename];throw error;}
    };
    require.resolve=name=>resolveModule(name,parent);require.cache=cache;require.main=undefined;
    return require;
  }
  builtins.module={createRequire,builtinModules:Object.keys(builtins),isBuiltin:name=>Object.hasOwn(builtins,builtinName(name))};
  const require=createRequire(path.join(info.cwd,"cua_repl.cjs"));
  return {require,process,path,fs,url,URL,URLSearchParams,
    resolveModule(name,base) {
      if(name.startsWith("file:"))name=url.fileURLToPath(name);
      return resolveModule(name,base.startsWith("/")?base:path.join(cwd(),"cua_repl.cjs"));
    },
    moduleSource(name) {
      if(!name.startsWith("node:")&&name.endsWith(".mjs"))return fs.readFileSync(name,"utf8");
      if(!name.startsWith("node:")&&name.endsWith(".js")) {
        let current=path.dirname(name);
        while(true){try{if(jsonParse(fs.readFileSync(path.join(current,"package.json"),"utf8")).type==="module")return fs.readFileSync(name,"utf8");break;}catch{}const next=path.dirname(current);if(next===current)break;current=next;}
      }
      const value=require(name);
      const exports=Object.keys(value).filter(key=>/^[A-Za-z_$][\w$]*$/.test(key)&&key!=="default");
      return `const value=globalThis.__mcuModuleValue(${stringify(name)}); export default value; ${exports.map(key=>`export const ${key}=value[${stringify(key)}];`).join("\n")}`;
    },
  };
}
