/**
 * ============================================================================
 * APPLOMUSIC — Application de streaming musical (Audio réel via FastAPI)
 * ============================================================================
 * - Métadonnées via Deezer API (JSONP par défaut) ou Spotify Web API.
 * - Lecture audio réelle via <audio> alimenté par le backend local FastAPI
 *   (/stream -> yt-dlp.exe local -> flux audio YouTube).
 * - Normalisation unique des entités (track, album, artist).
 * - Persistance des favoris et du volume dans localStorage.
 */

(() => {
  "use strict";

  /* --------------------------------------------------------------------------
   * 1. CONFIGURATION & CONSTANTES
   * -------------------------------------------------------------------------- */
  const CONFIG = Object.assign(
    {
      DEFAULT_PROVIDER: "deezer",
      SPOTIFY_CLIENT_ID: "",
      SPOTIFY_CLIENT_SECRET: "",
      SPOTIFY_MARKET: "FR",
      DEEZER_API_BASE: "https://api.deezer.com",
      SPOTIFY_AUTH_URL: "https://accounts.spotify.com/api/token",
      SPOTIFY_API_BASE: "https://api.spotify.com/v1",
      BACKEND_API_BASE: "http://localhost:8000",
      SEARCH_DEBOUNCE_MS: 350,
      REQUEST_TIMEOUT_MS: 10000,
      STORAGE_KEYS: {
        FAVORITES: "applomusic_favorites_v1",
        VOLUME: "applomusic_volume_v1",
      },
    },
    window.APP_CONFIG || {}
  );

  // Images de secours SVG embarquées (aucune requête externe ni 404 possible)
  const DEFAULT_COVER =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 240 240'%3E%3Crect width='240' height='240' rx='18' fill='%23171b26'/%3E%3Cpath d='M94 156V76l72-16v80' stroke='%237c5cff' stroke-width='10' fill='none' stroke-linecap='round' stroke-linejoin='round'/%3E%3Ccircle cx='78' cy='160' r='18' fill='%231ed760'/%3E%3Ccircle cx='150' cy='144' r='18' fill='%237c5cff'/%3E%3C/svg%3E";

  const DEFAULT_ARTIST_IMG =
    "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 240 240'%3E%3Crect width='240' height='240' rx='120' fill='%23171b26'/%3E%3Ccircle cx='120' cy='92' r='36' fill='%232c3347'/%3E%3Cpath d='M58 196c8-36 32-54 62-54s54 18 62 54' fill='%232c3347'/%3E%3C/svg%3E";

  /* --------------------------------------------------------------------------
   * 2. ÉTAT GLOBAL DE L'APPLICATION
   * -------------------------------------------------------------------------- */
  const state = {
    provider: detectProvider(),
    view: "home", // "home" | "search" | "favorites" | "album" | "artist"
    filter: "all", // "all" | "tracks" | "albums" | "artists" | "favorites"
    searchQuery: "",
    history: [],
    homeData: null,
    searchData: null,
    detailData: null, // { type: "album" | "artist", id, data }
    favorites: loadFavoritesFromStorage(),
    requestCounter: 0,
    searchDebounceTimer: null,
    currentQueues: {}, // { [queueKey]: Track[] } pour la vue courante
    player: {
      currentTrack: null,
      queue: [],
      queueIndex: -1,
      isPlaying: false,
      isLoadingStream: false,
      hasStreamLoaded: false,
      hasRetriedExpired: false,
      streamRequestId: 0,
      lastErrorHandledId: 0,
      toastTimerId: null,
      volume: loadVolumeFromStorage(),
      isMuted: false,
      isDraggingProgress: false,
    },
  };

  // Cache mémoire pour le token Spotify
  const spotifyTokenCache = {
    accessToken: null,
    expiresAt: 0,
    pendingPromise: null,
  };

  let jsonpSequence = 0;

  /* --------------------------------------------------------------------------
   * 3. RÉFÉRENCES DOM
   * -------------------------------------------------------------------------- */
  const dom = {
    sidebar: document.getElementById("sidebar"),
    sidebarBackdrop: document.getElementById("sidebar-backdrop"),
    sidebarOpenBtn: document.getElementById("sidebar-open-btn"),
    sidebarCloseBtn: document.getElementById("sidebar-close-btn"),
    brandHomeBtn: document.getElementById("brand-home-btn"),
    navItems: Array.from(document.querySelectorAll(".nav-item[data-nav]")),
    sidebarFavCount: document.getElementById("sidebar-fav-count"),
    sidebarProviderLabel: document.getElementById("sidebar-provider-label"),

    searchInput: document.getElementById("search-input"),
    searchClearBtn: document.getElementById("search-clear-btn"),
    filterTabs: Array.from(document.querySelectorAll(".filter-tab[data-filter]")),
    mainContent: document.getElementById("main-content"),

    playerBar: document.getElementById("player-bar"),
    playerCover: document.getElementById("player-cover"),
    playerTitleBtn: document.getElementById("player-title-btn"),
    playerArtistBtn: document.getElementById("player-artist-btn"),
    playerLikeBtn: document.getElementById("player-like-btn"),
    playerPrevBtn: document.getElementById("player-prev-btn"),
    playerPlayBtn: document.getElementById("player-play-btn"),
    playerNextBtn: document.getElementById("player-next-btn"),
    playerTimeCurrent: document.getElementById("player-time-current"),
    playerTimeTotal: document.getElementById("player-time-total"),
    playerProgressBar: document.getElementById("player-progress-bar"),
    playerProgressFill: document.getElementById("player-progress-fill"),
    playerMuteBtn: document.getElementById("player-mute-btn"),
    playerVolumeSlider: document.getElementById("player-volume-slider"),
    volumeIconHigh: document.getElementById("volume-icon-high"),
    volumeIconMuted: document.getElementById("volume-icon-muted"),
    playerProviderBadge: document.getElementById("player-provider-badge"),
    audioPlayer: document.getElementById("audio-player"),
    playerToast: document.getElementById("player-toast"),
    playerToastMsg: document.getElementById("player-toast-msg"),
    playerToastClose: document.getElementById("player-toast-close"),
  };

  /* --------------------------------------------------------------------------
   * 4. UTILITAIRES GÉNÉRAUX
   * -------------------------------------------------------------------------- */
  function detectProvider() {
    const id = typeof CONFIG.SPOTIFY_CLIENT_ID === "string" ? CONFIG.SPOTIFY_CLIENT_ID.trim() : "";
    const secret =
      typeof CONFIG.SPOTIFY_CLIENT_SECRET === "string" ? CONFIG.SPOTIFY_CLIENT_SECRET.trim() : "";
    if (id && secret) {
      return "spotify";
    }
    return CONFIG.DEFAULT_PROVIDER === "spotify" ? "deezer" : CONFIG.DEFAULT_PROVIDER || "deezer";
  }

  function escapeHtml(value) {
    if (value === null || value === undefined) return "";
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatDuration(totalSeconds) {
    const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const minutes = Math.floor(safe / 60);
    const seconds = safe % 60;
    return `${minutes}:${seconds < 10 ? "0" : ""}${seconds}`;
  }

  function formatFans(count) {
    const n = Number(count) || 0;
    if (n <= 0) return "Artiste vérifié";
    return `${n.toLocaleString("fr-FR")} abonnés`;
  }

  function loadFavoritesFromStorage() {
    try {
      const raw = localStorage.getItem(CONFIG.STORAGE_KEYS.FAVORITES);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((t) => t && t.id && t.title) : [];
    } catch (_) {
      return [];
    }
  }

  function saveFavoritesToStorage() {
    try {
      localStorage.setItem(CONFIG.STORAGE_KEYS.FAVORITES, JSON.stringify(state.favorites));
    } catch (_) {
      // Ignorer silencieusement si localStorage est plein ou indisponible
    }
  }

  function loadVolumeFromStorage() {
    try {
      const raw = localStorage.getItem(CONFIG.STORAGE_KEYS.VOLUME);
      if (raw === null) return 75;
      const num = Number(raw);
      return Number.isFinite(num) ? Math.min(100, Math.max(0, num)) : 75;
    } catch (_) {
      return 75;
    }
  }

  function saveVolumeToStorage(volume) {
    try {
      localStorage.setItem(CONFIG.STORAGE_KEYS.VOLUME, String(volume));
    } catch (_) {
      // Ignorer silencieusement
    }
  }

  function isTrackLiked(trackId) {
    if (!trackId) return false;
    const key = String(trackId);
    return state.favorites.some((item) => String(item.id) === key);
  }

  /* --------------------------------------------------------------------------
   * 5. COUCHE RÉSEAU : DEEZER (JSONP) & SPOTIFY (CLIENT CREDENTIALS)
   * -------------------------------------------------------------------------- */

  /**
   * Exécute une requête JSONP vers l'API Deezer.
   * Fonctionne sans serveur local (file://) et sans erreur CORS.
   */
  function requestDeezer(endpoint) {
    return new Promise((resolve, reject) => {
      const separator = endpoint.includes("?") ? "&" : "?";
      const callbackName = `__applomusic_cb_${++jsonpSequence}_${Date.now()}`;
      const url = `${CONFIG.DEEZER_API_BASE}${endpoint}${separator}output=jsonp&callback=${callbackName}`;

      const script = document.createElement("script");
      script.async = true;
      script.src = url;

      let settled = false;
      let timeoutId = null;

      const cleanup = (isTimeout) => {
        if (timeoutId !== null) {
          clearTimeout(timeoutId);
          timeoutId = null;
        }
        if (script.parentNode) {
          script.parentNode.removeChild(script);
        }
        if (isTimeout) {
          // Évite une ReferenceError si la réponse réseau arrive après le timeout
          window[callbackName] = () => {
            try {
              delete window[callbackName];
            } catch (_) {
              window[callbackName] = undefined;
            }
          };
          setTimeout(() => {
            try {
              delete window[callbackName];
            } catch (_) {
              window[callbackName] = undefined;
            }
          }, 30000);
        } else {
          try {
            delete window[callbackName];
          } catch (_) {
            window[callbackName] = undefined;
          }
        }
      };

      window[callbackName] = (payload) => {
        if (settled) return;
        settled = true;
        cleanup(false);

        if (!payload) {
          reject(new Error("Réponse vide reçue depuis Deezer."));
          return;
        }
        if (payload.error) {
          reject(new Error(payload.error.message || "Erreur renvoyée par l'API Deezer."));
          return;
        }
        resolve(payload);
      };

      script.onerror = () => {
        if (settled) return;
        settled = true;
        cleanup(false);
        reject(new Error("Impossible de joindre l'API Deezer. Vérifiez votre connexion."));
      };

      timeoutId = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup(true);
        reject(new Error("Délai d'attente dépassé lors de la requête Deezer."));
      }, CONFIG.REQUEST_TIMEOUT_MS);

      document.head.appendChild(script);
    });
  }

  /**
   * Obtient et met en cache un jeton Spotify via Client Credentials Flow.
   */
  async function getSpotifyToken() {
    const now = Date.now();
    if (spotifyTokenCache.accessToken && now < spotifyTokenCache.expiresAt - 60000) {
      return spotifyTokenCache.accessToken;
    }

    if (spotifyTokenCache.pendingPromise) {
      return spotifyTokenCache.pendingPromise;
    }

    spotifyTokenCache.pendingPromise = (async () => {
      const credentials = btoa(
        `${CONFIG.SPOTIFY_CLIENT_ID.trim()}:${CONFIG.SPOTIFY_CLIENT_SECRET.trim()}`
      );

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), CONFIG.REQUEST_TIMEOUT_MS);

      try {
        const response = await fetch(CONFIG.SPOTIFY_AUTH_URL, {
          method: "POST",
          headers: {
            Authorization: `Basic ${credentials}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: "grant_type=client_credentials",
          signal: controller.signal,
        });

        if (!response.ok) {
          throw new Error(`Échec d'authentification Spotify (${response.status}).`);
        }

        const data = await response.json();
        if (!data || !data.access_token) {
          throw new Error("Jeton Spotify invalide reçu.");
        }

        spotifyTokenCache.accessToken = data.access_token;
        spotifyTokenCache.expiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000;
        return spotifyTokenCache.accessToken;
      } finally {
        clearTimeout(timeoutId);
        spotifyTokenCache.pendingPromise = null;
      }
    })();

    return spotifyTokenCache.pendingPromise;
  }

  /**
   * Exécute une requête authentifiée vers l'API Spotify v1.
   */
  async function requestSpotify(endpoint, allowRetry = true) {
    const token = await getSpotifyToken();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), CONFIG.REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(`${CONFIG.SPOTIFY_API_BASE}${endpoint}`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      });

      if (response.status === 401 && allowRetry) {
        spotifyTokenCache.accessToken = null;
        spotifyTokenCache.expiresAt = 0;
        return requestSpotify(endpoint, false);
      }

      if (!response.ok) {
        throw new Error(`Erreur API Spotify (${response.status}).`);
      }

      return await response.json();
    } catch (err) {
      if (err && err.name === "AbortError") {
        throw new Error("Délai d'attente dépassé lors de la requête Spotify.");
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /* --------------------------------------------------------------------------
   * 6. NORMALISATION DES DONNÉES (FORMAT UNIQUE AGNOSTIQUE)
   * -------------------------------------------------------------------------- */

  function normalizeDeezerTrack(raw, fallbackAlbum = null) {
    const albumObj = raw.album || fallbackAlbum || {};
    const artistObj = raw.artist || fallbackAlbum?.artist || {};
    const duration = Number(raw.duration) > 0 ? Number(raw.duration) : 180;

    return {
      id: String(raw.id || ""),
      title: raw.title_short || raw.title || "Titre inconnu",
      duration,
      durationFormatted: formatDuration(duration),
      coverSmall: albumObj.cover_medium || albumObj.cover_small || albumObj.cover || DEFAULT_COVER,
      cover:
        albumObj.cover_xl ||
        albumObj.cover_big ||
        albumObj.cover_medium ||
        albumObj.coverBig ||
        albumObj.cover ||
        DEFAULT_COVER,
      artist: {
        id: artistObj.id ? String(artistObj.id) : "",
        name: artistObj.name || "Artiste inconnu",
      },
      album: {
        id: albumObj.id ? String(albumObj.id) : "",
        title: albumObj.title || "",
        cover: albumObj.cover_medium || albumObj.cover || DEFAULT_COVER,
      },
      provider: "deezer",
    };
  }

  function normalizeDeezerAlbum(raw) {
    const artistObj = raw.artist || {};
    const albumMeta = {
      id: String(raw.id || ""),
      title: raw.title || "Album inconnu",
      cover: raw.cover_medium || raw.cover_big || DEFAULT_COVER,
      coverBig: raw.cover_xl || raw.cover_big || raw.cover_medium || DEFAULT_COVER,
      artist: {
        id: artistObj.id ? String(artistObj.id) : "",
        name: artistObj.name || "Artiste inconnu",
      },
    };

    const rawTracks = Array.isArray(raw.tracks?.data) ? raw.tracks.data : [];

    return {
      id: albumMeta.id,
      title: albumMeta.title,
      cover: albumMeta.cover,
      coverBig: albumMeta.coverBig,
      releaseDate: raw.release_date || "",
      year: raw.release_date ? String(raw.release_date).slice(0, 4) : "",
      nbTracks: Number(raw.nb_tracks) || rawTracks.length,
      artist: albumMeta.artist,
      tracks: rawTracks.map((t) => normalizeDeezerTrack(t, albumMeta)),
      provider: "deezer",
    };
  }

  function normalizeDeezerArtist(raw) {
    return {
      id: String(raw.id || ""),
      name: raw.name || "Artiste inconnu",
      picture: raw.picture_medium || raw.picture_big || DEFAULT_ARTIST_IMG,
      pictureBig: raw.picture_xl || raw.picture_big || raw.picture_medium || DEFAULT_ARTIST_IMG,
      fans: Number(raw.nb_fan) || 0,
      nbAlbums: Number(raw.nb_album) || 0,
      provider: "deezer",
    };
  }

  function pickSpotifyImage(images, preferLarge = false) {
    if (!Array.isArray(images) || images.length === 0) return null;
    if (preferLarge) return images[0]?.url || null;
    return images[1]?.url || images[0]?.url || null;
  }

  function normalizeSpotifyTrack(raw, fallbackAlbum = null) {
    const albumObj = raw.album || fallbackAlbum || {};
    const primaryArtist =
      (Array.isArray(raw.artists) && raw.artists[0]) || fallbackAlbum?.artist || {};
    const duration =
      Number(raw.duration_ms) > 0 ? Math.max(1, Math.round(Number(raw.duration_ms) / 1000)) : 180;

    const smallImg =
      pickSpotifyImage(albumObj.images, false) || fallbackAlbum?.cover || DEFAULT_COVER;
    const bigImg =
      pickSpotifyImage(albumObj.images, true) || fallbackAlbum?.coverBig || smallImg;

    return {
      id: String(raw.id || ""),
      title: raw.name || "Titre inconnu",
      duration,
      durationFormatted: formatDuration(duration),
      coverSmall: smallImg,
      cover: bigImg,
      artist: {
        id: primaryArtist.id ? String(primaryArtist.id) : "",
        name: primaryArtist.name || "Artiste inconnu",
      },
      album: {
        id: albumObj.id ? String(albumObj.id) : "",
        title: albumObj.name || albumObj.title || "",
        cover: smallImg,
      },
      provider: "spotify",
    };
  }

  function normalizeSpotifyAlbum(raw) {
    const primaryArtist = (Array.isArray(raw.artists) && raw.artists[0]) || {};
    const cover = pickSpotifyImage(raw.images, false) || DEFAULT_COVER;
    const coverBig = pickSpotifyImage(raw.images, true) || cover;

    const albumMeta = {
      id: String(raw.id || ""),
      title: raw.name || "Album inconnu",
      cover,
      coverBig,
      artist: {
        id: primaryArtist.id ? String(primaryArtist.id) : "",
        name: primaryArtist.name || "Artiste inconnu",
      },
    };

    const rawTracks = Array.isArray(raw.tracks?.items) ? raw.tracks.items : [];

    return {
      id: albumMeta.id,
      title: albumMeta.title,
      cover,
      coverBig,
      releaseDate: raw.release_date || "",
      year: raw.release_date ? String(raw.release_date).slice(0, 4) : "",
      nbTracks: Number(raw.total_tracks) || rawTracks.length,
      artist: albumMeta.artist,
      tracks: rawTracks.map((t) => normalizeSpotifyTrack(t, albumMeta)),
      provider: "spotify",
    };
  }

  function normalizeSpotifyArtist(raw) {
    return {
      id: String(raw.id || ""),
      name: raw.name || "Artiste inconnu",
      picture: pickSpotifyImage(raw.images, false) || DEFAULT_ARTIST_IMG,
      pictureBig: pickSpotifyImage(raw.images, true) || DEFAULT_ARTIST_IMG,
      fans: Number(raw.followers?.total) || 0,
      nbAlbums: 0,
      provider: "spotify",
    };
  }

  /* --------------------------------------------------------------------------
   * 7. FAÇADE API UNIFIÉE (DEEZER OU SPOTIFY)
   * -------------------------------------------------------------------------- */
  const MusicAPI = {
    async getHomeTrending() {
      if (state.provider === "spotify") {
        const market = encodeURIComponent(CONFIG.SPOTIFY_MARKET || "FR");
        const [releasesRes, searchRes] = await Promise.all([
          requestSpotify(`/browse/new-releases?limit=12`),
          requestSpotify(`/search?q=pop&type=track,artist&market=${market}&limit=12`),
        ]);

        const albums = (releasesRes.albums?.items || []).map(normalizeSpotifyAlbum);
        const tracks = (searchRes.tracks?.items || []).map((t) => normalizeSpotifyTrack(t));
        const artists = (searchRes.artists?.items || []).map(normalizeSpotifyArtist);
        return { tracks, albums, artists };
      }

      // Deezer par défaut (/chart)
      const chart = await requestDeezer("/chart/0?limit=15");
      return {
        tracks: (chart.tracks?.data || []).map((t) => normalizeDeezerTrack(t)),
        albums: (chart.albums?.data || []).map(normalizeDeezerAlbum),
        artists: (chart.artists?.data || []).map(normalizeDeezerArtist),
      };
    },

    async search(query, filter = "all") {
      const q = encodeURIComponent(query.trim());

      if (state.provider === "spotify") {
        const market = encodeURIComponent(CONFIG.SPOTIFY_MARKET || "FR");
        const typeMap = {
          tracks: "track",
          albums: "album",
          artists: "artist",
          all: "track,album,artist",
        };
        const types = typeMap[filter] || "track,album,artist";
        const limit = filter === "all" ? 12 : 20;
        const data = await requestSpotify(
          `/search?q=${q}&type=${types}&market=${market}&limit=${limit}`
        );

        return {
          query,
          tracks: (data.tracks?.items || []).map((t) => normalizeSpotifyTrack(t)),
          albums: (data.albums?.items || []).map(normalizeSpotifyAlbum),
          artists: (data.artists?.items || []).map(normalizeSpotifyArtist),
        };
      }

      // Deezer par défaut
      if (filter === "tracks") {
        const res = await requestDeezer(`/search/track?q=${q}&limit=25`);
        return { query, tracks: (res.data || []).map((t) => normalizeDeezerTrack(t)), albums: [], artists: [] };
      }
      if (filter === "albums") {
        const res = await requestDeezer(`/search/album?q=${q}&limit=20`);
        return { query, tracks: [], albums: (res.data || []).map(normalizeDeezerAlbum), artists: [] };
      }
      if (filter === "artists") {
        const res = await requestDeezer(`/search/artist?q=${q}&limit=20`);
        return { query, tracks: [], albums: [], artists: (res.data || []).map(normalizeDeezerArtist) };
      }

      const [tracksRes, albumsRes, artistsRes] = await Promise.all([
        requestDeezer(`/search/track?q=${q}&limit=12`),
        requestDeezer(`/search/album?q=${q}&limit=10`),
        requestDeezer(`/search/artist?q=${q}&limit=10`),
      ]);

      return {
        query,
        tracks: (tracksRes.data || []).map((t) => normalizeDeezerTrack(t)),
        albums: (albumsRes.data || []).map(normalizeDeezerAlbum),
        artists: (artistsRes.data || []).map(normalizeDeezerArtist),
      };
    },

    async getAlbumDetail(albumId) {
      const id = encodeURIComponent(albumId);
      if (state.provider === "spotify") {
        const raw = await requestSpotify(`/albums/${id}`);
        return normalizeSpotifyAlbum(raw);
      }
      const raw = await requestDeezer(`/album/${id}`);
      return normalizeDeezerAlbum(raw);
    },

    async getArtistDetail(artistId) {
      const id = encodeURIComponent(artistId);
      if (state.provider === "spotify") {
        const market = encodeURIComponent(CONFIG.SPOTIFY_MARKET || "FR");
        const [artistRaw, topRaw, albumsRaw] = await Promise.all([
          requestSpotify(`/artists/${id}`),
          requestSpotify(`/artists/${id}/top-tracks?market=${market}`),
          requestSpotify(`/artists/${id}/albums?include_groups=album,single&limit=20`),
        ]);

        return {
          artist: normalizeSpotifyArtist(artistRaw),
          topTracks: (topRaw.tracks || []).map((t) => normalizeSpotifyTrack(t)),
          albums: (albumsRaw.items || []).map(normalizeSpotifyAlbum),
        };
      }

      const [artistRaw, topRaw, albumsRaw] = await Promise.all([
        requestDeezer(`/artist/${id}`),
        requestDeezer(`/artist/${id}/top?limit=15`),
        requestDeezer(`/artist/${id}/albums?limit=24`),
      ]);

      return {
        artist: normalizeDeezerArtist(artistRaw),
        topTracks: (topRaw.data || []).map((t) => normalizeDeezerTrack(t)),
        albums: (albumsRaw.data || []).map(normalizeDeezerAlbum),
      };
    },
  };

  /* --------------------------------------------------------------------------
   * 8. MOTEUR DE LECTURE AUDIO RÉELLE (<audio> + BACKEND /stream)
   * -------------------------------------------------------------------------- */

  function showPlayerToast(message, isError = false, autoHideMs = 0) {
    if (!dom.playerToast || !dom.playerToastMsg) return;
    if (state.player.toastTimerId !== null) {
      clearTimeout(state.player.toastTimerId);
      state.player.toastTimerId = null;
    }

    dom.playerToastMsg.textContent = message;
    dom.playerToast.classList.toggle("is-error", Boolean(isError));
    dom.playerToast.classList.remove("hidden");

    if (autoHideMs > 0) {
      state.player.toastTimerId = setTimeout(() => {
        hidePlayerToast();
      }, autoHideMs);
    }
  }

  function hidePlayerToast() {
    if (state.player.toastTimerId !== null) {
      clearTimeout(state.player.toastTimerId);
      state.player.toastTimerId = null;
    }
    if (dom.playerToast) {
      dom.playerToast.classList.add("hidden");
    }
  }

  function getEffectiveDuration() {
    const audioDur = dom.audioPlayer ? dom.audioPlayer.duration : NaN;
    if (Number.isFinite(audioDur) && audioDur > 0) {
      return audioDur;
    }
    return Math.max(1, Number(state.player.currentTrack?.duration) || 1);
  }

  function clearAudioSource() {
    if (!dom.audioPlayer) return;
    dom.audioPlayer.pause();
    dom.audioPlayer.removeAttribute("src");
    dom.audioPlayer.load();
  }

  function buildStreamParams(track) {
    return new URLSearchParams({
      artist: track.artist?.name || "",
      title: track.title || "",
      duration: String(Math.max(1, Math.round(Number(track.duration) || 180))),
    });
  }

  function buildStreamUrl(track, cacheBust = false) {
    const backendBase = (CONFIG.BACKEND_API_BASE || "http://localhost:8000").replace(/\/+$/, "");
    const params = buildStreamParams(track);
    if (cacheBust) {
      params.set("_r", String(Date.now()));
    }
    return `${backendBase}/stream?${params.toString()}`;
  }

  async function fetchStreamFailureDetail(track) {
    const backendBase = (CONFIG.BACKEND_API_BASE || "http://localhost:8000").replace(/\/+$/, "");
    const params = buildStreamParams(track);
    try {
      const response = await fetch(`${backendBase}/stream/error?${params.toString()}`, {
        method: "GET",
        cache: "no-store",
      });
      if (!response.ok) {
        return `Erreur du backend audio (${response.status}).`;
      }
      const data = await response.json();
      return data?.detail || "Aucune correspondance audio fiable trouvée.";
    } catch (_) {
      return `Backend audio inaccessible sur ${backendBase}. Lancez « fastapi dev main.py ».`;
    }
  }

  async function handleAudioPlaybackFailure(track, requestId) {
    if (!track || requestId !== state.player.streamRequestId) return;
    if (state.player.lastErrorHandledId === requestId) return;
    state.player.lastErrorHandledId = requestId;

    // Si une URL/flux déjà démarré s'interrompt ou expire, tenter un seul renouvellement
    if (state.player.hasStreamLoaded && !state.player.hasRetriedExpired) {
      state.player.hasRetriedExpired = true;
      const resumeAt = Math.max(0, dom.audioPlayer?.currentTime || 0);
      loadAndPlayTrack(track, { resumeTime: resumeAt, isRefresh: true });
      return;
    }

    const detail = await fetchStreamFailureDetail(track);
    if (requestId !== state.player.streamRequestId) return;

    state.player.isLoadingStream = false;
    state.player.isPlaying = false;
    clearAudioSource();
    syncPlayerUI();
    syncTrackRowsActiveState();
    showPlayerToast(detail, true, 8000);
  }

  async function loadAndPlayTrack(track, options = {}) {
    const { resumeTime = 0, isRefresh = false } = options;
    if (!track || !dom.audioPlayer) return;

    const requestId = ++state.player.streamRequestId;
    state.player.lastErrorHandledId = 0;
    state.player.isLoadingStream = true;
    state.player.isPlaying = false;
    if (!isRefresh) {
      state.player.hasStreamLoaded = false;
      state.player.hasRetriedExpired = false;
    }

    // Ferme proprement le flux HTTP précédent (ce qui tue yt-dlp + ffmpeg côté backend)
    clearAudioSource();
    syncPlayerUI();
    syncTrackRowsActiveState();

    showPlayerToast(
      isRefresh
        ? `Reconnexion au flux pour « ${track.title} »…`
        : `Chargement du flux audio pour « ${track.title} »…`,
      false
    );

    const streamUrl = buildStreamUrl(track, isRefresh);
    dom.audioPlayer.volume = state.player.volume / 100;
    dom.audioPlayer.muted = state.player.isMuted;
    dom.audioPlayer.src = streamUrl;

    if (resumeTime > 0) {
      const restorePosition = () => {
        if (requestId !== state.player.streamRequestId) return;
        try {
          if (dom.audioPlayer.seekable && dom.audioPlayer.seekable.length > 0) {
            const maxSeek = dom.audioPlayer.seekable.end(dom.audioPlayer.seekable.length - 1);
            if (resumeTime <= maxSeek) {
              dom.audioPlayer.currentTime = resumeTime;
            }
          }
        } catch (_) {
          // Ignorer si le flux live ne permet pas le saut immédiat
        }
      };
      dom.audioPlayer.addEventListener("canplay", restorePosition, { once: true });
    }

    try {
      await dom.audioPlayer.play();
      if (requestId !== state.player.streamRequestId) return;

      state.player.isLoadingStream = false;
      state.player.hasStreamLoaded = true;
      hidePlayerToast();
      syncPlayerUI();
      syncTrackRowsActiveState();
    } catch (err) {
      if (requestId !== state.player.streamRequestId) return;
      if (err && err.name === "AbortError") return;

      await handleAudioPlaybackFailure(track, requestId);
    }
  }

  function handleTrackCompleted() {
    const { queue, queueIndex } = state.player;
    if (queue.length > 0 && queueIndex + 1 < queue.length) {
      playFromQueue(queueIndex + 1);
      return;
    }

    // Fin de la file : arrêt propre à 0:00
    state.player.isPlaying = false;
    if (dom.audioPlayer) {
      try {
        dom.audioPlayer.currentTime = 0;
      } catch (_) {}
    }
    syncPlayerUI();
    syncTrackRowsActiveState();
  }

  function playTrack(track, queue = null, index = -1) {
    if (!track || !track.id) return;

    if (Array.isArray(queue) && queue.length > 0) {
      state.player.queue = queue.slice();
      state.player.queueIndex =
        index >= 0 && index < queue.length
          ? index
          : state.player.queue.findIndex((t) => String(t.id) === String(track.id));
    } else if (state.player.queue.length === 0) {
      state.player.queue = [track];
      state.player.queueIndex = 0;
    }

    state.player.currentTrack = track;
    loadAndPlayTrack(track);
  }

  function playFromQueue(targetIndex) {
    const { queue } = state.player;
    if (!queue.length) return;
    const safeIndex = ((targetIndex % queue.length) + queue.length) % queue.length;
    playTrack(queue[safeIndex], queue, safeIndex);
  }

  function togglePlayPause() {
    const track = state.player.currentTrack;
    if (!track || !dom.audioPlayer) return;

    // Si le flux est encore en cours d'ouverture, annuler proprement pour nettoyer les processus backend
    if (state.player.isLoadingStream) {
      ++state.player.streamRequestId;
      state.player.isLoadingStream = false;
      state.player.isPlaying = false;
      clearAudioSource();
      hidePlayerToast();
      syncPlayerUI();
      syncTrackRowsActiveState();
      return;
    }

    if (!dom.audioPlayer.paused) {
      dom.audioPlayer.pause();
      return;
    }

    if (dom.audioPlayer.getAttribute("src")) {
      dom.audioPlayer.play().catch(() => {
        loadAndPlayTrack(track, {
          resumeTime: dom.audioPlayer.currentTime || 0,
          isRefresh: true,
        });
      });
    } else {
      loadAndPlayTrack(track);
    }
  }

  function seekToRatio(ratio) {
    const track = state.player.currentTrack;
    if (!track || !dom.audioPlayer) return;
    const duration = getEffectiveDuration();
    const clamped = Math.min(1, Math.max(0, ratio));
    const targetTime = clamped * duration;

    try {
      if (dom.audioPlayer.seekable && dom.audioPlayer.seekable.length > 0) {
        const maxSeekable = dom.audioPlayer.seekable.end(dom.audioPlayer.seekable.length - 1);
        dom.audioPlayer.currentTime = Math.min(targetTime, maxSeekable);
        updateProgressUI(dom.audioPlayer.currentTime);
        return;
      }
    } catch (_) {}

    updateProgressUI();
  }

  function updateProgressUI(overrideCurrentTime = null) {
    const track = state.player.currentTrack;
    if (!track) {
      dom.playerTimeCurrent.textContent = "0:00";
      dom.playerTimeTotal.textContent = "0:00";
      dom.playerProgressFill.style.width = "0%";
      dom.playerProgressBar.setAttribute("aria-valuenow", "0");
      return;
    }

    const duration = getEffectiveDuration();
    const rawCurrent =
      overrideCurrentTime !== null
        ? overrideCurrentTime
        : dom.audioPlayer
        ? dom.audioPlayer.currentTime
        : 0;
    const elapsed = Math.min(duration, Math.max(0, Number(rawCurrent) || 0));
    const percent = Math.min(100, Math.max(0, (elapsed / duration) * 100));

    dom.playerTimeCurrent.textContent = formatDuration(elapsed);
    dom.playerTimeTotal.textContent = formatDuration(duration);
    dom.playerProgressFill.style.width = `${percent.toFixed(2)}%`;
    dom.playerProgressBar.setAttribute("aria-valuenow", String(Math.round(percent)));
  }

  function syncPlayerUI() {
    const { currentTrack, isPlaying, isLoadingStream, queue } = state.player;
    const hasTrack = Boolean(currentTrack);

    dom.playerBar.classList.toggle("is-idle", !hasTrack);
    dom.playerBar.classList.toggle("is-playing", hasTrack && isPlaying);
    dom.playerPlayBtn.classList.toggle("is-loading", hasTrack && isLoadingStream);

    dom.playerPlayBtn.disabled = !hasTrack;
    dom.playerPrevBtn.disabled = !hasTrack || queue.length === 0;
    dom.playerNextBtn.disabled = !hasTrack || queue.length === 0;
    dom.playerLikeBtn.disabled = !hasTrack;

    dom.playerPlayBtn.setAttribute(
      "aria-label",
      isLoadingStream ? "Chargement du flux audio" : isPlaying ? "Mettre en pause" : "Lecture"
    );

    if (hasTrack) {
      dom.playerCover.src = currentTrack.coverSmall || currentTrack.cover || DEFAULT_COVER;
      dom.playerCover.alt = `Pochette de ${currentTrack.title}`;
      dom.playerTitleBtn.textContent = currentTrack.title;
      dom.playerTitleBtn.disabled = !currentTrack.album?.id;
      dom.playerTitleBtn.title = currentTrack.album?.id
        ? `Voir l'album : ${currentTrack.album.title || currentTrack.title}`
        : currentTrack.title;

      dom.playerArtistBtn.textContent = currentTrack.artist?.name || "Artiste inconnu";
      dom.playerArtistBtn.disabled = !currentTrack.artist?.id;
      dom.playerArtistBtn.title = currentTrack.artist?.id
        ? `Voir l'artiste : ${currentTrack.artist.name}`
        : "";

      const liked = isTrackLiked(currentTrack.id);
      dom.playerLikeBtn.classList.toggle("is-liked", liked);
      dom.playerLikeBtn.setAttribute("aria-pressed", String(liked));
      dom.playerLikeBtn.setAttribute(
        "aria-label",
        liked ? "Retirer des favoris" : "Ajouter aux favoris"
      );
    }

    updateProgressUI();
  }

  function syncVolumeUI() {
    const effective = state.player.isMuted ? 0 : state.player.volume;
    dom.playerVolumeSlider.value = String(effective);
    dom.playerVolumeSlider.style.background = `linear-gradient(90deg, var(--accent) ${effective}%, rgba(255,255,255,0.18) ${effective}%)`;
    const isSilent = effective === 0;
    dom.volumeIconHigh.classList.toggle("hidden", isSilent);
    dom.volumeIconMuted.classList.toggle("hidden", !isSilent);

    if (dom.audioPlayer) {
      dom.audioPlayer.volume = state.player.volume / 100;
      dom.audioPlayer.muted = state.player.isMuted;
    }
  }

  function syncTrackRowsActiveState() {
    const activeId = state.player.currentTrack ? String(state.player.currentTrack.id) : null;
    const isPlaying = state.player.isPlaying;

    const rows = dom.mainContent.querySelectorAll(".track-row[data-track-id]");
    rows.forEach((row) => {
      const isActive = Boolean(activeId && row.dataset.trackId === activeId);
      row.classList.toggle("is-active", isActive);
      const eq = row.querySelector(".equalizer");
      if (eq) {
        eq.classList.toggle("is-paused", !isPlaying);
      }
    });
  }

  /* --------------------------------------------------------------------------
   * 9. GESTION DES FAVORIS (localStorage)
   * -------------------------------------------------------------------------- */

  function toggleFavorite(track) {
    if (!track || !track.id) return;
    const key = String(track.id);
    const existingIndex = state.favorites.findIndex((t) => String(t.id) === key);

    if (existingIndex >= 0) {
      state.favorites.splice(existingIndex, 1);
    } else {
      state.favorites.unshift(track);
    }

    saveFavoritesToStorage();
    syncFavoritesBadge();
    syncPlayerUI();

    // Mettre à jour tous les boutons cœur visibles dans la vue courante
    const liked = existingIndex < 0;
    const buttons = dom.mainContent.querySelectorAll(`.like-btn[data-track-id="${CSS.escape(key)}"]`);
    buttons.forEach((btn) => {
      btn.classList.toggle("is-liked", liked);
      btn.setAttribute("aria-pressed", String(liked));
      btn.setAttribute("aria-label", liked ? "Retirer des favoris" : "Ajouter aux favoris");
    });

    // Si on est sur la vue Favoris, rafraîchir proprement la liste
    if (state.view === "favorites") {
      renderFavoritesView();
    }
  }

  function syncFavoritesBadge() {
    dom.sidebarFavCount.textContent = String(state.favorites.length);
  }

  /* --------------------------------------------------------------------------
   * 10. RENDU HTML DES COMPOSANTS RÉUTILISABLES
   * -------------------------------------------------------------------------- */

  function renderHeartSvg() {
    return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path></svg>`;
  }

  function renderPlaySvg(size = 16) {
    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="currentColor" aria-hidden="true"><path d="M8 5.14v14l11-7-11-7z"></path></svg>`;
  }

  function renderTrackListHTML(tracks, queueKey, options = {}) {
    const { showAlbum = true, showCover = true } = options;
    state.currentQueues[queueKey] = tracks;

    const activeId = state.player.currentTrack ? String(state.player.currentTrack.id) : null;
    const pausedClass = state.player.isPlaying ? "" : " is-paused";

    return `
      <div class="track-list">
        ${tracks
          .map((track, idx) => {
            const isActive = Boolean(activeId && String(track.id) === activeId);
            const liked = isTrackLiked(track.id);
            const artistDisabled = track.artist?.id ? "" : "disabled";
            const albumDisabled = track.album?.id ? "" : "disabled";

            return `
              <div
                class="track-row${isActive ? " is-active" : ""}"
                role="button"
                tabindex="0"
                data-action="play-track"
                data-queue-key="${escapeHtml(queueKey)}"
                data-track-index="${idx}"
                data-track-id="${escapeHtml(track.id)}"
              >
                <div class="track-index-cell">
                  <span class="track-num">${idx + 1}</span>
                  <span class="track-row-play-icon">${renderPlaySvg(15)}</span>
                  <span class="equalizer${pausedClass}" aria-hidden="true">
                    <span></span><span></span><span></span><span></span>
                  </span>
                </div>

                ${
                  showCover
                    ? `<img class="track-cover" src="${escapeHtml(track.coverSmall || DEFAULT_COVER)}" alt="" loading="lazy" data-fallback="cover" />`
                    : `<div class="track-cover" style="display:grid;place-items:center;color:var(--text-muted);font-size:0.75rem;">♪</div>`
                }

                <div class="track-main">
                  <div class="track-title">${escapeHtml(track.title)}</div>
                  <button
                    class="track-artist-link"
                    type="button"
                    data-action="open-artist"
                    data-artist-id="${escapeHtml(track.artist?.id || "")}"
                    ${artistDisabled}
                  >
                    ${escapeHtml(track.artist?.name || "Artiste inconnu")}
                  </button>
                </div>

                ${
                  showAlbum
                    ? `<button
                        class="track-album-link"
                        type="button"
                        data-action="open-album"
                        data-album-id="${escapeHtml(track.album?.id || "")}"
                        ${albumDisabled}
                      >${escapeHtml(track.album?.title || "")}</button>`
                    : `<span></span>`
                }

                <button
                  class="like-btn${liked ? " is-liked" : ""}"
                  type="button"
                  data-action="toggle-like"
                  data-queue-key="${escapeHtml(queueKey)}"
                  data-track-index="${idx}"
                  data-track-id="${escapeHtml(track.id)}"
                  aria-pressed="${liked}"
                  aria-label="${liked ? "Retirer des favoris" : "Ajouter aux favoris"}"
                  title="${liked ? "Retirer des favoris" : "Ajouter aux favoris"}"
                >
                  ${renderHeartSvg()}
                </button>

                <span class="track-duration">${escapeHtml(track.durationFormatted)}</span>
              </div>
            `;
          })
          .join("")}
      </div>
    `;
  }

  function renderAlbumGridHTML(albums) {
    return `
      <div class="media-grid">
        ${albums
          .map(
            (album) => `
            <article
              class="media-card"
              role="button"
              tabindex="0"
              data-action="open-album"
              data-album-id="${escapeHtml(album.id)}"
            >
              <div class="media-card-img-wrap">
                <img
                  class="media-card-img"
                  src="${escapeHtml(album.cover || DEFAULT_COVER)}"
                  alt="${escapeHtml(album.title)}"
                  loading="lazy"
                  data-fallback="cover"
                />
                <span class="card-hover-fab" aria-hidden="true">${renderPlaySvg(18)}</span>
              </div>
              <h3 class="media-card-title">${escapeHtml(album.title)}</h3>
              <p class="media-card-sub">${escapeHtml(album.artist?.name || "Artiste")}${album.year ? ` · ${escapeHtml(album.year)}` : ""}</p>
            </article>
          `
          )
          .join("")}
      </div>
    `;
  }

  function renderArtistGridHTML(artists) {
    return `
      <div class="media-grid">
        ${artists
          .map(
            (artist) => `
            <article
              class="media-card is-artist"
              role="button"
              tabindex="0"
              data-action="open-artist"
              data-artist-id="${escapeHtml(artist.id)}"
            >
              <div class="media-card-img-wrap">
                <img
                  class="media-card-img"
                  src="${escapeHtml(artist.picture || DEFAULT_ARTIST_IMG)}"
                  alt="${escapeHtml(artist.name)}"
                  loading="lazy"
                  data-fallback="artist"
                />
                <span class="card-hover-fab" aria-hidden="true">${renderPlaySvg(18)}</span>
              </div>
              <h3 class="media-card-title">${escapeHtml(artist.name)}</h3>
              <p class="media-card-sub">${escapeHtml(formatFans(artist.fans))}</p>
            </article>
          `
          )
          .join("")}
      </div>
    `;
  }

  function renderSkeletonHome() {
    return `
      <div class="skeleton skeleton-hero"></div>
      <div class="skeleton skeleton-title"></div>
      <div class="skeleton skeleton-track"></div>
      <div class="skeleton skeleton-track"></div>
      <div class="skeleton skeleton-track"></div>
      <div class="skeleton skeleton-track"></div>
      <div style="height: 26px;"></div>
      <div class="skeleton skeleton-title"></div>
      <div class="media-grid">
        <div class="skeleton skeleton-card"></div>
        <div class="skeleton skeleton-card"></div>
        <div class="skeleton skeleton-card"></div>
        <div class="skeleton skeleton-card"></div>
        <div class="skeleton skeleton-card"></div>
      </div>
    `;
  }

  function renderSkeletonDetail() {
    return `
      <div class="skeleton skeleton-hero" style="height: 230px;"></div>
      <div class="skeleton skeleton-title"></div>
      <div class="skeleton skeleton-track"></div>
      <div class="skeleton skeleton-track"></div>
      <div class="skeleton skeleton-track"></div>
      <div class="skeleton skeleton-track"></div>
      <div class="skeleton skeleton-track"></div>
    `;
  }

  function renderStatePanel({ isError = false, title, description, showRetry = false, retryAction = "retry" }) {
    const iconSvg = isError
      ? `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`
      : `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>`;

    return `
      <div class="state-panel${isError ? " is-error" : ""} view-fade-in">
        <div class="state-icon">${iconSvg}</div>
        <h2 class="state-title">${escapeHtml(title)}</h2>
        <p class="state-desc">${escapeHtml(description)}</p>
        ${
          showRetry
            ? `<button class="btn-primary" type="button" data-action="${escapeHtml(retryAction)}">Réessayer</button>`
            : ""
        }
      </div>
    `;
  }

  /* --------------------------------------------------------------------------
   * 11. RENDU DES DIFFÉRENTES VUES
   * -------------------------------------------------------------------------- */

  function renderHomeView() {
    state.currentQueues = {};
    const data = state.homeData;
    if (!data) return;

    const filter = state.filter;
    const featured = data.tracks[0] || null;

    let sectionsHtml = "";

    if (filter === "all" && featured) {
      sectionsHtml += `
        <section class="hero-banner">
          <div class="hero-info">
            <span class="hero-eyebrow">N°1 des tendances · ${state.provider === "spotify" ? "Spotify" : "Deezer"}</span>
            <h1 class="hero-title">${escapeHtml(featured.title)}</h1>
            <p class="hero-subtitle">
              Par ${escapeHtml(featured.artist.name)}${featured.album?.title ? ` — extrait de « ${escapeHtml(featured.album.title)} »` : ""}
            </p>
            <div class="hero-actions">
              <button class="btn-primary" type="button" data-action="play-track" data-queue-key="home-tracks" data-track-index="0">
                ${renderPlaySvg(17)}
                Écouter maintenant
              </button>
              ${
                featured.artist?.id
                  ? `<button class="btn-secondary" type="button" data-action="open-artist" data-artist-id="${escapeHtml(featured.artist.id)}">Voir l'artiste</button>`
                  : ""
              }
            </div>
          </div>
          <div class="hero-cover-wrap">
            <img src="${escapeHtml(featured.cover || DEFAULT_COVER)}" alt="${escapeHtml(featured.title)}" data-fallback="cover" />
          </div>
        </section>
      `;
    }

    if ((filter === "all" || filter === "tracks") && data.tracks.length > 0) {
      sectionsHtml += `
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Titres tendance</h2>
            <span class="section-subtitle">${data.tracks.length} morceaux</span>
          </div>
          ${renderTrackListHTML(data.tracks, "home-tracks")}
        </section>
      `;
    }

    if ((filter === "all" || filter === "albums") && data.albums.length > 0) {
      sectionsHtml += `
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Albums populaires</h2>
            <span class="section-subtitle">${data.albums.length} sorties</span>
          </div>
          ${renderAlbumGridHTML(data.albums)}
        </section>
      `;
    }

    if ((filter === "all" || filter === "artists") && data.artists.length > 0) {
      sectionsHtml += `
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Artistes du moment</h2>
            <span class="section-subtitle">${data.artists.length} artistes</span>
          </div>
          ${renderArtistGridHTML(data.artists)}
        </section>
      `;
    }

    if (!sectionsHtml) {
      sectionsHtml = renderStatePanel({
        title: "Aucun contenu disponible",
        description: "Aucun élément tendance n'a été renvoyé pour cette catégorie.",
        showRetry: true,
        retryAction: "retry-home",
      });
    }

    dom.mainContent.innerHTML = `<div class="view-fade-in">${sectionsHtml}</div>`;
  }

  function renderSearchView() {
    state.currentQueues = {};
    const data = state.searchData;

    if (!state.searchQuery.trim()) {
      if (state.homeData) {
        renderHomeView();
      } else {
        loadHome();
      }
      return;
    }

    if (!data) return;

    const filter = state.filter;
    const showTracks = (filter === "all" || filter === "tracks") && data.tracks.length > 0;
    const showAlbums = (filter === "all" || filter === "albums") && data.albums.length > 0;
    const showArtists = (filter === "all" || filter === "artists") && data.artists.length > 0;

    if (!showTracks && !showAlbums && !showArtists) {
      dom.mainContent.innerHTML = renderStatePanel({
        title: `Aucun résultat pour « ${data.query} »`,
        description: "Essayez un autre mot-clé ou changez l'onglet de filtrage.",
      });
      return;
    }

    let html = `
      <div class="section-header" style="margin-bottom: 22px;">
        <h1 class="section-title">Résultats pour « ${escapeHtml(data.query)} »</h1>
      </div>
    `;

    if (showTracks) {
      html += `
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Titres</h2>
            <span class="section-subtitle">${data.tracks.length} résultats</span>
          </div>
          ${renderTrackListHTML(data.tracks, "search-tracks")}
        </section>
      `;
    }

    if (showAlbums) {
      html += `
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Albums</h2>
            <span class="section-subtitle">${data.albums.length} résultats</span>
          </div>
          ${renderAlbumGridHTML(data.albums)}
        </section>
      `;
    }

    if (showArtists) {
      html += `
        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Artistes</h2>
            <span class="section-subtitle">${data.artists.length} résultats</span>
          </div>
          ${renderArtistGridHTML(data.artists)}
        </section>
      `;
    }

    dom.mainContent.innerHTML = `<div class="view-fade-in">${html}</div>`;
  }

  function renderFavoritesView() {
    state.currentQueues = {};
    const query = state.searchQuery.trim().toLowerCase();
    const filtered = query
      ? state.favorites.filter(
          (t) =>
            t.title.toLowerCase().includes(query) ||
            (t.artist?.name || "").toLowerCase().includes(query) ||
            (t.album?.title || "").toLowerCase().includes(query)
        )
      : state.favorites;

    if (state.favorites.length === 0) {
      dom.mainContent.innerHTML = renderStatePanel({
        title: "Aucun titre dans vos favoris",
        description:
          "Cliquez sur l'icône cœur à côté d'un titre ou dans le lecteur pour l'enregistrer ici.",
      });
      return;
    }

    if (filtered.length === 0) {
      dom.mainContent.innerHTML = renderStatePanel({
        title: `Aucun favori correspondant à « ${state.searchQuery.trim()} »`,
        description: "Effacez la recherche pour afficher tous vos titres favoris.",
      });
      return;
    }

    const headerAction = `
      <button class="btn-primary" type="button" data-action="play-track" data-queue-key="favorites-tracks" data-track-index="0">
        ${renderPlaySvg(17)}
        Tout lire
      </button>
    `;

    dom.mainContent.innerHTML = `
      <div class="view-fade-in">
        <section class="section-block">
          <div class="section-header" style="align-items: center;">
            <div>
              <h1 class="section-title">Vos titres favoris</h1>
              <span class="section-subtitle">${filtered.length} ${filtered.length > 1 ? "titres sauvegardés" : "titre sauvegardé"}</span>
            </div>
            ${headerAction}
          </div>
          ${renderTrackListHTML(filtered, "favorites-tracks")}
        </section>
      </div>
    `;
  }

  function renderAlbumDetailView(album) {
    state.currentQueues = {};
    const totalSeconds = album.tracks.reduce((sum, t) => sum + (Number(t.duration) || 0), 0);
    const totalFormatted = totalSeconds > 0 ? `${Math.round(totalSeconds / 60)} min` : "";

    dom.mainContent.innerHTML = `
      <div class="view-fade-in">
        <button class="btn-back" type="button" data-action="go-back">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="15 18 9 12 15 6"></polyline>
          </svg>
          Retour
        </button>

        <header class="detail-header">
          <img
            class="detail-cover"
            src="${escapeHtml(album.coverBig || album.cover || DEFAULT_COVER)}"
            alt="${escapeHtml(album.title)}"
            data-fallback="cover"
          />
          <div class="detail-meta">
            <span class="detail-type">Album</span>
            <h1 class="detail-title">${escapeHtml(album.title)}</h1>
            <div class="detail-stats">
              <button
                class="detail-artist-btn"
                type="button"
                data-action="open-artist"
                data-artist-id="${escapeHtml(album.artist?.id || "")}"
                ${album.artist?.id ? "" : "disabled"}
              >
                ${escapeHtml(album.artist?.name || "Artiste inconnu")}
              </button>
              ${album.year ? `<span class="detail-dot">•</span><span>${escapeHtml(album.year)}</span>` : ""}
              <span class="detail-dot">•</span>
              <span>${album.nbTracks || album.tracks.length} titres</span>
              ${totalFormatted ? `<span class="detail-dot">•</span><span>${escapeHtml(totalFormatted)}</span>` : ""}
            </div>

            ${
              album.tracks.length > 0
                ? `<button class="btn-primary" type="button" data-action="play-track" data-queue-key="album-tracks" data-track-index="0">
                    ${renderPlaySvg(17)}
                    Tout lire
                  </button>`
                : ""
            }
          </div>
        </header>

        <section class="section-block">
          <div class="section-header">
            <h2 class="section-title">Tracklist</h2>
          </div>
          ${
            album.tracks.length > 0
              ? renderTrackListHTML(album.tracks, "album-tracks", { showAlbum: false, showCover: false })
              : renderStatePanel({
                  title: "Aucun titre trouvé",
                  description: "Cet album ne contient aucune piste exploitable.",
                })
          }
        </section>
      </div>
    `;
  }

  function renderArtistDetailView({ artist, topTracks, albums }) {
    state.currentQueues = {};

    dom.mainContent.innerHTML = `
      <div class="view-fade-in">
        <button class="btn-back" type="button" data-action="go-back">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="15 18 9 12 15 6"></polyline>
          </svg>
          Retour
        </button>

        <header class="detail-header">
          <img
            class="detail-cover is-artist"
            src="${escapeHtml(artist.pictureBig || artist.picture || DEFAULT_ARTIST_IMG)}"
            alt="${escapeHtml(artist.name)}"
            data-fallback="artist"
          />
          <div class="detail-meta">
            <span class="detail-type">Artiste</span>
            <h1 class="detail-title">${escapeHtml(artist.name)}</h1>
            <div class="detail-stats">
              <span>${escapeHtml(formatFans(artist.fans))}</span>
              ${artist.nbAlbums > 0 ? `<span class="detail-dot">•</span><span>${artist.nbAlbums} albums</span>` : ""}
            </div>

            ${
              topTracks.length > 0
                ? `<button class="btn-primary" type="button" data-action="play-track" data-queue-key="artist-top-tracks" data-track-index="0">
                    ${renderPlaySvg(17)}
                    Écouter les top titres
                  </button>`
                : ""
            }
          </div>
        </header>

        ${
          topTracks.length > 0
            ? `<section class="section-block">
                <div class="section-header">
                  <h2 class="section-title">Top titres</h2>
                  <span class="section-subtitle">${topTracks.length} morceaux</span>
                </div>
                ${renderTrackListHTML(topTracks, "artist-top-tracks")}
              </section>`
            : ""
        }

        ${
          albums.length > 0
            ? `<section class="section-block">
                <div class="section-header">
                  <h2 class="section-title">Discographie</h2>
                  <span class="section-subtitle">${albums.length} sorties</span>
                </div>
                ${renderAlbumGridHTML(albums)}
              </section>`
            : ""
        }
      </div>
    `;
  }

  /* --------------------------------------------------------------------------
   * 12. NAVIGATION & CHARGEMENTS ASYNCHRONES
   * -------------------------------------------------------------------------- */

  function syncNavigationChrome() {
    // Sidebar active item
    const activeNav =
      state.view === "favorites"
        ? "favorites"
        : state.view === "search"
        ? "search"
        : state.view === "home"
        ? "home"
        : null;

    dom.navItems.forEach((btn) => {
      btn.classList.toggle("active", Boolean(activeNav && btn.dataset.nav === activeNav));
    });

    // Onglets de filtre rapides
    dom.filterTabs.forEach((tab) => {
      const isSelected =
        state.view === "favorites"
          ? tab.dataset.filter === "favorites"
          : tab.dataset.filter === state.filter;
      tab.classList.toggle("active", isSelected);
      tab.setAttribute("aria-selected", String(isSelected));
    });
  }

  function pushHistorySnapshot() {
    state.history.push({
      view: state.view,
      filter: state.filter,
      searchQuery: state.searchQuery,
      detailData: state.detailData,
    });
    if (state.history.length > 30) {
      state.history.shift();
    }
  }

  function goBack() {
    const prev = state.history.pop();
    if (!prev) {
      navigateHome();
      return;
    }

    state.view = prev.view;
    state.filter = prev.filter;
    state.searchQuery = prev.searchQuery;
    state.detailData = prev.detailData;

    dom.searchInput.value = state.searchQuery;
    dom.searchClearBtn.classList.toggle("hidden", !state.searchQuery.trim());
    syncNavigationChrome();

    if (prev.view === "album" && prev.detailData?.data) {
      renderAlbumDetailView(prev.detailData.data);
    } else if (prev.view === "artist" && prev.detailData?.data) {
      renderArtistDetailView(prev.detailData.data);
    } else if (prev.view === "favorites") {
      renderFavoritesView();
    } else if (prev.view === "search" && state.searchData) {
      renderSearchView();
    } else if (state.homeData) {
      renderHomeView();
    } else {
      loadHome();
    }

    dom.mainContent.scrollTop = 0;
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function loadHome() {
    const token = ++state.requestCounter;
    state.view = "home";
    syncNavigationChrome();
    dom.mainContent.innerHTML = renderSkeletonHome();

    try {
      const data = await MusicAPI.getHomeTrending();
      if (token !== state.requestCounter) return;
      state.homeData = data;
      renderHomeView();
    } catch (err) {
      if (token !== state.requestCounter) return;
      dom.mainContent.innerHTML = renderStatePanel({
        isError: true,
        title: "Impossible de charger les tendances",
        description: err?.message || "Une erreur réseau est survenue.",
        showRetry: true,
        retryAction: "retry-home",
      });
    }
  }

  function navigateHome() {
    state.view = "home";
    state.detailData = null;
    if (state.filter === "favorites") {
      state.filter = "all";
    }
    syncNavigationChrome();

    if (state.searchQuery.trim()) {
      state.searchQuery = "";
      dom.searchInput.value = "";
      dom.searchClearBtn.classList.add("hidden");
    }

    if (state.homeData) {
      renderHomeView();
    } else {
      loadHome();
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function runSearch(query) {
    const trimmed = query.trim();
    if (!trimmed) {
      if (state.view === "favorites") {
        renderFavoritesView();
      } else {
        navigateHome();
      }
      return;
    }

    if (state.view === "favorites") {
      renderFavoritesView();
      return;
    }

    const token = ++state.requestCounter;
    state.view = "search";
    if (state.filter === "favorites") {
      state.filter = "all";
    }
    syncNavigationChrome();
    dom.mainContent.innerHTML = renderSkeletonHome();

    try {
      const result = await MusicAPI.search(trimmed, state.filter);
      if (token !== state.requestCounter) return;
      state.searchData = result;
      renderSearchView();
    } catch (err) {
      if (token !== state.requestCounter) return;
      dom.mainContent.innerHTML = renderStatePanel({
        isError: true,
        title: "Erreur lors de la recherche",
        description: err?.message || "Impossible de récupérer les résultats.",
        showRetry: true,
        retryAction: "retry-search",
      });
    }
  }

  async function openAlbumDetail(albumId) {
    if (!albumId) return;
    pushHistorySnapshot();

    const token = ++state.requestCounter;
    state.view = "album";
    state.detailData = { type: "album", id: albumId, data: null };
    syncNavigationChrome();
    dom.mainContent.innerHTML = renderSkeletonDetail();
    window.scrollTo({ top: 0, behavior: "smooth" });

    try {
      const album = await MusicAPI.getAlbumDetail(albumId);
      if (token !== state.requestCounter) return;
      state.detailData = { type: "album", id: albumId, data: album };
      renderAlbumDetailView(album);
    } catch (err) {
      if (token !== state.requestCounter) return;
      dom.mainContent.innerHTML = `
        <button class="btn-back" type="button" data-action="go-back">Retour</button>
        ${renderStatePanel({
          isError: true,
          title: "Impossible d'ouvrir l'album",
          description: err?.message || "Une erreur est survenue lors du chargement.",
          showRetry: true,
          retryAction: "retry-detail",
        })}
      `;
    }
  }

  async function openArtistDetail(artistId) {
    if (!artistId) return;
    pushHistorySnapshot();

    const token = ++state.requestCounter;
    state.view = "artist";
    state.detailData = { type: "artist", id: artistId, data: null };
    syncNavigationChrome();
    dom.mainContent.innerHTML = renderSkeletonDetail();
    window.scrollTo({ top: 0, behavior: "smooth" });

    try {
      const artistPayload = await MusicAPI.getArtistDetail(artistId);
      if (token !== state.requestCounter) return;
      state.detailData = { type: "artist", id: artistId, data: artistPayload };
      renderArtistDetailView(artistPayload);
    } catch (err) {
      if (token !== state.requestCounter) return;
      dom.mainContent.innerHTML = `
        <button class="btn-back" type="button" data-action="go-back">Retour</button>
        ${renderStatePanel({
          isError: true,
          title: "Impossible d'ouvrir l'artiste",
          description: err?.message || "Une erreur est survenue lors du chargement.",
          showRetry: true,
          retryAction: "retry-detail",
        })}
      `;
    }
  }

  function openFavoritesView() {
    state.view = "favorites";
    state.filter = "favorites";
    syncNavigationChrome();
    renderFavoritesView();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /* --------------------------------------------------------------------------
   * 13. GESTION DES ÉVÉNEMENTS (DÉLÉGATION & INTERACTIONS)
   * -------------------------------------------------------------------------- */

  function closeMobileSidebar() {
    dom.sidebar.classList.remove("is-open");
    dom.sidebarBackdrop.classList.remove("is-visible");
  }

  function openMobileSidebar() {
    dom.sidebar.classList.add("is-open");
    dom.sidebarBackdrop.classList.add("is-visible");
  }

  function bindEvents() {
    // Menu latéral mobile
    dom.sidebarOpenBtn.addEventListener("click", openMobileSidebar);
    dom.sidebarCloseBtn.addEventListener("click", closeMobileSidebar);
    dom.sidebarBackdrop.addEventListener("click", closeMobileSidebar);

    // Logo -> Accueil
    dom.brandHomeBtn.addEventListener("click", () => {
      closeMobileSidebar();
      navigateHome();
    });

    // Navigation Sidebar
    dom.navItems.forEach((btn) => {
      btn.addEventListener("click", () => {
        closeMobileSidebar();
        const target = btn.dataset.nav;
        if (target === "home") {
          navigateHome();
        } else if (target === "search") {
          if (state.view === "favorites") {
            state.filter = "all";
            navigateHome();
          }
          dom.searchInput.focus();
        } else if (target === "favorites") {
          openFavoritesView();
        }
      });
    });

    // Barre de recherche avec debounce (350 ms)
    dom.searchInput.addEventListener("input", () => {
      const value = dom.searchInput.value;
      state.searchQuery = value;
      dom.searchClearBtn.classList.toggle("hidden", !value.trim());

      clearTimeout(state.searchDebounceTimer);
      state.searchDebounceTimer = setTimeout(() => {
        runSearch(value);
      }, CONFIG.SEARCH_DEBOUNCE_MS);
    });

    // Bouton effacer la recherche
    dom.searchClearBtn.addEventListener("click", () => {
      clearTimeout(state.searchDebounceTimer);
      state.searchQuery = "";
      dom.searchInput.value = "";
      dom.searchClearBtn.classList.add("hidden");
      dom.searchInput.focus();

      if (state.view === "favorites") {
        renderFavoritesView();
      } else {
        navigateHome();
      }
    });

    // Onglets de filtrage rapide
    dom.filterTabs.forEach((tab) => {
      tab.addEventListener("click", () => {
        const nextFilter = tab.dataset.filter;
        if (nextFilter === "favorites") {
          openFavoritesView();
          return;
        }

        state.filter = nextFilter;
        syncNavigationChrome();

        if (state.searchQuery.trim()) {
          runSearch(state.searchQuery);
        } else {
          state.view = "home";
          syncNavigationChrome();
          if (state.homeData) {
            renderHomeView();
          } else {
            loadHome();
          }
        }
      });
    });

    // Délégation des clics dans le contenu principal
    dom.mainContent.addEventListener("click", (event) => {
      const actionEl = event.target.closest("[data-action]");
      if (!actionEl) return;

      const action = actionEl.dataset.action;

      if (action === "toggle-like") {
        event.stopPropagation();
        const queue = state.currentQueues[actionEl.dataset.queueKey] || [];
        const idx = Number(actionEl.dataset.trackIndex);
        if (queue[idx]) {
          toggleFavorite(queue[idx]);
        }
        return;
      }

      if (action === "open-artist") {
        event.stopPropagation();
        openArtistDetail(actionEl.dataset.artistId);
        return;
      }

      if (action === "open-album") {
        event.stopPropagation();
        openAlbumDetail(actionEl.dataset.albumId);
        return;
      }

      if (action === "play-track") {
        const queue = state.currentQueues[actionEl.dataset.queueKey] || [];
        const idx = Number(actionEl.dataset.trackIndex);
        if (queue[idx]) {
          playTrack(queue[idx], queue, idx);
        }
        return;
      }

      if (action === "go-back") {
        goBack();
        return;
      }

      if (action === "retry-home") {
        loadHome();
        return;
      }

      if (action === "retry-search") {
        runSearch(state.searchQuery);
        return;
      }

      if (action === "retry-detail" && state.detailData) {
        const { type, id } = state.detailData;
        state.history.pop();
        if (type === "album") openAlbumDetail(id);
        if (type === "artist") openArtistDetail(id);
      }
    });

    // Accessibilité clavier sur les lignes/cartes cliquables
    dom.mainContent.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const target = event.target;
      if (target.matches("[data-action][role='button']")) {
        event.preventDefault();
        target.click();
      }
    });

    // Contrôles du lecteur du bas
    dom.playerPlayBtn.addEventListener("click", togglePlayPause);

    dom.playerPrevBtn.addEventListener("click", () => {
      if (!state.player.queue.length) return;
      playFromQueue(state.player.queueIndex - 1);
    });

    dom.playerNextBtn.addEventListener("click", () => {
      if (!state.player.queue.length) return;
      playFromQueue(state.player.queueIndex + 1);
    });

    dom.playerLikeBtn.addEventListener("click", () => {
      if (state.player.currentTrack) {
        toggleFavorite(state.player.currentTrack);
      }
    });

    dom.playerTitleBtn.addEventListener("click", () => {
      const albumId = state.player.currentTrack?.album?.id;
      if (albumId) openAlbumDetail(albumId);
    });

    dom.playerArtistBtn.addEventListener("click", () => {
      const artistId = state.player.currentTrack?.artist?.id;
      if (artistId) openArtistDetail(artistId);
    });

    // Barre de progression interactive (clic + glisser)
    const getRatioFromPointer = (clientX) => {
      const rect = dom.playerProgressBar.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      return (clientX - rect.left) / rect.width;
    };

    dom.playerProgressBar.addEventListener("pointerdown", (event) => {
      if (!state.player.currentTrack) return;
      state.player.isDraggingProgress = true;
      dom.playerProgressBar.classList.add("is-dragging");
      dom.playerProgressBar.setPointerCapture(event.pointerId);
      seekToRatio(getRatioFromPointer(event.clientX));
    });

    dom.playerProgressBar.addEventListener("pointermove", (event) => {
      if (!state.player.isDraggingProgress) return;
      seekToRatio(getRatioFromPointer(event.clientX));
    });

    const endProgressDrag = () => {
      if (!state.player.isDraggingProgress) return;
      state.player.isDraggingProgress = false;
      dom.playerProgressBar.classList.remove("is-dragging");
    };

    dom.playerProgressBar.addEventListener("pointerup", endProgressDrag);
    dom.playerProgressBar.addEventListener("pointercancel", endProgressDrag);

    dom.playerProgressBar.addEventListener("keydown", (event) => {
      const track = state.player.currentTrack;
      if (!track || !dom.audioPlayer) return;
      const duration = getEffectiveDuration();
      const current = dom.audioPlayer.currentTime || 0;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        seekToRatio((current + 5) / duration);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        seekToRatio((current - 5) / duration);
      }
    });

    // Fermeture manuelle du toast d'état/erreur
    if (dom.playerToastClose) {
      dom.playerToastClose.addEventListener("click", hidePlayerToast);
    }

    // Événements réels de l'élément <audio>
    if (dom.audioPlayer) {
      dom.audioPlayer.addEventListener("loadedmetadata", () => {
        updateProgressUI();
      });

      dom.audioPlayer.addEventListener("durationchange", () => {
        updateProgressUI();
      });

      dom.audioPlayer.addEventListener("timeupdate", () => {
        if (!state.player.isDraggingProgress) {
          updateProgressUI();
        }
      });

      dom.audioPlayer.addEventListener("play", () => {
        state.player.isPlaying = true;
        state.player.isLoadingStream = false;
        state.player.hasStreamLoaded = true;
        hidePlayerToast();
        syncPlayerUI();
        syncTrackRowsActiveState();
      });

      dom.audioPlayer.addEventListener("pause", () => {
        if (!state.player.isLoadingStream) {
          state.player.isPlaying = false;
          syncPlayerUI();
          syncTrackRowsActiveState();
        }
      });

      dom.audioPlayer.addEventListener("ended", () => {
        handleTrackCompleted();
      });

      dom.audioPlayer.addEventListener("error", () => {
        const track = state.player.currentTrack;
        if (!track || !dom.audioPlayer.getAttribute("src")) {
          return;
        }
        handleAudioPlaybackFailure(track, state.player.streamRequestId);
      });
    }

    // Contrôle de volume visuel
    dom.playerVolumeSlider.addEventListener("input", () => {
      const val = Number(dom.playerVolumeSlider.value);
      state.player.volume = val;
      state.player.isMuted = val === 0;
      saveVolumeToStorage(val);
      syncVolumeUI();
    });

    dom.playerMuteBtn.addEventListener("click", () => {
      if (state.player.isMuted || state.player.volume === 0) {
        state.player.isMuted = false;
        if (state.player.volume === 0) {
          state.player.volume = 60;
          saveVolumeToStorage(60);
        }
      } else {
        state.player.isMuted = true;
      }
      syncVolumeUI();
    });

    // Raccourci espace pour Play/Pause hors champs interactifs
    document.addEventListener("keydown", (event) => {
      if (event.code !== "Space") return;
      const tag = event.target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "BUTTON" || event.target?.getAttribute("role") === "slider") {
        return;
      }
      if (state.player.currentTrack) {
        event.preventDefault();
        togglePlayPause();
      }
    });

    // Image de secours globale (capture phase car "error" sur <img> ne remonte pas)
    document.addEventListener(
      "error",
      (event) => {
        const img = event.target;
        if (!img || img.tagName !== "IMG" || img.dataset.fallbackApplied) return;
        img.dataset.fallbackApplied = "1";
        img.src = img.dataset.fallback === "artist" ? DEFAULT_ARTIST_IMG : DEFAULT_COVER;
      },
      true
    );
  }

  /* --------------------------------------------------------------------------
   * 14. INITIALISATION
   * -------------------------------------------------------------------------- */
  function initProviderBadges() {
    const isSpotify = state.provider === "spotify";
    const label = isSpotify ? "Spotify API" : "Deezer API";
    dom.sidebarProviderLabel.textContent = label;
    dom.playerProviderBadge.textContent = label;
    dom.playerProviderBadge.classList.toggle("is-spotify", isSpotify);
    dom.playerProviderBadge.classList.toggle("is-deezer", !isSpotify);
  }

  function init() {
    initProviderBadges();
    syncFavoritesBadge();
    syncVolumeUI();
    syncPlayerUI();
    bindEvents();
    loadHome();
  }

  document.addEventListener("DOMContentLoaded", init);
})();
