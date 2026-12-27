const $ = selector => document.querySelector(selector);
const path = '/api/matches/demo';
const sameOver = (a, b) => a && b && a.innings === b.innings && a.over === b.over;
const range = bucket => bucket.replace('-', '–');
const label = pick => `${pick.innings % 2 ? 'IND' : 'AUS'} · Over ${pick.over + 1}`;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.textContent = text;
  return node;
}

function resultText(pick) {
  if (pick.status === 'void') return 'Over unfinished or unplayed · Void';
  if (pick.status === 'pending') return 'Awaiting result';
  const verdict = pick.points === 10 ? 'Exact' : pick.points === 3 ? 'Adjacent' : 'Miss';
  return `${pick.actualRuns} runs · ${verdict} · +${pick.points} pts`;
}

export function createPredictionPanel({ api, getUser, showAuth }) {
  const choices = [...document.querySelectorAll('.bucket')];
  const retry = $('#pick-retry');
  const older = $('#earlier-picks');
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('krikbuzz-demo-picks') : null;
  let live = false;
  let latestBall;
  let target;
  let loading = false;
  let saving = false;
  let failed = false;
  let notice = '';
  let history = [];
  let currentPick;
  let summary;
  let cursor;
  let version = 0;
  let boardSeq = -1;
  let boardRequest = 0;
  let rankedThrough;
  let boardFailed = false;
  let leaders = [];

  function drawChoices() {
    const picked = sameOver(target, currentPick) ? currentPick : null;
    const unavailable = !live || !target || loading || saving || failed;
    $('#pick-title').textContent = target ? `${label(target)} · Next up` : 'Next over';
    $('#pick-badge').textContent = !live ? 'Paused' : saving ? 'Saving' : failed ? 'Unavailable'
      : picked ? 'Locked in' : loading || !target ? 'Syncing' : 'Open';
    for (const button of choices) {
      const selected = button.dataset.bucket === picked?.bucket;
      button.disabled = unavailable || Boolean(picked);
      button.classList.toggle('selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    }
    retry.hidden = !live || !failed;
    $('#prediction-status').textContent = !live ? 'Picks resume when the feed reconnects.'
      : saving ? 'Saving your pick…'
      : notice || (picked ? `Your pick is ${range(picked.bucket)} runs. No changes allowed.`
        : loading ? 'Checking the next over…'
        : getUser() ? 'Choose a range to submit.' : 'Sign in to make a prediction.');
  }

  function drawActivePick() {
    const pick = history.find(row => row.status === 'pending' && sameOver(row, latestBall));
    const ended = latestBall?.inningsComplete || (latestBall?.legal && latestBall.ball === 6);
    $('#in-play').hidden = !live || !pick || ended;
    if ($('#in-play').hidden) {
      $('#active-pick').textContent = '';
      return;
    }
    const legal = latestBall.score.legalBalls % 6;
    $('#active-pick').textContent = label(pick) + ' in play · Picked ' + range(pick.bucket) + ' · ' + legal + '/6 legal balls';
    $('#over-progress').value = legal;
  }

  function drawHistory() {
    drawActivePick();
    const box = $('#my-picks');
    box.hidden = !getUser() || !summary;
    $('#my-rank').hidden = box.hidden;
    if (box.hidden) {
      for (const id of ['#my-stats', '#my-rank', '#pick-history', '#last-result']) $(id).replaceChildren();
      return;
    }
    $('#my-rank').textContent = summary.rank ? `You · #${summary.rank} · ${summary.points} pts` : 'Your first scored pick earns a rank.';
    const stats = [[summary.points, 'Points'], [summary.exact, 'Exact'], [summary.adjacent, 'Adjacent'], [summary.exactStreak, 'Exact streak']];
    $('#my-stats').replaceChildren(...stats.map(([value, title]) => {
      const cell = document.createElement('div');
      cell.append(element('strong', value), element('span', title));
      return cell;
    }));
    const last = history.find(pick => pick.status !== 'pending');
    $('#last-result').textContent = last ? `${label(last)} · ${resultText(last)}` : '';
    const rows = history.map(pick => {
      const row = document.createElement('li');
      const game = Math.ceil(pick.innings / 2);
      row.append(element('span', `Game ${game} · ${label(pick)}`),
        element('strong', `Picked ${range(pick.bucket)}`), element('small', resultText(pick)));
      return row;
    });
    if (!rows.length) rows.push(element('li', 'Your picks will appear here.'));
    $('#pick-history').replaceChildren(...rows);
    older.hidden = !cursor;
    older.textContent = 'Show older picks';
    older.disabled = false;
  }

  function drawBoard() {
    const mine = summary?.rankedThrough === rankedThrough ? summary?.rank : null;
    const rows = leaders.map(entry => {
      const row = element('li', '', 'leader-row');
      const self = entry.rank === mine;
      if (self) row.classList.add('is-me');
      const name = element('span', entry.name + (self ? ' (you)' : ''), 'leader-name');
      row.append(element('span', '#' + entry.rank, 'leader-rank'), name,
        element('span', entry.points + ' pts', 'leader-points'));
      return row;
    });
    $('#leaderboard').replaceChildren(...rows);
    $('#rank-status').textContent = !live ? 'Standings paused.' : boardFailed ? 'Could not update standings.' : rows.length
      ? 'Ties favor more exact picks.' : 'Rankings appear after the first scored over.';
    $('#rank-retry').hidden = !live || !boardFailed;
  }

  function updateBoard(data) {
    if (!live || data.asOfSeq < boardSeq) return;
    boardSeq = data.asOfSeq;
    rankedThrough = data.rankedThrough;
    boardFailed = false;
    leaders = data.leaderboard;
    drawBoard();
  }

  async function loadBoard() {
    const id = ++boardRequest;
    try {
      const data = await api(path + '/leaderboard');
      if (id === boardRequest) updateBoard(data);
    } catch {
      if (id !== boardRequest) return;
      boardFailed = true;
      drawBoard();
    }
  }

  function drawTrend(data) {
    $('#forecast').hidden = !data.forecast;
    if (data.forecast) {
      $('#percentages').textContent = Object.entries(data.forecast.percentages)
        .map(([bucket, percent]) => bucket + ' runs · ' + percent + '%').join('   |   ');
    }
    const overs = data.recentOvers;
    $('#over-trend').hidden = !overs.length;
    $('#trend-values').replaceChildren(...overs.map(over => {
      const pill = element('li', over.runs);
      pill.title = `Over ${over.over + 1} · ${over.runs} runs`;
      pill.setAttribute('aria-label', pill.title);
      return pill;
    }));
  }

  // Ignore stale HTTP responses after an account, connection or over change.
  async function refresh() {
    if (!live) return;
    const id = ++version;
    const user = getUser();
    loading = true;
    failed = false;
    notice = '';
    drawChoices();
    try {
      const [context, mine] = await Promise.all([
        api(path + '/prediction-context'),
        user ? api(path + '/predictions', { authenticated: true }) : null,
      ]);
      if (id !== version) return;
      target ??= context.target;
      if (!sameOver(context.target, target) || (mine && !sameOver(mine.target, target))) {
        // The first ball crossed the request. Wait for the matching delivery.
        notice = 'The over changed. Updating picks…';
        failed = true;
        return;
      }
      const page = mine?.predictions ?? [];
      // Preserve expanded history across over changes. A refreshed top page
      // can displace older rows that were already loaded.
      const overlapping = history.findIndex(pick => pick.id === page.at(-1)?.id);
      if (overlapping >= 0 && history.length > overlapping + 1) {
        history = [...page, ...history.slice(overlapping + 1)];
      } else {
        history = page;
        cursor = mine?.nextCursor;
      }
      currentPick = mine?.currentPick;
      summary = mine?.summary;
      drawTrend(context);
      drawHistory();
      drawBoard();
    } catch (error) {
      if (id !== version) return;
      failed = true;
      notice = error.message || 'Could not load picks.';
    } finally {
      if (id === version) {
        loading = false;
        drawChoices();
      }
    }
  }

  async function submit(bucket) {
    if (!getUser()) return showAuth();
    if (!live || !target || loading || saving || failed) return;
    const snapshot = target;
    const account = getUser().id;
    saving = true;
    notice = '';
    drawChoices();
    try {
      await api(path + '/predictions', {
        method: 'POST', authenticated: true, body: JSON.stringify({ ...snapshot, bucket }),
      });
      channel?.postMessage('saved');
      if (account === getUser()?.id) await refresh();
    } catch (error) {
      if (account !== getUser()?.id) return;
      if (error.status === 409) await refresh();
      if (sameOver(target, snapshot) && !sameOver(currentPick, target)) {
        notice = error.message;
        failed = true;
      }
    } finally {
      saving = false;
      drawChoices();
    }
  }

  older.onclick = async () => {
    const id = version;
    older.disabled = true;
    try {
      const data = await api(path + '/predictions?before=' + encodeURIComponent(cursor), { authenticated: true });
      if (id !== version) return;
      history.push(...data.predictions);
      cursor = data.nextCursor;
      drawHistory();
    } catch {
      if (id === version) older.textContent = 'Retry older picks';
    } finally {
      older.disabled = false;
    }
  };
  choices.forEach(button => { button.onclick = () => submit(button.dataset.bucket); });
  retry.onclick = refresh;
  $('#rank-retry').onclick = loadBoard;
  if (channel) channel.onmessage = () => { if (getUser()) refresh(); };

  return {
    connected(ball) {
      live = true;
      boardSeq = -1;
      latestBall = ball;
      target = ball?.nextPrediction;
      loadBoard();
      refresh();
    },
    disconnected() {
      live = false;
      version++;
      boardRequest++;
      drawChoices();
      drawActivePick();
      drawBoard();
    },
    accountChanged() {
      version++;
      history = [];
      currentPick = null;
      cursor = null;
      summary = null;
      notice = '';
      drawHistory();
      drawBoard();
      drawChoices();
      refresh();
    },
    delivery(ball) {
      const changed = !sameOver(target, ball.nextPrediction);
      latestBall = ball;
      target = ball.nextPrediction;
      drawActivePick();
      if (changed || ball.inningsComplete || (ball.legal && ball.ball === 6)) refresh();
    },
    standings(message) {
      if (live) {
        boardRequest++;
        updateBoard(message);
      }
    },
  };
}
