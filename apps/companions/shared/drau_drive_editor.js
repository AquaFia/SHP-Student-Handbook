/* Shared, browser-authorized Drive writer. Loaded only by the authoring tools.
   Access tokens are held in memory; only browser configuration and pending IDs
   are persisted. The public DriveLoader does not import this script. */
(function(){
"use strict";
const workerConfig=window.JaceyEpisodeConfig||{};
const SCOPE="https://www.googleapis.com/auth/drive";
const SETTINGS="drau.jacey.driveEditor.settings.v1";
const PENDING="drau.jacey.driveEditor.pending.v1";
let DIRECTORY="";
const API="https://www.googleapis.com/drive/v3/files";
const UPLOAD="https://www.googleapis.com/upload/drive/v3/files";
const META="id,name,mimeType,version,trashed,parents,resourceKey,capabilities(canEdit,canAddChildren)";
const FOLDER="application/vnd.google-apps.folder";
const hosted=location.protocol==="https:" && (location.hostname.endsWith(".github.io") || location.origin===workerConfig.editorOrigin);
let config=loadConfiguration(), token="",expiresAt=0, sdk=null, busy=false, sessionFolder=null, connectionVerified=false;
let ui=null, notify=()=>{};
function readStorage(key,fallback){
  try{return JSON.parse(localStorage.getItem(key)||"null")||fallback;}catch{return fallback;}
}
function writeStorage(key,value){localStorage.setItem(key,JSON.stringify(value));}
function loadConfiguration(){
  const previous=readStorage(SETTINGS,{});
  const clean={clientId:String(previous.clientId||""),email:String(previous.email||"").trim().toLowerCase()};
  // Discard obsolete browser Picker configuration, retaining the OAuth client ID.
  if(Object.keys(previous).some(key=>!["clientId","email"].includes(key))){try{writeStorage(SETTINGS,clean);}catch{}}
  return clean;
}
function reference(value){
  const raw=String(value||"").trim();
  if(/^[\w-]+$/.test(raw))return {id:raw,key:""};
  let u;try{u=new URL(raw);}catch{throw Error("Invalid Drive file reference.");}
  const id=u.pathname.match(/^\/file\/d\/([\w-]+)(?:\/|$)/)?.[1]||u.pathname.match(/^\/drive\/folders\/([\w-]+)(?:\/|$)/)?.[1]||u.searchParams.get("id");
  const key=u.searchParams.get("resourcekey")||"";
  if(u.protocol!=="https:"||u.hostname!=="drive.google.com"||!id||!/^[-\w]+$/.test(id)||key&&!/^[-\w]+$/.test(key))
    throw Error("Invalid Drive file reference.");
  return {id,key};
}
function fileReference(meta){
  return meta.resourceKey?"https://drive.google.com/file/d/"+meta.id+"/view?resourcekey="+encodeURIComponent(meta.resourceKey):meta.id;
}
function sameReference(a,b){return reference(a).id===reference(b).id;}
function ordered(value){
  if(Array.isArray(value))return value.map(ordered);
  if(value&&typeof value==="object")return Object.fromEntries(Object.keys(value).sort().map(k=>[k,ordered(value[k])]));
  return value;
}
function same(a,b){return JSON.stringify(ordered(a))===JSON.stringify(ordered(b));}
function validDirectory(directory){
  if(!directory||directory.schema!=="dr-au-jacey-episode-directory-v1"||!directory.characters||typeof directory.characters!=="object"||Array.isArray(directory.characters))throw Error("Invalid DR-AU episode directory.");
  const entries=[];
  for(const [id,episodes] of Object.entries(directory.characters)){
    if(!/^[A-Za-z0-9_-]+$/.test(id)||!Array.isArray(episodes)||episodes.length>500)throw Error("Invalid companion folder or episode list.");
    const files=new Set();
    for(const ep of episodes){
      if(!ep||typeof ep.file!=="string"||ep.file.length>180||ep.file.trim()!==ep.file||ep.file.startsWith(".")||!ep.file.endsWith(".json")||ep.file==="episode_list.json"||/[/\\\x00-\x1f\x7f]/.test(ep.file)||files.has(ep.file.toLowerCase()))throw Error("Invalid or duplicate episode filename.");
      reference(ep.driveId);files.add(ep.file.toLowerCase());
    }
    entries.push({id,name:id,episodes});
  }
  const refs=new Set();
  for(const entry of entries)for(const ep of entry.episodes){
    const id=reference(ep.driveId).id;
    if(refs.has(id))throw Error("Duplicate registered Drive file ID.");
    refs.add(id);
  }
  const tests=directory.tests??[];
  if(!Array.isArray(tests)||tests.length>20)throw Error("Invalid test collection.");
  for(const test of tests){
    const id=reference(test?.driveId).id;
    if(refs.has(id))throw Error("A shared test file cannot also be a writable episode.");
    refs.add(id);
  }
  const folders=directory.characterFolders??{};
  if(!folders||typeof folders!=="object"||Array.isArray(folders))throw Error("Invalid character folder mapping.");
  const folderIds=new Set();
  for(const [character,ref] of Object.entries(folders)){
    const id=reference(ref).id;
    if(!Object.hasOwn(directory.characters,character)||folderIds.has(id))throw Error("Invalid or duplicate character folder mapping.");
    folderIds.add(id);
  }
  return entries;
}
async function publicDirectoryReference(){
  const url=new URL("/dr-au/episode_directory.json",workerConfig.workerUrl);
  if(url.protocol!=="https:")throw Error("Configure the DR-AU episode Worker first.");
  const response=await fetch(url,{cache:"no-store",signal:AbortSignal.timeout(25000)});
  if(!response.ok)throw Error("DR-AU episode directory unavailable.");
  const data=await response.json();validDirectory(data.directory);
  reference(data.directoryRef);return data.directoryRef;
}
function configured(){return /^[\w.-]+\.apps\.googleusercontent\.com$/.test(config.clientId)&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.email);}
function tokenReady(){return hosted&&!!token&&Date.now()<expiresAt-15000;}
function connected(){return tokenReady()&&!!sessionFolder&&connectionVerified;}
function render(){
  if(!ui)return;
  ui.button.disabled=busy;
  ui.button.textContent=connected()?"Drive Connected":"Connect Google Drive";
  ui.connect.disabled=busy||!configured()||!window.google?.accounts?.oauth2;
  ui.connect.textContent=connected()?"Reconnect Google Drive":"Sign in with Google";
  ui.signOut.disabled=busy||!token;
  ui.save.disabled=busy;
  ui.folderInfo.textContent=connected()?"DR-AU episode folder: "+sessionFolder.name:"DR-AU episode folder: not connected";
  notify(connected());
}
function status(message,error=false){if(ui){ui.status.textContent=message;ui.status.dataset.error=String(error);}}
function loadScript(src){
  return new Promise((resolve,reject)=>{
    const s=document.createElement("script");s.src=src;s.async=true;s.onload=resolve;s.onerror=()=>{s.remove();reject(Error("Google authorization scripts could not load."));};document.head.append(s);
  });
}
function loadSDK(){
  if(!sdk)sdk=(window.google?.accounts?.oauth2?Promise.resolve():loadScript("https://accounts.google.com/gsi/client"))
    .catch(error=>{sdk=null;throw error;});
  return sdk;
}
async function prepare(){
  if(!hosted||!configured()){status("Enter the project account email and save the configuration.");return;}
  if(connected())return;
  status("Loading Google authorization…");render();
  try{await loadSDK();status("Ready. Sign in with your project Google account.");}
  catch(error){status(error.message,true);}
  finally{render();}
}
function clearToken(){token="";expiresAt=0;sessionFolder=null;connectionVerified=false;DIRECTORY="";render();}
async function verifyConnection(){
  const about=await (await request("https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)")).json();
  if(String(about.user?.emailAddress||"").toLowerCase()!==config.email)
    throw Error("Wrong Google account. Sign in with the project email you configured, not your personal account.");
  DIRECTORY=await publicDirectoryReference();
  const directory=await metadata(DIRECTORY);
  if(directory.id!==reference(DIRECTORY).id||directory.trashed||!directory.capabilities?.canEdit||directory.parents?.length!==1)
    throw Error("The project account must be able to edit the original DR-AU episode directory in its DR-AU episode folder.");
  const folder=await metadata(directory.parents[0]);
  if(folder.id!==directory.parents[0]||folder.mimeType!==FOLDER||folder.trashed||!folder.capabilities?.canAddChildren)
    throw Error("Share the DR-AU episode folder with the project account as an Editor.");
  sessionFolder={id:folder.id,name:folder.name,resourceKey:folder.resourceKey||""};
  const current=await readDirectory();
  const count=await verifyEntries(current.entries,current.directory.characterFolders);
  return count+1;
}
function connect(){
  if(!configured()||!hosted||busy||!window.google?.accounts?.oauth2)return;
  clearToken();
  const client=google.accounts.oauth2.initTokenClient({
    client_id:config.clientId,scope:SCOPE,include_granted_scopes:false,login_hint:config.email,
    callback:async response=>{
      try{
        if(response.error||!response.access_token||!google.accounts.oauth2.hasGrantedAllScopes(response,SCOPE))
          throw Error(response.error_description||response.error||"Google Drive permission was not granted.");
        token=response.access_token;expiresAt=Date.now()+Number(response.expires_in||0)*1000;
        status("Checking the project account and registered files…");
        const count=await verifyConnection();
        connectionVerified=true;
        status("Connected. "+count+" registered files verified for editing.");
      }catch(error){clearToken();status(error.message,true);}
      finally{busy=false;render();}
    },
    error_callback:error=>{busy=false;clearToken();status(error.type||"Google sign-in was cancelled.",true);}
  });
  busy=true;render();
  try{client.requestAccessToken({prompt:"select_account"});}
  catch(error){busy=false;clearToken();status(error.message,true);}
}
function signOut(){
  clearToken();status("Disconnected. Sign in again to save to Google Drive.");
}
function mount(button,onChange=()=>{}){
  notify=onChange;button.hidden=false;
  if(!hosted){
    button.textContent="Open Online Editor";
    button.onclick=()=>window.open("https://aquafia.github.io/SHP-Student-Handbook/apps/companions/episode_studio.html","_blank","noopener");
    notify(false);return;
  }
  const dialog=document.createElement("dialog");
  dialog.className="drau-drive-settings";
  dialog.innerHTML='<form method="dialog"><div class="drau-drive-heading"><h2>Google Drive connection</h2><button value="close">Close</button></div></form>'+
    '<p>Use the dedicated project Google account. Google grants access to that account’s entire Drive; the editors only operate on files in the DR-AU episode folder.</p>'+
    '<label>OAuth Client ID<input id="drauDriveClientId" autocomplete="off"></label>'+
    '<label>Project Google account email<input id="drauDriveEmail" type="email" autocomplete="off"></label>'+
    '<div class="drau-drive-actions"><button id="drauDriveSave" type="button">Save Configuration</button><button id="drauDriveConnect" type="button">Sign in with Google</button><button id="drauDriveSignOut" type="button">Disconnect</button></div>'+
    '<p id="drauDriveFolders"></p><p id="drauDriveStatus" role="status" aria-live="polite"></p>';
  const style=document.createElement("style");
  style.textContent=".drau-drive-settings{box-sizing:border-box;width:min(620px,calc(100vw - 24px));max-height:calc(100dvh - 24px);overflow:auto;padding:20px;border:1px solid var(--line,#394366);border-radius:12px;background:var(--panel,#151a28);color:var(--text,var(--ink,#eef2ff));font:14px/1.45 system-ui,sans-serif}.drau-drive-settings::backdrop{background:#000b}.drau-drive-heading{display:flex;align-items:center;justify-content:space-between;gap:12px}.drau-drive-heading h2{margin:0;font-size:19px}.drau-drive-settings label{display:block;margin:10px 0}.drau-drive-settings input{display:block;width:100%;box-sizing:border-box;margin:4px 0;padding:8px}.drau-drive-actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}.drau-drive-settings p{overflow-wrap:anywhere}.drau-drive-settings [data-error=true]{color:var(--danger,#ff8c98)}";
  document.head.append(style);document.body.append(dialog);
  const $=id=>dialog.querySelector("#"+id);
  ui={button,dialog,client:$("drauDriveClientId"),email:$("drauDriveEmail"),save:$("drauDriveSave"),connect:$("drauDriveConnect"),signOut:$("drauDriveSignOut"),folderInfo:$("drauDriveFolders"),status:$("drauDriveStatus")};
  button.onclick=()=>{
    const latest=loadConfiguration();
    if(latest.clientId!==config.clientId||latest.email!==config.email)clearToken();
    config=latest;
    ui.client.value=config.clientId||"";ui.email.value=config.email||"";
    dialog.showModal();render();prepare();
  };
  ui.save.onclick=()=>{
    try{
      const clientId=ui.client.value.trim(),email=ui.email.value.trim().toLowerCase();
      if(!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
        throw Error("Enter the OAuth client ID and the project Google account email.");
      config={clientId,email};
      writeStorage(SETTINGS,config);clearToken();prepare();
    }catch(error){status(error.message,true);}
  };
  ui.connect.onclick=connect;ui.signOut.onclick=signOut;
  render();
}
async function request(url,{method="GET",body,contentType,ref,signal}={}){
  if(!tokenReady())throw Error("Connect Google Drive again before saving.");
  const headers={Authorization:"Bearer "+token};
  if(contentType)headers["Content-Type"]=contentType;
  if(ref){const r=reference(ref);if(r.key)headers["X-Goog-Drive-Resource-Keys"]=r.id+"/"+r.key;}
  const response=await fetch(url,{method,headers,body,cache:"no-store",signal:signal||AbortSignal.timeout(30000)});
  if(!response.ok){
    if(response.status===401){clearToken();throw Error("Google authorization expired. Reconnect and retry.");}
    let reason="",message="";
    try{
      const body=(await response.json()).error;
      reason=String(body?.errors?.[0]?.reason||body?.status||"").slice(0,100);
      message=String(body?.message||"").slice(0,300);
    }catch{}
    const detail="HTTP "+response.status+(reason?" · "+reason:"")+(message?" · "+message:"");
    const error=Error((response.status===403||response.status===404?"Drive access denied or file not found. Check that the project account has Editor access to the DR-AU episode folder. ":"Google Drive request failed. ")+detail);
    error.status=response.status;throw error;
  }
  return response;
}
async function metadata(ref){
  const {id}=reference(ref);
  return (await request(API+"/"+encodeURIComponent(id)+"?fields="+encodeURIComponent(META)+"&supportsAllDrives=true",{ref})).json();
}
async function assertInFolder(meta,id){
  if(!tokenReady()||!sessionFolder)throw Error("Connect Google Drive first.");
  if(meta.id!==id||meta.trashed||meta.parents?.length!==1)
    throw Error("The file is not in the connected DR-AU episode folder. No changes were made.");
  if(meta.parents[0]!==sessionFolder.id){
    if(id===reference(DIRECTORY).id)throw Error("The directory moved. Reconnect before saving.");
    await validateFolder(meta.parents[0]);
  }
  if(!meta.capabilities?.canEdit||meta.mimeType?.startsWith("application/vnd.google-apps."))
    throw Error("The project account cannot edit this data file. Check its sharing permissions.");
}
async function validateFolder(ref){
  const id=reference(ref).id,meta=await metadata(ref);
  if(meta.id!==id||meta.trashed||meta.mimeType!==FOLDER||!meta.capabilities?.canAddChildren||
    (id!==sessionFolder.id&&(meta.parents?.length!==1||meta.parents[0]!==sessionFolder.id)))
    throw Error("Choose a writable character folder directly inside the DR-AU episode directory's parent folder.");
  return meta;
}
async function listChildren(folder){
  const files=[];let page="";
  do{
    const query=new URLSearchParams({q:"'"+folder.id+"' in parents and trashed = false",fields:"nextPageToken,files("+META+")",pageSize:"100",supportsAllDrives:"true",includeItemsFromAllDrives:"true"});
    if(page)query.set("pageToken",page);
    const result=await (await request(API+"?"+query,{ref:fileReference(folder)})).json();
    files.push(...(result.files||[]));
    page=result.nextPageToken||"";
  }while(page);
  return files;
}
async function characterFolder(current,character,requested=""){
  const mapping=current.directory.characterFolders||{};
  const stored=Object.hasOwn(mapping,character)?mapping[character]:"";
  if(stored&&requested&&!sameReference(stored,requested))throw Error("This character already has a different registered Drive folder.");
  let ref=stored||requested;
  if(!ref&&character){
    const children=await listChildren(sessionFolder);
    const matches=children.filter(meta=>meta.mimeType===FOLDER&&!meta.trashed&&meta.name.toLowerCase()===character.toLowerCase());
    if(matches.length>1)throw Error("Multiple matching character folders. Paste the correct Drive folder link.");
    if(matches.length)ref=fileReference(matches[0]);
  }
  const folder=await validateFolder(ref||fileReference(sessionFolder));
  if(Object.entries(mapping).some(([key,value])=>key!==character&&sameReference(value,folder.id)))throw Error("This Drive folder is already assigned to another character.");
  return folder;
}
function folderMapping(current,character,folder){
  const mapping=current.directory.characterFolders||{};
  return folder.id===sessionFolder.id?mapping:{...mapping,[character]:fileReference(folder)};
}
async function verifyEntries(entries,folders={}){
  const refs=new Map();
  for(const entry of entries){
    for(const ref of entry.episodes.map(ep=>ep.driveId)){
      const id=reference(ref).id;
      if(id===reference(DIRECTORY).id||refs.has(id))throw Error("The directory contains duplicate or self-referencing Drive file IDs.");
      refs.set(id,ref);
    }
  }
  const owners=new Map(entries.flatMap(entry=>entry.episodes.map(ep=>[reference(ep.driveId).id,entry.id])));
  for(const ref of Object.values(folders))await validateFolder(ref);
  const list=[...refs];
  for(let offset=0;offset<list.length;offset+=6)
    await Promise.all(list.slice(offset,offset+6).map(async ([id,ref])=>{
      const meta=await metadata(ref);
      await assertInFolder(meta,id);
      const owner=owners.get(id),folder=Object.hasOwn(folders,owner)?folders[owner]:null;
      if(meta.parents[0]!==sessionFolder.id&&(!folder||!sameReference(folder,meta.parents[0])))throw Error("Registered episode is outside its assigned character folder.");
    }));
  return list.length;
}
async function readFile(ref){
  const {id}=reference(ref),meta=await metadata(ref);
  await assertInFolder(meta,id);
  if(!meta.version)throw Error("Drive did not return the file version.");
  const text=await (await request(API+"/"+encodeURIComponent(id)+"?alt=media&supportsAllDrives=true",{ref})).text();
  const current=await metadata(ref);
  await assertInFolder(current,id);
  if(String(current.version)!==String(meta.version))throw Error("The Drive file changed during the read. Retry.");
  return {ref,meta:current,text};
}
async function replaceFile(snapshot,content,type){
  const current=await metadata(snapshot.ref);
  await assertInFolder(current,reference(snapshot.ref).id);
  if(!current.version||!current.capabilities?.canEdit||current.trashed||String(current.version)!==String(snapshot.meta.version))
    throw Error("The Drive file changed while you were editing. Reload before saving.");
  const result=await (await request(UPLOAD+"/"+encodeURIComponent(current.id)+"?uploadType=media&supportsAllDrives=true&fields=id,version",{method:"PATCH",body:content,contentType:type,ref:snapshot.ref})).json();
  if(result.id!==current.id)throw Error("Drive returned an unexpected file ID.");
  return result;
}
async function readDirectory(){
  if(!DIRECTORY)throw Error("Connect to the DR-AU episode directory first.");
  const snapshot=await readFile(DIRECTORY);
  const directory=JSON.parse(snapshot.text);
  return {snapshot,directory,entries:validDirectory(directory)};
}
async function writeDirectory(current,entries,folders=current.directory.characterFolders||{}){
  const directory={...current.directory,characters:Object.fromEntries(entries.map(entry=>[entry.id,entry.episodes]))};
  if(Object.keys(folders).length||Object.hasOwn(directory,"characterFolders"))directory.characterFolders=folders;
  validDirectory(directory);
  if(same(current.directory,directory))return;
  await verifyEntries(entries,folders);
  await replaceFile(current.snapshot,JSON.stringify(directory,null,2),"application/json");
}
async function createFile(id,folderRef,name,content,type){
  const folder=reference(folderRef).id;
  const boundary="drau_"+crypto.randomUUID().replace(/-/g,"");
  const prefix="--"+boundary+"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"+JSON.stringify({id,name,parents:[folder],mimeType:type})+"\r\n--"+boundary+"\r\nContent-Type: "+type+"\r\n\r\n";
  const body=new Blob([prefix,content,"\r\n--"+boundary+"--\r\n"]);
  return (await request(UPLOAD+"?uploadType=multipart&supportsAllDrives=true&fields="+encodeURIComponent(META),{method:"POST",body,contentType:"multipart/related; boundary="+boundary,ref:folderRef})).json();
}
async function createAndRegister({kind,name,content,type,find,insert,folderRef:requested=""}){
  if(!connected())throw Error("Connect Google Drive first.");
  const key=config.clientId+":"+config.email+":"+DIRECTORY+":"+kind+":"+name;
  let pending=readStorage(PENDING,{})[key];
  let current=await readDirectory();
  const existing=find(current.entries);
  if(existing){
    if(!pending||!sameReference(existing,pending.id))throw Error("This filename or character ID is already registered. Open the existing file instead.");
    const existingFile=await readFile(existing);
    if(existingFile.text!==content)throw Error("The file is already registered with different content. Open the registered file to continue editing.");
    const all=readStorage(PENDING,{});delete all[key];writeStorage(PENDING,all);
    return {entries:current.entries,ref:existing};
  }
  const character=kind.startsWith("episode:")?kind.slice(8):"";
  const parent=await characterFolder(current,character,requested),folder=parent.id;
  if(pending&&pending.folder!==folder)throw Error("A previous upload belongs to a different folder. Inspect it before retrying.");
  const folderRef=fileReference(parent);
  if(!pending){
    const ids=await (await request(API+"/generateIds?count=1&space=drive")).json();
    const id=reference(ids.ids?.[0]).id;
    pending={id,folder};
    if(reference(folderRef).key)pending.folderKey=reference(folderRef).key;
    const all=readStorage(PENDING,{});all[key]=pending;writeStorage(PENDING,all);
  }
  // Generated IDs make failed/new-file retries idempotent. A conflict is
  // checked against the original data; never overwrite a different file.
  try{
    let ref;
    try{
      const created=await createFile(pending.id,folderRef,name,content,type);
      await assertInFolder(created,pending.id);
      if(created.parents[0]!==folder)throw Error("Uploaded file is outside the selected character folder.");
      ref=fileReference(created);
    }catch(error){
      if(error.status!==409)throw error;
      const saved=await readFile(pending.id);
      if(saved.meta.name!==name||!saved.meta.parents?.includes(folder)||saved.text!==content)
        throw Error("A previous upload exists with different content. Open it in Drive before continuing.");
      ref=fileReference(saved.meta);
    }
    current=await readDirectory();
    const registered=find(current.entries);
    if(registered&&!sameReference(registered,ref))throw Error("A conflicting directory entry was added. No existing entry was overwritten.");
    const entries=registered?current.entries:insert(current.entries,ref);
    const selected=await characterFolder(current,character,folderRef);
    await writeDirectory(current,entries,folderMapping(current,character,selected));
    const all=readStorage(PENDING,{});delete all[key];writeStorage(PENDING,all);
    return {entries,ref};
  }catch(error){
    throw Error(error.message+" Pending upload ID: "+pending.id+". Retry the same save without changing the content, or inspect that file in Drive.");
  }
}
let writing=false;
async function exclusive(task){
  if(!connected())throw Error("Connect Google Drive first.");
  if(writing)throw Error("Another Drive save is running.");
  writing=true;
  const guarded=async()=>{if(!sameReference(await publicDirectoryReference(),DIRECTORY))throw Error("The Worker directory changed. Reconnect before saving.");return task();};
  try{return navigator.locks?await navigator.locks.request("drau-jacey-drive-editor-write",guarded):await guarded();}
  finally{writing=false;}
}
function migrationFileName(name){
  return typeof name==="string"&&name.length<=180&&name.trim()===name&&!name.startsWith(".")&&name.endsWith(".json")&&!["episode_list.json","episode_directory.json"].includes(name.toLowerCase())&&!/[/\\\x00-\x1f\x7f]/.test(name);
}
function migrationData(text){
  if(new TextEncoder().encode(text).length>2*1024*1024)throw Error("Episode exceeds the Worker size limit.");
  const d=JSON.parse(text);
  if(!d||d.schema!=="companion-episode-v1"||typeof d.id!=="string"||!d.id.trim()||typeof d.title!=="string"||!d.title.trim()||!Array.isArray(d.triggers)||!d.triggers.length||d.triggers.some(t=>typeof t!=="string"||!t.trim())||typeof d.openingNode!=="string"||!d.nodes||typeof d.nodes!=="object"||Array.isArray(d.nodes)||!Object.hasOwn(d.nodes,d.openingNode))throw Error("Not a valid companion episode.");
  return d;
}
function usedReferences(current){
  return [...current.entries.flatMap(e=>e.episodes),...(current.directory.tests||[])].map(e=>reference(e.driveId).id);
}
async function listMigrationFiles(character="",folderRef=""){
  if(!connected())throw Error("Connect Google Drive first.");
  const current=await readDirectory(),folder=await characterFolder(current,character,folderRef);
  const used=new Set([...usedReferences(current),reference(DIRECTORY).id]);
  const files=[];
  for(const meta of await listChildren(folder)){
    if(!used.has(meta.id)&&migrationFileName(meta.name)&&meta.capabilities?.canEdit&&!meta.mimeType?.startsWith("application/vnd.google-apps.")&&meta.parents?.length===1&&meta.parents[0]===folder.id){
      await assertInFolder(meta,meta.id);files.push({name:meta.name,ref:fileReference(meta)});
    }
  }
  return {folder:folder.name,folderRef:fileReference(folder),files:files.sort((a,b)=>a.name.localeCompare(b.name))};
}
async function migrateEpisodes(character,inputs,onProgress=()=>{},folderRef=""){
  if(!/^[A-Za-z0-9_-]+$/.test(character))throw Error("Enter the exact character folder name.");
  return exclusive(async()=>{
    const results=[];
    const selected=await characterFolder(await readDirectory(),character,folderRef);
    for(const input of inputs){
      const name=input.name;
      try{
        if(!migrationFileName(name))throw Error("Not an episode filename.");
        const source=input.ref?await readFile(input.ref):null;
        if(source&&(source.meta.name!==name||source.meta.parents[0]!==selected.id))throw Error("Drive file moved or changed name; rescan the selected folder.");
        const content=source?source.text:await input.file.text();
        const data=migrationData(content);
        const current=await readDirectory();
        const owner=current.entries.find(e=>e.id===character);
        const existing=owner?.episodes.find(e=>e.file.toLowerCase()===name.toLowerCase());
        if(existing){
          if(source&&!sameReference(existing.driveId,input.ref))throw Error("A different Drive file is registered under this name.");
          if(!same(migrationData((await readFile(existing.driveId)).text),data))throw Error("Registered episode has different content; no overwrite.");
          results.push({name,status:"Already registered"});onProgress(results);continue;
        }
        let ref=source?fileReference(source.meta):null;
        if(!ref){
          const candidates=(await listMigrationFiles(character,fileReference(selected))).files.filter(e=>e.name.toLowerCase()===name.toLowerCase());
          const matches=[];
          for(const candidate of candidates){
            const saved=await readFile(candidate.ref);
            if(same(migrationData(saved.text),data))matches.push(candidate.ref);
          }
          if(matches.length>1||(!matches.length&&candidates.length))throw Error("Conflicting unregistered Drive file(s); choose the correct one in Drive.");
          ref=matches[0]||null;
        }
        const insert=(entries,driveId)=>{
          if(entries.some(e=>e.id===character))return entries.map(e=>e.id===character?{...e,episodes:[...e.episodes,{file:name,driveId}]}:e);
          return [...entries,{id:character,name:character,episodes:[{file:name,driveId}]}];
        };
        if(ref){
          const latest=await readDirectory();
          if(usedReferences(latest).includes(reference(ref).id))throw Error("Drive file is already assigned to another character or test.");
          if(latest.entries.find(e=>e.id===character)?.episodes.some(e=>e.file.toLowerCase()===name.toLowerCase()))throw Error("Directory changed; retry.");
          const destination=await characterFolder(latest,character,fileReference(selected));
          await writeDirectory(latest,insert(latest.entries,ref),folderMapping(latest,character,destination));
          results.push({name,status:"Registered existing Drive file"});
        }else{
          await createAndRegister({kind:"episode:"+character,name,content,type:"application/json",folderRef:fileReference(selected),
            find:entries=>entries.find(e=>e.id===character)?.episodes.find(e=>e.file.toLowerCase()===name.toLowerCase())?.driveId||null,insert});
          results.push({name,status:"Uploaded and registered"});
        }
      }catch(error){results.push({name,status:"Failed: "+error.message,failed:true});}
      onProgress(results);
      if(!connected())break;
    }
    return results;
  });
}

window.DRAUDriveEditor=Object.freeze({listMigrationFiles,migrateEpisodes,mount,hosted,connected,exclusive,readFile,replaceFile,readDirectory,createAndRegister,same,sameReference});
})();
