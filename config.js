/**
 * ============================================================================
 * CONFIGURATION GLOBALE — ApploMusic
 * ============================================================================
 * Ce fichier centralise les paramètres de l'application et les identifiants
 * d'API. Il doit être chargé AVANT app.js dans index.html.
 *
 * ARCHITECTURE HYBRIDE :
 * - Par défaut (clés Spotify vides), l'application utilise l'API publique Deezer
 *   via JSONP. Aucune clé API ni serveur local n'est nécessaire : ouvrez
 *   simplement index.html dans votre navigateur.
 * - Si vous renseignez SPOTIFY_CLIENT_ID et SPOTIFY_CLIENT_SECRET ci-dessous,
 *   l'application bascule automatiquement sur le Spotify Client Credentials Flow
 *   et interroge l'API officielle Spotify (https://api.spotify.com/v1).
 */

window.APP_CONFIG = {
  /**
   * Fournisseur utilisé lorsque les identifiants Spotify ne sont pas définis.
   * Valeur par défaut : "deezer"
   */
  DEFAULT_PROVIDER: "deezer",

  /**
   * Identifiants Spotify Developer (https://developer.spotify.com/dashboard)
   * Laissez ces deux chaînes vides pour utiliser Deezer sans configuration.
   */
  SPOTIFY_CLIENT_ID: "",
  SPOTIFY_CLIENT_SECRET: "",

  /**
   * Marché utilisé pour certaines requêtes Spotify (ex. Top titres d'un artiste).
   */
  SPOTIFY_MARKET: "FR",

  /**
   * URLs de base des APIs distantes et du backend audio local.
   */
  DEEZER_API_BASE: "https://api.deezer.com",
  SPOTIFY_AUTH_URL: "https://accounts.spotify.com/api/token",
  SPOTIFY_API_BASE: "https://api.spotify.com/v1",
  BACKEND_API_BASE: "https://applomusic.onrender.com",

  /**
   * Délai d'anti-rebond (debounce) de la barre de recherche en millisecondes.
   */
  SEARCH_DEBOUNCE_MS: 350,

  /**
   * Délai maximal d'attente pour une requête réseau (JSONP / Fetch) en ms.
   */
  REQUEST_TIMEOUT_MS: 10000,

  /**
   * Clés de persistance localStorage.
   */
  STORAGE_KEYS: {
    FAVORITES: "applomusic_favorites_v1",
    VOLUME: "applomusic_volume_v1",
  },
};
