// Only accept explicit delivery records. A scoreboard delta can include
// several legal and illegal balls and is never converted into a delivery.
export function deliveries(data, matchId) {
  if (data?.id && data.id !== matchId) return [];
  const rows = data?.bbb ?? data?.balls;
  if (!Array.isArray(rows)) return [];
  const result = [];
  const name = p => typeof p === 'string' ? p : typeof p?.name === 'string' ? p.name : '';
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const number = row.over != null && row.ball != null && /^\d+$/.test(String(row.ball))
      ? row.over + '.' + row.ball : String(row.ball ?? row.over);
    if (!/^\d{1,3}\.\d{1,2}$/.test(number)) continue;
    const innings = row.innings ?? row.inning;
    const text = [row.commentary,row.description].find(v=>typeof v==='string' && v.trim());
    const total = row.totalRuns ?? row.runs?.total;
    const runs = Number.isSafeInteger(total) && total >= 0 ? total : null;
    const wicket = row.wicket === true || row.isWicket === true || row.wicket === 1;
    if (!text && !wicket && runs===null && row.isFour!==true && row.isSix!==true) continue;
    const players = [name(row.bowler),name(row.batter ?? row.batsman)];
    const boundary = row.isSix === true ? '6' : row.isFour === true ? '4' : '';
    result.push({
      innings: ['string','number'].includes(typeof innings) ? String(innings) : '',
      number, players:players.every(Boolean) ? players.join(' to ') : '',
      totalRuns:runs,
      wicket:wicket || (row.wicket===false || row.isWicket===false || row.wicket===0 ? false : null),
      score:Number.isSafeInteger(row.score?.runs) && row.score.runs>=0 &&
        Number.isInteger(row.score.wickets) && row.score.wickets>=0 && row.score.wickets<=10 ?
        {runs:row.score.runs,wickets:row.score.wickets} : null,
      legal:typeof row.legal==='boolean' ? row.legal : null,
      text:text?.trim().slice(0,500) || (wicket ? 'Wicket' : runs===null ? boundary+' off the bat' : runs+' run'+(runs===1?'':'s')),
      badge:wicket ? 'W' : boundary,
    });
  }
  // Preserve provider order for repeated ball numbers (wides/no-balls).
  const first = result[0], last = result.at(-1);
  if (first && (first.innings===last.innings ? Number(first.number)<Number(last.number) :
    Number(first.innings)<Number(last.innings))) result.reverse();
  return result.slice(0,24);
}

export function matchHighlights({key,pool,request=fetch,now=Date.now}) {
  const memory = new Map(), pending = new Map();
  const empty = {state:'unavailable',balls:[]};
  let ready = false;
  async function load(id) {
    let cached = memory.get(id);
    const lease = now()+60000;
    if (pool) {
      if (!ready) {
        await pool.query('CREATE TABLE IF NOT EXISTS live_delivery_cache (id text PRIMARY KEY, data jsonb, retry_at bigint)');
        ready = true;
      }
      const lock = await pool.query(`INSERT INTO live_delivery_cache(id,retry_at) VALUES($1,$2)
        ON CONFLICT(id) DO UPDATE SET retry_at=excluded.retry_at
        WHERE live_delivery_cache.retry_at <= $3 RETURNING data`,[id,lease,now()]);
      if (!lock.rowCount) {
        const {rows:[row]} = await pool.query('SELECT data FROM live_delivery_cache WHERE id=$1',[id]);
        return row?.data ?? {state:'busy',balls:[]};
      }
      cached = lock.rows[0].data;
    } else if (cached?.retryAt>now()) return cached;
    let data;
    try {
      const url = new URL('https://api.cricapi.com/v1/match_bbb');
      url.searchParams.set('apikey',key);
      url.searchParams.set('id',id);
      const response = await request(url,{redirect:'error',signal:AbortSignal.timeout(6500)});
      if (!response.ok) throw Error('Delivery feed unavailable');
      const body = await response.json();
      const balls = body.status==='success' ? deliveries(body.data,id) : [];
      if (!balls.length) throw Error('No verified deliveries');
      data = {state:'current',balls,checkedAt:now(),retryAt:lease};
    } catch {
      data = {...(cached?.balls.length ? {...cached,state:'stale'} : empty),retryAt:now()+600000};
    }
    if (pool) await pool.query('UPDATE live_delivery_cache SET data=$1,retry_at=$2 WHERE id=$3 AND retry_at=$4',
      [data,data.retryAt,id,lease]);
    else memory.set(id,data);
    return data;
  }
  return async match=>{
    if (!key || !match?.ballCoverage || !match.id) return empty;
    if (!pending.has(match.id)) pending.set(match.id,load(match.id).finally(()=>pending.delete(match.id)));
    return pending.get(match.id);
  };
}
