export function inningsStats(score, format, index) {
  const {inning, r, w, o} = score ?? {};
  if (typeof inning !== 'string' || ![r,w].every(Number.isSafeInteger) ||
      r < 0 || w < 0 || w > 10 || !Number.isFinite(o) || !/^\d+(\.\d)?$/.test(String(o))) return null;
  const whole = Math.floor(o);
  const part = Math.round((o-whole)*10);
  if (part > 5) return null;
  const balls = whole*6 + part;
  const limit = format === 't20' ? 120 : format === 'odi' ? 300 : 0;
  return { inning, runs:r, wickets:w, overs:o, balls,
    rate: balls ? (r*6/balls).toFixed(2) : null,
    projection: index === 0 && balls >= 12 && balls < limit && w < 10 ?
      Math.round(r*limit/balls) : null };
}

// Each Vercel instance consults the same snapshot. Reserve refreshes with
// a single atomic update, without holding a transaction during provider I/O.
export function currentScores({ provider, key, pool, request = fetch, now = Date.now }) {
  let snapshot, pending, retryAt = 0, preferred = 0;
  let ready = false;
  async function load(manual) {
    if (pool) {
      if (!ready) {
        await pool.query(`CREATE TABLE IF NOT EXISTS cricket_snapshot (
          id int PRIMARY KEY, data jsonb, preferred int DEFAULT 0, retry_at bigint DEFAULT 0
        )`);
        await pool.query('INSERT INTO cricket_snapshot(id) VALUES(1) ON CONFLICT DO NOTHING');
        ready = true;
      }
      const {rows:[saved]} = await pool.query('SELECT * FROM cricket_snapshot WHERE id=1');
      snapshot = saved.data;
      preferred = saved.preferred;
      retryAt = Number(saved.retry_at);
    }
    if ((snapshot && !manual) || now()<retryAt) return;
    const lease = now()+60000;
    if (pool) {
      const lock = await pool.query('UPDATE cricket_snapshot SET retry_at=$1 WHERE id=1 AND retry_at<=$2',
        [lease,now()]);
      if (!lock.rowCount) {
        retryAt = lease;
        return;
      }
    }
    await refresh();
    if (pool) await pool.query(`UPDATE cricket_snapshot SET data=$1, preferred=$2, retry_at=$3
      WHERE id=1 AND retry_at=$4`,[snapshot,preferred,retryAt,lease]);
  }
  async function refresh() {
    try {
      const url = new URL('https://api.cricapi.com/v1/currentMatches');
      url.searchParams.set('apikey', key);
      const signal = AbortSignal.timeout(8500);
      let live = [];
      const offsets = [preferred];
      for (const offset of offsets) {
        url.searchParams.set('offset', String(offset));
        const response = await request(new URL(url), { redirect:'error', signal });
        if (!response.ok) throw Error();
        const body = await response.json();
        if (body.status !== 'success' || !Array.isArray(body.data)) throw Error();
        live = body.data.filter(m => m?.matchStarted && !m.matchEnded && typeof m.name === 'string');
        if (live.length) {
          preferred = offset;
          break;
        }
        // Completed fixtures can fill the first pages. Check the last page
        // next and cap discovery at four requests per refresh.
        if (offsets.length === 1) {
          const last = Math.max(0, Math.ceil(Number(body.info?.totalRows || 0)/25)-1)*25;
          for (let n=last; Number.isSafeInteger(n) && n>=0 && offsets.length<4; n-=25) {
            if (!offsets.includes(n)) offsets.push(n);
          }
        }
      }
      const matches = live.map(m => {
          const format = String(m.matchType ?? '').toLowerCase();
          const innings = (Array.isArray(m.score) ? m.score : [])
            .map((score,i)=>inningsStats(score,format,i)).filter(Boolean);
          if (innings.length > 1) innings[0].projection = null;
          const id = typeof m.id === 'string' ? m.id : m.name;
          const previous = snapshot?.matches.find(item=>item.id===id);
          const updates = [...(previous?.updates ?? [])];
          const current = innings.at(-1);
          const last = previous?.innings.at(-1);
          if (last && !updates.length) updates.push({...last,at:snapshot.checkedAt});
          if (current && (!last || current.inning!==last.inning || current.runs!==last.runs ||
              current.balls!==last.balls || current.wickets!==last.wickets)) {
            updates.unshift({...current,at:now()});
          }
          return {
            id, ballCoverage: m.bbbEnabled===true && !!m.id, updates:updates.slice(0,6),
            format, innings,
            name:m.name, status:typeof m.status === 'string' ? m.status : '',
            scores:innings.map(s => s.inning + ' · ' + s.runs + '/' + s.wickets + ' (' + s.overs + ' ov)'),
          };
        });
      snapshot = { state:'current', checkedAt:now(), matches };
    } catch {
      snapshot = snapshot?.checkedAt != null ? { ...snapshot, state:'stale' } : { state:'unavailable', matches:[] };
    } finally {
      retryAt = now() + (snapshot.state==='current' && snapshot.matches.length ? 60000 : 600000);
    }
  }
  async function scores(manual = false) {
    if (provider !== 'cricapi' || !key) return { state:'disabled', matches:[] };
    pending ??= load(manual).finally(() => { pending = null; });
    await pending;
    return { ...(snapshot ?? {state:'busy',matches:[]}), retryAt };
  }
  // Room validation never discovers or refreshes fixtures at the provider.
  scores.cached = async () => {
    if (!pool) return snapshot?.matches ?? [];
    try {
      const {rows} = await pool.query('SELECT data FROM cricket_snapshot WHERE id=1');
      return rows[0]?.data?.matches ?? [];
    } catch (error) {
      if (error.code === '42P01') return [];
      throw error;
    }
  };
  return scores;
}
