// On-demand Minecraft Java server status; never guess player counts.
import net from "node:net";
const host = "asia-south1.amccloud.site", port = 21892;
export function isMinecraftStatusQuestion(text) {
  return /minecraft|mine\s*craft|മൈൻ\s*ക്രാഫ്റ്റ്|മൈന്\s*ക്രാഫ്റ്റ്|മൈൻക്രാഫ്റ്റ|മൈന്‍ക്രാഫ്റ്റ്|മൈൻക്രാഫ്/i.test(text || "") &&
    /player|online|status|offline|how many|count|playing|server|എത്ര|ആള|പേർ|പേര്|കളി|ഓൺലൈൻ|ഓഫ്‌ലൈൻ|സെർവർ|സർവർ/i.test(text || "");
}
function vi(n) { const a=[]; do { let b=n&127; n>>>=7; if(n)b|=128; a.push(b); } while(n); return Buffer.from(a); }
function readVi(b,o=0) { let n=0; for(let i=0;i<5;i++){if(o+i>=b.length)return null; const x=b[o+i]; n|=(x&127)<<(7*i); if(!(x&128))return [n,o+i+1];} throw Error("Invalid packet"); }
function packet(b){return Buffer.concat([vi(b.length),b]);}
export async function minecraftStatusReply() {
  try {
    const data=await new Promise((resolve,reject)=>{
      const s=net.createConnection({host,port}); let b=Buffer.alloc(0);
      const timer=setTimeout(()=>{s.destroy();reject(Error("timeout"));},5000);
      const fail=e=>{clearTimeout(timer);s.destroy();reject(e);};
      s.on("error",fail); s.on("end",()=>fail(Error("closed")));
      s.on("connect",()=>{const h=Buffer.from(host);const p=Buffer.alloc(2);p.writeUInt16BE(port);s.write(Buffer.concat([packet(Buffer.concat([vi(0),vi(767),vi(h.length),h,p,vi(1)])),packet(vi(0))]));});
      s.on("data",chunk=>{try{b=Buffer.concat([b,chunk]);if(b.length>1048576)throw Error("oversize");const len=readVi(b);if(!len||b.length<len[1]+len[0])return;const id=readVi(b,len[1]);if(!id||id[0]!==0)throw Error("invalid status");const size=readVi(b,id[1]);if(!size||size[0]<0||size[1]+size[0]>len[1]+len[0])throw Error("invalid size");const d=JSON.parse(b.subarray(size[1],size[1]+size[0]).toString("utf8"));clearTimeout(timer);s.destroy();resolve(d);}catch(e){fail(e);}});
    });
    const n=data.players?.online,m=data.players?.max;
    if(!Number.isSafeInteger(n)||n<0)throw Error("missing count");
    return "Minecraft സെർവർ ഓൺലൈനാണ്. ഇപ്പോൾ "+n+" പേർ കളിക്കുന്നുണ്ട്."+(Number.isSafeInteger(m)&&m>=0?" പരമാവധി "+m+" പേർക്ക് കളിക്കാം.":"");
  } catch {return "Minecraft സെർവറിന്റെ നിലവിലെ വിവരങ്ങൾ ലഭിക്കുന്നില്ല. സെർവർ ഓഫ്‌ലൈനായിരിക്കാം, അല്ലെങ്കിൽ കണക്ഷൻ പ്രശ്നമുണ്ടാകാം.";}
}
