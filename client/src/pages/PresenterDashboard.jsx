import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  closeRoom as closeRoomRpc,
  createRoom as createRoomRpc,
  playersProgress as buildPlayersProgress,
  playNextSong as playNextSongRpc,
  setHideSongInfo as setHideSongInfoRpc,
  startGame as startGameRpc,
  verifyPresenter,
} from '../lib/gameApi';
import { useRoomState } from '../lib/useRoomState';
import {
  fetchCurrentUser,
  fetchPlaybackDevices,
  fetchPlaybackState,
  fetchPlaylist,
  fetchPresetPlaylists,
  pausePlayback,
  playTrack,
  resumePlayback,
  transferPlayback,
} from '../lib/spotify';
import { useNavigate } from 'react-router-dom';

// Spotify Client ID (Hardcoded for frontend PKCE flow purely for the player)
const SPOTIFY_CLIENT_ID = import.meta.env.VITE_SPOTIFY_CLIENT_ID || 'cba7c38ccc6e48e8ad01a3177e95f7ab'; 
// Spotify requires explicit loopback IP (127.0.0.1) instead of localhost for HTTP development
const isLocalDev = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
const SPOTIFY_REDIRECT_URI = isLocalDev 
  ? 'http://127.0.0.1:5173/presenter/dashboard' 
  : `${window.location.origin}/presenter/dashboard`;
const PRESENTER_SESSION_KEY = 'bingo_presenter_session_id';
const PRESENTER_ROOM_KEY = 'bingo_presenter_room_id';
const SPOTIFY_ACCESS_TOKEN_KEY = 'spotify_presenter_token';
const SPOTIFY_REFRESH_TOKEN_KEY = 'spotify_presenter_refresh_token';
const SPOTIFY_EXPIRES_AT_KEY = 'spotify_presenter_expires_at';
const SPOTIFY_DEVICE_KEY = 'spotify_presenter_device_id';
// Playback defaults to this browser (Safari on iPhone included), as it did
// before the Connect selector existed. The selector stays as a secondary
// option only when the presenter explicitly picks another device.

// PKCE Helper Functions
const generateRandomString = (length) => {
  const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const values = crypto.getRandomValues(new Uint8Array(length));
  return values.reduce((acc, x) => acc + possible[x % possible.length], "");
}

const sha256 = async (plain) => {
  const encoder = new TextEncoder()
  const data = encoder.encode(plain)
  return window.crypto.subtle.digest('SHA-256', data)
}

const base64encode = (input) => {
  return btoa(String.fromCharCode(...new Uint8Array(input)))
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

const extractPlaylistId = (value) => {
  if (!value) return '';
  const trimmedValue = value.trim();
  const match = trimmedValue.match(/playlist\/([a-zA-Z0-9]+)/);
  return match ? match[1] : trimmedValue;
};

const getTrackCountTone = (trackCount) => {
  if (trackCount > 200) {
    return {
      label: 'Larga',
      color: '#ef4444',
      background: 'rgba(239, 68, 68, 0.16)',
      border: 'rgba(239, 68, 68, 0.45)'
    };
  }

  if (trackCount >= 100) {
    return {
      label: 'Media',
      color: '#facc15',
      background: 'rgba(250, 204, 21, 0.14)',
      border: 'rgba(250, 204, 21, 0.4)'
    };
  }

  return {
    label: 'Compacta',
    color: '#4ade80',
    background: 'rgba(74, 222, 128, 0.14)',
    border: 'rgba(74, 222, 128, 0.4)'
  };
};

const ensurePresenterSessionId = () => {
  let sessionId = window.localStorage.getItem(PRESENTER_SESSION_KEY);
  if (!sessionId) {
    sessionId = crypto.randomUUID();
    window.localStorage.setItem(PRESENTER_SESSION_KEY, sessionId);
  }
  return sessionId;
};

export default function PresenterDashboard() {
  const navigate = useNavigate();

  const [spotifyToken, setSpotifyToken] = useState(null);
  const [spotifyExpiresAt, setSpotifyExpiresAt] = useState(null);
  const [deviceId, setDeviceId] = useState(null); // Web Playback SDK device
  const [playbackDevices, setPlaybackDevices] = useState([]);
  // Never restore a persisted device id: Web Playback SDK ids are ephemeral
  // and a stale one makes /me/player/play fail with 404 Device not found.
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [deviceError, setDeviceError] = useState(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playerLoading, setPlayerLoading] = useState(false);
  const playerRef = useRef(null);
  const spotifyTokenRef = useRef(null);
  const selectedDeviceIdRef = useRef(selectedDeviceId);
  const webDeviceIdRef = useRef(null);
  const webPlayerReadyWaitersRef = useRef([]);
  const userSelectedDeviceRef = useRef(false);
  const userSelectedWebRef = useRef(false);
  const refreshTimeoutRef = useRef(null);
  const presenterSessionIdRef = useRef(ensurePresenterSessionId());
  const presenterVerifyAttemptedRef = useRef(false);

  const [roomId, setRoomId] = useState(() => window.localStorage.getItem(PRESENTER_ROOM_KEY) || '');
  const { room: roomState, players: roomPlayers, error: roomStateError, refetch: refetchRoom, connected: realtimeConnected } = useRoomState(roomId);
  const [playlistUrl, setPlaylistUrl] = useState('');
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [presetPlaylists, setPresetPlaylists] = useState([]);
  const [presetLoading, setPresetLoading] = useState(false);
  const [presetError, setPresetError] = useState(null);
  const [spotifyUser, setSpotifyUser] = useState(null);
  const [gameState, setGameState] = useState('SETUP'); 
  const [players, setPlayers] = useState([]);
  const [playlist, setPlaylist] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [playedSongs, setPlayedSongs] = useState([]);
  const [currentSong, setCurrentSong] = useState(null);
  const [winner, setWinner] = useState(null);
  const [publicBlindMode, setPublicBlindMode] = useState(false);
  const [presenterAuth, setPresenterAuth] = useState(false);
  const [authInput, setAuthInput] = useState('');
  const [playersProgress, setPlayersProgress] = useState([]);
  const [lineWinnerName, setLineWinnerName] = useState(null);
  const [spotifyWarning, setSpotifyWarning] = useState(null);
  // Every joined player counts, even if their phone is locked right now:
  // their card is generated in Supabase and they rejoin with the same identity.
  const connectedWaitingPlayers = players;
  const playlistTracks = useMemo(() => {
    if (Array.isArray(playlist?.tracks)) return playlist.tracks;
    if (Array.isArray(playlist)) return playlist;
    return [];
  }, [playlist]);

  const persistSpotifySession = useCallback((response) => {
    if (!response?.access_token) return;

    const expiresAt = Date.now() + ((response.expires_in || 3600) - 60) * 1000;
    window.localStorage.setItem(SPOTIFY_ACCESS_TOKEN_KEY, response.access_token);
    window.localStorage.setItem(SPOTIFY_EXPIRES_AT_KEY, String(expiresAt));
    if (response.refresh_token) {
      window.localStorage.setItem(SPOTIFY_REFRESH_TOKEN_KEY, response.refresh_token);
    }

    setSpotifyToken(response.access_token);
    setSpotifyExpiresAt(expiresAt);
    setSpotifyWarning(null);
  }, []);

  const clearSpotifySession = useCallback(() => {
    // Borra cualquier resto de la sesión Spotify (token viejo incluido):
    // sin esto, tras añadir el usuario en User Management el navegador
    // seguía reutilizando el token anterior y Spotify devolvía 403.
    [SPOTIFY_ACCESS_TOKEN_KEY, SPOTIFY_REFRESH_TOKEN_KEY, SPOTIFY_EXPIRES_AT_KEY, 'code_verifier'].forEach((key) => {
      window.localStorage.removeItem(key);
      window.sessionStorage.removeItem(key);
    });
    if (playerRef.current) {
      try { playerRef.current.disconnect(); } catch { /* player ya desconectado */ }
      playerRef.current = null;
    }
    window.localStorage.removeItem(SPOTIFY_DEVICE_KEY);
    webDeviceIdRef.current = null;
    userSelectedDeviceRef.current = false;
    userSelectedWebRef.current = false;
    selectedDeviceIdRef.current = '';
    setSelectedDeviceId('');
    webPlayerReadyWaitersRef.current.splice(0).forEach((resolve) => resolve(null));
    setSpotifyToken(null);
    setSpotifyExpiresAt(null);
    setDeviceId(null);
    setPlaybackDevices([]);
    setDeviceError(null);
    setIsPlaying(false);
    setPlayerLoading(false);
    setPresetPlaylists([]);
    setPresetError(null);
    setSpotifyUser(null);
    setSelectedPresetId('');
  }, []);

  useEffect(() => {
    spotifyTokenRef.current = spotifyToken;
  }, [spotifyToken]);

  useEffect(() => {
    selectedDeviceIdRef.current = selectedDeviceId;
  }, [selectedDeviceId]);

  const chooseDefaultDevice = useCallback((devices, webDeviceId) => {
    const usable = devices.filter((device) => !device.isRestricted);
    // This browser first, on every platform. A phone/speaker is only used
    // after an explicit choice in the selector.
    return (
      usable.find((device) => device.id === webDeviceId)
      || usable.find((device) => device.isActive)
      || usable[0]
      || null
    );
  }, []);

  const refreshPlaybackDevices = useCallback(async ({ quiet = false } = {}) => {
    const token = spotifyTokenRef.current;
    if (!token) return [];
    if (!quiet) setDevicesLoading(true);
    try {
      const [devicesResult, stateResult] = await Promise.allSettled([
        fetchPlaybackDevices(token),
        fetchPlaybackState(token),
      ]);
      if (devicesResult.status === 'rejected') throw devicesResult.reason;

      let devices = devicesResult.value;
      // The SDK device is a real Connect device, but Spotify sometimes
      // omits it from /devices until playback is transferred to it.
      if (deviceId && !devices.some((device) => device.id === deviceId)) {
        devices = [
          ...devices,
          {
            id: deviceId,
            name: 'Musical Bingo Player',
            type: 'Computer',
            isActive: false,
            isPrivateSession: false,
            isRestricted: false,
            volumePercent: null,
            isWebPlayer: true,
          },
        ];
      }
      devices = devices.map((device) => ({ ...device, isWebPlayer: device.id === deviceId }));
      setPlaybackDevices(devices);
      setDeviceError(null);

      if (stateResult.status === 'fulfilled' && stateResult.value) {
        setIsPlaying(stateResult.value.isPlaying);
      }

      const currentSelected = selectedDeviceIdRef.current;
      const webDevice = devices.find((device) => device.id === deviceId && !device.isRestricted);
      if (!userSelectedDeviceRef.current && webDevice) {
        if (currentSelected !== webDevice.id) setSelectedDeviceId(webDevice.id);
      } else if (!currentSelected || !devices.some((device) => device.id === currentSelected && !device.isRestricted)) {
        const fallback = chooseDefaultDevice(devices, deviceId);
        if (fallback) {
          if (currentSelected && fallback.id !== currentSelected) {
            setSpotifyWarning(
              'El dispositivo Spotify elegido ya no está disponible; se ha seleccionado '
              + `${fallback.name}. Puedes cambiarlo en el selector de dispositivo.`
            );
          }
          setSelectedDeviceId(fallback.id);
        } else if (currentSelected) {
          setSelectedDeviceId('');
        }
      }
      return devices;
    } catch (err) {
      console.error('Spotify devices load error:', err);
      setDeviceError(
        `${err.message || 'No se pudieron cargar los dispositivos Spotify.'} `
        + 'Si acabas de actualizar la app, pulsa Reconectar Spotify para conceder el permiso de dispositivos.'
      );
      return [];
    } finally {
      if (!quiet) setDevicesLoading(false);
    }
  }, [chooseDefaultDevice, deviceId]);

  useEffect(() => {
    if (!spotifyToken) return undefined;
    refreshPlaybackDevices();
    const interval = window.setInterval(() => refreshPlaybackDevices({ quiet: true }), 20000);
    const onFocus = () => refreshPlaybackDevices({ quiet: true });
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [refreshPlaybackDevices, spotifyToken]);

  const resetPresenterState = useCallback(() => {
    window.localStorage.removeItem(PRESENTER_ROOM_KEY);
    setRoomId('');
    setPlayers([]);
    setPlaylist(null);
    setPlayedSongs([]);
    setCurrentSong(null);
    setWinner(null);
    setLineWinnerName(null);
    setPlayersProgress([]);
    setPublicBlindMode(false);
    setGameState('SETUP');
    setError(null);
  }, []);

  const abandonPresenterRoom = useCallback(async () => {
    if (roomId) {
      try {
        await closeRoomRpc(roomId, presenterSessionIdRef.current);
      } catch (err) {
        setError(err.message || 'No se pudo cerrar la sala.');
        return;
      }
    }
    clearSpotifySession();
    resetPresenterState();
    navigate('/');
  }, [clearSpotifySession, navigate, resetPresenterState, roomId]);

  const refreshSpotifyToken = useCallback(async () => {
    const refreshToken = window.localStorage.getItem(SPOTIFY_REFRESH_TOKEN_KEY);
    if (!refreshToken) {
      throw new Error('No refresh token available');
    }

    const response = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        client_id: SPOTIFY_CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      }),
    });

    const data = await response.json();
    if (!response.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || 'Failed to refresh Spotify token');
    }

    persistSpotifySession({
      ...data,
      refresh_token: data.refresh_token || refreshToken,
    });

    return data.access_token;
  }, [persistSpotifySession]);

  // --- SPOTIFY PKCE AUTH FLOW ---
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const code = urlParams.get('code');
    const storedToken = window.localStorage.getItem(SPOTIFY_ACCESS_TOKEN_KEY);
    const storedExpiry = Number(window.localStorage.getItem(SPOTIFY_EXPIRES_AT_KEY) || 0);

    const exchangeToken = async (code) => {
      const codeVerifier = window.localStorage.getItem('code_verifier');
      try {
        const payload = {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            client_id: SPOTIFY_CLIENT_ID,
            grant_type: 'authorization_code',
            code,
            redirect_uri: SPOTIFY_REDIRECT_URI,
            code_verifier: codeVerifier,
          }),
        }
        const body = await fetch('https://accounts.spotify.com/api/token', payload);
        const response = await body.json();
        
        if (response.access_token) {
          persistSpotifySession(response);
          // Clean up URL
          window.history.replaceState({}, document.title, window.location.pathname);
        } else {
          setError('Failed to exchange auth code. Refresh and try again.');
        }
      } catch (err) {
        console.error("Token exchange err", err);
      }
    };

    if (code && !storedToken) {
      // We are returning from Spotify Auth
      exchangeToken(code);
    } else if (storedToken && storedExpiry > Date.now()) {
      setSpotifyToken(storedToken);
      setSpotifyExpiresAt(storedExpiry);
    } else if (window.localStorage.getItem(SPOTIFY_REFRESH_TOKEN_KEY)) {
      refreshSpotifyToken().catch((err) => {
        console.error('Spotify refresh on load failed', err);
        clearSpotifySession();
      });
    }
  }, [clearSpotifySession, persistSpotifySession, refreshSpotifyToken]);

  useEffect(() => {
    if (!spotifyExpiresAt) return undefined;

    const timeoutMs = Math.max(5000, spotifyExpiresAt - Date.now() - 90 * 1000);
    refreshTimeoutRef.current = window.setTimeout(() => {
      refreshSpotifyToken().catch((err) => {
        console.error('Scheduled Spotify refresh failed', err);
        setSpotifyWarning('La sesión de Spotify ha caducado. Puedes volver a iniciarla sin cerrar la sala.');
        clearSpotifySession();
      });
    }, timeoutMs);

    return () => {
      if (refreshTimeoutRef.current) {
        window.clearTimeout(refreshTimeoutRef.current);
        refreshTimeoutRef.current = null;
      }
    };
  }, [clearSpotifySession, refreshSpotifyToken, spotifyExpiresAt]);

  useEffect(() => {
    if (!spotifyToken) return;

    const loadPresetPlaylists = async () => {
      setPresetLoading(true);
      try {
        const [me, presetResult] = await Promise.allSettled([
          fetchCurrentUser(spotifyToken),
          fetchPresetPlaylists(spotifyToken),
        ]);
        if (me.status === 'fulfilled') setSpotifyUser(me.value);
        else console.error('Spotify /me error:', me.reason);
        if (presetResult.status === 'fulfilled') {
          setPresetPlaylists(presetResult.value.playlists);
          // Error SOLO de presets: no va al banner principal ni bloquea
          // crear sala con una playlist propia/manual.
          setPresetError(presetResult.value.error || null);
        } else {
          throw presetResult.reason;
        }
      } catch (err) {
        console.error('Preset playlists load error:', err);
        setPresetError(err.message || 'No se pudieron cargar las playlists predefinidas.');
      } finally {
        setPresetLoading(false);
      }
    };

    loadPresetPlaylists();
  }, [spotifyToken]);

  const handleSpotifyLogin = async () => {
    // Primero borrar la sesión anterior; después guardar el nuevo
    // code_verifier (clearSpotifySession también lo elimina).
    clearSpotifySession();
    const codeVerifier  = generateRandomString(64);
    window.localStorage.setItem('code_verifier', codeVerifier);
    const hashed = await sha256(codeVerifier);
    const codeChallenge = base64encode(hashed);

    const scope = 'streaming user-read-email user-read-private user-read-playback-state user-read-currently-playing user-modify-playback-state playlist-read-private playlist-read-collaborative';
    const authUrl = new URL("https://accounts.spotify.com/authorize")
    
    authUrl.search = new URLSearchParams({
      response_type: 'code',
      client_id: SPOTIFY_CLIENT_ID,
      scope,
      code_challenge_method: 'S256',
      code_challenge: codeChallenge,
      redirect_uri: SPOTIFY_REDIRECT_URI,
      // Fuerza la pantalla de autorización de Spotify: sin esto puede
      // reutilizar la sesión anterior sin pedir confirmación de nuevo.
      show_dialog: 'true',
    }).toString();

    window.location.href = authUrl.toString();
  };

  const handleDisconnectSpotify = () => {
    clearSpotifySession();
    setError(null);
    setSpotifyWarning('Spotify desconectado. Vuelve a iniciar sesión para generar un token nuevo.');
  };
  // --------------------------------

  // Initialize the Spotify Web Playback SDK once per signed-in session.
  // Depending on the token value here used to disconnect/recreate the
  // player on every token refresh, invalidating the device_id the UI was
  // still holding (404 Device not found on play). getOAuthToken reads the
  // ref instead, so the same player survives refreshes.
  const hasSpotifyToken = !!spotifyToken;
  useEffect(() => {
    if (!hasSpotifyToken) return undefined;
    if (playerRef.current) return undefined;

    setPlayerLoading(true);
    let cancelled = false;

    const initPlayer = () => {
      if (cancelled || playerRef.current || !window.Spotify?.Player) return;
      const player = new window.Spotify.Player({
        name: 'Musical Bingo Player',
        getOAuthToken: (cb) => { cb(spotifyTokenRef.current); },
        volume: 0.8,
      });
      playerRef.current = player;

      player.addListener('ready', ({ device_id }) => {
        console.log('Ready with Device ID', device_id);
        webDeviceIdRef.current = device_id;
        setDeviceId(device_id);
        setPlayerLoading(false);
        if (!userSelectedDeviceRef.current || userSelectedWebRef.current) {
          selectedDeviceIdRef.current = device_id;
          setSelectedDeviceId(device_id);
        }
        webPlayerReadyWaitersRef.current.splice(0).forEach((resolve) => resolve(device_id));
        player.setVolume?.(0.8).catch(() => {});
      });

      player.addListener('not_ready', ({ device_id }) => {
        console.log('Device ID has gone offline', device_id);
        // Drop the stale id everywhere so play never targets a dead device.
        if (webDeviceIdRef.current === device_id) webDeviceIdRef.current = null;
        setDeviceId((current) => (current === device_id ? null : current));
        if (selectedDeviceIdRef.current === device_id
          && (!userSelectedDeviceRef.current || userSelectedWebRef.current)) {
          selectedDeviceIdRef.current = '';
          setSelectedDeviceId('');
        }
        setPlayerLoading(true);
      });
      player.addListener('player_state_changed', (state) => {
        if (state) setIsPlaying(!state.paused);
      });
      player.addListener('autoplay_failed', () => {
        setIsPlaying(false);
        setSpotifyWarning(
          'Safari ha bloqueado la reproducción automática. '
          + 'Pulsa el botón ▶ y la canción sonará en este navegador.'
        );
      });
      player.addListener('playback_error', ({ message }) => {
        console.error('Spotify playback error:', message);
        setIsPlaying(false);
        setSpotifyWarning(`Spotify Web no pudo reproducir en este navegador: ${message}. Pulsa ▶ para reintentarlo.`);
      });

      player.addListener('initialization_error', ({ message }) => { console.error("Init err:", message); setPlayerLoading(false); setSpotifyWarning(`El reproductor web de Spotify no se pudo iniciar: ${message}. Recarga la página o reconecta Spotify.`); });
      player.addListener('authentication_error', async ({ message }) => {
        console.error("Auth err:", message);
        try {
          await refreshSpotifyToken();
          setSpotifyWarning('La sesión de Spotify se renovó automáticamente.');
        } catch (err) {
          console.error('Spotify token recovery failed:', err);
          setPlayerLoading(false);
          clearSpotifySession();
          setSpotifyWarning('Spotify pidió volver a iniciar sesión, pero la sala sigue viva para que puedas reconectar.');
        }
      });
      player.addListener('account_error', ({ message }) => { console.error("Account err:", message); setPlayerLoading(false); setSpotifyWarning(`Spotify rechazó el reproductor web: ${message}. Comprueba que la cuenta sea Premium.`); });

      player.connect()
        .then((success) => {
          if (!success) {
            setPlayerLoading(false);
            setSpotifyWarning('Spotify Web no pudo conectar en este navegador. Pulsa ▶ para reintentarlo o reconecta Spotify.');
          }
        })
        .catch((err) => {
          console.error('Spotify player connect failed:', err);
          setPlayerLoading(false);
        });
    };

    if (window.Spotify?.Player) {
      // SDK already loaded (e.g. after reconnect): the ready callback will
      // not fire again, so initialise directly instead of waiting forever.
      initPlayer();
    } else {
      window.onSpotifyWebPlaybackSDKReady = initPlayer;
      if (!document.getElementById('spotify-player-script')) {
        const script = document.createElement('script');
        script.id = 'spotify-player-script';
        script.src = 'https://sdk.scdn.co/spotify-player.js';
        script.async = true;
        document.body.appendChild(script);
      }
    }

    return () => {
      cancelled = true;
      if (playerRef.current) {
        try { playerRef.current.disconnect(); } catch { /* ya desconectado */ }
        playerRef.current = null;
      }
      webDeviceIdRef.current = null;
    };
  }, [clearSpotifySession, hasSpotifyToken, refreshSpotifyToken]);

  // Supabase state. Disconnecting never destroys the room: on reload or
  // reconnect the presenter simply reads the same room back and verifies
  // ownership with the saved presenter secret.
  useEffect(() => {
    const savedRoomId = window.localStorage.getItem(PRESENTER_ROOM_KEY);
    if (!savedRoomId || presenterVerifyAttemptedRef.current) return;
    presenterVerifyAttemptedRef.current = true;
    verifyPresenter(savedRoomId, presenterSessionIdRef.current).catch((err) => {
      if (/not valid|not found/i.test(err.message || '')) {
        resetPresenterState();
        setError('No se pudo recuperar la sala anterior. Puedes crear una nueva.');
      } else {
        setError('No se pudo comprobar la sala anterior. Tu partida sigue guardada; reintenta al recuperar conexión.');
      }
    });
  }, [resetPresenterState]);

  useEffect(() => {
    if (!roomId || !roomState) return;
    setPlayers(roomPlayers);
    setPlaylist({ name: roomState.playlistName, tracks: roomState.playlist });
    setPlayedSongs(roomState.playedSongs || []);
    setCurrentSong(roomState.currentSong || null);
    setWinner(roomPlayers.find((player) => player.id === roomState.bingoWinnerPlayerId) || null);
    setLineWinnerName(roomPlayers.find((player) => player.id === roomState.lineWinnerPlayerId)?.name || null);
    setPlayersProgress(buildPlayersProgress(roomState, roomPlayers));
    setPublicBlindMode(Boolean(roomState.hideSongInfo));
    if (roomState.status === 'CLOSED') {
      resetPresenterState();
      setError('La sala está cerrada. Puedes crear una nueva.');
      return;
    }
    setGameState(roomState.status === 'PLAYING' ? 'PLAYING' : roomState.status === 'FINISHED' ? 'FINISHED' : 'WAITING');
    window.localStorage.setItem(PRESENTER_ROOM_KEY, roomState.id);
  }, [roomId, roomState, roomPlayers, resetPresenterState]);

  const handleCreateRoom = async () => {
    const pid = selectedPresetId || extractPlaylistId(playlistUrl);
    if (!pid) return setError('Please enter a Spotify Playlist URL or choose a preset playlist.');
    if (!spotifyToken) return setError('Inicia sesión en Spotify primero.');

    setLoading(true); setError(null);
    try {
      const data = await fetchPlaylist(spotifyToken, pid);
      if (data.tracks.length < 16) throw new Error('Playlist needs at least 16 songs.');
      const room = await createRoomRpc({
        presenterSecret: presenterSessionIdRef.current,
        playlist: data.tracks,
        playlistName: data.name,
      });
      setPlaylist(data);
      setPlayedSongs([]);
      setCurrentSong(null);
      setWinner(null);
      setLineWinnerName(null);
      setPlayers([]);
      setRoomId(room.id);
      setGameState('WAITING');
      window.localStorage.setItem(PRESENTER_ROOM_KEY, room.id);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleStartGame = async () => {
    if (connectedWaitingPlayers.length === 0) {
      return setError('Wait for at least 1 player to join');
    }
    setLoading(true); setError(null);
    try {
      await startGameRpc(roomId, presenterSessionIdRef.current, playlistTracks, playlist?.name);
      setGameState('PLAYING');
      await refetchRoom();
    } catch (err) {
      setError(err.message || 'No se pudo iniciar la partida.');
    } finally {
      setLoading(false);
    }
  };

  const openPresenterScreen = () => {
    if (!roomId) return;
    window.open(`/presenter/screen/${roomId}`, '_blank', 'noopener,noreferrer');
  };

  const toggleBlindMode = async () => {
    const nextValue = !publicBlindMode;
    setPublicBlindMode(nextValue);
    try {
      await setHideSongInfoRpc(roomId, presenterSessionIdRef.current, nextValue);
    } catch (err) {
      setPublicBlindMode(!nextValue);
      setError(err.message || 'No se pudo cambiar el modo TV.');
    }
  };

  const activateWebPlayer = useCallback(() => {
    // Call activateElement synchronously inside the click handler: on iOS
    // Safari the media element only unlocks during the user gesture, so
    // this must not sit behind an await/RPC. Returns a promise callers can
    // await later, before the actual play request.
    try {
      return Promise.resolve(playerRef.current?.activateElement?.()).catch((err) => {
        console.warn('Spotify activateElement failed:', err);
      });
    } catch (err) {
      console.warn('Spotify activateElement failed:', err);
      return Promise.resolve();
    }
  }, []);

  const waitForWebPlayerReady = useCallback((timeoutMs = 6000) => {
    if (webDeviceIdRef.current) return Promise.resolve(webDeviceIdRef.current);
    return new Promise((resolve) => {
      const waiter = (deviceId) => {
        window.clearTimeout(timer);
        resolve(deviceId);
      };
      const timer = window.setTimeout(() => {
        webPlayerReadyWaitersRef.current = webPlayerReadyWaitersRef.current.filter((item) => item !== waiter);
        resolve(webDeviceIdRef.current);
      }, timeoutMs);
      webPlayerReadyWaitersRef.current.push(waiter);
    });
  }, []);

  // Reconnect the SDK player to obtain a fresh device_id after Spotify
  // reports the old one as gone (404 Device not found).
  const reconnectWebPlayer = useCallback(async () => {
    const player = playerRef.current;
    if (!player) return null;
    webDeviceIdRef.current = null;
    setDeviceId(null);
    try { player.disconnect(); } catch { /* ya desconectado */ }
    await new Promise((resolve) => window.setTimeout(resolve, 300));
    const readyPromise = waitForWebPlayerReady();
    try {
      await player.connect();
    } catch (err) {
      console.warn('Spotify player reconnect failed:', err);
    }
    return readyPromise;
  }, [waitForWebPlayerReady]);

  // Play a track in this browser: activate (already unlocked by the click),
  // wait for a live SDK device, transfer playback to it so Spotify makes
  // it the active Connect device, then play. On a stale-device 404,
  // reconnect once for a fresh device_id and retry the whole sequence.
  const playInBrowser = useCallback(async (uri, activationPromise) => {
    const token = spotifyTokenRef.current;
    if (!token) throw new Error('Inicia sesión en Spotify primero.');
    await activationPromise;
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const webDeviceId = attempt === 0
        ? await waitForWebPlayerReady()
        : await reconnectWebPlayer();
      if (!webDeviceId) {
        lastError = new Error('El reproductor de Spotify en este navegador aún no está listo. Espera unos segundos y pulsa ▶.');
        continue;
      }
      try {
        await playerRef.current?.setVolume?.(0.8).catch(() => {});
        await transferPlayback(token, webDeviceId, false);
        await new Promise((resolve) => window.setTimeout(resolve, 350));
        await playTrack(token, webDeviceId, uri);
        if (!userSelectedDeviceRef.current || userSelectedWebRef.current) {
          selectedDeviceIdRef.current = webDeviceId;
          setSelectedDeviceId(webDeviceId);
        }
        return webDeviceId;
      } catch (err) {
        lastError = err;
        const staleDevice = err?.status === 404 || /device not found/i.test(err?.message || '');
        if (!staleDevice || attempt === 1) throw err;
        console.warn('Spotify web device stale, reconnecting for a fresh device_id:', err);
        if (webDeviceIdRef.current === webDeviceId) webDeviceIdRef.current = null;
      }
    }
    throw lastError || new Error('Spotify no pudo reproducir en este navegador.');
  }, [reconnectWebPlayer, waitForWebPlayerReady]);

  const handleSelectPlaybackDevice = async (event) => {
    const nextDeviceId = event.target.value;
    if (!nextDeviceId || !spotifyToken) return;
    userSelectedDeviceRef.current = true;
    userSelectedWebRef.current = nextDeviceId === webDeviceIdRef.current;
    const activationPromise = nextDeviceId === webDeviceIdRef.current
      ? activateWebPlayer()
      : Promise.resolve();
    await activationPromise;
    setSelectedDeviceId(nextDeviceId);
    selectedDeviceIdRef.current = nextDeviceId;
    setDeviceError(null);
    const device = playbackDevices.find((item) => item.id === nextDeviceId);
    try {
      // Transfer wakes an idle phone/speaker. If a song is already drawn,
      // keep it playing on the new device; otherwise just make it active.
      if (currentSong?.uri && nextDeviceId === webDeviceIdRef.current) {
        await playInBrowser(currentSong.uri, activationPromise);
        setIsPlaying(true);
      } else {
        await transferPlayback(spotifyToken, nextDeviceId, !!currentSong);
        if (currentSong?.uri) {
          // Transfer can resume an older Spotify context, so explicitly
          // start the bingo song on the chosen device.
          await playTrack(spotifyToken, nextDeviceId, currentSong.uri);
          setIsPlaying(true);
        }
      }
      setSpotifyWarning(null);
    } catch (err) {
      console.error('Spotify transfer failed:', err);
      setIsPlaying(false);
      setSpotifyWarning(
        nextDeviceId === webDeviceIdRef.current
          ? `No se pudo reproducir en este navegador: ${err.message} Pulsa ▶ para reintentarlo.`
          : `No se pudo pasar la reproducción a ${device?.name || 'ese dispositivo'}: ${err.message} `
            + 'Abre Spotify en ese dispositivo, pon una canción unos segundos y vuelve a elegirlo.'
      );
    } finally {
      window.setTimeout(() => refreshPlaybackDevices({ quiet: true }), 700);
    }
  };

  const togglePlayback = async () => {
    if (!spotifyToken) return;
    // Default target is this browser; only an explicit selector choice
    // sends playback to a phone/speaker instead.
    const targetDeviceId = userSelectedDeviceRef.current
      ? (selectedDeviceIdRef.current || webDeviceIdRef.current || null)
      : (webDeviceIdRef.current || selectedDeviceIdRef.current || null);
    const isBrowserTarget = !userSelectedDeviceRef.current
      || userSelectedWebRef.current
      || targetDeviceId === webDeviceIdRef.current;
    // Unlock Safari playback synchronously in this click, before any await.
    const activationPromise = isBrowserTarget ? activateWebPlayer() : Promise.resolve();
    try {
      if (isPlaying) {
        if (isBrowserTarget && playerRef.current) {
          await activationPromise;
          await playerRef.current.pause();
        } else {
          await pausePlayback(spotifyToken, targetDeviceId);
        }
        setIsPlaying(false);
      } else if (currentSong?.uri && isBrowserTarget) {
        // Do not togglePlay() an SDK player that may hold no track yet:
        // transfer to this browser and start the drawn song explicitly.
        await playInBrowser(currentSong.uri, activationPromise);
        setIsPlaying(true);
      } else if (currentSong?.uri) {
        await playTrack(spotifyToken, targetDeviceId, currentSong.uri);
        setIsPlaying(true);
      } else if (isBrowserTarget && playerRef.current) {
        await activationPromise;
        await playerRef.current.resume();
        setIsPlaying(true);
      } else {
        await resumePlayback(spotifyToken, targetDeviceId);
        setIsPlaying(true);
      }
      setSpotifyWarning(null);
    } catch (err) {
      console.error('Spotify toggle playback failed:', err);
      setIsPlaying(false);
      setSpotifyWarning(
        isBrowserTarget
          ? `Spotify no pudo reproducir en este navegador: ${err.message} Pulsa ▶ para reintentarlo.`
          : `Spotify no pudo reproducir/pausar: ${err.message}`
      );
      refreshPlaybackDevices({ quiet: true });
    }
  };

  const renderDeviceSelector = () => {
    if (!spotifyToken) return null;
    const selected = playbackDevices.find((device) => device.id === selectedDeviceId);
    return (
      <div style={{ marginBottom: '1rem', textAlign: 'left' }}>
        <label htmlFor="spotify-device" style={{ display: 'block', marginBottom: '0.4rem', color: 'var(--text-muted)', fontSize: '0.9rem' }}>
          🔊 Sonará en este navegador (o elige otro dispositivo)
        </label>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <select
            id="spotify-device"
            value={selectedDeviceId || ''}
            onChange={handleSelectPlaybackDevice}
            disabled={devicesLoading && playbackDevices.length === 0}
            style={{ flex: '1 1 220px', minWidth: 0, padding: '10px', borderRadius: '10px' }}
          >
            <option value="" disabled>
              {devicesLoading ? 'Buscando dispositivos…' : 'Este navegador'}
            </option>
            {selectedDeviceId && !selected && (
              <option value={selectedDeviceId}>Dispositivo guardado no disponible</option>
            )}
            {playbackDevices.map((device) => (
              <option key={device.id} value={device.id} disabled={device.isRestricted}>
                {device.isWebPlayer ? '🌐 ' : device.type === 'Smartphone' ? '📱 ' : '🔊 '}
                {device.name} ({device.type})
                {device.isWebPlayer ? ' · este navegador' : ''}
                {device.isActive ? ' · activo' : ''}
                {device.isRestricted ? ' · restringido' : ''}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="secondary"
            onClick={() => refreshPlaybackDevices()}
            disabled={devicesLoading}
            style={{ padding: '10px 14px', fontSize: '0.85rem' }}
          >
            {devicesLoading ? 'Buscando…' : 'Actualizar dispositivos'}
          </button>
        </div>
        {selected && (
          <div style={{ marginTop: '0.4rem', color: '#1DB954', fontSize: '0.85rem' }}>
            Sonará en: {selected.name}{selected.isWebPlayer ? ' (este navegador)' : ''}
          </div>
        )}
        {!devicesLoading && playbackDevices.length === 0 && !deviceError && (
          <div style={{ marginTop: '0.4rem', color: '#fde68a', fontSize: '0.85rem' }}>
            El reproductor de este navegador aún no está listo; espera unos segundos. No hace falta abrir Spotify en el móvil.
          </div>
        )}
        {deviceError && (
          <div style={{ marginTop: '0.4rem', color: '#fecaca', fontSize: '0.85rem' }}>
            {deviceError}{' '}
            <button type="button" onClick={handleSpotifyLogin} style={{ background: '#1DB954', padding: '4px 10px', fontSize: '0.8rem' }}>
              Reconectar Spotify
            </button>
          </div>
        )}
      </div>
    );
  };

  const playNextSong = async () => {
    if (!playlist) return;
    const remaining = playlistTracks.filter(t => !playedSongs.find(ps => ps.id === t.id));
    if (remaining.length === 0) return alert('No more songs in playlist!');

    const targetDeviceId = userSelectedDeviceRef.current
      ? (selectedDeviceIdRef.current || webDeviceIdRef.current || null)
      : (webDeviceIdRef.current || selectedDeviceIdRef.current || null);
    const isBrowserTarget = !userSelectedDeviceRef.current
      || userSelectedWebRef.current
      || targetDeviceId === webDeviceIdRef.current;
    // Unlock the browser player synchronously inside this click on iOS,
    // before the Supabase RPC await below loses the user gesture.
    const activationPromise = isBrowserTarget ? activateWebPlayer() : Promise.resolve();

    const randomTrack = remaining[Math.floor(Math.random() * remaining.length)];
    setError(null);
    try {
      const room = await playNextSongRpc(roomId, presenterSessionIdRef.current, randomTrack);
      setCurrentSong(room.currentSong);
      setPlayedSongs(room.playedSongs);
      if (randomTrack.uri && spotifyToken) {
        try {
          if (isBrowserTarget) {
            await playInBrowser(randomTrack.uri, activationPromise);
          } else {
            // Explicitly chosen phone/speaker: wake it first, then play
            // with its device_id. If transfer fails, still try play.
            try {
              await transferPlayback(spotifyToken, targetDeviceId, false);
              await new Promise((resolve) => window.setTimeout(resolve, 350));
            } catch (transferErr) {
              console.warn('Spotify transfer before play failed, trying play:', transferErr);
            }
            await playTrack(spotifyToken, targetDeviceId, randomTrack.uri);
          }
          setIsPlaying(true);
          setSpotifyWarning(null);
        } catch (err) {
          console.error('Playback command failed:', err);
          setIsPlaying(false);
          const target = playbackDevices.find((device) => device.id === targetDeviceId);
          setSpotifyWarning(
            isBrowserTarget
              ? `La canción ya salió en el bingo, pero Spotify no la reprodujo en este navegador: ${err.message} `
                + 'Pulsa ▶ y sonará aquí.'
              : `La canción ya salió en el bingo, pero Spotify no la reprodujo en ${target?.name || 'el dispositivo activo'}: ${err.message} `
                + 'Abre Spotify en el móvil/altavoz, pon una canción unos segundos, actualiza dispositivos y elígelo arriba.'
          );
          refreshPlaybackDevices({ quiet: true });
        }
      }
      refetchRoom();
    } catch (err) {
      setError(err.message || 'No se pudo sacar la siguiente canción.');
    }
  };

  // --- PRIVATE ACCESS GATE ---
  if (!presenterAuth && !window.localStorage.getItem('presenter_verified')) {
    const handleAuth = (e) => {
      e.preventDefault();
      if (authInput === '300395') {
        setPresenterAuth(true);
        window.localStorage.setItem('presenter_verified', 'true');
      } else {
        alert('Código incorrecto. Acceso denegado.');
      }
    };

    return (
      <div className="glass-panel" style={{ maxWidth: '400px', margin: '20vh auto', textAlign: 'center' }}>
        <h2 style={{ marginBottom: '1.5rem' }}>🔐 Acceso Privado</h2>
        <p style={{ color: 'var(--text-muted)', marginBottom: '2rem', fontSize: '0.9rem' }}>
          Solo el personal autorizado puede crear salas de Bingo. Introduzca el código de Maestro de Ceremonias.
        </p>
        <form onSubmit={handleAuth}>
          <input 
            type="password" 
            placeholder="Código de acceso" 
            value={authInput}
            onChange={(e) => setAuthInput(e.target.value)}
            style={{ textAlign: 'center', fontSize: '1.5rem', letterSpacing: '5px', marginBottom: '1.5rem' }}
          />
          <button type="submit" style={{ width: '100%' }}>Verificar Identidad</button>
          <button className="secondary" onClick={abandonPresenterRoom} style={{ width: '100%', marginTop: '10px' }}>Volver</button>
        </form>
      </div>
    );
  }

  if (!spotifyToken && gameState === 'SETUP') {
    return (
      <div className="glass-panel" style={{ maxWidth: '600px', margin: '15vh auto', textAlign: 'center' }}>
        <h2>Host a Game</h2>
        {error && <div style={{ color: '#ff4d4d', marginBottom: '1rem' }}>{error}</div>}
        <p style={{ margin: '2rem 0', color: 'var(--text-muted)' }}>
          Para que la aplicación funcione y reproduzca la música automáticamente, es obligatorio iniciar sesión con una cuenta de Spotify Premium.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '15px' }}>
          <button onClick={handleSpotifyLogin} style={{ background: '#1DB954' }}>
            Iniciar sesión con Spotify Premium
          </button>
          <button className="secondary" onClick={abandonPresenterRoom} style={{ marginTop: '10px', opacity: 0.7 }}>
            🔙 Volver al Inicio
          </button>
        </div>
      </div>
    );
  }

  if (gameState === 'SETUP') {
    return (
      <div className="glass-panel" style={{ maxWidth: '600px', margin: '10vh auto', position: 'relative' }}>
        <button 
          className="secondary" 
          onClick={abandonPresenterRoom} 
          style={{ position: 'absolute', top: '15px', right: '15px', padding: '5px 15px', fontSize: '0.8rem' }}
        >
          Salir
        </button>
        <h2>Configure Room</h2>
        {playerLoading && <div style={{ color: '#1DB954', marginBottom: '1rem' }}>Initializing Spotify Web Player...</div>}
        {deviceId && <div style={{ color: '#1DB954', marginBottom: '1rem' }}>✓ Spotify Premium Player Ready!</div>}
        {spotifyUser && <div style={{ color: 'var(--text-muted)', marginBottom: '1rem', fontSize: '0.9rem' }}>Cuenta Spotify conectada: {spotifyUser.displayName}{spotifyUser.email ? ` (${spotifyUser.email})` : ''}{spotifyUser.product ? ` · ${spotifyUser.product}` : ''}</div>}
        {renderDeviceSelector()}
        {error && <div style={{ color: '#ff4d4d', marginBottom: '1rem', padding: '10px', background: 'rgba(255,0,0,0.1)', borderRadius: '8px' }}>{error}</div>}
        {spotifyToken && (
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '1rem' }}>
            <button type="button" onClick={handleSpotifyLogin} style={{ background: '#1DB954', padding: '8px 16px', fontSize: '0.85rem' }}>
              Reconectar Spotify
            </button>
            <button type="button" className="secondary" onClick={handleDisconnectSpotify} style={{ padding: '8px 16px', fontSize: '0.85rem' }}>
              Desconectar Spotify
            </button>
          </div>
        )}
        
        <div style={{ marginBottom: '1rem' }}>
          <label style={{ display: 'block', margin: '1.5rem 0 0.5rem 0', color: 'var(--text-muted)' }}>
            Spotify Playlist URL manual
          </label>
          <input 
            type="text" 
            placeholder="https://open.spotify.com/playlist/..." 
            value={playlistUrl}
            onChange={(e) => {
              setPlaylistUrl(e.target.value);
              setSelectedPresetId('');
            }}
          />
        </div>
        
        <button onClick={handleCreateRoom} disabled={loading} style={{ width: '100%', margin: '1.5rem 0' }}>
          {loading ? 'Fetching Playlist...' : 'Create Room'}
        </button>

        <div style={{ marginTop: '1.25rem' }}>
          <label style={{ display: 'block', margin: '0 0 0.75rem 0', color: 'var(--text-muted)' }}>
            O elige una playlist predefinida
          </label>

          {presetError && (
            <div style={{ color: '#fde68a', marginBottom: '1rem', padding: '10px', background: 'rgba(250,204,21,0.12)', borderRadius: '8px', fontSize: '0.9rem' }}>
              Las predefinidas no se pudieron leer (suelen ser de otros usuarios/editoriales y Spotify las bloquea en modo desarrollo). Esto NO bloquea la sala: pega arriba la URL de una playlist tuya y pulsa Create Room. Detalle: {presetError}
            </div>
          )}
          {presetLoading ? (
            <div style={{ color: 'var(--text-muted)', marginBottom: '1rem' }}>
              Cargando playlists predefinidas...
            </div>
          ) : (
            <div className="preset-playlist-grid">
              {presetPlaylists.map((preset) => {
                const tone = getTrackCountTone(preset.trackCount);
                const isSelected = selectedPresetId === preset.id;

                return (
                  <button
                    key={preset.id}
                    type="button"
                    className={`preset-playlist-card${isSelected ? ' selected' : ''}`}
                    disabled={preset.unavailable}
                    title={preset.unavailableReason || ''}
                    style={preset.unavailable ? { opacity: 0.55, cursor: 'not-allowed' } : undefined}
                    onClick={() => {
                      if (preset.unavailable) return;
                      setSelectedPresetId(preset.id);
                      setPlaylistUrl(preset.url);
                      setError(null);
                    }}
                  >
                    <div className="preset-playlist-card__image">
                      {preset.image ? (
                        <img src={preset.image} alt={preset.name} />
                      ) : (
                        <div className="preset-playlist-card__fallback">Playlist</div>
                      )}
                    </div>
                    <div className="preset-playlist-card__content">
                      <div className="preset-playlist-card__title">{preset.name}</div>
                      <div className="preset-playlist-card__meta">
                        <span
                          className="preset-playlist-card__badge"
                          style={{
                            color: tone.color,
                            background: tone.background,
                            borderColor: tone.border
                          }}
                        >
                          {tone.label}
                        </span>
                        <span>{preset.unavailable ? 'No disponible en modo desarrollo' : `${preset.trackCount} canciones`}</span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  if (gameState === 'WAITING') {
    return (
      <div className="glass-panel" style={{ maxWidth: '800px', margin: '5vh auto', textAlign: 'center', position: 'relative' }}>
        <button 
          className="secondary" 
          onClick={abandonPresenterRoom} 
          style={{ position: 'absolute', top: '20px', right: '20px', padding: '8px 20px' }}
        >
          Abandonar Partida
        </button>
        <h2 className="text-gradient">Detalles de la Sala</h2>
        {spotifyToken && (
          <div style={{ display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap', marginBottom: '1rem' }}>
            <button type="button" onClick={handleSpotifyLogin} style={{ background: '#1DB954', padding: '8px 16px', fontSize: '0.85rem' }}>Reconectar Spotify</button>
            <button type="button" className="secondary" onClick={handleDisconnectSpotify} style={{ padding: '8px 16px', fontSize: '0.85rem' }}>Desconectar Spotify</button>
          </div>
        )}
        {renderDeviceSelector()}
        {spotifyWarning && (
          <div style={{ marginBottom: '1rem', padding: '12px', borderRadius: '12px', background: 'rgba(250, 204, 21, 0.12)', color: '#fde68a' }}>
            {spotifyWarning}
          </div>
        )}
        {!spotifyToken && (
          <div style={{ marginBottom: '1rem', padding: '12px', borderRadius: '12px', background: 'rgba(239, 68, 68, 0.12)', color: '#fecaca' }}>
            Spotify no está conectado ahora mismo. La sala sigue activa y puedes volver a iniciar sesión sin echar a los jugadores.
            <div style={{ marginTop: '10px' }}>
              <button onClick={handleSpotifyLogin} style={{ background: '#1DB954' }}>Reconectar Spotify</button>
            </div>
          </div>
        )}
        <div style={{ margin: '2rem 0', padding: '2rem', background: 'var(--glass-bg)', borderRadius: '15px' }}>
          <p style={{ fontSize: '1.2rem', color: 'var(--text-muted)' }}>Players join at URL with PIN:</p>
          <h1 style={{ fontSize: '5rem', letterSpacing: '5px', margin: '10px 0' }}>{roomId}</h1>
        </div>
        
        <div style={{ background: 'var(--glass-bg)', padding: '1.5rem', borderRadius: '15px', marginBottom: '2rem' }}>
          <h3>Waiting Room ({connectedWaitingPlayers.length})</h3>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', justifyContent: 'center', marginTop: '1rem', minHeight: '50px' }}>
            {connectedWaitingPlayers.length === 0 && <p style={{ color: 'var(--text-muted)' }}>Waiting for players to join...</p>}
            {connectedWaitingPlayers.map(p => (
              <span key={p.id} style={{ background: 'var(--primary-color)', padding: '8px 15px', borderRadius: '50px' }}>{p.name}</span>
            ))}
          </div>
        </div>

        {error && <div style={{ color: '#ff4d4d', marginBottom: '1rem' }}>{error}</div>}
        <div style={{ display: 'flex', gap: '12px', justifyContent: 'center', flexWrap: 'wrap' }}>
          <button onClick={handleStartGame} style={{ fontSize: '1.2rem', padding: '15px 40px' }}>Start Game</button>
          <button className="secondary" onClick={openPresenterScreen} style={{ fontSize: '1rem', padding: '15px 30px' }}>
            Abrir pantalla TV
          </button>
        </div>
      </div>
    );
  }

  if (gameState === 'PLAYING') {
    const isMobile = window.innerWidth <= 768;
    return (
      <div style={{ 
        display: 'grid', 
        gridTemplateColumns: isMobile ? '1fr' : '2fr 1fr', 
        gap: '1rem', 
        height: isMobile ? 'auto' : 'calc(100vh - 120px)', 
        minHeight: 0 
      }}>
        <div className="glass-panel" style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', minHeight: 0 }}>
          {(spotifyWarning || !spotifyToken || !realtimeConnected || roomStateError) && (
            <div style={{ marginBottom: '1rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
              {spotifyWarning && (
                <div style={{ padding: '12px', borderRadius: '12px', background: 'rgba(250, 204, 21, 0.12)', color: '#fde68a' }}>
                  {spotifyWarning}
                </div>
              )}
              {!spotifyToken && (
                <div style={{ padding: '12px', borderRadius: '12px', background: 'rgba(239, 68, 68, 0.12)', color: '#fecaca' }}>
                  Spotify se desconectó, pero la partida sigue viva. Puedes volver a iniciar sesión y retomar el control.
                  <div style={{ marginTop: '10px' }}>
                    <button onClick={handleSpotifyLogin} style={{ background: '#1DB954' }}>Reconectar Spotify</button>
                  </div>
                </div>
              )}
              {(!realtimeConnected || roomStateError) && (
                <div style={{ padding: '12px', borderRadius: '12px', background: 'rgba(59, 130, 246, 0.12)', color: '#bfdbfe' }}>
                  Reconectando con Supabase… la sala y los cartones siguen guardados, nadie sale de la partida.
                </div>
              )}
            </div>
          )}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', gap: '10px' }}>
            <button 
              className="secondary" 
              onClick={() => { if(confirm('¿Seguro que quieres salir? Se cerrará la partida.')) abandonPresenterRoom(); }}
              style={{ padding: '8px 15px', fontSize: '0.8rem', borderRadius: '10px' }}
            >
              🚪 Salir
            </button>
            <h2 style={{ fontSize: isMobile ? '1.1rem' : undefined, margin: 0, flex: 1, textAlign: 'center' }}>🎤 Panel</h2>
            <button
              className="secondary"
              onClick={openPresenterScreen}
              style={{ padding: '8px 15px', fontSize: '0.8rem', borderRadius: '10px' }}
            >
              TV
            </button>
            <button 
              className="secondary" 
              onClick={toggleBlindMode}
              style={{ padding: '8px 15px', fontSize: '0.8rem', borderRadius: '10px' }}
            >
              {publicBlindMode ? 'TV con info' : 'TV ciega'}
            </button>
          </div>
          
          <div style={{ flex: isMobile ? 'none' : 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', background: 'var(--glass-bg)', borderRadius: '15px', padding: '1.5rem', margin: '0.5rem 0', overflowY: 'auto' }}>
            {currentSong ? (
              <>
                <div style={{ width: isMobile ? '140px' : '200px', height: isMobile ? '140px' : '200px', marginBottom: '1rem', borderRadius: '15px', overflow: 'hidden', boxShadow: '0 10px 30px rgba(0,0,0,0.5)', flexShrink: 0, position: 'relative' }}>
                  {currentSong.imageUrl ? (
                    <img src={currentSong.imageUrl} alt="Album" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                  ) : (
                    <div style={{ width: '100%', height: '100%', background: 'var(--primary-color)', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: '3rem' }}>🎵</div>
                  )}
                </div>

                <div style={{ textAlign: 'center', minHeight: '80px' }}>
                  <>
                    <h2 style={{ marginBottom: '5px', fontSize: isMobile ? '1.1rem' : '1.8rem' }}>{currentSong.name}</h2>
                    <p style={{ color: 'var(--text-muted)', fontSize: isMobile ? '0.9rem' : '1.3rem', marginBottom: '0.5rem' }}>{currentSong.artist}</p>
                  </>
                </div>
                
                {spotifyToken && (
                  <div style={{ marginTop: '10px', fontSize: '0.8rem', color: '#1DB954' }}>
                    {playbackDevices.find((device) => device.id === selectedDeviceId)
                      ? `🟢 Sonará en ${playbackDevices.find((device) => device.id === selectedDeviceId).name}`
                      : deviceId ? '🟢 Conectado a Spotify Web' : '📱 Controlando Spotify (Remoto)'}
                  </div>
                )}
              </>
            ) : (
              <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '1rem' }}>
                <div style={{ fontSize: '4rem', marginBottom: '1rem' }}>🎲</div>
                <h2 style={{ fontSize: isMobile ? '1.1rem' : '1.8rem' }}>¿Todo listo?</h2>
                <p>Pulsa abajo para sacar la primera canción</p>
              </div>
            )}
          </div>

          {renderDeviceSelector()}
          <div style={{ display: 'flex', gap: '10px', flexShrink: 0 }}>
             <button onClick={playNextSong} style={{ flex: 1, padding: isMobile ? '15px' : '25px', fontSize: isMobile ? '1.1rem' : '1.7rem' }}>
              {currentSong ? '⏭ Siguiente Canción' : '▶ Empezar Juego'}
             </button>
             
             {/* Big play/pause button for Premium formats */}
             {spotifyToken && (
                <button className="secondary" onClick={togglePlayback} aria-label={isPlaying ? 'Pausar Spotify' : 'Reproducir Spotify'} style={{ padding: isMobile ? '15px' : '20px', fontSize: '1.5rem' }}>{isPlaying ? '⏸' : '▶'}</button>
             )}
          </div>
        </div>

        {/* RIGHT PANEL: PIN + Analytics + History */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', minHeight: 0, overflow: 'hidden' }}>

          {/* PIN */}
          <div className="glass-panel" style={{ padding: '12px', textAlign: 'center', flexShrink: 0 }}>
            <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '2px' }}>PIN de la Sala</div>
            <div style={{ fontSize: '2.8rem', fontWeight: '800', color: 'white', letterSpacing: '5px' }}>{roomId}</div>
          </div>

          {/* LINE WINNER BANNER */}
          {lineWinnerName && (
            <div style={{
              background: 'linear-gradient(135deg, #ff8a00, #e52e71)',
              borderRadius: '12px',
              padding: '10px 16px',
              textAlign: 'center',
              fontWeight: '700',
              fontSize: '0.9rem',
              flexShrink: 0,
              animation: 'lineWinnerPop 0.5s cubic-bezier(0.175, 0.885, 0.32, 1.275) forwards',
            }}>
              📢 LÍNEA: {lineWinnerName}
            </div>
          )}

          {/* ANALYTICS PANEL */}
          <div className="glass-panel" style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, overflow: 'hidden', padding: '12px' }}>
            <h3 style={{ flexShrink: 0, margin: '0 0 10px 0', fontSize: '0.95rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '1px' }}>
              📊 Progreso ({playersProgress.length} jugadores)
            </h3>
            <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '8px', minHeight: 0 }}>
              {playersProgress.length === 0 && (
                <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', textAlign: 'center', marginTop: '1rem' }}>Sin datos aún...</p>
              )}
                  {[...playersProgress]
                    .sort((a, b) => b.markedCount - a.markedCount)
                    .map(p => {
                      const pct = Math.round((p.markedCount / (p.cardSize || 16)) * 100);
                      const remaining = (p.cardSize || 16) - p.markedCount;
                      const isOffline = p.isConnected === false;
                      
                      let alertColor = '#4ade80'; // green
                      let alertLabel = '';
                      if (remaining <= 1) { alertColor = '#f97316'; alertLabel = '🔥 ¡1 canción!'; }
                      else if (remaining <= 2) { alertColor = '#fb923c'; alertLabel = '🔥 ¡Muy cerca!'; }
                      else if (remaining <= 4) { alertColor = '#facc15'; alertLabel = '⚡ ¡A tiro!'; }
                      else if (pct >= 50) { alertColor = '#60a5fa'; alertLabel = ''; }
                      else { alertColor = 'rgba(255,255,255,0.2)'; alertLabel = ''; }

                      return (
                        <div key={p.id} style={{
                          background: isOffline ? 'rgba(255,255,255,0.02)' : 'rgba(255,255,255,0.05)',
                          borderRadius: '10px',
                          padding: '8px 10px',
                          border: `1px solid ${isOffline ? 'rgba(255,0,0,0.2)' : (remaining <= 4 ? alertColor + '88' : 'var(--glass-border)')}`,
                          transition: 'all 0.3s ease',
                          opacity: isOffline ? 0.6 : 1,
                        }}>
                          {/* Name row */}
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '5px' }}>
                            <div style={{ 
                              fontWeight: '700', 
                              fontSize: '0.85rem', 
                              overflow: 'hidden', 
                              textOverflow: 'ellipsis', 
                              whiteSpace: 'nowrap', 
                              flex: 1,
                              color: isOffline ? 'var(--text-muted)' : 'white'
                            }}>
                              {isOffline && '💤 '}{p.name}
                            </div>
                            <div style={{ display: 'flex', gap: '4px', alignItems: 'center', flexShrink: 0, marginLeft: '6px' }}>
                              {isOffline && (
                                <span style={{ color: '#ef4444', fontSize: '0.65rem', fontWeight: '800', marginRight: '4px' }}>OFFLINE</span>
                              )}
                              {p.hasLine && (
                                <span style={{ background: 'linear-gradient(135deg,#ff8a00,#e52e71)', borderRadius: '6px', padding: '1px 6px', fontSize: '0.7rem', fontWeight: '700' }}>LÍNEA</span>
                              )}
                              {p.hasBingo && (
                                <span style={{ background: 'linear-gradient(135deg,#ff007f,#ff8a00)', borderRadius: '6px', padding: '1px 6px', fontSize: '0.7rem', fontWeight: '700' }}>BINGO</span>
                              )}
                              {alertLabel && !isOffline && (
                                <span style={{ color: alertColor, fontSize: '0.72rem', fontWeight: '700' }}>{alertLabel}</span>
                              )}
                              <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem' }}>{p.markedCount}/{p.cardSize || 16}</span>
                            </div>
                          </div>
                          {/* Progress bar */}
                          <div style={{ height: '6px', background: 'rgba(255,255,255,0.1)', borderRadius: '99px', overflow: 'hidden' }}>
                            <div style={{
                              height: '100%',
                              width: `${pct}%`,
                              background: isOffline
                                ? 'linear-gradient(90deg, #444, #666)'
                                : remaining <= 2
                                ? 'linear-gradient(90deg, #f97316, #facc15)'
                                : remaining <= 4
                                ? 'linear-gradient(90deg, #60a5fa, #a78bfa)'
                                : 'linear-gradient(90deg, var(--primary-color), var(--secondary-color))',
                              borderRadius: '99px',
                              transition: 'width 0.4s ease',
                            }} />
                          </div>
                        </div>
                      );
                    })
                  }
            </div>
          </div>

          {/* SONG HISTORY */}
          <div className="glass-panel" style={{ flexShrink: 0, maxHeight: isMobile ? '180px' : '200px', overflow: 'hidden', display: 'flex', flexDirection: 'column', padding: '12px' }}>
            <h3 style={{ flexShrink: 0, margin: '0 0 8px 0', fontSize: '0.85rem', color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '1px' }}>
              {`Historial (${playedSongs.length})`}
            </h3>
            <div style={{ flex: 1, overflowY: 'auto', minHeight: 0 }}>
              {playedSongs.slice().reverse().map((song, i) => (
                <div key={i} style={{ padding: '5px 8px', borderBottom: '1px solid var(--glass-border)', fontSize: '0.8rem' }}>
                  <>
                    <strong>{song.name}</strong>
                    <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{song.artist}</div>
                  </>
                </div>
              ))}
            </div>
          </div>

        </div>
      </div>
    );
  }

  if (gameState === 'FINISHED') {
    return (
      <div className="glass-panel" style={{ maxWidth: '600px', margin: '15vh auto', textAlign: 'center' }}>
        <h1 style={{ fontSize: '4rem', color: 'var(--accent-color)', marginBottom: '1rem' }}>BINGO! 🎉</h1>
        <h2>Winner: <span className="text-gradient">{winner?.name}</span></h2>
        <p style={{ margin: '2rem 0', color: 'var(--text-muted)' }}>
          They successfully marked all required songs.
        </p>
        <div style={{ display: 'flex', gap: '15px', justifyContent: 'center' }}>
          <button onClick={handleStartGame} disabled={loading}>{loading ? 'Creando cartones…' : 'Jugar otra vez'}</button>
          <button className="secondary" onClick={abandonPresenterRoom}>Ir al Inicio</button>
        </div>
      </div>
    );
  }

  return null;
}
