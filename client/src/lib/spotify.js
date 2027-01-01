// Spotify is called directly from the presenter's browser with their own
// PKCE user token. No backend (and no client secret) is needed to read a
// playlist or to control playback.
export const PRESET_PLAYLISTS = [
  { id: '5AQHRckXXrMmXj8n8uMMbp', url: 'https://open.spotify.com/playlist/5AQHRckXXrMmXj8n8uMMbp' },
  { id: '4wF9NnLtPBRWQAmlGEWprp', url: 'https://open.spotify.com/playlist/4wF9NnLtPBRWQAmlGEWprp' },
  { id: '2zya6MKE1BAXyQL5dnfmwG', url: 'https://open.spotify.com/playlist/2zya6MKE1BAXyQL5dnfmwG' },
  { id: '4r9Xuk7mgZeVMzSZEqJCOK', url: 'https://open.spotify.com/playlist/4r9Xuk7mgZeVMzSZEqJCOK' },
  { id: '1lvD3XTXCHx0VjXNbl49XF', url: 'https://open.spotify.com/playlist/1lvD3XTXCHx0VjXNbl49XF' },
  { id: '5hILqVV8MGn1uH7MNduWh6', url: 'https://open.spotify.com/playlist/5hILqVV8MGn1uH7MNduWh6' },
  { id: '6op1qoQfc5k080kodm6TXy', url: 'https://open.spotify.com/playlist/6op1qoQfc5k080kodm6TXy' },
  { id: '129wFz9KcjGIz5amF4Isbs', url: 'https://open.spotify.com/playlist/129wFz9KcjGIz5amF4Isbs' },
  { id: '4eL2snyzYrq75tcEKSutbx', url: 'https://open.spotify.com/playlist/4eL2snyzYrq75tcEKSutbx' },
];

function mapTrack(track) {
  return {
    id: track.id,
    name: track.name,
    artist: (track.artists || []).map((artist) => artist.name).join(', '),
    previewUrl: track.preview_url || null,
    uri: track.uri,
    imageUrl: track.album?.images?.[0]?.url || null,
  };
}

async function spotifyFetch(token, url) {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data?.error?.message || `Spotify respondió ${response.status}`);
  }
  return data;
}

export async function fetchPlaylist(token, playlistId) {
  if (!token) throw new Error('Inicia sesión en Spotify primero.');
  const meta = await spotifyFetch(
    token,
    `https://api.spotify.com/v1/playlists/${playlistId}?fields=name,description,images`
  );

  const tracks = [];
  let nextUrl =
    `https://api.spotify.com/v1/playlists/${playlistId}/tracks?limit=100` +
    '&fields=items(track(id,name,artists,preview_url,album(images),uri)),next';
  while (nextUrl) {
    const page = await spotifyFetch(token, nextUrl);
    (page.items || [])
      .map((item) => item.track)
      .filter((track) => track && track.id)
      .forEach((track) => tracks.push(mapTrack(track)));
    nextUrl = page.next;
  }

  return { name: meta.name, images: meta.images || [], tracks };
}

export async function fetchPresetPlaylists(token) {
  if (!token) return [];
  const results = await Promise.allSettled(
    PRESET_PLAYLISTS.map(async (preset) => {
      const meta = await spotifyFetch(
        token,
        `https://api.spotify.com/v1/playlists/${preset.id}?fields=name,images,tracks(total)`
      );
      return {
        id: preset.id,
        url: preset.url,
        name: meta.name || 'Playlist',
        image: meta.images?.[0]?.url || null,
        trackCount: meta.tracks?.total ?? 0,
      };
    })
  );
  return results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
}

export async function playTrack(token, deviceId, uri) {
  const endpoint = deviceId
    ? `https://api.spotify.com/v1/me/player/play?device_id=${deviceId}`
    : 'https://api.spotify.com/v1/me/player/play';
  const response = await fetch(endpoint, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uris: [uri] }),
  });
  if (!response.ok && response.status !== 204) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data?.error?.message || `Spotify no pudo reproducir (${response.status})`);
  }
}
