"""Deterministic acquisition. @spec spec://modules/franchises/FEAT-005-franchise-analytics#data"""
import os
os.environ['OMP_NUM_THREADS']='1'
os.environ['OPENBLAS_NUM_THREADS']='1'
import atexit
import threading
from public_reader import PublicReader
import sys,pathlib,json,gzip,hashlib,time,urllib.request,urllib.parse,subprocess,re,concurrent.futures,shlex,datetime
from bs4 import BeautifulSoup
from database import postgres_environment
from sources import registry, profile_path, profile_name, board_user_id, personal_teams, squad_sources, write_cache, resume_after, acquired_since, reusable_squad, require_lineup, calendar_rounds
sys.stdout.reconfigure(encoding='utf-8')
ROOT=pathlib.Path(os.environ.get('FRANCHISE_DATA_DIR',str(pathlib.Path.cwd()/'storage/franchises'))).resolve()
CACHE=ROOT/'source'/'http';CACHE.mkdir(parents=True,exist_ok=True)
BASE='https://fantasy-h2h.ru'
RESUME_AFTER=resume_after(os.environ.get('FRANCHISE_RESUME_AFTER'))
REGISTRY=registry()
IDS=REGISTRY['franchises']
LEAGUES={'rfpl_2026':63,'portugal_2026':61,'eredivisie_2026':57,'championship_2026':48,'turkey_2026':71,'la_liga_2026':87,'epl_2026':47,'seria_a_2026':55,'france_2026':53,'bundesliga_2026':54,'ucl_2026':42,'liga_europa_2026':73,'fnl_2026':None,'khl_2026':None,'nhl_2026':None}
def save(name,data):
 write_cache(ROOT/name,json.dumps(data,ensure_ascii=False,separators=(',',':')).encode('utf-8'))
_http = PublicReader()
atexit.register(_http.close)
_requests = {}
_counters = {}
_counters_lock = threading.Lock()
_inflight = {}

def record_fetch(group, kind, started):
 with _counters_lock:
  item = _counters.setdefault(group, dict(cache=0, network=0, shared=0, failed=0, total_ms=0))
  item[kind] += 1
  item['total_ms'] += round((time.monotonic() - started) * 1000)

def remember(key, when, size, body):
 _requests[key]=(when,size)
 return body

def save_acquisition():
 if not _requests:raise ValueError("No current H2H evidence")
 _http.close()
 print(json.dumps({'scope':'franchise-acquisition','groups':_counters,'http':_http.counters}),flush=True)
 times=[v[0] for v in _requests.values()]
 save('source/acquisition.json',{'from':min(times),'to':max(times),'cached_requests':len(times),
      'unique_urls':len(_requests),'http_bytes':sum(v[1] for v in _requests.values())})

def get(url,params=None):
 if not url.startswith('http'):url=BASE+url
 if params:url+=('?' if '?' not in url else '&')+urllib.parse.urlencode(params)
 parsed=urllib.parse.urlsplit(url)
 if parsed.scheme!='https' or parsed.hostname!='fantasy-h2h.ru' or parsed.username or parsed.password:raise ValueError('Unexpected H2H URL')
 key=hashlib.sha256(url.encode()).hexdigest()
 group = next((name for name in ('franchise','team','league','user','tournament','match','player','profile','ajax') if name in parsed.path.lower()),'other')
 started = time.monotonic()
 with _counters_lock:
  future = _inflight.get(key)
  owner = future is None
  if owner:
   future = _inflight[key] = concurrent.futures.Future()
 if not owner:
  record_fetch(group, 'shared', started)
  return future.result()
 try:
  result = _read_source(url,params,key,group,started)
  future.set_result(result)
  return result
 except BaseException as exc:
  record_fetch(group, 'failed', started)
  future.set_exception(exc)
  raise
 finally:
  with _counters_lock:
   _inflight.pop(key,None)

def _read_source(url,params,key,group,started):
 p=CACHE/(key+'.json.gz')
 if p.exists() and (os.environ.get('FRANCHISE_USE_CACHE')=='1' or time.time()-p.stat().st_mtime<1800 or RESUME_AFTER is not None):
  try:
   cached=json.loads(gzip.decompress(p.read_bytes()))
   if not isinstance(cached,dict) or cached.get('url')!=url or not isinstance(cached.get('body'),str) or not cached.get('fetchedAt'):
    raise ValueError('Invalid H2H cache entry')
   if os.environ.get('FRANCHISE_USE_CACHE')=='1' or time.time()-p.stat().st_mtime<1800 or acquired_since(cached.get('fetchedAt'),RESUME_AFTER):
    record_fetch(group, 'cache', started)
    return remember(key,cached['fetchedAt'],p.stat().st_size,cached['body'])
  except (OSError,ValueError,EOFError):p.unlink(missing_ok=True)
 for i in range(5):
  try:
   req=urllib.request.Request(url,headers={'User-Agent':'Mozilla/5.0 (compatible; local-franchise-analysis/1.0)','X-Requested-With':'XMLHttpRequest' if params and params.get('ajax') else '','Accept-Language':'ru'})
   if os.environ.get('FRANCHISE_HTTP_SSH'):
    # Optional read-only relay for networks with broken local DNS. TLS remains verified.
    host=urllib.parse.urlparse(url).hostname
    if host!='fantasy-h2h.ru':raise ValueError('Unexpected H2H host')
    result=subprocess.run(['ssh','-o','BatchMode=yes',os.environ['FRANCHISE_HTTP_SSH'], 'curl -fsSL --max-time 40 '+shlex.quote(url)],capture_output=True,check=True)
    b=result.stdout.decode('utf-8')
   else:
    b=_http.read(req).decode('utf-8')
   when=time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())
   data=gzip.compress(json.dumps({'url':url,'fetchedAt':when,'body':b},ensure_ascii=False).encode(),compresslevel=6)
   write_cache(p,data)
   record_fetch(group, 'network', started)
   return remember(key,when,len(data),b)
  except Exception:
   if i==4:raise
   time.sleep(1+i*2)
def soup(body):
 if body.lstrip().startswith('{'):
  d=json.loads(body);body=d.get('data') or d.get('html') or ''
  if isinstance(body,dict):body=body.get('html','')
 return BeautifulSoup(body,'html.parser')
def pool(fn,jobs,workers=4):
 out=[]
 with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as e:
  # Keep a bounded number of futures and deterministic input order across retries.
  for start in range(0,len(jobs),256):
   out.extend(e.map(fn,jobs[start:start+256]))
   if len(jobs)>256:print('progress',len(out),'/',len(jobs),flush=True)
 return out
def db(name,query):
 path=ROOT/'source'/(name+'.jsonl.gz')
 if path.exists() and os.environ.get('FRANCHISE_USE_CACHE')=='1':return
 env=os.environ.copy()
 if env.get('DATABASE_URL') and not env.get('FRANCHISE_SSH'):
  env=postgres_environment(env)
  command=['psql','-Atq','-v','ON_ERROR_STOP=1']
 else:
  command=['ssh','-o','BatchMode=yes',env.get('FRANCHISE_SSH','deploy'),'docker exec -i fantasy-scout-postgres psql -U fantasy_app -d fantasy_scout -Atq -v ON_ERROR_STOP=1']
 sql="BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout='120s'; SET LOCAL work_mem='16MB'; "+query+"; COMMIT;"
 # Stream to gzip: do not retain the full normalized history in a subprocess buffer.
 proc=subprocess.Popen(command,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,env=env)
 proc.stdin.write(sql.encode());proc.stdin.close();size=0
 tmp=path.with_suffix('.tmp')
 with gzip.open(tmp,'wb',compresslevel=6) as target:
  while chunk:=proc.stdout.read(1024*1024):target.write(chunk);size+=len(chunk)
 error=proc.stderr.read();code=proc.wait()
 if code:tmp.unlink(missing_ok=True);raise RuntimeError('Read-only database export failed: '+name)
 tmp.replace(path);print('DB',name,size,'bytes',flush=True)
def read_db(name):return [json.loads(x) for x in gzip.decompress((ROOT/'source'/(name+'.jsonl.gz')).read_bytes()).splitlines() if x]
def settled(rd):
 # Give final point corrections a day; completed lineups then become immutable cache entries.
 months={'Янв':1,'Фев':2,'Мар':3,'Апр':4,'Мая':5,'Май':5,'Июн':6,'Июл':7,'Авг':8,'Сен':9,'Окт':10,'Ноя':11,'Дек':12}
 if not rd['matches'] or not all(m['finished'] for m in rd['matches']):return False
 dates=[]
 for m in rd['matches']:
  a=m['date'].replace(',','').split();h,mi=map(int,a[3].split(':'));dates.append(datetime.datetime(int(a[2]),months[a[1]],int(a[0]),h,mi,tzinfo=datetime.timezone(datetime.timedelta(hours=3))))
 return max(dates)<datetime.datetime.now(datetime.timezone.utc)-datetime.timedelta(hours=27)
def franchises():
 def one(fid):
  s=soup(get('/franchise/view/'+str(fid)));name=s.select_one('meta[property="og:title"]')['content']
  forms=[]
  for div in s.select('[id^="fnts_tournaments_list_26_"][id$="_content"]'):
   m=re.search(r'_26_(\d+)_',div['id'])
   if not m:continue
   cid=int(m[1]);a=div.select_one('a[data-url]')
   if a:
    slug=next((k for k,v in LEAGUES.items() if v is not None and a.get('data-name','').startswith(k)),None)
    if slug:forms.append({'cid':cid,'name':a.get_text(' ',strip=True),'slug':slug,'url':a['data-url']})
  roster=[{'name':a.text.strip(),'url':a['href']} for a in s.select('table[id^="franchise_roster"] a.cu_name')]
  return {'id':fid,'name':name,'forms':forms,'roster':roster}
 fr=sorted(pool(one,IDS),key=lambda x:IDS.index(x['id']))
 def form(job):
  fid,entry=job;s=soup(get(entry['url']));teams=[]
  for tr in s.select('.players_list tbody tr'):
   a=next((a for a in tr.select('td.uname a[href]') if a['href'].rstrip('/').split('/')[-1].isdigit()),None)
   if a:teams.append({'team_id':a['href'].rstrip('/').split('/')[-1],'manager':a.get_text(' ',strip=True),'user_id':board_user_id(tr),'url':a['href'],'row':tr.get_text(' ',strip=True),'attributes':tr.attrs})
  return {'franchise':fid,**entry,'teams':teams,'text':s.get_text(' ',strip=True)}
 forms=pool(form,[(f['id'],j) for f in fr for j in f['forms']])
 profiles={}
 for f in fr:
  for person in f['roster']:
   path=profile_path(person['url']);profiles.setdefault(path,[]).append(f['id'])
 for group in REGISTRY['groups']:
  fr.append({'id':group['id'],'name':group['name'],'kind':'virtual','forms':[],'roster':group['users']})
  for person in group['users']:
   path=profile_path(person['profile']);profiles.setdefault(path,[]).append(group['id'])
 def profile(path):
  s=soup(get(path));name=profile_name(s.select_one('meta[property="og:title"]')['content'])
  links=[a.get('data-url','') for a in s.select('a[data-url]')]
  url=next((u for u in links if re.fullmatch(r'https://fantasy-h2h.ru/h2h/user_tournaments_list/\d+',u)),None)
  if not url:raise ValueError('Personal history unavailable: '+path)
  return path,name,url.rsplit('/',1)[-1]
 users={}
 for form in forms:
  for team in form['teams']:
   if team['user_id']:
    user=users.setdefault(team['user_id'],{'name':team['manager'],'groups':set()})
    user['groups'].add(form['franchise'])
 for path,name,uid in pool(profile,list(profiles)):
  user=users.setdefault(uid,{'name':name,'groups':set()});user['name']=name;user['groups'].update(profiles[path])
 for form in forms:
  for team in form['teams']:
   if team['user_id']:team['manager']=users[team['user_id']]['name']
 def personal(uid):
  teams=personal_teams(str(soup(get('/h2h/user_tournaments_list/'+uid+'/26',{'ajax':1}))),LEAGUES)
  return uid,teams
 for uid,teams in pool(personal,list(users)):
  user=users[uid]
  for fid in sorted(user['groups']):
   for team in teams:
    forms.append({'franchise':fid,'slug':team['slug'],'cid':team['cid'],'url':BASE+'/h2h/user_tournaments_list/'+uid+'/26','personal':True,'teams':[{**team,'manager':user['name']}]})
 save('franchises.json',fr);save('franchise-teams.json',forms)
 print('Franchises',[(f['id'],f['name'],len(f['forms'])) for f in fr]);print('forms',len(forms),'teams',sum(len(f['teams']) for f in forms))
def metadata():
 forms=json.loads((ROOT/'franchise-teams.json').read_text('utf-8'));slugs=sorted({next(k for k in LEAGUES if f['slug'].startswith(k)) for f in forms})
 db('round-metadata',"SELECT json_build_object('slug',slug,'round',round,'index',payload->'index','tour',payload->'tour') FROM franchise_h2h_rounds WHERE season='2026/2027'")
 history={}
 for rd in read_db('round-metadata'):history.setdefault(rd['slug'],{})[rd['round']]=rd
 def one(slug):
  s=soup(get('/analytics/fantasy_teams_list/'+slug,{'filter[tours_numbers]':'1;50'}))
  popularity=soup(get('/analytics/fantasy_team_players/'+slug,{'ajax':1}))
  rounds=calendar_rounds(s,popularity,history.get(slug,{}))
  cid=int(s.select_one('input[name="filter[tournament_id]"]')['value'])
  for r in rounds:
   ss=soup(get('/analytics/competition_tour_shedule/'+str(r['index']),{'ajax':1}))
   r['matches']=[]
   for x in ss.select('tr.match'):
    link=x.select_one('[href*="/football/match/"]');match=re.search(r'/football/match/(\d+)',link['href']) if link else None
    r['matches'].append({'date':x.select_one('.date').get_text(' ',strip=True),'finished':'is_finished' in x.get('class',[]),'text':x.get_text(' ',strip=True),'sports_match_id':match[1] if match else None})
  return {'slug':slug,'league_id':LEAGUES[slug],'cid':cid,'rounds':rounds}
 m=pool(one,slugs)
 previous=ROOT/'leagues.json'
 old={(l['slug'],r['round']):(r['index'],r.get('tour'),settled(r)) for l in json.loads(previous.read_text('utf-8')) for r in l['rounds']} if previous.exists() else {}
 for league in m:
  for rd in league['rounds']:
   if (league['slug'],rd['round']) in old and old[(league['slug'],rd['round'])]!=(rd['index'],rd.get('tour'),settled(rd)):
    (ROOT/'source'/f"players-{league['slug']}-{rd['round']}.complete").unlink(missing_ok=True)
    print('Calendar index corrected; refresh player pool',league['slug'],rd['round'],old[(league['slug'],rd['round'])],rd['index'],flush=True)
 save('leagues.json',m);print([(x['slug'],len(x['rounds'])) for x in m])
def players():
 meta=json.loads((ROOT/'leagues.json').read_text('utf-8'))
 def one(job):
  lg,rd=job;rows=[];offset=0
  dest=ROOT/'source'/f"players-{lg['slug']}-{rd['round']}.json"
  marker=dest.with_suffix('.complete')
  if dest.exists() and marker.exists():return (lg['slug'],rd['round'],len(json.loads(dest.read_text('utf-8'))))
  while True:
   s=soup(get('/analytics/fantasy_team_players/'+lg['slug'],{'ajax':1,'offset':offset,'filter[popularity_index]':rd['index']}))
   cols=[t.get('data-field') for t in s.select('th[data-field]')]
   trs=s.select('tr[data-item_id]')
   for tr in trs:
    cells=tr.find_all('td',recursive=False)
    row={'id':tr['data-item_id'],'slug':lg['slug'],'round':rd['round']}
    row.update({k:v.get_text(' ',strip=True) for k,v in zip(cols,cells) if k not in ['links','last_games']})
    if 'last_games' in cols:
     row['last_games']=[{'text':el.text.strip(),'class':el.get('class'),'url':el.get('data-tooltip_url')} for el in cells[cols.index('last_games')].select('.score')]
    rows.append(row)
   if len(trs)<100:break
   offset+=100
  save('source/players-'+lg['slug']+'-'+str(rd['round'])+'.json',rows)
  if settled(rd):marker.write_text('complete',encoding='utf-8')
  return (lg['slug'],rd['round'],len(rows))
 result=pool(one,[(l,r) for l in meta for r in l['rounds']]);save('players-coverage.json',result);print(result)
def round_memberships(source, rn, outside):
 # A manager can keep playing after the franchise leaves a tournament.
 # Derive the membership separately per round without mutating earlier XIs.
 return [dict(m,personal_only=True) if (m['franchise'],source['slug'],rn) in outside else m
         for m in source['memberships']]

def squads(outside=()):
 meta=json.loads((ROOT/'leagues.json').read_text('utf-8'));forms=json.loads((ROOT/'franchise-teams.json').read_text('utf-8'));jobs=[]
 for source in squad_sources(forms):
  lg=next(l for l in meta if l['slug']==source['slug'])
  if lg['cid']!=source['cid']:raise ValueError('Conflicting competition ID')
  for rd in lg['rounds']:
   if rd.get('tour') and (source['board'] or rd['round'] in source['available_rounds']):jobs.append((source,lg,rd))
 def one(job):
  source,lg,r=job;members=round_memberships(source,r['round'],outside);member=members[0];key=f"{lg['slug']}-{source['team']}-{r['round']}";dest=ROOT/'source'/'squads'/(key+'.json');dest.parent.mkdir(exist_ok=True)
  url=f"/analytics/fantasy_team_tour_data/{source['team']}/{r['tour']}/{lg['cid']}/"
  if dest.exists():
   previous=json.loads(dest.read_bytes())
   offline=os.environ.get('FRANCHISE_USE_CACHE')=='1'
   if previous.get('url')==BASE+url and reusable_squad(previous,RESUME_AFTER,offline) and (settled(r) or offline or acquired_since(previous.get('fetched_at'),RESUME_AFTER)):
    updated={**previous,**member,'memberships':members,'lineup_missing':not any('prev' not in p['class'] for p in previous['players'])}
    if updated!=previous:write_cache(dest,json.dumps(updated,ensure_ascii=False,separators=(',',':')).encode())
    return
  s=soup(get(url,{'ajax':1}));pl=[]
  try:require_lineup(s,r['tour'])
  except ValueError as ex:raise ValueError(f'{ex}: {url}') from ex
  for x in s.select('li[data-player_id]'):
   name=x.select_one('.uname');score=x.select_one('.score_wrapper > .score')
   value=score.get_text(' ',strip=True) if score else None
   if value=='' and {'finished','game_duration_0'}.issubset(set(score.get('class',[]))):value='0'
   pl.append({'id':x['data-player_id'],'sports_id':x.get('data-sport_player_internal_id'),'name':name.get_text(' ',strip=True) if name else '', 'class':x.get('class',[]),'club':x.get('title'),'score':value})
  d={**member,'memberships':members,'slug':lg['slug'],'cid':lg['cid'],'league_id':lg['league_id'],'team':source['team'],'round':r['round'],'url':BASE+url,'players':pl,'summary':s.get_text(' ',strip=True)[:280]}
  d['lineup_missing']=not any('prev' not in p['class'] for p in pl)
  d['collected_finished']=settled(r) and not d['lineup_missing']
  d['fetched_at']=time.strftime('%Y-%m-%dT%H:%M:%SZ',time.gmtime())
  write_cache(dest,json.dumps(d,ensure_ascii=False,separators=(',',':')).encode())
 pool(one,jobs)
 save('squad-index.json',[f"{lg['slug']}-{source['team']}-{r['round']}.json" for source,lg,r in jobs])
 print('squads',len(jobs))
def server():
 db('planning',"SELECT row_to_json(s) FROM (SELECT * FROM squad_planning_snapshots WHERE season='2026/2027' AND provider='SPORTS_RU' AND status='READY') s")
 db('current',"SELECT row_to_json(s) FROM (SELECT DISTINCT ON (league_id) * FROM fantasy_player_pool_snapshots WHERE season='2026/2027' AND provider='SPORTS_RU' ORDER BY league_id,calculated_at DESC) s")
 current=read_db('current');ids=','.join("'"+r['id']+"'" for r in current)
 db('current-players',f"SELECT row_to_json(s) FROM (SELECT snapshot_id,player_id,payload FROM fantasy_player_pool_snapshot_players WHERE snapshot_id IN ({ids})) s")
 db('foontasy',"SELECT row_to_json(s) FROM (SELECT * FROM foontasy_forecast_samples WHERE season='2026/2027' AND source_variant='sports') s")
 db('matches',"SELECT row_to_json(s) FROM (SELECT id,league_id,season,round,home_team_id,away_team_id,home_score,away_score,finished,cancelled,match_date FROM matches) s")
 db('stats',"SELECT row_to_json(s) FROM (SELECT p.*,m.match_date,m.league_id,m.season FROM match_player_stats p JOIN matches m ON m.id=p.match_id WHERE m.finished AND NOT m.cancelled) s")
 db('points',"SELECT row_to_json(s) FROM (SELECT * FROM fantasy_points) s")
 db('official-points',"SELECT row_to_json(s) FROM (SELECT * FROM fantasy_provider_player_match_scores WHERE provider='SPORTS_RU') s")
 db('price-mapping',"SELECT row_to_json(s) FROM (SELECT * FROM fantasy_player_prices WHERE season='2026/2027' AND provider='SPORTS_RU') s")
 db('rules',"SELECT row_to_json(s) FROM fantasy_rulesets s")
 db('players',"SELECT row_to_json(s) FROM players s")
 db('team-stats',"SELECT row_to_json(s) FROM (SELECT t.match_id,t.team_id,t.xg FROM match_team_stats t JOIN matches m ON m.id=t.match_id WHERE m.season='2026/2027' AND m.finished AND NOT m.cancelled) s")
 print('server snapshot complete')
if __name__=='__main__':
 if sys.argv[1]=='franchises':franchises()
 elif sys.argv[1]=='metadata':metadata()
 elif sys.argv[1]=='players':players()
 elif sys.argv[1]=='squads':squads()
 elif sys.argv[1]=='server':server()
