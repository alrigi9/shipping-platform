'use strict';
// Archive encryption tool. Key stays in a root-only file; never in argv or logs.
const fs=require('node:fs'),crypto=require('node:crypto'),{pipeline}=require('node:stream/promises');
(async()=>{
  const [mode,keyFile,input,output]=process.argv.slice(2);if(!['encrypt','decrypt'].includes(mode)||!keyFile||!input||!output)throw new Error('Expected encrypt|decrypt key-file input output');
  const key=fs.readFileSync(keyFile);if(key.length!==32)throw new Error('Invalid backup key');
  if(mode==='encrypt'){
    const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key,iv),header=Buffer.concat([Buffer.from('SHPBK001'),iv]);cipher.setAAD(header);
    fs.writeFileSync(output,header,{flag:'wx',mode:0o600});
    try{await pipeline(fs.createReadStream(input),cipher,fs.createWriteStream(output,{flags:'a'}));fs.appendFileSync(output,cipher.getAuthTag());}catch(e){fs.rmSync(output,{force:true});throw e;}
  }else{
    const size=fs.statSync(input).size;if(size<36)throw new Error('Invalid backup');
    const fd=fs.openSync(input,'r'),header=Buffer.alloc(20),tag=Buffer.alloc(16);fs.readSync(fd,header,0,20,0);fs.readSync(fd,tag,0,16,size-16);fs.closeSync(fd);
    if(header.subarray(0,8).toString()!=='SHPBK001')throw new Error('Invalid backup');
    const cipher=crypto.createDecipheriv('aes-256-gcm',key,header.subarray(8));cipher.setAAD(header);cipher.setAuthTag(tag);
    try{await pipeline(fs.createReadStream(input,{start:20,end:size-17}),cipher,fs.createWriteStream(output,{flags:'wx',mode:0o600}));}catch(e){fs.rmSync(output,{force:true});throw e;}
  }
})().catch(()=>{console.error('Backup encryption/verification failed.');process.exit(1)});
