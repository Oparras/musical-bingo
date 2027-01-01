// Spotify is called directly from the presenter's browser with their own
// PKCE user token. No backend (and no client secret) is needed to read a
// playlist or to control playback.
//
// February 2026 Web API migration (Development Mode apps): the old
// GET /playlists/{id}/tracks endpoint was removed and returns 403; use
// GET /playlists/{id}/items instead. Playlist responses renamed
// tracks -> items and each entry's track -> item. The parsers below accept
// both shapes so the app also keeps working against older/extended-quota
// responses. Presets are the same nine playlists that main served from
// server/presetPlaylists.js.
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

// Turn a Spotify error response into a message the presenter can act on.
// The raw status/detail is kept so a 403 is diagnosable from a screenshot:
// a non-allowlisted user, a playlist the account cannot read (private,
// Spotify-owned/editorial) and a removed endpoint all surface as 403.
export function spotifyErrorMessage(status, data) {
  const detail =
    data?.error?.message ||
    data?.error_description ||
    (typeof data?.error === 'string' ? data.error : null) ||
    data?.message ||
    null;
  const base = detail
    ? `Spotify respondió ${status}: ${detail}`
    : `Spotify respondió ${status}`;
  if (status === 403) {
    return (
      `${base}. Revisa que la cuenta Spotify conectada sea la dueña de la app ` +
      'o esté añadida en Spotify Dashboard > tu app > Settings > User Management ' +
      '(nombre y email exactos de esa cuenta), y que la playlist sea tuya, ' +
      'colaborativa o pública accesible (las playlists de Spotify/editoriales ' +
      'no se pueden leer con una app en modo desarrollo).'
    );
  }
  if (status === 401) {
    return `${base}. La sesión de Spotify ha caducado: vuelve a iniciar sesión.`;
  }
  if (status === 404) {
    return `${base}. Playlist no encontrada o no accesible para esta cuenta.`;
  }
  return base;
}

export async function fetchCurrentUser(token) {
  if (!token) return null;
  const me = await spotifyFetch(token, 'https://api.spotify.com/v1/me');
  return { id: me.id, displayName: me.display_name || me.id, email: me.email || null, product: me.product || null };
}

async function spotifyFetch(token, url, context = '') {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const text = await response.text().catch(() => '');
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = text ? { message: text.slice(0, 200) } : {};
  }
  if (!response.ok) {
    console.error('Spotify API error', response.status, url.split('?')[0], data);
    const path = new URL(url).pathname;
    throw new Error(`${context ? context + ' ' : ''}[${path}] ` + spotifyErrorMessage(response.status, data));
  }
  return data;
}

export async function fetchPlaylist(token, playlistId) {
  if (!token) throw new Error('Inicia sesión en Spotify primero.');
  const meta = await spotifyFetch(
    token,
    `https://api.spotify.com/v1/playlists/${playlistId}?fields=name,description,images,public,collaborative,owner(id,display_name)`, 'Playlist manual:'
  );

  const tracks = [];
  let nextUrl =
    `https://api.spotify.com/v1/playlists/${playlistId}/items?limit=100` +
    '&fields=items(item(id,name,artists,preview_url,album(images),uri,type,is_local)),next';
  while (nextUrl) {
    const page = await spotifyFetch(token, nextUrl, 'Canciones playlist manual:');
    (page.items || [])
      // Feb 2026 shape: entry.item; older shape: entry.track.
      .map((entry) => entry?.item || entry?.track)
      .filter(
        (track) =>
          track &&
          track.id &&
          !track.is_local &&
          (track.type === 'track' || !track.type) &&
          track.uri?.startsWith('spotify:track:')
      )
      .forEach((track) => tracks.push(mapTrack(track)));
    nextUrl = page.next;
  }

  return { name: meta.name, images: meta.images || [], tracks, owner: meta.owner || null, isPublic: meta.public, collaborative: meta.collaborative };
}

// Returns { playlists, error }. Cards are always returned for every preset
// (with fallback metadata if Spotify rejects that one) so the grid never
// silently disappears; error carries the first failure detail, if any.
export async function fetchPresetPlaylists(token) {
  if (!token) return { playlists: [], error: null };
  const results = await Promise.allSettled(
    PRESET_PLAYLISTS.map(async (preset) => {
      const meta = await spotifyFetch(
        token,
        `https://api.spotify.com/v1/playlists/${preset.id}?fields=name,images,items(total),owner(id,display_name)`, 'Playlist predefinida:'
      );
      return {
        id: preset.id,
        url: preset.url,
        name: meta.name || 'Playlist',
        image: meta.images?.[0]?.url || null,
        // Feb 2026 shape: items.total; older shape: tracks.total.
        trackCount: meta.items?.total ?? meta.tracks?.total ?? 0,
        owner: meta.owner || null,
        unavailable: false,
      };
    })
  );
  let firstError = null;
  const playlists = results.map((result, index) => {
    if (result.status === 'fulfilled') return result.value;
    firstError = firstError || result.reason;
    console.error('Preset playlist load error:', PRESET_PLAYLISTS[index].id, result.reason);
    return {
      id: PRESET_PLAYLISTS[index].id,
      url: PRESET_PLAYLISTS[index].url,
      name: `Playlist predefinida ${index + 1}`,
      image: null,
      trackCount: 0,
      unavailable: true,
      unavailableReason: 'No disponible con app en modo desarrollo (playlist de otro usuario/editorial). Usa una playlist tuya arriba.',
    };
  });
  return { playlists, error: firstError ? firstError.message : null };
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
    throw new Error('[/v1/me/player/play] ' + spotifyErrorMessage(response.status, data));
  }
}
