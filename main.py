"""
Backend local FastAPI + yt_dlp (module Python) + ffmpeg + cache partagé JSONBin
pour ApploMusic.

Lancement : python -m fastapi dev main.py
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import subprocess
import threading
import time
import unicodedata
from contextlib import asynccontextmanager
from typing import Any

import httpx
import yt_dlp
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse

CACHE_FILE = "youtube_cache.json"
JSONBIN_URL_TEMPLATE = "https://api.jsonbin.io/v3/b/{bin_id}"

MAX_DURATION_DIFF_SECONDS = 10.0
MIN_MATCH_SCORE = 60.0
FIRST_CHUNK_SIZE = 2048
STREAM_CHUNK_SIZE = 8192

UNWANTED_VARIANT_KEYWORDS = (
    "remix", "cover", "karaoke", "instrumental", "live", "slowed", "reverb",
    "nightcore", "8d", "mashup", "parody", "parodie", "reaction", "tutorial",
    "tuto", "piano", "guitar", "acoustic", "acoustique", "teaser", "trailer",
    "sped up", "speed up",
)

POSITIVE_AUDIO_KEYWORDS = (
    "official audio", "audio", "topic", "vevo", "official visualizer", "lyrics",
)

ACTIVE_PIPELINES = set()
RECENT_ERRORS = {}

JSONBIN_BIN_ID = os.environ.get("JSONBIN_BIN_ID", "").strip()
JSONBIN_KEY = os.environ.get("JSONBIN_KEY", "").strip()

# Le proxy yt-dlp doit utiliser http://, pas https://
PROXY_URL = "http://several-sensors-flags-common.trycloudflare.com"


def load_local_cache() -> dict[str, str]:
    if not os.path.isfile(CACHE_FILE):
        return {}
    try:
        with open(CACHE_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
            if isinstance(data, dict):
                return {str(k): str(v) for k, v in data.items()}
    except Exception:
        pass
    return {}


def save_local_cache(cache: dict[str, str]) -> None:
    try:
        with open(CACHE_FILE, "w", encoding="utf-8") as f:
            json.dump(cache, f, ensure_ascii=False, indent=2)
    except Exception:
        pass


def load_remote_cache() -> dict[str, str]:
    if not JSONBIN_BIN_ID or not JSONBIN_KEY:
        return {}
    try:
        url = JSONBIN_URL_TEMPLATE.format(bin_id=JSONBIN_BIN_ID) + "/latest"
        headers = {"X-Master-Key": JSONBIN_KEY}
        resp = httpx.get(url, headers=headers, timeout=10.0)
        if resp.status_code != 200:
            print(f"[JSONBIN] load status={resp.status_code}")
            return {}
        payload = resp.json()
        record = payload.get("record")
        if isinstance(record, dict):
            return {str(k): str(v) for k, v in record.items() if k != "init"}
    except Exception as exc:
        print(f"[JSONBIN] load error: {exc}")
    return {}


def save_remote_cache(cache: dict[str, str]) -> None:
    if not JSONBIN_BIN_ID or not JSONBIN_KEY:
        return
    try:
        url = JSONBIN_URL_TEMPLATE.format(bin_id=JSONBIN_BIN_ID)
        headers = {
            "X-Master-Key": JSONBIN_KEY,
            "Content-Type": "application/json",
        }
        resp = httpx.put(url, headers=headers, json=cache, timeout=10.0)
        if resp.status_code != 200:
            print(f"[JSONBIN] save status={resp.status_code}")
    except Exception as exc:
        print(f"[JSONBIN] save error: {exc}")


CACHE = {}
if JSONBIN_BIN_ID and JSONBIN_KEY:
    CACHE = load_remote_cache()
if not CACHE:
    CACHE = load_local_cache()


def cache_key(artist: str, title: str) -> str:
    return f"{artist.strip().lower()} - {title.strip().lower()}"


def get_cached_url(artist: str, title: str) -> str | None:
    return CACHE.get(cache_key(artist, title))


def set_cached_url(artist: str, title: str, video_url: str) -> None:
    CACHE[cache_key(artist, title)] = video_url
    if JSONBIN_BIN_ID and JSONBIN_KEY:
        save_remote_cache(CACHE)
    else:
        save_local_cache(CACHE)


def resolve_ffmpeg_path():
    in_path = shutil.which("ffmpeg")
    if in_path:
        return in_path
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if local_app_data:
        winget_link = os.path.join(local_app_data, "Microsoft", "WinGet", "Links", "ffmpeg.exe")
        if os.path.isfile(winget_link):
            return winget_link
        winget_packages = os.path.join(local_app_data, "Microsoft", "WinGet", "Packages")
        if os.path.isdir(winget_packages):
            for root, _dirs, files in os.walk(winget_packages):
                if "ffmpeg.exe" in files:
                    return os.path.join(root, "ffmpeg.exe")
    for path in [r"C:\ffmpeg\bin\ffmpeg.exe"]:
        if os.path.isfile(path):
            return path
    return None


def record_error(artist, title, duration, status_code, detail):
    now = time.monotonic()
    for k in [k for k, (ts, _sc, _msg) in RECENT_ERRORS.items() if now - ts > 30.0]:
        RECENT_ERRORS.pop(k, None)
    key = (artist.strip().lower(), title.strip().lower(), int(round(duration)))
    RECENT_ERRORS[key] = (now, status_code, detail)


def terminate_process_tree(proc):
    if proc is None:
        return
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        if stream is not None:
            try:
                stream.close()
            except OSError:
                pass
    if proc.poll() is not None:
        return
    if os.name == "nt":
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                           capture_output=True, timeout=5, check=False, creationflags=creationflags)
        except Exception:
            pass
    if proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=1.0)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=1.0)
            except Exception:
                pass


def terminate_pipeline(yt_proc, ff_proc):
    if yt_proc is not None and ff_proc is not None:
        ACTIVE_PIPELINES.discard((yt_proc, ff_proc))
    terminate_process_tree(ff_proc)
    terminate_process_tree(yt_proc)


@asynccontextmanager
async def lifespan(_app):
    yield
    for yt_proc, ff_proc in list(ACTIVE_PIPELINES):
        terminate_pipeline(yt_proc, ff_proc)


app = FastAPI(title="ApploMusic Streaming", version="6.0.2", lifespan=lifespan)
app.add_middleware(CORSMiddleware, allow_origins=["*"], allow_credentials=False,
                   allow_methods=["*"], allow_headers=["*"])


def normalize_text(value):
    if not value:
        return ""
    decomposed = unicodedata.normalize("NFKD", value)
    without_accents = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    lowered = without_accents.lower()
    cleaned = re.sub(r"[^a-z0-9]+", " ", lowered)
    return re.sub(r"\s+", " ", cleaned).strip()


def strip_title_decorations(title):
    stripped = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", title)
    stripped = re.split(r"\s+-\s+", stripped, maxsplit=1)[0]
    return normalize_text(stripped)


def tokenize(norm_text):
    return [tok for tok in norm_text.split() if len(tok) >= 2]


def token_overlap_ratio(needle_tokens, haystack_tokens):
    if not needle_tokens:
        return 0.0
    return sum(1 for tok in needle_tokens if tok in haystack_tokens) / len(needle_tokens)


def score_candidate(entry, artist, title, target_duration):
    raw_duration = entry.get("duration")
    if raw_duration is None:
        return None
    try:
        entry_duration = float(raw_duration)
    except (TypeError, ValueError):
        return None
    duration_diff = abs(entry_duration - target_duration)
    if duration_diff > MAX_DURATION_DIFF_SECONDS:
        return None
    video_title_raw = str(entry.get("title") or "")
    channel_raw = str(entry.get("channel") or entry.get("uploader") or "")
    norm_video_title = normalize_text(video_title_raw)
    norm_channel = normalize_text(channel_raw)
    combined = f"{norm_video_title} {norm_channel}".strip()
    combined_tokens = set(tokenize(combined))
    norm_artist = normalize_text(artist)
    norm_title = normalize_text(title)
    norm_core_title = strip_title_decorations(title)
    artist_in_text = bool(norm_artist and norm_artist in combined)
    title_in_text = bool(norm_title and norm_title in norm_video_title)
    core_title_in_text = bool(norm_core_title and len(norm_core_title) >= 3 and norm_core_title in norm_video_title)
    if not (artist_in_text or title_in_text or core_title_in_text):
        return None
    artist_overlap = token_overlap_ratio(tokenize(norm_artist), combined_tokens)
    title_overlap = token_overlap_ratio(tokenize(norm_core_title or norm_title), combined_tokens)
    score = max(0.0, 25.0 - (duration_diff * 2.5))
    if title_in_text:
        score += 45.0
    elif core_title_in_text:
        score += 36.0
    elif title_overlap >= 0.6:
        score += 25.0 * title_overlap
    if artist_in_text:
        score += 30.0
    elif artist_overlap >= 0.6:
        score += 18.0 * artist_overlap
    if any(kw in combined for kw in POSITIVE_AUDIO_KEYWORDS):
        score += 10.0
    if norm_artist and norm_artist in norm_channel:
        score += 6.0
    requested_text = f"{norm_title} {norm_artist}"
    for variant in UNWANTED_VARIANT_KEYWORDS:
        if variant in norm_video_title and variant not in requested_text:
            score -= 50.0
            break
    return round(score, 2)


def search_matching_video_sync(artist, title, duration):
    search_query = f"ytsearch3:{artist} {title} audio".strip()
    ydl_opts = {
        "quiet": True, "no_warnings": True, "extract_flat": True,
        "skip_download": True, "noplaylist": True, "ignoreerrors": True, "cachedir": False,
        "proxy": PROXY_URL,
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            payload = ydl.extract_info(search_query, download=False)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Erreur recherche YouTube : {exc}") from exc
    entries = (payload or {}).get("entries") or []
    if not entries:
        raise HTTPException(status_code=404, detail=f"Aucun résultat pour « {artist} - {title} ».")
    scored = []
    for entry in entries:
        if isinstance(entry, dict):
            score = score_candidate(entry, artist, title, duration)
            if score is not None:
                scored.append((score, entry))
    if not scored:
        raise HTTPException(status_code=404, detail=f"Aucune correspondance fiable pour « {artist} - {title} ».")
    scored.sort(key=lambda item: item[0], reverse=True)
    best_score, best_entry = scored[0]
    if best_score < MIN_MATCH_SCORE:
        raise HTTPException(status_code=404, detail=f"Score insuffisant ({best_score}) pour « {artist} - {title} ».")
    video_url = best_entry.get("url") or (f"https://www.youtube.com/watch?v={best_entry['id']}" if best_entry.get("id") else None)
    if not video_url:
        raise HTTPException(status_code=502, detail="URL vidéo introuvable.")
    return {"video_url": str(video_url), "youtube_title": str(best_entry.get("title") or ""),
            "duration": best_entry.get("duration"), "score": best_score}


def resolve_direct_audio_url_ytdlp(video_url: str) -> str:
    ydl_opts = {
        "quiet": True, "no_warnings": True, "format": "bestaudio/best",
        "noplaylist": True, "skip_download": True, "cachedir": False,
        "proxy": PROXY_URL,
    }
    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(video_url, download=False)
    if not info:
        raise HTTPException(status_code=502, detail="Impossible de résoudre le flux audio.")
    url = info.get("url")
    if not url:
        for fmt in info.get("formats") or []:
            if fmt.get("acodec") != "none" and fmt.get("url"):
                url = fmt["url"]
                break
    if not url:
        raise HTTPException(status_code=502, detail="Aucune URL audio dans le résultat.")
    return str(url)


def drain_stream(stream, prefix="ffmpeg"):
    try:
        while True:
            line = stream.readline()
            if not line:
                break
    except Exception:
        pass
    finally:
        try:
            stream.close()
        except Exception:
            pass


def start_transcode_pipeline(audio_url, ffmpeg_path, start_seconds=0.0):
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    ff_cmd = [ffmpeg_path, "-loglevel", "error", "-fflags", "nobuffer",
              "-probesize", "65536", "-analyzeduration", "500000"]
    if start_seconds > 0.0:
        ff_cmd += ["-ss", f"{start_seconds:.3f}"]
    ff_cmd += ["-i", audio_url, "-vn", "-f", "mp3", "-b:a", "128k", "-flush_packets", "1", "pipe:1"]
    ff_proc = subprocess.Popen(ff_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               bufsize=0, creationflags=creationflags)
    threading.Thread(target=drain_stream, args=(ff_proc.stderr, "ffmpeg"), daemon=True).start()
    ACTIVE_PIPELINES.add((None, ff_proc))
    return None, ff_proc


async def read_chunk_or_abort(request, ff_proc, yt_proc, chunk_size):
    if ff_proc.stdout is None:
        return b""
    read_task = asyncio.create_task(asyncio.to_thread(ff_proc.stdout.read, chunk_size))
    try:
        while not read_task.done():
            if await request.is_disconnected():
                terminate_pipeline(yt_proc, ff_proc)
                read_task.cancel()
                return None
            done, _pending = await asyncio.wait({read_task}, timeout=0.25)
            if done:
                break
        return read_task.result()
    except asyncio.CancelledError:
        terminate_pipeline(yt_proc, ff_proc)
        raise
    except (OSError, ValueError):
        return b""


@app.get("/health")
async def health_check():
    ffmpeg_path = resolve_ffmpeg_path()
    return {
        "status": "ok",
        "yt_dlp_module": getattr(yt_dlp.version, "__version__", "unknown"),
        "cache_entries": len(CACHE),
        "cache_backend": "jsonbin" if (JSONBIN_BIN_ID and JSONBIN_KEY) else "local",
        "proxy_enabled": bool(PROXY_URL),
        "ffmpeg_path": ffmpeg_path,
        "ffmpeg_exists": bool(ffmpeg_path),
        "active_pipelines": len(ACTIVE_PIPELINES),
    }


@app.get("/stream/error")
async def get_last_stream_error(artist: str = Query(..., min_length=1),
                                title: str = Query(..., min_length=1),
                                duration: float = Query(..., gt=0)):
    key = (artist.strip().lower(), title.strip().lower(), int(round(duration)))
    entry = RECENT_ERRORS.get(key)
    if entry and (time.monotonic() - entry[0] <= 30.0):
        return JSONResponse(content={"status_code": entry[1], "detail": entry[2]}, headers={"Cache-Control": "no-store"})
    return JSONResponse(content={"status_code": 500, "detail": "La lecture du flux audio a échoué."}, headers={"Cache-Control": "no-store"})


@app.get("/stream")
async def stream_track(request: Request,
                       artist: str = Query(..., min_length=1),
                       title: str = Query(..., min_length=1),
                       duration: float = Query(..., gt=0),
                       start: float = Query(0.0, ge=0.0)):
    ffmpeg_path = resolve_ffmpeg_path()
    if not ffmpeg_path:
        record_error(artist, title, duration, 500, "FFmpeg introuvable")
        raise HTTPException(status_code=500, detail="FFmpeg est introuvable sur le système.")

    t0 = time.monotonic()
    video_url = get_cached_url(artist, title)
    from_cache = video_url is not None

    if not from_cache:
        try:
            match = await asyncio.to_thread(search_matching_video_sync, artist.strip(), title.strip(), float(duration))
            video_url = match["video_url"]
            set_cached_url(artist, title, video_url)
        except HTTPException as exc:
            record_error(artist, title, duration, exc.status_code, str(exc.detail))
            raise
        except Exception as exc:
            detail = f"Erreur recherche : {exc}"
            record_error(artist, title, duration, 502, detail)
            raise HTTPException(status_code=502, detail=detail) from exc

    try:
        audio_url = await asyncio.to_thread(resolve_direct_audio_url_ytdlp, video_url)
    except HTTPException as exc:
        record_error(artist, title, duration, exc.status_code, str(exc.detail))
        raise
    except Exception as exc:
        detail = f"Erreur résolution audio : {exc}"
        record_error(artist, title, duration, 502, detail)
        raise HTTPException(status_code=502, detail=detail) from exc

    t1 = time.monotonic()
    print(f"[TIMING] {'cache' if from_cache else 'search+resolve'}={t1-t0:.2f}s url={video_url}")

    if await request.is_disconnected():
        return StreamingResponse(iter(()), media_type="audio/mpeg")

    t2 = time.monotonic()
    yt_proc, ff_proc = start_transcode_pipeline(audio_url, ffmpeg_path, start_seconds=start)
    first_chunk = await read_chunk_or_abort(request, ff_proc, yt_proc, FIRST_CHUNK_SIZE)
    t3 = time.monotonic()
    print(f"[TIMING] first_chunk={t3-t2:.2f}s")

    if first_chunk is None:
        terminate_pipeline(yt_proc, ff_proc)
        return StreamingResponse(iter(()), media_type="audio/mpeg")
    if first_chunk == b"":
        terminate_pipeline(yt_proc, ff_proc)
        detail = "Impossible d'extraire ou de transcoder le flux audio YouTube."
        record_error(artist, title, duration, 502, detail)
        raise HTTPException(status_code=502, detail=detail)

    async def audio_chunk_generator():
        try:
            yield first_chunk
            while True:
                if await request.is_disconnected():
                    break
                chunk = await read_chunk_or_abort(request, ff_proc, yt_proc, STREAM_CHUNK_SIZE)
                if not chunk:
                    break
                yield chunk
        finally:
            terminate_pipeline(yt_proc, ff_proc)

    return StreamingResponse(audio_chunk_generator(), media_type="audio/mpeg",
                             headers={"Cache-Control": "no-store, no-cache, must-revalidate", "X-Content-Type-Options": "nosniff"})