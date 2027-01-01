// Player identity lives in localStorage and is never cleared by a
// disconnect, a reload or a Realtime drop. The secret proves ownership of
// the player row to the bingo_* RPCs; only its hash is stored in Supabase.
export const LS_ROOM = 'bingo_roomId';
export const LS_PLAYER = 'bingo_playerId';
export const LS_PLAYER_SECRET = 'bingo_playerSecret';
export const LS_NAME = 'bingo_playerName';
export const LS_CARD = (roomId, playerId) => `bingo_card_${roomId}_${playerId}`;
export const LS_MARKED = (roomId, playerId) => `bingo_marked_${roomId}_${playerId}`;
export const LS_STATE = (roomId, playerId) => `bingo_state_${roomId}_${playerId}`;

export function getPlayerSession() {
  return {
    roomId: localStorage.getItem(LS_ROOM),
    playerId: localStorage.getItem(LS_PLAYER),
    playerSecret: localStorage.getItem(LS_PLAYER_SECRET),
    playerName: localStorage.getItem(LS_NAME),
  };
}

export function ensurePlayerIdentity(roomId) {
  const saved = getPlayerSession();
  const sameRoom = saved.roomId?.toUpperCase() === String(roomId || '').toUpperCase();
  if (sameRoom && saved.playerId && saved.playerSecret) return saved;

  // A pre-Supabase session has an id but no secret and cannot be verified
  // against the new tables, so it gets a fresh identity for the new room.
  const identity = {
    roomId: String(roomId || '').toUpperCase(),
    playerId: crypto.randomUUID(),
    playerSecret: crypto.randomUUID(),
    playerName: saved.playerName,
  };
  localStorage.setItem(LS_PLAYER, identity.playerId);
  localStorage.setItem(LS_PLAYER_SECRET, identity.playerSecret);
  return identity;
}

export function savePlayerSession(roomId, player) {
  localStorage.setItem(LS_ROOM, roomId);
  localStorage.setItem(LS_PLAYER, player.id);
  localStorage.setItem(LS_NAME, player.name);
}
