"""Compact facts for bounded request-time aggregation. @spec spec://modules/franchises/FEAT-005-franchise-analytics#data"""
from analyze import ROOT,stream,clean,date_iso,date_ru,avg
from xfo import match_xfo,h2h_score,compare_xi
from sources import read_squads,franchise_squad_keys
import json,gzip,collections,datetime as dt,os,hashlib
import pandas as pd

def snapshot_chunks(snapshot):
 """Encode large tables one row at a time, keeping gzip writes bounded."""
 encode=json.JSONEncoder(ensure_ascii=False,separators=(',',':'),allow_nan=False).encode
 yield '{'
 for n,(name,value) in enumerate(snapshot.items()):
  yield (',' if n else '')+encode(name)+':'
  if name not in ('squads','purchases'):
   yield encode(value)
   continue
  yield '['
  for i,row in enumerate(value):
   yield (',' if i else '')+encode(row)
  yield ']'
 yield '}'

SQUAD_FIELDS=['franchise','slug','round','team','manager','n_buy','active','frozen','own','own_gap','own_cohort_gap','diff_share','cap','cap_gap','rare_cap','buy_delta','buy_delta_gap','buy_form','buy_form_gap','buy_peak','buy_cold','fo_xi_pct','alt_xi_pct','ffo_xi_pct','fo_buy_pct','alt_buy_pct','ffo_buy_pct','triple_cap_disagree','current_fo','current_alt','current_ffo','xfo','xfo_actual','xfo_gap','xfo_known','xfo_complete','finished']
SQUAD_FIELDS.extend(['xfo_filled','personal_only','lineup_missing'])
PURCHASE_FIELDS=['franchise','manager','slug','round','team','h2h_id','name','pos','own','delta','form5','form5_gap','trend','minutes5','fdr_pre','fo','alt','ffo','triple_model_low','source','minutes_change','attack_change','underreturn','cold_with_followup','early_success','outcome_next3']+['personal_only']

def calendar(leagues,matches):
 rounds={};roundids={}
 for l in leagues:
  for r in l['rounds']:
   dates=[date_ru(m['date']) for m in r['matches']]
   key=(l['slug'],r['round']);rounds[key]={'slug':l['slug'],'round':r['round'],'finished':bool(dates) and all(m['finished'] for m in r['matches']),'cutoff':min(dates).isoformat()+'Z' if dates else None,'date':(min(dates)+dt.timedelta(hours=3)).date().isoformat() if dates else None}
   # Match exact fixture start times, not a broad interval overlapping another round.
   roundids[key]={mid for mid,m in matches.items() if m['league_id']==l['league_id'] and any(abs((date_iso(m['match_date'])-x).total_seconds())<=900 for x in dates)}
 return rounds,roundids

def add_xfo(d,decisions,columns,example_keys,stats,txg,matches,rounds,roundids,scores):
 vals=[];filled_vals=[];example_groups=collections.defaultdict(dict);xcache={}
 for values in decisions.itertuples(index=False,name=None):
  r=dict(zip(columns,values))
  key=(r['slug'],r['round']);value=None;match_values=[];filled=False
  cachekey=(key,r.get('player_id'),r.get('pos'))
  if cachekey in xcache:value,filled=xcache[cachekey]
  elif pd.notna(r.get('player_id')):
   pid=int(r['player_id']);available=[s for s in stats.get(pid,[]) if s['match_id'] in roundids.get(key,set())]
   for s in available:
    m=matches[s['match_id']];opp=s.get('opponent_team_id') or (m['away_team_id'] if s.get('team_id')==m['home_team_id'] else m['home_team_id'])
    xga=txg.get((s['match_id'],opp));v=match_xfo(s,r.get('pos'),xga,excel_missing=True);match_values.append(v)
    if v is not None and match_xfo(s,r.get('pos'),xga) is None:filled=True
   # No match row means unknown, never an invented zero. Require all club fixtures in a double round.
   teams={s.get('team_id') for s in available}
   relevant=[matches[mid] for mid in roundids.get(key,set()) if matches[mid]['home_team_id'] in teams or matches[mid]['away_team_id'] in teams]
   if available and len(available)==len(relevant) and all(v is not None for v in match_values):value=sum(match_values)
   xcache[cachekey]=(value,filled)
  score=scores.get((r['slug'],r['round'],str(r['team']),str(r['h2h_id'])))
  actual=h2h_score(score,r['is_cap'],individual=True)
  vals.append(value);filled_vals.append(filled and value is not None)
  if r['is_xi'] and value is not None and rounds[key]['finished'] and (r['franchise'],r['slug'],r['round'],str(r['team'])) in example_keys:
   example={k:r[k] for k in ['franchise','manager','slug','round','team','name','is_cap','is_buy','source','personal_only']}|{'xfo':value,'actual':actual,'filled':filled}
   group=example_groups[(r['franchise'],r['slug'],r['round'])];group[r['h2h_id']]=example
   if len(group)>2:
    del group[min(group,key=lambda k:abs((group[k]['actual'] or 0)-group[k]['xfo']))]
 player_examples=[example for group in example_groups.values() for example in group.values()]
 # Group indices once instead of allocating a DataFrame for every XI.
 del xcache
 xby={};xrows=[]
 xi=decisions.is_xi.to_numpy();captains=decisions.is_cap.to_numpy();ids=decisions.h2h_id.to_numpy()
 for (fid,slug,rn,team),indices in decisions.groupby(['franchise','slug','round','team'],sort=False).indices.items():
  starters=[i for i in indices if xi[i]]
  if not starters:continue
  done=rounds.get((slug,rn),{}).get('finished',False)
  known=[vals[i] for i in starters if pd.notna(vals[i])]
  comparison=[{'xfo':vals[i],'is_cap':captains[i],'score':scores.get((slug,rn,str(team),str(ids[i])))} for i in starters]
  xfo,actual=compare_xi(comparison,done)
  x={'franchise':int(fid),'slug':slug,'round':int(rn),'team':str(team),'xfo':xfo,'xfo_actual':actual,'xfo_gap':actual-xfo if actual is not None else None,'xfo_known':len(known),'xfo_filled':sum(filled_vals[i] for i in starters),'xfo_complete':actual is not None,'finished':done,'xfo_player_mean':sum(known)/len(known) if known else None}
  xrows.append(x);xby[(int(fid),slug,int(rn),str(team))]=x
 del decisions,xi,captains,ids,vals,filled_vals,scores
 for r in d['squads']:
  empty={'finished':rounds[(r['slug'],r['round'])]['finished'],'xfo':None,'xfo_actual':None,'xfo_gap':None,'xfo_known':0,'xfo_filled':0,'xfo_complete':False}
  r.update(xby.get((r['franchise'],r['slug'],r['round'],str(r['team'])),empty))
 return xrows,player_examples

def compact(player_examples,rounds):
 # Examples are illustrative, not a second copy of every selected footballer.
 # Retain two distinct footballers per franchise/league/round, ordered by actual gap.
 compact_groups=collections.defaultdict(list)
 for e in player_examples:
  if rounds[(e['slug'],e['round'])]['finished']:compact_groups[(e['franchise'],e['slug'],e['round'])].append(e)
 compact_examples=[]
 for group in compact_groups.values():
  seen_names=set()
  for e in sorted(group,key=lambda e:abs((e['actual'] or 0)-e['xfo']),reverse=True):
   if e['name'] in seen_names:continue
   compact_examples.append(e);seen_names.add(e['name'])
   if len(seen_names)==2:break
 return compact_examples

def main():
 d=json.loads((ROOT/'report-data.json').read_text('utf-8'))
 if d.get('errors') or any(d['checks'].get(k,0) for k in ['future_history','duplicate_selections','missing_active_state']):raise ValueError('Source validation failed; retain the previous published snapshot')
 franchises=json.loads((ROOT/'franchises.json').read_text('utf-8'));example_keys=franchise_squad_keys(d['squads'],franchises)
 columns=['franchise','manager','slug','round','team','h2h_id','name','player_id','pos','is_cap','is_xi','is_buy','source','personal_only']
 decisions=pd.read_pickle(ROOT/'source/decisions.pkl')[columns]
 buys=pd.read_pickle(ROOT/'source/purchases.pkl')
 leagues=json.loads((ROOT/'leagues.json').read_text('utf-8'))
 matches={r['id']:r for r in stream('matches') if r['season']=='2026/2027' and r['finished'] and not r['cancelled']}
 txg={(r['match_id'],r['team_id']):r['xg'] for r in stream('team-stats')}
 playerids=set(int(x) for x in decisions.player_id.dropna())
 stats=collections.defaultdict(list)
 for r in stream('stats'):
  if r['player_id'] in playerids and r['match_id'] in matches:stats[r['player_id']].append(r)
 rounds,roundids=calendar(leagues,matches)
 scores={}
 for s in read_squads(ROOT,expand=False):
  for p in s['players']:
   if 'prev' not in p['class']:scores[(s['slug'],s['round'],str(s['team']),str(p['id']))]=p.get('score')
 xrows,player_examples=add_xfo(d,decisions,columns,example_keys,stats,txg,matches,rounds,roundids,scores)
 del decisions,stats,txg,matches,scores
 for f in d['franchises']:
  rows=[r for r in d['squads'] if r['franchise']==f['franchise'] and (r['franchise'],r['slug'],r['round'],str(r['team'])) in example_keys];complete=[r for r in rows if r.get('xfo_complete')]
  balanced=lambda key:avg([avg([r[key] for r in complete if r['slug']==slug]) for slug in {r['slug'] for r in complete}])
  f['xfo_summary']={'complete':len(complete),'finished':sum(r['finished'] for r in rows),'known':sum(r['xfo_known'] for r in rows if r['finished']),'filled':sum(r['xfo_filled'] for r in rows if r['finished']),'slots':11*sum(r['finished'] for r in rows),'xfo':balanced('xfo'),'actual':balanced('xfo_actual'),'gap':balanced('xfo_gap')}
  f['xfo_examples']=[r for r in player_examples if r['franchise']==f['franchise']][:100]
 keep=SQUAD_FIELDS
 compact_examples=compact(player_examples,rounds)
 freeze=json.loads((ROOT/'freezes.json').read_text('utf-8'))
 purchase_fields=[c for c in PURCHASE_FIELDS if c in buys]
 # V3 stores field names once. Keep nulls, zeros, all personal rows and full precision.
 snapshot={
  'version':3,'season':'2026/2027','generated':dt.datetime.now(dt.timezone.utc).isoformat(),
  'acquisition':d['acquisition'],'personalHistory':True,'xfoCaptainMultiplier':1,
  'franchises':[{k:f[k] for k in ['id','name','kind'] if k in f} for f in franchises],
  'leagues':d['league_names'],'rounds':list(rounds.values()),
  'columns':{'squads':keep,'purchases':purchase_fields},
  'squads':([r.get(k) for k in keep] for r in d['squads']),
  'purchases':(clean(row) for row in buys[purchase_fields].itertuples(index=False,name=None)),
  'freeze':{k:freeze[k] for k in ['events','basis']},'xfoExamples':compact_examples,'checks':d['checks']
 }
 if (ROOT/'squad-index.json').is_file():
  fingerprint=hashlib.sha256()
  for filename in ['squad-index.json','leagues.json','franchises.json','freezes.json','source/decisions.pkl','source/purchases.pkl']:
   with (ROOT/filename).open('rb') as src:
    for block in iter(lambda:src.read(1024*1024),b''):fingerprint.update(block)
  snapshot['checks']={**d['checks'],'sourceFingerprint':fingerprint.hexdigest()}
 d['xfoCaptainMultiplier']=1
 size=write_snapshot(snapshot)
 (ROOT/'report-data.json').write_text(json.dumps(clean(d),ensure_ascii=False,separators=(',',':')),encoding='utf-8')
 print('Snapshot bytes',size,'squads',len(xrows),'complete xFO',sum(r['xfo_complete'] for r in xrows),'known players',sum(r['xfo_known'] for r in xrows),flush=True)

def write_snapshot(snapshot):
 # Stream encoding to gzip instead of retaining another full raw payload in RAM.
 size=0;tmp=ROOT/'snapshot.json.gz.tmp'
 try:
  with gzip.open(tmp,'wb',compresslevel=6) as target:
   for chunk in snapshot_chunks(snapshot):
    encoded=chunk.encode('utf-8');size+=len(encoded)
    if size>192*1024*1024:raise ValueError('Snapshot exceeds 192 MB bound')
    target.write(encoded)
  if tmp.stat().st_size>64*1024*1024:raise ValueError('Compressed snapshot exceeds 64 MB bound')
  os.replace(tmp,ROOT/'snapshot.json.gz')
 finally:tmp.unlink(missing_ok=True)
 return size

if __name__=='__main__':main()
