// Byte-compatible utilities backed by Rust codecs. This is not a Node runtime.
function makeRuntimeBuffer(utility) {
  const U8 = Uint8Array;
  const maximum = 16 * 1024 * 1024;
  const check = size => {
    if (!Number.isInteger(size) || size < 0 || size > maximum) throw new RangeError("Buffer size must be 0–16 MiB");
    return size;
  };
  class Buffer extends U8 {
    static from(value, encoding, length) {
      if (typeof value === "string") return new Buffer(utility("buffer.encode", [value, encoding || "utf8"]));
      if (value instanceof ArrayBuffer) return new Buffer(value, encoding || 0, length);
      if (value?.type === "Buffer" && Array.isArray(value.data)) value = value.data;
      if (typeof value === "number" || value == null) throw new TypeError("Buffer.from requires string, ArrayBuffer or byte data");
      if (value.length > maximum) throw new RangeError("Buffer exceeds 16 MiB");
      return new Buffer(value);
    }
    static alloc(size, fill = 0, encoding) { const value = new Buffer(check(size)); return value.fill(fill, 0, value.length, encoding); }
    static allocUnsafe(size) { return new Buffer(check(size)); }
    static allocUnsafeSlow(size) { return Buffer.allocUnsafe(size); }
    static isBuffer(value) { return value instanceof Buffer; }
    static isEncoding(value) { return /^(utf-?8|utf-?16le|ucs-?2|ascii|latin1|binary|hex|base64|base64url)$/i.test(value); }
    static byteLength(value, encoding) { return typeof value === "string" ? Buffer.from(value, encoding).length : value.byteLength; }
    static concat(values, length = values.reduce((sum, value) => sum + value.length, 0)) {
      const result = Buffer.alloc(length); let offset = 0;
      for (const value of values) { result.set(value.subarray(0, Math.max(0, length - offset)), offset); offset = Math.min(length, offset + value.length); }
      return result;
    }
    static compare(a, b) {
      for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
      return Math.sign(a.length - b.length);
    }
    toString(encoding = "utf8", start = 0, end = this.length) { return utility("buffer.decode", [encoding], U8.prototype.subarray.call(this, Math.max(0, start), Math.min(end, this.length))); }
    toJSON() { return {type:"Buffer",data:Array.from(this)}; }
    slice(start, end) { return this.subarray(start, end); }
    equals(other) { return Buffer.compare(this, other) === 0; }
    compare(other, targetStart = 0, targetEnd = other.length, sourceStart = 0, sourceEnd = this.length) { return Buffer.compare(this.subarray(sourceStart, sourceEnd), other.subarray(targetStart, targetEnd)); }
    copy(target, targetStart = 0, sourceStart = 0, sourceEnd = this.length) {
      const part = this.subarray(sourceStart, Math.min(sourceEnd, sourceStart + target.length - targetStart));
      target.set(part, targetStart); return part.length;
    }
    write(text, offset = 0, length = this.length - offset, encoding = "utf8") {
      if (typeof offset === "string") { encoding = offset; offset = 0; length = this.length; }
      if (typeof length === "string") { encoding = length; length = this.length - offset; }
      const data = Buffer.from(text, encoding).subarray(0, length); this.set(data, offset); return data.length;
    }
    fill(value = 0, start = 0, end = this.length, encoding = "utf8") {
      if (typeof start === "string") { encoding = start; start = 0; end = this.length; }
      if (typeof end === "string") { encoding = end; end = this.length; }
      if (typeof value === "number") return U8.prototype.fill.call(this, value, start, end);
      const data = typeof value === "string" ? Buffer.from(value, encoding) : value;
      if (!data.length) throw new TypeError("fill pattern must not be empty");
      for (let i = start; i < end; i++) this[i] = data[(i-start)%data.length];
      return this;
    }
    includes(value, offset = 0, encoding) { return this.indexOf(value, offset, encoding) !== -1; }
    indexOf(value, offset = 0, encoding) {
      if (typeof value === "number") return U8.prototype.indexOf.call(this, value, offset);
      if (typeof offset === "string") { encoding = offset; offset = 0; }
      const data = typeof value === "string" ? Buffer.from(value, encoding) : value;
      if (offset < 0) offset = Math.max(0, this.length + offset);
      for (let i = offset; i <= this.length-data.length; i++) if (data.every((byte,j) => this[i+j]===byte)) return i;
      return -1;
    }
    swap16() { return this.swap(2); }
    swap32() { return this.swap(4); }
    swap64() { return this.swap(8); }
    swap(width) { if (this.length%width) throw new RangeError("Buffer size must be a multiple of element size"); for(let i=0;i<this.length;i+=width) for(let j=0;j<width/2;j++) { const v=this[i+j];this[i+j]=this[i+width-1-j];this[i+width-1-j]=v; } return this; }
  }
  const numeric = {UInt8:["Uint8",1],Int8:["Int8",1],UInt16:["Uint16",2],Int16:["Int16",2],UInt32:["Uint32",4],Int32:["Int32",4],Float:["Float32",4],Double:["Float64",8],BigInt64:["BigInt64",8],BigUInt64:["BigUint64",8]};
  for (const [name,[type,width]] of Object.entries(numeric)) for (const endian of width===1?[""]:["LE","BE"]) {
    Buffer.prototype[`read${name}${endian}`] = function(offset=0) { return new DataView(this.buffer,this.byteOffset,this.byteLength)[`get${type}`](offset,endian==="LE"); };
    Buffer.prototype[`write${name}${endian}`] = function(value,offset=0) { new DataView(this.buffer,this.byteOffset,this.byteLength)[`set${type}`](offset,value,endian==="LE"); return offset+width; };
  }
  for(const endian of ["LE","BE"]) {
    Buffer.prototype[`readUInt${endian}`] = function(offset,width) { if(width<1||width>6||offset<0||offset+width>this.length)throw new RangeError("offset out of range"); let value=0;for(let i=0;i<width;i++)value+=this[offset+i]*2**(8*(endian==="LE"?i:width-1-i));return value; };
    Buffer.prototype[`readInt${endian}`] = function(offset,width) { const value=this[`readUInt${endian}`](offset,width);return value>=2**(width*8-1)?value-2**(width*8):value; };
    Buffer.prototype[`writeUInt${endian}`] = function(value,offset,width) { if(width<1||width>6||offset<0||offset+width>this.length||value<0||value>=2**(width*8))throw new RangeError("value or offset out of range");for(let i=0;i<width;i++)this[offset+i]=Math.floor(value/2**(8*(endian==="LE"?i:width-1-i)))&255;return offset+width; };
    Buffer.prototype[`writeInt${endian}`] = function(value,offset,width) { return this[`writeUInt${endian}`](value<0?value+2**(width*8):value,offset,width); };
  }
  class TextEncoder {
    get encoding() { return "utf-8"; }
    encode(value="") { return new U8(Buffer.from(String(value))); }
    encodeInto(source,target) { let read=0,written=0; for(const char of String(source)) { const data=this.encode(char);if(written+data.length>target.length)break;target.set(data,written);written+=data.length;read+=char.length; } return {read,written}; }
  }
  class TextDecoder {
    constructor(encoding="utf-8",options={}) { if(!Buffer.isEncoding(encoding))throw new RangeError("unknown encoding");this.encoding=encoding;this.fatal=!!options.fatal;this.ignoreBOM=!!options.ignoreBOM; }
    decode(value=new U8()) { const source=value instanceof ArrayBuffer?new U8(value):new U8(value.buffer,value.byteOffset,value.byteLength);const result=Buffer.from(source).toString(this.encoding);if(this.fatal&&result.includes("�"))throw new TypeError("invalid encoded data");return this.ignoreBOM?result:result.replace(/^\uFEFF/,""); }
  }
  return {Buffer,TextEncoder,TextDecoder,atob:value=>Buffer.from(value,"base64").toString("latin1"),btoa:value=>Buffer.from(value,"latin1").toString("base64")};
}
