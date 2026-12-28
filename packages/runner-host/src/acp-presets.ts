import fs from "node:fs";
import path from "node:path";

// Local launch recipes, not install commands or evidence of protocol compatibility.
// Keep in sync with the agent providers' stdio instructions (see the setup guide).
export const acpPresets = [
  { id:"agy", name:"Google Antigravity (AGY)", command:"agy", args:["acp","--disable-telemetry"] },
  { id:"gemini", name:"Gemini CLI", command:"gemini", args:["--acp"] },
  { id:"kimi", name:"Kimi CLI", command:"kimi", args:["acp"] },
  { id:"qwen", name:"Qwen Code", command:"qwen", args:["--acp"] },
  { id:"goose", name:"Goose", command:"goose", args:["acp"] },
  { id:"copilot", name:"GitHub Copilot CLI", command:"copilot", args:["--acp","--stdio"] },
  { id:"hermes", name:"Hermes Agent", command:"hermes", args:["acp"] },
  { id:"kiro", name:"Kiro CLI", command:"kiro-cli", args:["acp"] },
  { id:"openhands", name:"OpenHands", command:"openhands", args:["acp"] },
  { id:"openclaw", name:"OpenClaw Gateway", command:"openclaw", args:["acp"] },
  { id:"vibe", name:"Mistral Vibe", command:"vibe-acp", args:[] },
  { id:"qoder", name:"Qoder CLI", command:"qoder", args:["--acp"] },
  { id:"auggie", name:"Augment Code", command:"auggie", args:["--acp"] },
  { id:"junie", name:"JetBrains Junie", command:"junie", args:["--acp","true"] },
] as const;

function executable(command:string, searchPath:string) {
  for (const folder of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(folder)) continue;
    const file=path.join(folder,command);
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file,fs.constants.X_OK);
      return fs.realpathSync(file);
    } catch (error) {
      if (!["ENOENT","EACCES","EPERM","ENAMETOOLONG","ENOTDIR","ELOOP"].includes((error as NodeJS.ErrnoException).code??"")) throw error;
    }
  }
}

// Listing only inspects file metadata, even for a broken or hostile binary.
export function listAcpPresets(searchPath=process.env.PATH??"") {
  return acpPresets.map(item=>({...item,found:!!executable(item.command,searchPath)}));
}

export function presetRegistration(flags:string[],searchPath=process.env.PATH??"") {
  const values=new Map<string,string>();
  for (let i=0;i<flags.length;i+=2) {
    const key=flags[i]!, value=flags[i+1];
    if(!["--preset","--name","--cwd","--program","--approve"].includes(key)||
      !value || value.startsWith("--") || values.has(key)) throw Error("acp_invalid_preset_arguments");
    values.set(key,value);
  }
  const preset=acpPresets.find(item=>item.id===values.get("--preset"));
  const cwd=values.get("--cwd");
  if(!preset || !cwd || !path.isAbsolute(cwd)) throw Error("acp_unknown_preset_or_directory");
  const program=values.get("--program")??executable(preset.command,searchPath);
  if(!program || !path.isAbsolute(program)) throw Error("acp_program_unavailable: use --program with an installed executable");
  return {presetId:!values.has("--program") || path.basename(program)===preset.command ? preset.id : undefined,
    name:values.get("--name")??preset.name, cwd, argv:[program,...preset.args],approve:values.get("--approve")};
}
