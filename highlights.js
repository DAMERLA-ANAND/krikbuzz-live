// Restrict video discovery to the uploads playlists of official channels.
const channels = [
  {id:'UCt2JXOLNxqry7B_4rRZME3Q', name:'ICC'},
  {id:'UCz1D0n02BR3t51KuBOPmfTQ', name:'England & Wales Cricket Board'},
  {id:'UCkBY0aHJP9BwjZLDYxAQrKg', name:'cricket.com.au'},
];

export function highlights({key, request=fetch, now=Date.now}) {
  let cache, next=0, pending;
  async function list(resource, params) {
    const url = new URL('https://www.googleapis.com/youtube/v3/' + resource);
    url.search = new URLSearchParams(params);
    const response = await request(url, {headers:{'X-Goog-Api-Key':key}, redirect:'error',signal:AbortSignal.timeout(4000)});
    if (!response.ok) throw Error('Video source unavailable');
    const {items} = await response.json();
    if (!Array.isArray(items)) throw Error('Invalid video response');
    return items;
  }

  async function update() {
    try {
      const sources = await list('channels',{part:'contentDetails',id:channels.map(c=>c.id).join(',')});
      const feeds = await Promise.allSettled(channels.map(async channel=>{
        const playlistId = sources.find(c=>c.id===channel.id)?.contentDetails?.relatedPlaylists?.uploads;
        if (!playlistId) throw Error('Missing channel');
        const items = await list('playlistItems',{part:'snippet,contentDetails,status',playlistId,maxResults:30});
        return items.flatMap(({snippet,contentDetails,status})=>{
          const id = contentDetails?.videoId;
          const date = contentDetails?.videoPublishedAt;
          if (!/^[\w-]{11}$/.test(id ?? '') || !Number.isFinite(Date.parse(date)) ||
              snippet?.videoOwnerChannelId !== channel.id || status?.privacyStatus !== 'public' ||
              !/\bhighlights?\b/i.test(snippet.title)) return [];
          const image = snippet.thumbnails?.medium?.url;
          return [{id, date, title:snippet.title, channel:channel.name,
            image:/^https:\/\/i\.ytimg\.com\//.test(image ?? '') ? image : null}];
        });
      }));
      const ok = feeds.filter(f=>f.status==='fulfilled');
      if (!ok.length) throw Error('Channels unavailable');
      const videos = ok.flatMap(f=>f.value).sort((a,b)=>Date.parse(b.date)-Date.parse(a.date));
      cache = {channels, state:ok.length===channels.length?'current':'partial', checkedAt:now(),
        videos:[...new Map(videos.map(v=>[v.id,v])).values()].slice(0,9)};
    } catch {
      cache = cache?.checkedAt && now()-cache.checkedAt<86400000 ? {...cache,state:'stale'} :
        {channels,state:'unavailable',videos:[]};
    } finally {
      next = now()+900000;
    }
  }
  return async ()=>{
    if (!key) return {channels,state:'disabled',videos:[]};
    if (now()>=next) {
      pending ??= update().finally(()=>{pending=null;});
      await pending;
    }
    return cache;
  };
}
