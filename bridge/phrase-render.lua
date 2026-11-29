-- Configure an optional installed instrument on a private workbench candidate.
local profile=reaper.get_ini_file():match("^(.*)[/\\]phrase%.ini$")
if not profile then return end
local function configure()
  local config=assert(io.open(profile.."/options.txt","rb"))
  local file=config:read("*l"); local plugin=config:read("*l"); local preset=config:read("*l"); config:close()
  local p,opened=reaper.EnumProjects(-1,"")
  local function normal(s) return s:gsub("\\","/"):lower() end
  assert(normal(opened)==normal(file),"Unexpected candidate project")
  local track=assert(reaper.GetTrack(p,0))
  local slot=reaper.TrackFX_AddByName(track,plugin,false,-1)
  assert(slot>=0 and reaper.TrackFX_GetInstrument(track)==slot,"Requested instrument unavailable")
  if preset~="" then assert(reaper.TrackFX_SetPreset(track,slot,preset),"Requested preset unavailable") end
  reaper.Main_SaveProject(p,false)
end
local ok,err=pcall(configure)
local out=assert(io.open(profile.."/receipt.tmp","wb")); out:write(ok and "ok" or tostring(err)); out:close()
os.rename(profile.."/receipt.tmp",profile.."/receipt.txt")
