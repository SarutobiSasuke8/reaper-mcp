-- REAPER MCP protocol 3. Native APIs only; no sockets, eval or extensions.
-- JSON requests, a handler registry, track GUID addressing and batch transactions.
-- Set REAPER_MCP_BRIDGE_DIR before launching REAPER, or use the resource subfolder.
local root = os.getenv("REAPER_MCP_BRIDGE_DIR") or (reaper.GetResourcePath() .. "/reaper-mcp-bridge")
reaper.RecursiveCreateDirectory(root, 0)
local PROTOCOL = 3
local MAX_REQUEST = 1048576
local unreadable = {}
local MAX_EVENTS = 2048
local MAX_BATCH = 64
local session = tostring(reaper.time_precise()) .. ":" .. tostring({})
local function writes_enabled() return os.getenv("REAPER_MCP_ALLOW_WRITES")=="true" end

-- JSON ------------------------------------------------------------------
local function quote(s)
  return '"' .. tostring(s):gsub('[%z\1-\31\\"]', function(c)
    return string.format('\\u%04x', string.byte(c))
  end) .. '"'
end
local function json(v)
  if type(v)=="string" then return quote(v) end
  if type(v)=="number" then
    if v~=v or v==math.huge or v==-math.huge then return "null" end
    return tostring(v)
  end
  if type(v)=="boolean" then return tostring(v) end
  if type(v)~="table" then return "null" end
  local parts={}
  if v.__array then
    for i=1,#v do parts[#parts+1]=json(v[i]) end
    return "["..table.concat(parts,",").."]"
  end
  for k,val in pairs(v) do parts[#parts+1]=quote(k)..":"..json(val) end
  return "{"..table.concat(parts,",").."}"
end
local escapes={['"']='"',['\\']='\\',['/']='/',b='\b',f='\f',n='\n',r='\r',t='\t'}
-- Strict decoder for requests written by the Node client. null is rejected: omit absent fields.
local function decode(s)
  local pos,depth=1,0
  local function fail(m) error("Invalid JSON: "..m,0) end
  local function ws() pos=s:find("[^ \t\r\n]",pos) or #s+1 end
  local function str()
    pos=pos+1
    local out={}
    while true do
      local stop=s:find('["\\]',pos) or fail("unterminated string")
      if stop>pos then out[#out+1]=s:sub(pos,stop-1) end
      pos=stop
      if s:sub(pos,pos)=='"' then pos=pos+1; return table.concat(out) end
      local e=s:sub(pos+1,pos+1)
      if e=="u" then
        local cp=tonumber(s:sub(pos+2,pos+5),16) or fail("escape")
        pos=pos+6
        if cp>=0xD800 and cp<=0xDBFF then
          local lo=s:sub(pos,pos+1)=="\\u" and tonumber(s:sub(pos+2,pos+5),16)
          if not lo or lo<0xDC00 or lo>0xDFFF then fail("surrogate") end
          cp=0x10000+(cp-0xD800)*0x400+(lo-0xDC00); pos=pos+6
        elseif cp>=0xDC00 and cp<=0xDFFF then fail("surrogate") end
        out[#out+1]=utf8.char(cp)
      else
        out[#out+1]=escapes[e] or fail("escape"); pos=pos+2
      end
    end
  end
  local value
  function value()
    ws()
    local c=s:sub(pos,pos)
    if c=='"' then return str() end
    if c=="{" or c=="[" then
      depth=depth+1; if depth>16 then fail("depth") end
      local t,close={},c=="{" and "}" or "]"
      pos=pos+1; ws()
      if s:sub(pos,pos)==close then pos=pos+1; depth=depth-1; return t end
      while true do
        if c=="{" then
          ws(); if s:sub(pos,pos)~='"' then fail("key") end
          local k=str(); ws()
          if s:sub(pos,pos)~=":" then fail("colon") end
          pos=pos+1; t[k]=value()
        else t[#t+1]=value() end
        ws()
        local d=s:sub(pos,pos); pos=pos+1
        if d==close then depth=depth-1; return t end
        if d~="," then fail("separator") end
      end
    end
    if s:sub(pos,pos+3)=="true" then pos=pos+4; return true end
    if s:sub(pos,pos+4)=="false" then pos=pos+5; return false end
    local text=s:match("^-?%d+%.?%d*[eE]?[+-]?%d*",pos)
    local n=text and tonumber(text) or fail("value")
    pos=pos+#text
    return n
  end
  local v=value(); ws()
  if pos<=#s then fail("trailing data") end
  return v
end
local function clean(err) return (tostring(err):gsub("^.-:%d+: ","")):sub(1,300) end
local function open_projects()
  local n=0
  while reaper.EnumProjects(n,"") do n=n+1 end
  return n
end

-- Files and project identity --------------------------------------------
local function atomic(name, content)
  local f=assert(io.open(root.."/"..name..".tmp","wb")); f:write(content); f:close()
  assert(os.rename(root.."/"..name..".tmp",root.."/"..name))
end
local last_project, last_revision, epoch = nil, nil, 0
local function current()
  local p,filename = reaper.EnumProjects(-1, "")
  local key=tostring(p)..":"..filename..":"..reaper.GetTrackGUID(reaper.GetMasterTrack(p))
  local revision=reaper.GetProjectStateChangeCount(p)
  if key~=last_project or (last_revision and revision<last_revision) then epoch=epoch+1 end
  last_project,last_revision=key,revision
  return p, session..":"..epoch..":"..key, revision
end

-- Argument validation ----------------------------------------------------
local function num(v,lo,hi,integer)
  assert(type(v)=="number" and v==v and v>=lo and v<=hi and (not integer or v%1==0),"Invalid number")
  return v
end
local function text(v,message,max)
  assert(type(v)=="string" and #v<=(max or 800) and not v:find('[%z\r\n]'),message or "Invalid text")
  return v
end
local function list(v,max)
  if v==nil then return {} end
  assert(type(v)=="table" and #v<=max,"List limit")
  return v
end
-- A track reference is a zero-based index or the track GUID in braces.
local function resolve_track(p,ref,missing)
  if type(ref)=="number" then
    num(ref,0,255,true)
    return assert(reaper.GetTrack(p,ref),missing or "Track not found"),ref
  end
  assert(type(ref)=="string" and ref:match("^{[%x%-]+}$"),"Invalid track reference")
  local wanted=ref:upper()
  for i=0,reaper.CountTracks(p)-1 do
    local t=reaper.GetTrack(p,i)
    if reaper.GetTrackGUID(t):upper()==wanted then return t,i end
  end
  error(missing or "Track not found",0)
end

-- Views -------------------------------------------------------------------
local function track_view(t)
  local _,name=reaper.GetTrackName(t)
  local vol=reaper.GetMediaTrackInfo_Value(t,"D_VOL")
  return {name=name,guid=reaper.GetTrackGUID(t),volume_db=vol>0 and math.max(-150,20*math.log(vol,10)) or -150,
    pan=reaper.GetMediaTrackInfo_Value(t,"D_PAN"),mute=reaper.GetMediaTrackInfo_Value(t,"B_MUTE")~=0,
    solo=reaper.GetMediaTrackInfo_Value(t,"I_SOLO")~=0,
    itemCount=reaper.CountTrackMediaItems(t),fxCount=reaper.TrackFX_GetCount(t)}
end
local function item_view(p,it)
  local take=reaper.GetActiveTake(it)
  local _,guid=reaper.GetSetMediaItemInfo_String(it,'GUID','',false)
  local takeguid='';if take then _,takeguid=reaper.GetSetMediaItemTakeInfo_String(take,'GUID','',false) end
  local pos=reaper.GetMediaItemInfo_Value(it,'D_POSITION')
  local start=reaper.TimeMap2_timeToQN(p,pos)
  return {guid=guid,takeGuid=takeguid,isMidi=take and reaper.TakeIsMIDI(take) or false,
    startBeat=start,lengthBeats=reaper.TimeMap2_timeToQN(p,pos+reaper.GetMediaItemInfo_Value(it,'D_LENGTH'))-start,
    looped=reaper.GetMediaItemInfo_Value(it,'B_LOOPSRC')~=0}
end
local function item_detail(p,it)
  local view=item_view(p,it)
  local take=reaper.GetActiveTake(it)
  view.positionSeconds=reaper.GetMediaItemInfo_Value(it,'D_POSITION')
  view.lengthSeconds=reaper.GetMediaItemInfo_Value(it,'D_LENGTH')
  view.mute=reaper.GetMediaItemInfo_Value(it,'B_MUTE')~=0
  local vol=reaper.GetMediaItemInfo_Value(it,'D_VOL')
  view.gainDb=vol>0 and math.max(-150,20*math.log(vol,10)) or -150
  view.fadeInSeconds=reaper.GetMediaItemInfo_Value(it,'D_FADEINLEN')
  view.fadeOutSeconds=reaper.GetMediaItemInfo_Value(it,'D_FADEOUTLEN')
  view.takeCount=reaper.CountTakes(it)
  if take then
    local _,name=reaper.GetSetMediaItemTakeInfo_String(take,'P_NAME','',false)
    view.name=name
    if not view.isMidi then
      local source=reaper.GetMediaItemTake_Source(take)
      if source then
        view.file=reaper.GetMediaSourceFileName(source,'')
        view.sourceLengthSeconds=reaper.GetMediaSourceLength(source)
        view.sourceOffsetSeconds=reaper.GetMediaItemTakeInfo_Value(take,'D_STARTOFFS')
        view.playRate=reaper.GetMediaItemTakeInfo_Value(take,'D_PLAYRATE')
        view.preservePitch=reaper.GetMediaItemTakeInfo_Value(take,'B_PPITCH')~=0
      end
    end
  end
  return view
end
local function transport_view(p)
  local state=reaper.GetPlayStateEx(p)
  local position=(state&1)~=0 and reaper.GetPlayPositionEx(p) or reaper.GetCursorPositionEx(p)
  local loop_start,loop_end=reaper.GetSet_LoopTimeRange2(p,false,true,0,0,false)
  return {state=(state&4)~=0 and "recording" or (state&2)~=0 and "paused" or (state&1)~=0 and "playing" or "stopped",
    positionSeconds=position,positionBeats=reaper.TimeMap2_timeToQN(p,position),
    cursorSeconds=reaper.GetCursorPositionEx(p),
    loop={enabled=reaper.GetSetRepeatEx(p,-1)==1,startSeconds=loop_start,endSeconds=loop_end,
      startBeat=reaper.TimeMap2_timeToQN(p,loop_start),endBeat=reaper.TimeMap2_timeToQN(p,loop_end)}}
end
local function marker_views(p)
  local total=reaper.CountProjectMarkers(p)
  assert(total<=2048,"Marker read limit")
  local out={__array=true}
  for i=0,total-1 do
    local _,region,pos,finish,name,id,color=reaper.EnumProjectMarkers3(p,i)
    local m={id=id,isRegion=region,name=name,startSeconds=pos,startBeat=reaper.TimeMap2_timeToQN(p,pos),color=color}
    if region then m.endSeconds=finish;m.endBeat=reaper.TimeMap2_timeToQN(p,finish) end
    out[#out+1]=m
  end
  return out
end
local function tempo_point(p,index)
  local ok,time,_,_,bpm,numerator,denominator,linear=reaper.GetTempoTimeSigMarker(p,index)
  assert(ok,"Tempo marker not found")
  local point={index=index,timeSeconds=time,beat=reaper.TimeMap2_timeToQN(p,time),bpm=bpm,linear=linear}
  if numerator>0 then point.timeSignature={numerator=numerator,denominator=denominator} end
  return point
end
local function tempo_map(p)
  local count=reaper.CountTempoTimeSigMarkers(p)
  assert(count<=2048,"Tempo map read limit")
  local points={__array=true}
  for i=0,count-1 do points[#points+1]=tempo_point(p,i) end
  local bpm,beats_per_bar=reaper.GetProjectTimeSignature2(p)
  return {projectBpm=bpm,beatsPerBar=beats_per_bar,markers=points}
end
local function fx_target(p,ref)
  if ref=="master" then return reaper.GetMasterTrack(p) end
  return resolve_track(p,ref)
end
local function track_fx(p, track_ref, fx)
  local t=fx_target(p,track_ref)
  assert(fx>=0 and fx<reaper.TrackFX_GetCount(t),"Track FX not found")
  assert(not reaper.TrackFX_GetOffline(t,fx),"Track FX is offline")
  return t
end
local function fx_parameter(t, fx, index)
  assert(index>=0 and index<reaper.TrackFX_GetNumParams(t,fx),"Parameter not found")
  local ok,name=reaper.TrackFX_GetParamName(t,fx,index,"")
  assert(ok,"Cannot read parameter name")
  local formatted,label=reaper.TrackFX_GetFormattedParamValue(t,fx,index,"")
  return {index=index,name=name,normalized=reaper.TrackFX_GetParamNormalized(t,fx,index),
    formatted=formatted and label or nil}
end
local function envelope_point(env,index)
  local ok,time,value,shape,tension,selected=reaper.GetEnvelopePoint(env,index)
  assert(ok,"Envelope point not found")
  return {index=index,timeSeconds=time,value=value,shape=shape,tension=tension,selected=selected}
end

-- Reads -------------------------------------------------------------------
local function track_routes(track,category)
  local routes={__array=true}
  local count=reaper.GetTrackNumSends(track,category)
  assert(count<=256,"Track routing limit exceeded")
  for i=0,count-1 do
    local function get(key) return reaper.GetTrackSendInfo_Value(track,category,i,key) end
    local route={index=i,sourceChannel=get("I_SRCCHAN"),destinationChannel=get("I_DSTCHAN"),
      gain=get("D_VOL"),muted=get("B_MUTE")~=0,mode=get("I_SENDMODE"),midiFlags=get("I_MIDIFLAGS")}
    if category==0 then route.destinationGuid=reaper.GetTrackGUID(get("P_DESTTRACK"))
    else route.sourceGuid=reaper.GetTrackGUID(get("P_SRCTRACK")) end
    routes[#routes+1]=route
  end
  return routes
end

local function track_fx_views(t)
  local fx={__array=true}; assert(reaper.TrackFX_GetCount(t)<=128,"FX limit exceeded")
  for i=0,reaper.TrackFX_GetCount(t)-1 do
    local _,name=reaper.TrackFX_GetFXName(t,i)
    fx[#fx+1]={index=i,name=name,guid=reaper.TrackFX_GetFXGUID(t,i),enabled=reaper.TrackFX_GetEnabled(t,i),parameterCount=reaper.TrackFX_GetNumParams(t,i)}
  end
  return fx
end

local function find_region(p,query)
  local wanted=text(query.name,"Invalid region name",200):lower()
  local markers=marker_views(p)
  local function named(name)
    local matches={}
    for _,marker in ipairs(markers) do
      if marker.isRegion and marker.name:lower()==name then matches[#matches+1]=marker end
    end
    return matches
  end
  local matches=named(wanted)
  local occurrence=query.occurrence
  if #matches==0 and not occurrence then
    local base,n=wanted:match("^(.-)%s+(%d+)$")
    if base then matches=named(base); occurrence=tonumber(n) end
  end
  assert(#matches>0,"No region with that name; read /markers")
  assert(#matches==1 or occurrence,"Ambiguous region name; supply its one-based occurrence")
  return assert(matches[num(occurrence or 1,1,2048,true)],"Region occurrence not found")
end

local function session_track_page(p,scope,offset,limit,query)
  num(offset,0,100000,true)
  num(limit,1,200,true)
  local count,get_track=reaper.CountTracks,reaper.GetTrack
  if scope=="selected_tracks" then
    count,get_track=reaper.CountSelectedTracks,reaper.GetSelectedTrack
  end
  local total=count(p)
  local region=query and find_region(p,query)
  if region then
    region.startEffectiveBpm=reaper.TimeMap2_GetDividedBpmAtTime(p,region.startSeconds)
    region.tempoChanges={__array=true}
    for _,point in ipairs(tempo_map(p).markers) do
      if point.timeSeconds>=region.startSeconds and point.timeSeconds<region.endSeconds then
        region.tempoChanges[#region.tempoChanges+1]=point
      end
    end
  end
  local tracks={__array=true}
  local scanned,matched=0,0
  for i=offset,math.min(total,offset+limit)-1 do
    local track=get_track(p,i)
    local view=track_view(track)
    view.index=reaper.GetMediaTrackInfo_Value(track,"IP_TRACKNUMBER")-1
    view.selected=reaper.IsTrackSelected(track)
    view.sendCount=reaper.GetTrackNumSends(track,0)
    view.receiveCount=reaper.GetTrackNumSends(track,-1)
    if region then
      matched=matched+view.sendCount+view.receiveCount+view.fxCount
      assert(matched<=2048,"Region detail limit; request a smaller track page")
      local parent=reaper.GetParentTrack(track)
      view.mainSend=reaper.GetMediaTrackInfo_Value(track,"B_MAINSEND")~=0
      view.parentGuid=parent and reaper.GetTrackGUID(parent) or "master"
      view.hardwareSendCount=reaper.GetTrackNumSends(track,1)
      view.sends=track_routes(track,0)
      view.receives=track_routes(track,-1)
      view.fx=track_fx_views(track)
      view.items={__array=true}
      scanned=scanned+view.itemCount
      assert(scanned<=65536,"Region item scan limit; request a smaller track page")
      for j=0,view.itemCount-1 do
        local item=reaper.GetTrackMediaItem(track,j)
        local pos=reaper.GetMediaItemInfo_Value(item,"D_POSITION")
        local length=reaper.GetMediaItemInfo_Value(item,"D_LENGTH")
        if length>0 and pos<region.endSeconds and pos+length>region.startSeconds then
          matched=matched+1
          assert(matched<=2048,"Region item limit; request a smaller track page")
          local detail=item_view(p,item)
          local take=reaper.GetActiveTake(item)
          detail.takeName=take and reaper.GetTakeName(take) or ""
          detail.muted=reaper.GetMediaItemInfo_Value(item,"B_MUTE")~=0
          detail.index=j
          view.items[#view.items+1]=detail
        end
      end
    end
    tracks[#tracks+1]=view
  end
  local start,finish=reaper.GetSet_LoopTimeRange2(p,false,false,0,0,false)
  local _,project,revision=current()
  return {total=total,offset=offset,items=tracks,project=project,revision=revision,region=region,
    timeSelection={startSeconds=start,endSeconds=finish,
      startBeat=reaper.TimeMap2_timeToQN(p,start),endBeat=reaper.TimeMap2_timeToQN(p,finish)}}
end

local function get_value(p, object_path, region)
  local scope,first,size=object_path:match("^/project/session/([a-z_]+)/page/(%d+)/(%d+)$")
  if scope=="tracks" or scope=="selected_tracks" then
    return session_track_page(p,scope,tonumber(first),tonumber(size),region)
  end
  -- /tracks/{GUID}/... addresses the same objects as /tracks/<index>/...
  local guid,rest=object_path:match("^/tracks/({[%x%-]+})(.*)$")
  if guid then
    local _,resolved=resolve_track(p,guid)
    object_path="/tracks/"..resolved..rest
  end
  local master=object_path:match("^/project/master/fx/(%d+/parameters.*)$")
  if master then object_path="/tracks/0/fx/"..master end
  local tr,slot,control=object_path:match("^/tracks/(%d+)/fx/(%d+)/parameters/(%d+)/envelope$")
  if tr then
    local fx,index=tonumber(slot),tonumber(control)
    local t=track_fx(p,master and "master" or tonumber(tr),fx)
    fx_parameter(t,fx,index)
    local env=reaper.GetFXEnvelope(t,fx,index,false)
    local points={__array=true}
    if not env then return {exists=false,points=points} end
    local count=reaper.CountEnvelopePoints(env)
    assert(count<=2048,"Envelope read limit exceeded")
    for i=0,count-1 do points[#points+1]=envelope_point(env,i) end
    return {exists=true,points=points,automationItems=reaper.CountAutomationItems(env)}
  end
  local ti,fi,pi=object_path:match("^/tracks/(%d+)/fx/(%d+)/parameters/(%d+)$")
  local offset,limit
  if not ti then
    ti,fi,offset,limit=object_path:match("^/tracks/(%d+)/fx/(%d+)/parameters/page/(%d+)/(%d+)$")
  end
  if not ti then ti,fi=object_path:match("^/tracks/(%d+)/fx/(%d+)/parameters$") end
  if ti then
    local fx=tonumber(fi)
    local t=track_fx(p,master and "master" or tonumber(ti),fx)
    if pi then return fx_parameter(t,fx,tonumber(pi)) end
    local count=reaper.TrackFX_GetNumParams(t,fx)
    local first,last=0,count-1
    if offset then
      first=tonumber(offset)
      limit=tonumber(limit)
      assert(first<=100000 and limit>=1 and limit<=200,"Invalid parameter page")
      last=math.min(last,first+limit-1)
    else
      assert(count<=256,"Use reaper_list for more than 256 parameters")
    end
    local parameters={__array=true}
    for i=first,last do parameters[#parameters+1]=fx_parameter(t,fx,i) end
    if offset then return {total=count,offset=first,items=parameters} end
    return parameters
  end
  local vt,vi=object_path:match('^/tracks/(%d+)/items/(%d+)$')
  if vt then return item_detail(p,assert(reaper.GetTrackMediaItem(assert(reaper.GetTrack(p,tonumber(vt)),"Track not found"),tonumber(vi)),"Item not found")) end

  if object_path=="/plugins" then
    local plugins={__array=true}
    for i=0,2047 do local ok,name,id=reaper.EnumInstalledFX(i);if not ok then break end;plugins[#plugins+1]={name=name,id=id} end
    return plugins
  end
  local ci,cj=object_path:match("^/tracks/(%d+)/items/(%d+)/controllers$")
  if ci then
    local tr=assert(reaper.GetTrack(p,tonumber(ci)),"Track not found")
    local it=assert(reaper.GetTrackMediaItem(tr,tonumber(cj)),"Item not found")
    local take=assert(reaper.GetActiveTake(it),"Take not found")
    assert(reaper.TakeIsMIDI(take),"Not MIDI")
    local _,_,count=reaper.MIDI_CountEvts(take);assert(count<=10000,"Controller read limit")
    local events={__array=true}
    for i=0,count-1 do
      local ok,selected,muted,pos,msg,channel,cc,value=reaper.MIDI_GetCC(take,i)
      if ok and msg==176 then events[#events+1]={index=i,selected=selected,muted=muted,beat=reaper.MIDI_GetProjQNFromPPQPos(take,pos),controller=cc,value=value,channel=channel} end
    end
    return events
  end
  local ti,ii=object_path:match("^/tracks/(%d+)/items/(%d+)/notes$")
  if ti then
    local tr=assert(reaper.GetTrack(p,tonumber(ti)),"Track not found")
    local it=assert(reaper.GetTrackMediaItem(tr,tonumber(ii)),"Item not found")
    local take=assert(reaper.GetActiveTake(it),"Take not found")
    assert(reaper.TakeIsMIDI(take),"Not MIDI")
    local _,count=reaper.MIDI_CountEvts(take);assert(count<=10000,"Note read limit")
    local notes={__array=true}
    for i=0,count-1 do local ok,selected,muted,start,ending,channel,pitch,velocity=reaper.MIDI_GetNote(take,i);notes[#notes+1]={index=i,selected=selected,muted=muted,startBeat=reaper.MIDI_GetProjQNFromPPQPos(take,start),endBeat=reaper.MIDI_GetProjQNFromPPQPos(take,ending),channel=channel,pitch=pitch,velocity=velocity} end
    return notes
  end
  if object_path=="/project/master/fx" then return track_fx_views(reaper.GetMasterTrack(p)) end
  if object_path=="/project/transport" then return transport_view(p) end
  if object_path=="/project/tempo_map" then return tempo_map(p) end
  if object_path=="/markers" then return marker_views(p) end
  if object_path=="/project" then return {name=reaper.GetProjectName(p),tempo=reaper.Master_GetTempo(),trackCount=reaper.CountTracks(p),openProjects=open_projects()} end
  if object_path=="/project/tempo" then return reaper.Master_GetTempo() end
  if object_path=="/tracks" then
    assert(reaper.CountTracks(p)<=256,"Track limit exceeded; use individual track paths")
    local tracks={__array=true}
    for i=0,reaper.CountTracks(p)-1 do tracks[#tracks+1]=track_view(reaper.GetTrack(p,i)) end
    return tracks
  end
  local index,field=object_path:match("^/tracks/(%d+)/([%w_]+)$")
  if not index then index=object_path:match("^/tracks/(%d+)$") end
  assert(index,"Unsupported live path")
  local t=reaper.GetTrack(p,tonumber(index)); assert(t,"Track not found")
  if field=="sends" then return track_routes(t,0) end
  if field=="receives" then return track_routes(t,-1) end
  if field=="notes" then
    -- Every MIDI note on the track, across its items, as project beats.
    local notes={__array=true}
    for i=0,reaper.CountTrackMediaItems(t)-1 do
      local it=reaper.GetTrackMediaItem(t,i)
      local take=reaper.GetActiveTake(it)
      if take and reaper.TakeIsMIDI(take) and reaper.GetMediaItemInfo_Value(it,'B_MUTE')==0 then
        local _,count=reaper.MIDI_CountEvts(take)
        assert(#notes+count<=20000,"Note read limit; this track has too many notes")
        for n=0,count-1 do
          local ok,_,muted,start,ending,channel,pitch,velocity=reaper.MIDI_GetNote(take,n)
          if ok and not muted then
            notes[#notes+1]={item=i,index=n,startBeat=reaper.MIDI_GetProjQNFromPPQPos(take,start),
              endBeat=reaper.MIDI_GetProjQNFromPPQPos(take,ending),channel=channel,pitch=pitch,velocity=velocity}
          end
        end
      end
    end
    return notes
  end
  if field=="items" then
    local count=reaper.CountTrackMediaItems(t)
    assert(count<=2048,"Item read limit; this track has too many items")
    local items={__array=true}
    for i=0,count-1 do
      local view=item_detail(p,reaper.GetTrackMediaItem(t,i));view.index=i
      items[#items+1]=view
    end
    return items
  end
  if field=="fx" then return track_fx_views(t) end
  local view=track_view(t)
  if field then assert(view[field]~=nil,"Unsupported live track field"); return view[field] end
  return view
end

-- Handler registry --------------------------------------------------------
-- A handler validates its named arguments against the live project, fills the
-- preview fields of `result` and returns the function that performs the edit.
-- undo: wrap in one native undo block. batch: may run as a step of a transaction.
local handlers={}
local function define(name,options,fn) handlers[name]={fn=fn,undo=options.undo,batch=options.batch} end
local fx_undo, fx_edit_count = nil, 0

define("set_track",{undo=true,batch=true},function(p,a,result)
  local t=resolve_track(p,a.track)
  local field,value=a.field,a.value
  local param
  if field=="name" then text(value,"Invalid name")
  elseif field=="mute" then assert(type(value)=="boolean","Invalid mute"); param="B_MUTE"; value=value and 1 or 0
  elseif field=="solo" then assert(type(value)=="boolean","Invalid solo"); param="I_SOLO"; value=value and 2 or 0
  elseif field=="volume_db" then assert(type(value)=="number" and value>=-150 and value<=24,"Invalid gain"); param="D_VOL"; value=10^(value/20)
  elseif field=="pan" then assert(type(value)=="number" and value>=-1 and value<=1,"Invalid pan"); param="D_PAN"
  else error("Unsupported live field",0) end
  result.track=track_view(t)
  return function()
    local ok=pcall(function()
      if field=="name" then assert(reaper.GetSetMediaTrackInfo_String(t,"P_NAME",value,true))
      else assert(reaper.SetMediaTrackInfo_Value(t,param,value)) end
    end)
    assert(ok,"Mutation failed; inspect state and undo before retrying")
    result.track=track_view(t)
  end
end)

-- REAPER stores FX envelope points in native units, with optional envelope scaling.
local function envelope_value(env,minimum,maximum,normalized)
  assert(maximum>minimum,"Invalid parameter range")
  return reaper.ScaleToEnvelopeMode(reaper.GetEnvelopeScalingMode(env),minimum+(maximum-minimum)*normalized)
end
define("live_edit_fx_envelope_point",{undo=true,batch=true},function(p,a,result)
  assert(reaper.GetPlayStateEx(p)==0,"Stop transport before editing automation")
  local fx=num(a.fx,0,9999,true)
  local t=track_fx(p,a.track,fx)
  assert(reaper.TrackFX_GetFXGUID(t,fx)==a.fxGuid,"FX identity changed")
  local param=num(a.parameter,0,reaper.TrackFX_GetNumParams(t,fx)-1,true)
  local _,minimum,maximum=reaper.TrackFX_GetParam(t,fx,param)
  local env=assert(reaper.GetFXEnvelope(t,fx,param,false),"Existing FX envelope required")
  assert(maximum>minimum,"Invalid parameter range")
  assert(reaper.CountAutomationItems(env)==0,"Envelope with automation items unsupported")
  local index=num(a.point,1,reaper.CountEnvelopePoints(env)-2,true)
  local left,point,right=envelope_point(env,index-1),envelope_point(env,index),envelope_point(env,index+1)
  assert(math.abs(point.timeSeconds-num(a.timeSeconds,0,86400))<0.0000001,"Point time changed")
  assert(left.timeSeconds<point.timeSeconds and point.timeSeconds<right.timeSeconds,"Distinct anchors required")
  assert(left.shape<=1 and point.shape<=1,"Only linear and square segments supported")
  if index>=2 then assert(envelope_point(env,index-2).shape<=1,"Curved outer anchor unsupported") end
  assert(right.shape<=1,"Curved outer anchor unsupported")
  result.before=point;result.startSeconds=left.timeSeconds;result.endSeconds=right.timeSeconds
  result.requested=num(a.normalized,0,1)
  return function()
    assert(reaper.SetEnvelopePoint(env,index,point.timeSeconds,envelope_value(env,minimum,maximum,result.requested),point.shape,point.tension,point.selected,false),"Envelope write failed")
    result.after=envelope_point(env,index)
  end
end)

local function prepare_send(p,a,result)
  local src=resolve_track(p,a.source,"Source not found")
  local dest=resolve_track(p,a.destination,"Destination not found")
  assert(reaper.GetTrackGUID(src)==a.sourceGuid and reaper.GetTrackGUID(dest)==a.destinationGuid,"Track identity changed")
  assert(a.pair=="1/2" or a.pair=="3/4","Unknown destination pair")
  local dstchan=a.pair=="3/4" and 2 or 0
  local compressor=a.compressor
  if compressor then
    assert(dstchan==2 and reaper.GetPlayStateEx(p)==0,"Stop transport and use pair 3/4 for compression")
    assert(reaper.TrackFX_GetCount(dest)<128 and reaper.GetMediaTrackInfo_Value(dest,"I_FXEN")~=0,"Destination FX unavailable")
    num(compressor.threshold,0,1);num(compressor.ratio,0,1)
  end
  local gain=10^(num(a.gainDb,-150,12)/20)
  for i=0,reaper.GetTrackNumSends(src,0)-1 do
    assert(reaper.GetTrackSendInfo_Value(src,0,i,"P_DESTTRACK")~=dest or
      reaper.GetTrackSendInfo_Value(src,0,i,"I_DSTCHAN")~=dstchan,"Send to that pair already exists")
  end
  local seen,queue={}, {dest}
  while #queue>0 do
    local node=table.remove(queue)
    assert(node~=src,"Send would create feedback")
    if not seen[node] then
      seen[node]=true
      if reaper.GetMediaTrackInfo_Value(node,"B_MAINSEND")~=0 then
        local parent=reaper.GetParentTrack(node)
        if parent then queue[#queue+1]=parent end
      end
      for i=0,reaper.GetTrackNumSends(node,0)-1 do
        queue[#queue+1]=reaper.GetTrackSendInfo_Value(node,0,i,"P_DESTTRACK")
      end
    end
  end
  return function()
    local width=reaper.GetMediaTrackInfo_Value(dest,"I_NCHAN")
    local widened=width<dstchan+2
    local send,fx=-1,-1
    local ok,err=pcall(function()
      if widened then assert(reaper.SetMediaTrackInfo_Value(dest,"I_NCHAN",dstchan+2),"Channel expansion failed") end
      send=reaper.CreateTrackSend(src,dest)
      assert(send>=0,"Send creation failed")
      local function set(key,value) assert(reaper.SetTrackSendInfo_Value(src,0,send,key,value),"Send setup failed: "..key) end
      set("I_SRCCHAN",0);set("I_DSTCHAN",dstchan);set("I_MIDIFLAGS",31);set("I_SENDMODE",0);set("D_VOL",gain)
      set("D_PAN",0);set("B_MUTE",0);set("B_PHASE",0);set("B_MONO",0)
      if compressor then
        fx=reaper.TrackFX_AddByName(dest,"VST: ReaComp (Cockos)",false,-1)
        assert(fx>=0 and not reaper.TrackFX_GetOffline(dest,fx),"ReaComp unavailable")
        local controls={fx=fx,guid=reaper.TrackFX_GetFXGUID(dest,fx)}
        for index=0,reaper.TrackFX_GetNumParams(dest,fx)-1 do
          local _,name=reaper.TrackFX_GetParamName(dest,fx,index,"")
          local key=name:lower()
          -- The native routing fixture verifies detector step 2 against a bypass stem.
          local value=({signin=2/1084,threshold=compressor.threshold,ratio=compressor.ratio})[key]
          if value then
            assert(reaper.TrackFX_SetParamNormalized(dest,fx,index,value),"Compressor parameter rejected")
            reaper.TrackFX_EndParamEdit(dest,fx,index)
            controls[key]=fx_parameter(dest,fx,index)
            assert(math.abs(controls[key].normalized-value)<0.00001,"Compressor readback mismatch")
          end
        end
        assert(controls.signin and controls.signin.formatted=="2" and controls.threshold and controls.ratio,"Unsupported ReaComp detector")
        result.compressor=controls
      end
    end)
    if not ok then
      if fx>=0 then reaper.TrackFX_Delete(dest,fx) end
      if send>=0 then reaper.RemoveTrackSend(src,0,send) end
      if widened then reaper.SetMediaTrackInfo_Value(dest,"I_NCHAN",width) end
      error(err,0)
    end
    result.index=send
  end
end
define("live_add_send",{undo=true,batch=true},prepare_send)
define("live_add_sidechain",{undo=true,batch=true},function(p,a,result)
  assert(a.compressor,"Compressor settings required")
  return prepare_send(p,a,result)
end)

define("live_revert_fx_edit",{},function(p,a,result)
  local _,identity,revision=current()
  assert(fx_undo and fx_undo.token==a.undoToken and fx_undo.project==identity and fx_undo.revision==revision
    and reaper.Undo_CanUndo2(p)==fx_undo.label,"FX edit is no longer the current undo step")
  return function()
    assert(reaper.Undo_DoUndo2(p)~=0,"REAPER could not undo the edit")
    fx_undo=nil
  end
end)

-- An FX is addressed by track and chain index, and confirmed by its GUID. Inside a batch the GUID of an
-- FX added by an earlier step is not known yet, so part of its name is accepted as the check instead.
local function resolve_fx(p,a)
  local fx=num(a.fx,0,2147483647,true)
  local t=track_fx(p,a.track,fx)
  if a.fxGuid~=nil then
    assert(reaper.TrackFX_GetFXGUID(t,fx)==a.fxGuid,"FX identity changed; inspect the chain again")
  else
    local wanted=text(a.fxName,"Give fxGuid or fxName",200)
    assert(#wanted>=3,"fxName needs at least 3 characters")
    local _,name=reaper.TrackFX_GetFXName(t,fx)
    assert(name:lower():find(wanted:lower(),1,true),"FX identity changed; inspect the chain again")
  end
  return t,fx
end
-- A parameter is its index, or its exact name as listed under /tracks/{track}/fx/{fx}/parameters.
local function resolve_parameter(t,fx,a)
  if a.parameter~=nil then return num(a.parameter,0,2147483647,true) end
  local wanted=text(a.parameterName,"Give parameter or parameterName",200)
  local count=reaper.TrackFX_GetNumParams(t,fx)
  assert(count<=4096,"Too many parameters to search by name; use the parameter index")
  for i=0,count-1 do
    local ok,name=reaper.TrackFX_GetParamName(t,fx,i,"")
    if ok and name==wanted then return i end
  end
  error("Parameter not found",0)
end
local function installed_plugin(wanted)
  text(wanted,"Invalid plugin")
  for i=0,10000 do
    local ok,name,ident=reaper.EnumInstalledFX(i)
    if not ok then break end
    if name==wanted or ident==wanted then return ident end
  end
  error("Plugin not installed/scanned; read /plugins",0)
end
define("live_add_fx",{undo=true,batch=true},function(p,a,result)
  local t=fx_target(p,a.track)
  assert(reaper.TrackFX_GetCount(t)<128,"FX limit")
  local found=installed_plugin(a.plugin)
  return function()
    local fx=reaper.TrackFX_AddByName(t,found,false,-1);assert(fx>=0,"Plugin failed to load")
    if reaper.TrackFX_GetOffline(t,fx) then reaper.TrackFX_Delete(t,fx);error("Plugin failed to load; inserted FX removed",0) end
    local _,name=reaper.TrackFX_GetFXName(t,fx)
    result.fx=fx;result.name=name;result.guid=reaper.TrackFX_GetFXGUID(t,fx);result.parameterCount=reaper.TrackFX_GetNumParams(t,fx)
  end
end)
define("live_remove_fx",{undo=true,batch=true},function(p,a,result)
  local t,fx=resolve_fx(p,a)
  local _,name=reaper.TrackFX_GetFXName(t,fx)
  result.before={index=fx,name=name,guid=reaper.TrackFX_GetFXGUID(t,fx)}
  return function()
    assert(reaper.TrackFX_Delete(t,fx),"FX removal failed")
    result.fxCount=reaper.TrackFX_GetCount(t)
  end
end)
define("live_add_gain_ride",{undo=true,batch=true},function(p,a,result)
  assert(reaper.GetPlayStateEx(p)==0,"Stop transport before adding a ride")
  assert(type(a.track)=="string","Supply the track GUID")
  local track=resolve_track(p,a.track)
  local width=reaper.GetMediaTrackInfo_Value(track,"I_NCHAN")
  assert(width==2 or width==4,"Ride requires two or four channels")
  assert(reaper.GetMediaTrackInfo_Value(track,"I_FXEN")~=0,"Enable track FX first")
  local mode=reaper.GetTrackAutomationMode(track)
  local override=reaper.GetGlobalAutomationOverride()
  assert((override==-1 and (mode==0 or mode==1)) or override==0 or override==1,"Ride requires trim/read or read automation")
  assert(type(a.rideId)=="string" and #a.rideId<=64 and a.rideId:match("^[%w_%-]+$"),"Invalid ride ID")
  local label="REAPER MCP ride "..a.rideId
  local count=reaper.TrackFX_GetCount(track)
  assert(count<128,"FX limit")
  for i=0,count-1 do
    local _,name=reaper.TrackFX_GetNamedConfigParm(track,i,"renamed_name")
    assert(name~=label,"Ride ID already exists on this track")
  end
  local points=list(a.points,128)
  assert(#points>=3 and points[1].gainDb==0 and points[#points].gainDb==0,"Ride endpoints must be zero dB")
  local rows={__array=true}
  local last=-1
  for _,pt in ipairs(points) do
    local pos=num(pt.position,0,10000)
    local time=pos
    if a.unit=="bars" then
      local bar=math.floor(pos)
      local _,first,ending=reaper.TimeMap_GetMeasureInfo(p,bar)
      time=reaper.TimeMap2_QNToTime(p,first+(ending-first)*(pos-bar))
    elseif a.unit=="quarterNotes" then
      time=reaper.TimeMap2_QNToTime(p,pos)
    else assert(a.unit=="seconds","Unknown time unit") end
    assert(time>last,"Ride points must move forward")
    rows[#rows+1]={timeSeconds=time,gainDb=num(pt.gainDb,-24,12)}
    last=time
  end
  result.points=rows
  return function()
    local fx=reaper.TrackFX_AddByName(track,"JS:utility/volume_pan_sample_accurate_auto",false,-1)
    assert(fx>=0,"Bundled sample-accurate volume JSFX unavailable")
    local ok,err=pcall(function()
      if width==4 then
        -- Only touch main stereo. The detector pair passes around this effect.
        for _,output in ipairs({0,1}) do
          for pin=0,1 do
            assert(reaper.TrackFX_SetPinMappings(track,fx,output,pin,1<<pin,0),"Ride pin mapping failed")
          end
        end
      end
      assert(reaper.TrackFX_SetNamedConfigParm(track,fx,"renamed_name",label),"Failed to name ride")
      for param=0,2 do assert(reaper.TrackFX_SetParam(track,fx,param,0),"Failed to initialise volume/pan") end
      local env=assert(reaper.GetFXEnvelope(track,fx,0,true),"Failed to create ride envelope")
      reaper.DeleteEnvelopePointRange(env,-1,1e10)
      for _,pt in ipairs(rows) do
        assert(reaper.InsertEnvelopePoint(env,pt.timeSeconds,pt.gainDb,0,0,false,true),"Failed to insert ride point")
      end
      reaper.Envelope_SortPoints(env)
      result.fx=fx
      result.fxGuid=reaper.TrackFX_GetFXGUID(track,fx)
    end)
    if not ok then reaper.TrackFX_Delete(track,fx);error(err,0) end
  end
end)
-- Writes automation points for one FX parameter, creating the envelope when there is none.
-- Existing points from the first new point to the last are replaced; points outside stay.
define("live_write_fx_automation",{undo=true,batch=true},function(p,a,result)
  assert(reaper.GetPlayStateEx(p)==0,"Stop transport before editing automation")
  local t,fx=resolve_fx(p,a)
  local param=resolve_parameter(t,fx,a)
  fx_parameter(t,fx,param)
  local _,minimum,maximum=reaper.TrackFX_GetParam(t,fx,param)
  assert(maximum>minimum,"Invalid parameter range")
  local rows,last={},-1
  local points=list(a.points,512)
  assert(#points>=1,"Give at least one point")
  for _,e in ipairs(points) do
    assert(type(e)=="table","Invalid point")
    local time=reaper.TimeMap2_QNToTime(p,num(e.beat,0,100000))
    assert(time>last,"Points must move forward in time")
    last=time
    rows[#rows+1]={time=time,value=num(e.normalized,0,1),shape=e.shape==nil and 0 or num(e.shape,0,5,true)}
  end
  local existing=reaper.GetFXEnvelope(t,fx,param,false)
  if existing then
    assert(reaper.CountAutomationItems(existing)==0,"Envelope with automation items unsupported")
  end
  result.createsEnvelope=existing==nil
  result.parameter=param
  result.startSeconds=rows[1].time;result.endSeconds=last
  return function()
    local env=assert(reaper.GetFXEnvelope(t,fx,param,true),"Envelope creation failed")
    reaper.DeleteEnvelopePointRange(env,rows[1].time-0.0000005,last+0.0000005)
    for _,r in ipairs(rows) do
      assert(reaper.InsertEnvelopePoint(env,r.time,envelope_value(env,minimum,maximum,r.value),r.shape,0,false,true),"Envelope write failed")
    end
    reaper.Envelope_SortPoints(env)
    result.pointCount=reaper.CountEnvelopePoints(env)
  end
end)
define("live_set_fx_parameter",{undo=true,batch=true},function(p,a,result,ctx)
  local t,fx=resolve_fx(p,a)
  local index=resolve_parameter(t,fx,a)
  local _,fx_name=reaper.TrackFX_GetFXName(t,fx,"")
  local _,track_name=reaper.GetTrackName(t)
  result.fxName=fx_name
  result.trackName=track_name
  result.before=fx_parameter(t,fx,index)
  result.requested=num(a.normalized,0,1,false)
  if not ctx.dry and not ctx.batch then
    -- A numbered label lets a later revert prove this exact edit is still the undo head.
    fx_edit_count=fx_edit_count+1
    ctx.label=ctx.label..' #'..fx_edit_count
    ctx.after=function(identity,revision)
      if result.after and result.before.normalized~=result.after.normalized and reaper.Undo_CanUndo2(p)==ctx.label then
        result.undoToken=session..':'..fx_edit_count
        fx_undo={token=result.undoToken,label=ctx.label,project=identity,revision=revision}
      end
    end
  end
  return function()
    assert(reaper.TrackFX_SetParamNormalized(t,fx,index,result.requested),"Plugin rejected parameter")
    reaper.TrackFX_EndParamEdit(t,fx,index)
    result.after=fx_parameter(t,fx,index)
  end
end)

-- A new project opens in a new tab, so the previous project and every plugin it loaded would otherwise stay in
-- memory for the life of the session. Close the previous tab when nothing can be lost: REAPER reports it unmodified
-- (saved, or never changed). A modified project is kept, because closing it would raise a save prompt, and the
-- result says so.
local function release_previous(prev,result)
  local current=reaper.EnumProjects(-1,"")
  if prev and prev~=current and reaper.ValidatePtr(prev,"ReaProject*") then
    if reaper.IsProjectDirty(prev)==0 then
      reaper.SelectProjectInstance(prev)
      reaper.Main_OnCommand(40860,0)
      reaper.SelectProjectInstance(current)
      result.previousProject="closed"
    else
      result.previousProject="kept"
      result.previousProjectReason="It has unsaved changes. Save it, then open or create the next project, to release its plugins."
    end
  end
  result.openProjects=open_projects()
end
define("project_new",{},function(p,a,result)
  local tempo=num(a.tempo,20,300)
  -- No undo point for the starting tempo: an untouched new project then stays unmodified and can be released later.
  return function() reaper.Main_OnCommand(40859,0); reaper.SetCurrentBPM(0,tempo,false); release_previous(p,result) end
end)

local function project_file(a,result)
  local filename=a.file
  assert(type(filename)=="string" and filename:lower():match('%.rpp$') and not filename:find('[%z\r\n]'),"Invalid project filename")
  result.file=filename
  return filename
end
define("project_open",{},function(p,a,result)
  local filename=project_file(a,result)
  local f=assert(io.open(filename,"rb"),"Project missing");f:close()
  return function() reaper.Main_OnCommand(40859,0); reaper.Main_openProject(filename); release_previous(p,result) end
end)
define("project_save",{},function(p,a,result)
  local filename=project_file(a,result)
  local f=assert(io.open(filename,"rb"),"Output reservation missing");local size=f:seek('end');f:close();assert(size==0,"Output exists")
  return function() reaper.Main_SaveProjectEx(p,filename,8) end
end)
-- This action is only for a disposable saved-session process. Render into its
-- private directory, then discard all in-memory solo and FX changes on exit.
define("passage_listen",{},function(p,a,result)
  local folder=reaper.get_ini_file():match("^(.*)[/\\]private%.ini$")
  local function canonical(v)return v:gsub("\\","/"):lower() end
  assert(folder and canonical(root)==canonical(folder.."/bridge"),"Requires private saved session")
  local t=resolve_track(p,a.track)
  local fx=a.fx
  if fx~=nil then
    assert(reaper.TrackFX_GetFXGUID(t,fx)==a.fxGuid,"FX identity changed")
    for i=0,reaper.TrackFX_GetCount(t)-1 do
      local ok,val=reaper.TrackFX_GetNamedConfigParm(t,i,"parallel")
      assert(not ok or (tonumber(val) or 0)==0,"FX taps require a serial track chain")
    end
  end
  local finish=num(a.finish,0.000001,86400)
  return function()
    local function render(name,stem)
      reaper.GetSetProjectInfo_String(p,"RENDER_FILE",folder,true)
      reaper.GetSetProjectInfo_String(p,"RENDER_PATTERN",name,true)
      reaper.GetSetProjectInfo_String(p,"RENDER_FORMAT","ZXZhdxgAAQ==",true)
      reaper.GetSetProjectInfo_String(p,"RENDER_FORMAT2","",true)
      for k,v in pairs({RENDER_BOUNDSFLAG=0,RENDER_STARTPOS=0,RENDER_ENDPOS=finish,RENDER_SETTINGS=stem and 3 or 0,
        RENDER_SRATE=44100,RENDER_CHANNELS=2,RENDER_TAILFLAG=0,RENDER_NORMALIZE=0,RENDER_ADDTOPROJ=0,RENDER_DITHER=0}) do
        reaper.GetSetProjectInfo(p,k,v,true)
      end
      local _,dest=reaper.GetSetProjectInfo_String(p,"RENDER_TARGETS","",false)
      assert(canonical(dest)==canonical(folder.."/"..name..".wav"),"Unexpected render target")
      reaper.Main_OnCommand(42230,0)
      local f=assert(io.open(dest,"rb"),"Missing passage render");f:close()
    end
    render("mix",false)
    local solos={}
    for i=0,reaper.CountTracks(p)-1 do
      local tr=reaper.GetTrack(p,i)
      solos[tr]=reaper.GetMediaTrackInfo_Value(tr,"I_SOLO")
      reaper.SetMediaTrackInfo_Value(tr,"I_SOLO",0)
    end
    reaper.SetMediaTrackInfo_Value(t,"I_SOLO",2)
    render("solo",false)
    if fx~=nil then
      for tr,value in pairs(solos) do reaper.SetMediaTrackInfo_Value(tr,"I_SOLO",value) end
      -- Capture channels 1/2 from the end of the remaining serial chain, before
      -- the source fader/pan. Other tracks still supply sidechain and bus inputs.
      local index=reaper.CountTracks(p)
      reaper.InsertTrackAtIndex(index,false)
      local tap=assert(reaper.GetTrack(p,index))
      reaper.SetMediaTrackInfo_Value(tap,"B_MAINSEND",0)
      reaper.SetMediaTrackInfo_Value(tap,"D_VOL",1)
      reaper.SetMediaTrackInfo_Value(tap,"D_PAN",0)
      local send=reaper.CreateTrackSend(t,tap)
      assert(send>=0,"Could not create listening tap")
      reaper.SetTrackSendInfo_Value(t,0,send,"I_SENDMODE",3)
      reaper.SetTrackSendInfo_Value(t,0,send,"D_VOL",1)
      reaper.SetTrackSendInfo_Value(t,0,send,"I_MIDIFLAGS",31)
      reaper.SetOnlyTrackSelected(tap)
      for i=reaper.TrackFX_GetCount(t)-1,fx+1,-1 do reaper.TrackFX_Delete(t,i) end
      render("after",true)
      reaper.TrackFX_Delete(t,fx)
      render("before",true)
    end
  end
end)
-- Writes a render-ready copy without changing the user's render settings.
define("snapshot",{},function(p,a,result)
  local filename=project_file(a,result)
  local folder=text(a.folder,"Invalid folder",4096)
  assert(reaper.GetProjectLength(p)>0,"Project contains no renderable timeline")
  local startpos,endpos=0,reaper.GetProjectLength(p)+2
  local stem
  if a.stemTrack~=nil then
    stem=resolve_track(p,a.stemTrack,"Stem track not found")
    assert(reaper.GetTrackGUID(stem)==a.stemGuid,"Stem track identity changed")
    result.stemGuid=a.stemGuid
  end
  if a.section~=nil then
    assert(type(a.section)=="table","Invalid section")
    local first,last=num(a.section.startBeat,0,100000),num(a.section.endBeat,0,100000)
    assert(last>first,"Invalid section")
    startpos=reaper.TimeMap2_QNToTime(p,first)
    endpos=reaper.TimeMap2_QNToTime(p,last)+num(a.section.tailSeconds or 0,0,30)
    assert(startpos<reaper.GetProjectLength(p),"Section starts beyond project")
  end
  result.startSeconds=startpos;result.endSeconds=endpos
  return function()
    local nums={};local strs={}
    for _,key in ipairs({'RENDER_BOUNDSFLAG','RENDER_STARTPOS','RENDER_ENDPOS','RENDER_SETTINGS','RENDER_SRATE','RENDER_CHANNELS','RENDER_TAILFLAG'}) do nums[key]=reaper.GetSetProjectInfo(p,key,0,false) end
    for _,key in ipairs({'RENDER_FILE','RENDER_PATTERN','RENDER_FORMAT'}) do local _,v=reaper.GetSetProjectInfo_String(p,key,'',false);strs[key]=v end
    local ok,err=pcall(function()
      reaper.GetSetProjectInfo_String(p,'RENDER_FILE',folder,true)
      reaper.GetSetProjectInfo_String(p,'RENDER_PATTERN',stem and 'stem' or 'mix',true)
      reaper.GetSetProjectInfo_String(p,'RENDER_FORMAT','ZXZhdxgAAQ==',true)
      for key,v in pairs({RENDER_BOUNDSFLAG=0,RENDER_STARTPOS=startpos,RENDER_ENDPOS=endpos,RENDER_SETTINGS=stem and 3 or 0,RENDER_SRATE=44100,RENDER_CHANNELS=2,RENDER_TAILFLAG=0}) do reaper.GetSetProjectInfo(p,key,v,true) end
      reaper.Main_SaveProjectEx(p,filename,0)
    end)
    for key,v in pairs(nums) do reaper.GetSetProjectInfo(p,key,v,true) end
    for key,v in pairs(strs) do reaper.GetSetProjectInfo_String(p,key,v,true) end
    assert(ok,err)
  end
end)

define("live_edit_performance",{undo=true,batch=true},function(p,a,result)
  local t=resolve_track(p,a.track)
  local it=assert(reaper.GetTrackMediaItem(t,num(a.item,0,9999,true)),"Item not found")
  local take=assert(reaper.GetActiveTake(it),"Take not found")
  local view=item_view(p,it)
  assert(reaper.CountTakes(it)==1,"Multiple-take items unsupported")
  assert(view.isMidi and view.takeGuid==a.takeGuid,"MIDI take identity mismatch")
  -- REAPER creates new clips with loop-source enabled, even when not extended.
  -- Reject actual looping rather than that default checkbox alone.
  local source=reaper.GetMediaItemTake_Source(take)
  local length,isqn=reaper.GetMediaSourceLength(source)
  assert(isqn and reaper.GetMediaSourceFileName(source,'')=='',"Only embedded MIDI is editable")
  local offset=reaper.GetMediaItemTakeInfo_Value(take,'D_STARTOFFS')
  assert(offset==0 and reaper.GetMediaItemTakeInfo_Value(take,'D_PLAYRATE')==1,"Offset or rate-adjusted take unsupported")
  assert(not view.looped or view.lengthBeats<=length+0.000001,"Looped MIDI unsupported")
  local ok,chunk=reaper.GetItemStateChunk(it,'',false);assert(ok,"Cannot inspect MIDI pooling")
  assert(#chunk<=4000000,"MIDI item chunk limit")
  local pool=chunk:match('POOLEDEVTS%s+(%b{})')
  if pool then
    assert(reaper.CountMediaItems(p)<=10000,"Pooling scan limit")
    local occurrences=0
    for j=0,reaper.CountMediaItems(p)-1 do
      local yes,c=reaper.GetItemStateChunk(reaper.GetMediaItem(p,j),'',false);assert(yes,"Cannot inspect MIDI pooling")
      assert(#c<=4000000,"Pooling scan chunk limit")
      for id in c:gmatch('POOLEDEVTS%s+(%b{})') do if id==pool then occurrences=occurrences+1 end end
    end
    assert(occurrences==1,"Pooled MIDI unsupported; unpool before editing")
  end
  local _,nc,cc=reaper.MIDI_CountEvts(take);assert(nc<=10000 and cc<=10000,"Event limit")
  local edits,seen,ramps={},{},{}
  local function readnote(index)
    local i=num(index,0,nc-1,true);assert(not seen[i],"Duplicate note index");seen[i]=true
    local yes,sel,mute,b,e,ch,pitch,vel=reaper.MIDI_GetNote(take,i);assert(yes,"Note missing")
    return {i=i,sel=sel,mute=mute,b=b,e=e,ch=ch,pitch=pitch,vel=vel}
  end
  for _,e in ipairs(list(a.notes,MAX_EVENTS)) do
    local n=readnote(e.index)
    local oldb=reaper.MIDI_GetProjQNFromPPQPos(take,n.b)
    local duration=reaper.MIDI_GetProjQNFromPPQPos(take,n.e)-oldb
    local start=e.beat~=nil and num(e.beat,0,view.lengthBeats) or oldb-view.startBeat
    if e.duration~=nil then duration=num(e.duration,0.000001,view.lengthBeats) end
    assert(start>=0 and start+duration<=view.lengthBeats+0.0000001,"Edited note outside item")
    n.b=reaper.MIDI_GetPPQPosFromProjQN(take,view.startBeat+start)
    n.e=reaper.MIDI_GetPPQPosFromProjQN(take,view.startBeat+start+duration)
    assert(n.e-n.b>=1,"Edited note shorter than one MIDI tick")
    if e.pitch~=nil then n.pitch=num(e.pitch,0,127,true) end
    if e.velocity~=nil then n.vel=num(e.velocity,1,127,true) end
    if e.channel~=nil then n.ch=num(e.channel,0,15,true) end
    edits[#edits+1]=n
  end
  for _,e in ipairs(list(a.articulations,MAX_EVENTS)) do
    local n=readnote(e.index)
    assert(n.pitch==num(e.from,0,127,true) and n.vel==1,"Existing note is not the expected catalogue keyswitch")
    n.pitch=num(e.to,0,127,true);edits[#edits+1]=n
  end
  local total=#edits
  for _,e in ipairs(list(a.ramps,64)) do
    local r={b=num(e.startBeat,0,view.lengthBeats),e=num(e.endBeat,0,view.lengthBeats),cc=num(e.controller,0,127,true),
      v=num(e.startValue,0,127,true),w=num(e.endValue,0,127,true),steps=num(e.steps,1,64,true),ch=num(e.channel,0,15,true)}
    assert(r.e>r.b and r.e<view.lengthBeats,"Ramp outside item")
    r.b=reaper.MIDI_GetPPQPosFromProjQN(take,view.startBeat+r.b)
    r.e=reaper.MIDI_GetPPQPosFromProjQN(take,view.startBeat+r.e)
    assert((r.e-r.b)/r.steps>=1,"Ramp samples collide at MIDI tick resolution")
    for _,q in ipairs(ramps) do assert(q.ch~=r.ch or q.cc~=r.cc or q.e<r.b or r.e<q.b,"Overlapping ramps") end
    total=total+r.steps+1;ramps[#ramps+1]=r
  end
  assert(total>0 and total<=MAX_EVENTS,"Edit limit")
  result.editedNotes=#edits;result.replacedControllerRanges=#ramps
  return function()
    local saved,raw=reaper.MIDI_GetAllEvts(take,'');assert(saved,"Cannot snapshot MIDI")
    local success,err=pcall(function()
      for _,n in ipairs(edits) do assert(reaper.MIDI_SetNote(take,n.i,n.sel,n.mute,n.b,n.e,n.ch,n.pitch,n.vel,true),"Note edit failed") end
      for i=cc-1,0,-1 do
        local yes,sel,mute,pos,msg,ch,c=reaper.MIDI_GetCC(take,i)
        for _,r in ipairs(ramps) do if yes and msg==176 and ch==r.ch and c==r.cc and pos>=r.b-0.5 and pos<=r.e+0.5 then assert(reaper.MIDI_DeleteCC(take,i));break end end
      end
      for _,r in ipairs(ramps) do for j=0,r.steps do
        assert(reaper.MIDI_InsertCC(take,false,false,r.b+(r.e-r.b)*j/r.steps,176,r.ch,r.cc,math.floor(r.v+(r.w-r.v)*j/r.steps+0.5)))
      end end
      reaper.MIDI_Sort(take)
    end)
    if not success then assert(reaper.MIDI_SetAllEvts(take,raw),"MIDI rollback failed");error(err,0) end
    reaper.UpdateItemInProject(it)
  end
end)

define("live_add_track",{undo=true,batch=true},function(p,a,result)
  local name=text(a.name,"Invalid name")
  local index=reaper.CountTracks(p);assert(index<256,"Track limit")
  result.index=index
  return function()
    reaper.InsertTrackAtIndex(index,false)
    local t=assert(reaper.GetTrack(p,index));reaper.GetSetMediaTrackInfo_String(t,'P_NAME',name,true)
    result.track=track_view(t)
  end
end)

define("live_insert_instrument",{undo=true,batch=true},function(p,a,result)
  local t=resolve_track(p,a.track)
  assert(reaper.TrackFX_GetCount(t)<128,"FX limit")
  assert(reaper.TrackFX_GetInstrument(t)<0,"Track already has an instrument; use a fresh track")
  local plugin,preset=text(a.plugin,"Invalid plugin"),a.preset
  local found
  for i=0,10000 do local ok,name,ident=reaper.EnumInstalledFX(i);if not ok then break end;if name==plugin or ident==plugin then found=ident;break end end
  assert(found,"Plugin not installed/scanned; read /plugins")
  if preset~=nil then
    text(preset,"Invalid preset",4096)
    local f=assert(io.open(preset,'rb'),"Preset missing");f:close()
  end
  return function()
    local fx=reaper.TrackFX_AddByName(t,found,false,-1);assert(fx>=0,"Plugin failed to load")
    if reaper.TrackFX_GetOffline(t,fx) or (preset~=nil and not reaper.TrackFX_SetPreset(t,fx,preset)) then
      reaper.TrackFX_Delete(t,fx);error("Plugin/preset failed; inserted FX removed",0)
    end
    result.fx=fx;local _,name=reaper.TrackFX_GetFXName(t,fx);result.name=name
  end
end)

local function insert_clip(with_controllers)
  return function(p,a,result)
    local t=resolve_track(p,a.track)
    local name=text(a.name,"Invalid item name")
    local start,length=num(a.startBeat,0,100000),num(a.lengthBeats,0.000001,10000)
    assert(reaper.CountTrackMediaItems(t)<10000,"Item limit")
    local notes={}
    for _,e in ipairs(list(a.notes,MAX_EVENTS)) do
      local n={num(e.beat,0,length),num(e.duration,0.000001,length),num(e.pitch,0,127,true),num(e.velocity,1,127,true),num(e.channel,0,15,true)}
      assert(n[1]+n[2]<=length+0.00000001,"Note outside item");notes[#notes+1]=n
    end
    local controllers={}
    if with_controllers then
      local positions={}
      for _,c in ipairs(list(a.controllers,MAX_EVENTS)) do
        local e={num(c.beat,0,length),num(c.controller,0,127,true),num(c.value,0,127,true),num(c.channel,0,15,true)}
        assert(e[1]<length,"Controller outside item")
        local key=tostring(e[1])..':'..e[2]..':'..e[4];assert(not positions[key],"Conflicting controller events");positions[key]=true
        controllers[#controllers+1]=e
      end
    else assert(#notes>=1,"Note limit") end
    assert(#notes+#controllers>=1 and #notes+#controllers<=MAX_EVENTS,"Event limit")
    result.noteCount=#notes
    result.controllerCount=#controllers
    return function()
      local item=assert(reaper.CreateNewMIDIItemInProj(t,reaper.TimeMap2_QNToTime(p,start),reaper.TimeMap2_QNToTime(p,start+length),false))
      local ok,err=pcall(function()
        local take=assert(reaper.GetActiveTake(item))
        reaper.GetSetMediaItemTakeInfo_String(take,'P_NAME',name,true)
        for _,e in ipairs(controllers) do
          assert(reaper.MIDI_InsertCC(take,false,false,reaper.MIDI_GetPPQPosFromProjQN(take,start+e[1]),176,e[4],e[2],e[3]))
        end
        for _,n in ipairs(notes) do
          assert(reaper.MIDI_InsertNote(take,false,false,reaper.MIDI_GetPPQPosFromProjQN(take,start+n[1]),reaper.MIDI_GetPPQPosFromProjQN(take,start+n[1]+n[2]),n[5],n[3],n[4],true))
        end
        reaper.MIDI_Sort(take)
        result.itemCount=reaper.CountTrackMediaItems(t)
      end)
      if not ok then reaper.DeleteTrackMediaItem(t,item);error(err,0) end
    end
  end
end
define("live_insert_midi",{undo=true,batch=true},insert_clip(false))
define("live_insert_performance",{undo=true,batch=true},insert_clip(true))

-- Transport, markers and tempo ------------------------------------------------
-- Playback is not a project edit: no undo step, and it cannot be a batch step.
define("live_transport",{},function(p,a,result)
  local command=a.command
  assert(command=="play" or command=="stop" or command=="pause" or command=="seek" or command=="set_loop","Unknown transport command")
  assert((reaper.GetPlayStateEx(p)&4)==0,"Recording in progress; this server does not control recording")
  local target,loop_start,loop_end
  if command=="seek" then target=reaper.TimeMap2_QNToTime(p,num(a.beat,0,100000)) end
  if command=="set_loop" then
    assert(a.enabled==nil or type(a.enabled)=="boolean","Invalid enabled")
    if a.startBeat~=nil or a.endBeat~=nil then
      loop_start=reaper.TimeMap2_QNToTime(p,num(a.startBeat,0,100000))
      loop_end=reaper.TimeMap2_QNToTime(p,num(a.endBeat,0,100000))
      assert(loop_end>loop_start,"Loop must move forward")
    end
    assert(loop_start or a.enabled~=nil,"Nothing to change")
  end
  result.before=transport_view(p)
  return function()
    if command=="play" then reaper.OnPlayButtonEx(p)
    elseif command=="stop" then reaper.OnStopButtonEx(p)
    elseif command=="pause" then
      if (reaper.GetPlayStateEx(p)&3)==1 then reaper.OnPauseButtonEx(p) end
    elseif command=="seek" then reaper.SetEditCurPos2(p,target,false,true)
    else
      if loop_start then reaper.GetSet_LoopTimeRange2(p,true,true,loop_start,loop_end,false) end
      if a.enabled~=nil then reaper.GetSetRepeatEx(p,a.enabled and 1 or 0) end
    end
    result.transport=transport_view(p)
  end
end)

local function find_marker(p,id,region)
  num(id,0,2147483647,true)
  assert(type(region)=="boolean","Invalid isRegion")
  for i=0,reaper.CountProjectMarkers(p)-1 do
    local _,isrgn,pos,finish,name,number,color=reaper.EnumProjectMarkers3(p,i)
    if number==id and isrgn==region then return {pos=pos,finish=finish,name=name,color=color} end
  end
  error(region and "Region not found; read /markers" or "Marker not found; read /markers",0)
end
local function marker_result(p,id,region)
  for _,m in ipairs(marker_views(p)) do if m.id==id and m.isRegion==region then return m end end
end
define("live_add_marker",{undo=true,batch=true},function(p,a,result)
  local name=a.name==nil and "" or text(a.name,"Invalid name",200)
  local region=a.endBeat~=nil
  local start=reaper.TimeMap2_QNToTime(p,num(a.beat,0,100000))
  local finish=0
  if region then
    finish=reaper.TimeMap2_QNToTime(p,num(a.endBeat,0,100000))
    assert(finish>start,"Region must move forward")
  end
  assert(reaper.CountProjectMarkers(p)<2048,"Marker limit")
  result.isRegion=region
  return function()
    local id=reaper.AddProjectMarker2(p,region,start,finish,name,-1,0)
    assert(id>=0,"Marker creation failed")
    result.marker=marker_result(p,id,region)
  end
end)
define("live_edit_marker",{undo=true,batch=true},function(p,a,result)
  local current_marker=find_marker(p,a.id,a.isRegion)
  local name=a.name==nil and current_marker.name or text(a.name,"Invalid name",200)
  -- SetProjectMarker3 keeps the old name when given an empty one, so refuse instead of silently ignoring it.
  assert(a.name==nil or #name>0,"Marker name cannot be cleared; delete and add the marker instead")
  local start=a.beat~=nil and reaper.TimeMap2_QNToTime(p,num(a.beat,0,100000)) or current_marker.pos
  local finish=current_marker.finish
  if a.isRegion then
    if a.endBeat~=nil then finish=reaper.TimeMap2_QNToTime(p,num(a.endBeat,0,100000)) end
    assert(finish>start,"Region must move forward")
  else assert(a.endBeat==nil,"A marker has no end; use a region") end
  assert(a.name~=nil or a.beat~=nil or a.endBeat~=nil,"Nothing to change")
  result.before=marker_result(p,a.id,a.isRegion)
  return function()
    assert(reaper.SetProjectMarker3(p,a.id,a.isRegion,start,finish,name,0),"Marker edit failed")
    result.marker=marker_result(p,a.id,a.isRegion)
  end
end)
define("live_delete_marker",{undo=true,batch=true},function(p,a,result)
  find_marker(p,a.id,a.isRegion)
  result.before=marker_result(p,a.id,a.isRegion)
  return function() assert(reaper.DeleteProjectMarker(p,a.id,a.isRegion),"Marker delete failed") end
end)

-- Adds a tempo/time-signature marker, or replaces the one already at that beat.
define("live_set_tempo",{undo=true,batch=true},function(p,a,result)
  local bpm=num(a.bpm,20,300)
  local time=reaper.TimeMap2_QNToTime(p,num(a.beat,0,100000))
  local numerator,denominator=0,0
  if a.timeSignature~=nil then
    assert(type(a.timeSignature)=="table","Invalid time signature")
    numerator=num(a.timeSignature.numerator,1,64,true)
    denominator=num(a.timeSignature.denominator,1,64,true)
    assert(denominator&(denominator-1)==0,"Time signature denominator must be a power of two")
  end
  assert(a.linear==nil or type(a.linear)=="boolean","Invalid linear")
  local count=reaper.CountTempoTimeSigMarkers(p)
  assert(count<2048,"Tempo marker limit")
  local index=-1
  for i=0,count-1 do
    local _,at=reaper.GetTempoTimeSigMarker(p,i)
    if math.abs(at-time)<0.000001 then index=i;result.before=tempo_point(p,i);break end
  end
  result.replaced=index>=0
  return function()
    assert(reaper.SetTempoTimeSigMarker(p,index,time,-1,-1,bpm,numerator,denominator,a.linear==true),"Tempo edit failed")
    reaper.UpdateTimeline()
    result.tempoMap=tempo_map(p)
  end
end)
define("live_delete_tempo_marker",{undo=true,batch=true},function(p,a,result)
  local index=num(a.index,0,reaper.CountTempoTimeSigMarkers(p)-1,true)
  local point=tempo_point(p,index)
  assert(math.abs(point.bpm-num(a.bpm,1,1000))<0.0001,"Tempo marker changed; read /project/tempo_map again")
  result.before=point
  return function()
    assert(reaper.DeleteTempoTimeSigMarker(p,index),"Tempo marker delete failed")
    reaper.UpdateTimeline()
    result.tempoMap=tempo_map(p)
  end
end)

-- Items and tracks ----------------------------------------------------------------
-- Item indexes follow timeline order and shift after edits, so every edit also names the item GUID.
local function resolve_item(p,a)
  local t=resolve_track(p,a.track)
  local it=assert(reaper.GetTrackMediaItem(t,num(a.item,0,9999,true)),"Item not found")
  local _,guid=reaper.GetSetMediaItemInfo_String(it,'GUID','',false)
  assert(guid==a.itemGuid,"Item identity changed; list the track's items again")
  return t,it
end
define("live_insert_audio",{undo=true,batch=true},function(p,a,result)
  local t=resolve_track(p,a.track)
  local file=text(a.file,"Invalid audio file",4096)
  local f=assert(io.open(file,"rb"),"Audio file missing");f:close()
  local position=reaper.TimeMap2_QNToTime(p,num(a.startBeat,0,100000))
  local name=a.name~=nil and text(a.name,"Invalid item name",200) or nil
  -- Optional placement for beatmatching: play rate with pitch kept, a source start offset and an explicit length.
  local rate=a.playRate~=nil and num(a.playRate,0.25,4) or 1
  assert(a.preservePitch==nil or type(a.preservePitch)=="boolean","Invalid preservePitch")
  local offset=a.offsetSeconds~=nil and num(a.offsetSeconds,0,86400) or 0
  local wanted=a.lengthSeconds~=nil and num(a.lengthSeconds,0.001,86400) or nil
  local fade_in=a.fadeInSeconds~=nil and num(a.fadeInSeconds,0,3600) or nil
  local fade_out=a.fadeOutSeconds~=nil and num(a.fadeOutSeconds,0,3600) or nil
  local gain=a.gainDb~=nil and 10^(num(a.gainDb,-150,24)/20) or nil
  assert(reaper.CountTrackMediaItems(t)<10000,"Item limit")
  return function()
    local source=assert(reaper.PCM_Source_CreateFromFile(file),"REAPER could not open the audio file")
    local source_length,is_beats=reaper.GetMediaSourceLength(source)
    if not (source_length>0 and not is_beats) then reaper.PCM_Source_Destroy(source);error("Not a readable audio file",0) end
    if offset>=source_length then reaper.PCM_Source_Destroy(source);error("offsetSeconds is beyond the end of the audio",0) end
    -- Item length is project time; the source is consumed at the play rate.
    local available=(source_length-offset)/rate
    local length=wanted or available
    if length>available+0.01 then reaper.PCM_Source_Destroy(source);error("lengthSeconds runs past the end of the audio at this play rate",0) end
    length=math.min(length,available)
    if (fade_in or 0)+(fade_out or 0)>length+0.000001 then reaper.PCM_Source_Destroy(source);error("Fades exceed the item length",0) end
    local item=reaper.AddMediaItemToTrack(t)
    local ok,err=pcall(function()
      local take=assert(reaper.AddTakeToMediaItem(item),"Take creation failed")
      assert(reaper.SetMediaItemTake_Source(take,source),"Source assignment failed")
      reaper.SetMediaItemInfo_Value(item,'D_POSITION',position)
      reaper.SetMediaItemInfo_Value(item,'D_LENGTH',length)
      reaper.SetMediaItemInfo_Value(item,'B_LOOPSRC',0)
      reaper.SetMediaItemTakeInfo_Value(take,'D_STARTOFFS',offset)
      reaper.SetMediaItemTakeInfo_Value(take,'D_PLAYRATE',rate)
      reaper.SetMediaItemTakeInfo_Value(take,'B_PPITCH',a.preservePitch==false and 0 or 1)
      if fade_in then reaper.SetMediaItemInfo_Value(item,'D_FADEINLEN',fade_in) end
      if fade_out then reaper.SetMediaItemInfo_Value(item,'D_FADEOUTLEN',fade_out) end
      if gain then reaper.SetMediaItemInfo_Value(item,'D_VOL',gain) end
      if name then reaper.GetSetMediaItemTakeInfo_String(take,'P_NAME',name,true) end
      reaper.UpdateItemInProject(item)
    end)
    if not ok then reaper.DeleteTrackMediaItem(t,item);error(err,0) end
    result.item=item_detail(p,item)
    result.itemCount=reaper.CountTrackMediaItems(t)
  end
end)
define("live_edit_item",{undo=true,batch=true},function(p,a,result)
  local t,it=resolve_item(p,a)
  local view=item_detail(p,it)
  local start_beat=a.startBeat~=nil and num(a.startBeat,0,100000) or view.startBeat
  local length_beats=a.lengthBeats~=nil and num(a.lengthBeats,0.000001,100000) or view.lengthBeats
  local position=reaper.TimeMap2_QNToTime(p,start_beat)
  local length=reaper.TimeMap2_QNToTime(p,start_beat+length_beats)-position
  local retime=a.startBeat~=nil or a.lengthBeats~=nil
  if a.lengthBeats~=nil and view.sourceLengthSeconds and not view.looped then
    assert(length*(view.playRate or 1)<=view.sourceLengthSeconds-view.sourceOffsetSeconds+0.000001,"Length exceeds the audio source; the item is not looped")
  end
  assert(a.mute==nil or type(a.mute)=="boolean","Invalid mute")
  local gain=a.gainDb~=nil and 10^(num(a.gainDb,-150,24)/20) or nil
  local fade_in=a.fadeInSeconds~=nil and num(a.fadeInSeconds,0,3600) or nil
  local fade_out=a.fadeOutSeconds~=nil and num(a.fadeOutSeconds,0,3600) or nil
  if fade_in or fade_out then
    assert((fade_in or view.fadeInSeconds)+(fade_out or view.fadeOutSeconds)<=length+0.000001,"Fades exceed the item length")
  end
  local name=a.name~=nil and text(a.name,"Invalid item name",200) or nil
  assert(name==nil or reaper.GetActiveTake(it),"Item has no take to name")
  local destination
  if a.toTrack~=nil then
    destination=resolve_track(p,a.toTrack,"Destination track not found")
    if destination==t then destination=nil end
  end
  assert(retime or a.mute~=nil or gain or fade_in or fade_out or name or a.toTrack~=nil,"Nothing to change")
  result.before=view
  return function()
    local function set(key,value) assert(reaper.SetMediaItemInfo_Value(it,key,value),"Item edit failed: "..key) end
    if retime then set('D_POSITION',position);set('D_LENGTH',length) end
    if a.mute~=nil then set('B_MUTE',a.mute and 1 or 0) end
    if gain then set('D_VOL',gain) end
    if fade_in then set('D_FADEINLEN',fade_in) end
    if fade_out then set('D_FADEOUTLEN',fade_out) end
    if name then reaper.GetSetMediaItemTakeInfo_String(reaper.GetActiveTake(it),'P_NAME',name,true) end
    if destination then assert(reaper.MoveMediaItemToTrack(it,destination),"Item move failed") end
    reaper.UpdateItemInProject(it)
    result.item=item_detail(p,it)
  end
end)
define("live_split_item",{undo=true,batch=true},function(p,a,result)
  local t,it=resolve_item(p,a)
  local view=item_detail(p,it)
  local at=reaper.TimeMap2_QNToTime(p,num(a.beat,0,100000))
  assert(at>view.positionSeconds+0.000001 and at<view.positionSeconds+view.lengthSeconds-0.000001,"Split point must fall inside the item")
  result.before=view
  return function()
    local right=assert(reaper.SplitMediaItem(it,at),"Split failed")
    result.left=item_detail(p,it);result.right=item_detail(p,right)
    result.itemCount=reaper.CountTrackMediaItems(t)
  end
end)
define("live_delete_item",{undo=true,batch=true},function(p,a,result)
  local t,it=resolve_item(p,a)
  result.before=item_detail(p,it)
  return function()
    assert(reaper.DeleteTrackMediaItem(t,it),"Item delete failed")
    result.itemCount=reaper.CountTrackMediaItems(t)
  end
end)
define("live_delete_track",{undo=true,batch=true},function(p,a,result)
  local t=resolve_track(p,a.track)
  assert(reaper.GetTrackGUID(t)==a.trackGuid,"Track identity changed; read /tracks again")
  result.before=track_view(t)
  return function()
    reaper.DeleteTrack(t)
    result.trackCount=reaper.CountTracks(p)
  end
end)

-- Execution -----------------------------------------------------------------
local function call(p,req)
  local action,dry=req.action,req.dryRun==true
  local h=handlers[action]
  assert(h,"Unknown live operation")
  local args=req.args==nil and {} or req.args
  assert(type(args)=="table","Invalid arguments")
  local result={dryRun=dry,action=action}
  local ctx={label='REAPER MCP: '..action,dry=dry}
  local perform=h.fn(p,args,result,ctx)
  if not dry then
    if h.undo then reaper.Undo_BeginBlock2(p) end
    local ok,err=pcall(perform)
    if h.undo then reaper.Undo_EndBlock2(p,ctx.label,-1) end
    reaper.UpdateArrange()
    if not ok then error(err,0) end
  end
  local _,identity,revision=current();result.project=identity;result.revision=revision
  if ctx.after then ctx.after(identity,revision) end
  return result
end

-- All steps share one undo block. A failed step undoes the earlier ones, so
-- the project is left as it was read. dryRun validates each step against the
-- current project only; a step that depends on an earlier step reports why.
local batch_count,batch_undo=0,nil
define("live_revert_batch",{},function(p,a,result)
  local _,project,revision=current()
  assert(batch_undo and batch_undo.token==a.undoToken and batch_undo.project==project and
    batch_undo.revision==revision and reaper.Undo_CanUndo2(p)==batch_undo.label,"Batch is no longer the current undo step")
  return function()
    assert(reaper.Undo_DoUndo2(p)~=0,"REAPER could not undo batch")
    batch_undo=nil
  end
end)

-- A new bus has no native GUID until insertion. Verify its proposed topology
-- without creating temporary tracks or touching the user's undo history.
local function bus_plan(p,steps)
  local dependent=false
  for _,s in ipairs(steps) do
    if s.args and s.args.destinationFromStep then dependent=true end
  end
  if not dependent then return end
  assert(steps[1].action=="live_add_track","The first step must append the bus")
  local bus={action="live_add_track",valid=true,name=text(steps[1].args.name,"Invalid bus name")}
  handlers.live_add_track.fn(p,steps[1].args,bus)
  if bus.index>0 then
    local last=reaper.GetTrack(p,bus.index-1)
    assert(reaper.GetTrackDepth(last)+reaper.GetMediaTrackInfo_Value(last,"I_FOLDERDEPTH")<=0,
      "Cannot preview an appended bus inside an unclosed folder")
  end
  local planned={__array=true,bus}
  local seen={}
  for i=2,#steps do
    local s=steps[i]
    local a=s.args
    assert(s.action=="live_add_send" and a.destinationFromStep==1,"Use an appended bus followed by its sends")
    local src,index=resolve_track(p,a.source,"Source not found")
    local guid=reaper.GetTrackGUID(src)
    assert(guid==a.sourceGuid,"Source identity changed")
    assert(a.pair=="1/2" or a.pair=="3/4","Unknown destination pair")
    local key=guid..a.pair
    assert(not seen[key],"Duplicate planned send")
    seen[key]=true
    planned[i]={action=s.action,valid=true,source=index,sourceGuid=guid,destination=bus.index,
      destinationFromStep=1,pair=a.pair,gainDb=num(a.gainDb,-150,12),mode="post-fader",midi=false}
  end
  return planned
end
local function batch(p,req)
  local steps,dry=req.steps,req.dryRun==true
  assert(type(steps)=="table" and #steps>=1 and #steps<=MAX_BATCH,"Batch requires 1-"..MAX_BATCH.." steps")
  for _,s in ipairs(steps) do
    assert(type(s)=="table" and type(s.action)=="string","Invalid batch step")
    local h=handlers[s.action]
    assert(h and h.batch,"Step cannot run in a batch: "..s.action:sub(1,60))
    assert(s.args==nil or type(s.args)=="table","Invalid arguments")
  end
  local results={__array=true}
  local result={dryRun=dry,action="batch",steps=results}
  local planned=bus_plan(p,steps)
  if dry and planned then
    result.valid=true
    result.steps=planned
  elseif dry then
    result.valid=true
    for i,s in ipairs(steps) do
      local r={action=s.action}
      local ok,err=pcall(handlers[s.action].fn,p,s.args or {},r,{label='',dry=true,batch=true})
      r.valid=ok
      if not ok then r.error=clean(err);result.valid=false end
      results[i]=r
    end
  else
    batch_count=batch_count+1
    local label='REAPER MCP: batch #'..batch_count
    local failed,failure
    reaper.Undo_BeginBlock2(p)
    for i,s in ipairs(steps) do
      local r={action=s.action}
      local ok,err=pcall(function()
        local args=s.args or {}
        if planned and i>1 then
          args.destination=results[1].index
          args.destinationGuid=results[1].track.guid
        end
        handlers[s.action].fn(p,args,r,{label=label,dry=false,batch=true})()
      end)
      if not ok then failed,failure=i,clean(err);break end
      results[i]=r
    end
    reaper.Undo_EndBlock2(p,label,-1)
    if failed then
      -- REAPER records the block even when the first step failed before changing
      -- anything, so undo it whenever it is the undo head; that also clears a partial step.
      local outcome=failed==1 and "nothing was changed" or "earlier steps were rolled back"
      if reaper.Undo_CanUndo2(p)==label then
        if reaper.Undo_DoUndo2(p)==0 then outcome="ROLLBACK FAILED: undo manually before retrying" end
      elseif failed>1 then outcome="earlier steps left no undo point; inspect the project before retrying" end
      reaper.UpdateArrange()
      error(string.format("Batch step %d (%s) failed: %s; %s",failed,steps[failed].action,failure,outcome),0)
    end
    reaper.UpdateArrange()
    result.undoLabel=label
  end
  local _,identity,revision=current();result.project=identity;result.revision=revision
  if not dry and reaper.Undo_CanUndo2(p)==result.undoLabel then
    result.undoToken=session..":batch:"..batch_count
    batch_undo={token=result.undoToken,project=identity,revision=revision,label=result.undoLabel}
  end
  return result
end

local function execute(req)
  assert(type(req)=="table" and req.protocol==PROTOCOL,"Unsupported protocol; update the MCP server and bridge together")
  assert(type(req.deadline)=="number" and os.time()*1000 < req.deadline-1000,"Request expired")
  local p,identity,revision=current()
  local op=req.op
  if op=="ping" then return {protocol=PROTOCOL,project=identity,revision=revision,writes=writes_enabled(),
    limits={requestBytes=MAX_REQUEST,events=MAX_EVENTS,batchSteps=MAX_BATCH}} end
  if op=="get" then return {project=identity,revision=revision,value=get_value(p,text(req.path,"Invalid path",512),req.region)} end
  assert(op=="call" or op=="batch","Unsupported operation")
  assert(writes_enabled(),"Bridge writes disabled")
  assert(req.project==identity,"Project changed or bridge restarted; read again")
  assert(req.revision==revision,"Project changed since read; inspect before editing")
  if op=="batch" then return batch(p,req) end
  return call(p,req)
end

-- Transport -----------------------------------------------------------------
-- Bounded completion journal survives server disconnects. Never store arguments,
-- filenames, undo tokens or the project key (which contains the project path).
local receipt_slot
local function write_receipt(req,ok,result)
  if not receipt_slot then
    receipt_slot=0
    for i=0,127 do
      local f=io.open(root.."/outcome-"..i..".json","rb")
      if f then
        local valid,row=pcall(decode,f:read(1024) or ""); f:close()
        if valid and type(row)=="table" and type(row.sequence)=="number" then receipt_slot=math.max(receipt_slot,row.sequence) end
      end
    end
  end
  receipt_slot=receipt_slot+1
  local name="outcome-"..(receipt_slot%128)..".json"
  local row={id=req.id,sequence=receipt_slot,completed=os.time(),action=req.op=="batch" and "live_batch" or req.action,
    status=ok and "completed" or "error",revision=ok and result.revision or nil}
  os.remove(root.."/"..name)
  atomic(name,json(row))
end
local function write_heartbeat()
  -- Windows Lua rename cannot replace an existing file. Readers tolerate the short gap.
  os.remove(root.."/heartbeat.json")
  atomic("heartbeat.json", json({protocol=PROTOCOL,session=session,time=os.time(),writes=writes_enabled()}))
end
-- A second script in the same REAPER process must not race the first reader.
local lease_key = root
local existing = tonumber(reaper.GetExtState("REAPER_MCP_LEASE", lease_key))
if existing and reaper.time_precise() - existing < 3 then
  reaper.ShowConsoleMsg("REAPER MCP already running for this directory\n")
  return
end
reaper.atexit(function() reaper.DeleteExtState("REAPER_MCP_LEASE", lease_key, false) end)
local last_heartbeat = 0
local function loop()
  current()
  reaper.SetExtState("REAPER_MCP_LEASE", lease_key, tostring(reaper.time_precise()), false)
  if reaper.time_precise() - last_heartbeat > 1 then
    write_heartbeat()
    last_heartbeat=reaper.time_precise()
  end
  -- At most one bounded operation per defer tick. Unique files avoid a poisoned shared slot.
  reaper.EnumerateFiles(root,-1)
  local index=0
  while index<512 do
    local name=reaper.EnumerateFiles(root,index)
    if not name then break end
    if name:match("^[0-9a-f%-]+%.request$") then
      local claimed=root.."/"..name..".working"
      if os.rename(root.."/"..name,claimed) then
        local f=io.open(claimed,"rb")
        -- Another process (an indexer or virus scanner) can hold a just-renamed file for a moment. Put the request
        -- back and try again on a later tick; give up with a distinct error after about a second of attempts.
        if not f then
          unreadable[name]=(unreadable[name] or 0)+1
          if unreadable[name]<40 and os.rename(claimed,root.."/"..name) then break end
        end
        local raw=f and f:read(MAX_REQUEST+1) or nil
        if f then f:close() end
        unreadable[name]=nil
        os.remove(claimed)
        local id=name:sub(1,-9)
        if #id==36 then
          local ok,result,deadline
          if raw==nil then ok,result=false,"Request file could not be read; nothing was changed, retry the call"
          elseif #raw==0 then ok,result=false,"Request is empty; nothing was changed, retry the call"
          elseif #raw>MAX_REQUEST then ok,result=false,"Request exceeds 1 MB"
          else
            local parsed,req=pcall(decode,raw)
            if not parsed then ok,result=false,req
            elseif type(req)~="table" or req.id~=id then ok,result=false,"Request ID does not match its file"
            else
              deadline=tonumber(req.deadline)
              ok,result=pcall(execute,req)
              if req.receipt==true and not req.dryRun and (req.op=="call" or req.op=="batch") then
                -- A failed journal write must never make a completed edit look retryable.
                pcall(write_receipt,req,ok,result)
              end
            end
          end
          -- Native plugin/project loads can block the UI thread. Refresh liveness
          -- before replying so the next serialized request does not see a stale heartbeat.
          write_heartbeat()
          last_heartbeat=reaper.time_precise()
          -- Nobody is waiting for an expired request, so its reply would never be removed.
          if not deadline or os.time()*1000 < deadline then
            atomic(id..".json",json({id=id,ok=ok,result=ok and result or nil,error=not ok and clean(result) or nil}))
          end
        end
      end
      break
    end
    index=index+1
  end
end
local last_error
local function guarded_loop()
  local ok,err=pcall(loop)
  if not ok and tostring(err)~=last_error then
    last_error=tostring(err)
    reaper.ShowConsoleMsg("REAPER MCP retryable I/O error: "..last_error.."\n")
  end
  reaper.defer(guarded_loop)
end
reaper.defer(guarded_loop)
