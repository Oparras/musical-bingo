import { requireSupabase } from './supabaseClient';

// ---------------------------------------------------------------------------
// Supabase is the single source of truth for rooms, players, cards and songs.
// Reads use the public tables (RLS: SELECT only). Writes go through RPC
// functions that validate the presenter/player secret server-side, so there
// is no always-on backend to fall asleep and no in-memory room to lose.
// ---------------------------------------------------------------------------

export const normalizeRoomId = (roomId) => String(roomId || '').trim().toUpperCase();

export function mapRoom(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    playlist: Array.isArray(row.playlist) ? row.playlist : [],
    playlistName: row.playlist_name || null,
    playedSongs: Array.isArray(row.played_songs) ? row.played_songs : [],
    playedSongIds: Array.isArray(row.played_song_ids) ? row.played_song_ids : [],
    currentSong: row.current_song || null,
    hideSongInfo: Boolean(row.hide_song_info),
    lineLocked: Boolean(row.line_locked),
    lineWinnerPlayerId: row.line_winner_player_id || null,
    bingoWinnerPlayerId: row.bingo_winner_player_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    closedAt: row.closed_at,
  };
}

export function mapPlayer(row) {
  if (!row) return null;
  return {
    id: row.id,
    roomId: row.room_id,
    name: row.name,
    card: Array.isArray(row.card) ? row.card : [],
    markedIndexes: Array.isArray(row.marked_indexes) ? row.marked_indexes : [],
    hasLine: Boolean(row.has_line),
    hasBingo: Boolean(row.has_bingo),
    lineAttempts: row.line_attempts ?? 3,
    bingoAttempts: row.bingo_attempts ?? 3,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function validMarkedCount(room, player) {
  if (!room || !player || !Array.isArray(player.card)) return 0;
  const played = new Set((room.playedSongIds || []).map(String));
  return (player.markedIndexes || []).reduce((count, index) => {
    const songId = player.card[index]?.songId;
    return songId && played.has(String(songId)) ? count + 1 : count;
  }, 0);
}

export function playersProgress(room, players) {
  return (players || []).map((player) => ({
    id: player.id,
    name: player.name,
    markedCount: validMarkedCount(room, player),
    cardSize: 16,
    // Presence is best-effort only. A stale last_seen_at never removes a
    // player, their card or their marks from the game.
    isConnected: player.lastSeenAt
      ? Date.now() - new Date(player.lastSeenAt).getTime() < 90_000
      : false,
    hasLine: player.hasLine,
    hasBingo: player.hasBingo,
  }));
}

async function rpc(name, args) {
  const client = requireSupabase();
  const { data, error } = await client.rpc(name, args);
  if (error) throw new Error(error.message || 'Error de Supabase');
  return data;
}

export async function fetchRoomState(roomId) {
  const client = requireSupabase();
  const id = normalizeRoomId(roomId);
  const [roomResult, playersResult] = await Promise.all([
    client.from('bingo_rooms').select('*').eq('id', id).maybeSingle(),
    client.from('bingo_players').select('*').eq('room_id', id).order('created_at'),
  ]);
  if (roomResult.error) throw new Error(roomResult.error.message);
  if (playersResult.error) throw new Error(playersResult.error.message);
  return {
    room: mapRoom(roomResult.data),
    players: (playersResult.data || []).map(mapPlayer),
  };
}

export async function createRoom({ presenterSecret, playlist, playlistName }) {
  const row = await rpc('bingo_create_room', {
    p_presenter_secret: presenterSecret,
    p_playlist: playlist,
    p_playlist_name: playlistName || null,
  });
  return mapRoom(row);
}

export async function verifyPresenter(roomId, presenterSecret) {
  return rpc('bingo_verify_presenter', {
    p_room_id: normalizeRoomId(roomId),
    p_presenter_secret: presenterSecret,
  });
}

export async function joinRoom({ roomId, playerId, playerSecret, playerName }) {
  const data = await rpc('bingo_join_room', {
    p_room_id: normalizeRoomId(roomId),
    p_player_id: playerId,
    p_player_secret: playerSecret,
    p_player_name: playerName,
  });
  return {
    room: mapRoom(data.room),
    player: mapPlayer(data.player),
    reconnect: Boolean(data.reconnect),
  };
}

export async function touchPlayer(roomId, playerId, playerSecret) {
  const row = await rpc('bingo_touch_player', {
    p_room_id: normalizeRoomId(roomId),
    p_player_id: playerId,
    p_player_secret: playerSecret,
  });
  return mapPlayer(row);
}

export async function updateMarks(roomId, playerId, playerSecret, markedIndexes) {
  const row = await rpc('bingo_update_marks', {
    p_room_id: normalizeRoomId(roomId),
    p_player_id: playerId,
    p_player_secret: playerSecret,
    p_marked_indexes: markedIndexes,
  });
  return mapPlayer(row);
}

export async function claimWin(roomId, playerId, playerSecret, type, markedIndexes) {
  const data = await rpc('bingo_claim_win', {
    p_room_id: normalizeRoomId(roomId),
    p_player_id: playerId,
    p_player_secret: playerSecret,
    p_type: type,
    p_marked_indexes: markedIndexes,
  });
  return {
    ...data,
    room: mapRoom(data.room),
    player: mapPlayer(data.player),
  };
}

export async function startGame(roomId, presenterSecret, playlist, playlistName) {
  const row = await rpc('bingo_start_game', {
    p_room_id: normalizeRoomId(roomId),
    p_presenter_secret: presenterSecret,
    p_playlist: playlist,
    p_playlist_name: playlistName || null,
  });
  return mapRoom(row);
}

export async function playNextSong(roomId, presenterSecret, song) {
  const row = await rpc('bingo_play_next_song', {
    p_room_id: normalizeRoomId(roomId),
    p_presenter_secret: presenterSecret,
    p_song: song,
  });
  return mapRoom(row);
}

export async function setHideSongInfo(roomId, presenterSecret, hideSongInfo) {
  const row = await rpc('bingo_set_hide_song_info', {
    p_room_id: normalizeRoomId(roomId),
    p_presenter_secret: presenterSecret,
    p_hide_song_info: hideSongInfo,
  });
  return mapRoom(row);
}

// Closing is explicit and only marks the room CLOSED. Disconnecting the
// presenter (or a player) never destroys a room or a player's identity.
export async function closeRoom(roomId, presenterSecret) {
  const row = await rpc('bingo_close_room', {
    p_room_id: normalizeRoomId(roomId),
    p_presenter_secret: presenterSecret,
  });
  return mapRoom(row);
}
