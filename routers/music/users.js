import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import "dotenv/config";
import { dbQuery } from "../../src/db.js";

const MAX_AUDIO_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;  // 5 MB
const MAX_PLAYLIST_IMPORT_TRACKS = 25;
const USER_TOKEN_TTL_DAYS = 30;
const ALLOWED_AUDIO_EXTS = ["mp3", "wav", "ogg", "m4a", "webm"];
const ALLOWED_IMAGE_EXTS = ["png", "jpg", "gif"];

const NEXADEV_SPOTIFY_PL_URL = "https://api.nexadev.my.id/api/spotifypl";
const NEXADEV_SPOTIFY_TRACK_URL = "https://api.nexadev.my.id/api/spotify";
const LRCLIB_API_BASE = "https://lrclib.net/api";
const LUNARA_UPLOAD_URL = "https://lunara.softbotz.my.id/upload";

function parsePositiveInt(val, fallback = null) {
  if (val === undefined || val === null) return fallback;
  const str = String(val).trim();
  if (!str) return fallback;
  const n = Number.parseInt(str, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function normalizeText(val) {
  if (typeof val !== "string") return null;
  const trimmed = val.replace(/\r\n/g, "\n").trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseDurationToSec(val) {
  if (val === undefined || val === null) return 0;
  if (typeof val === "number") {
    return Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
  }
  const str = String(val).trim();
  if (!str || str === "-") return 0;
  if (/^\d+(:\d+)+$/.test(str)) {
    return str
      .split(":")
      .map((n) => Number.parseInt(n, 10) || 0)
      .reduce((acc, n) => acc * 60 + n, 0);
  }
  const n = Number.parseInt(str, 10);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function formatDuration(sec) {
  const total = Math.max(0, Number.parseInt(sec, 10) || 0);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

function detectFileType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ext: "bin", mime: "application/octet-stream" };
  }
  const header = buffer.subarray(0, 12);

  if (header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) {
    return { ext: "png", mime: "image/png" };
  }
  if (header[0] === 0xff && header[1] === 0xd8) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46) {
    return { ext: "gif", mime: "image/gif" };
  }
  if (header[0] === 0xff && (header[1] === 0xf1 || header[1] === 0xf9)) {
    return { ext: "m4a", mime: "audio/mp4" };
  }
  if (
    (header[0] === 0x49 && header[1] === 0x44 && header[2] === 0x33) ||
    (header[0] === 0xff && (header[1] & 0xe0) === 0xe0)
  ) {
    return { ext: "mp3", mime: "audio/mpeg" };
  }
  if (
    header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
    header[8] === 0x57 && header[9] === 0x41 && header[10] === 0x56 && header[11] === 0x45
  ) {
    return { ext: "wav", mime: "audio/wav" };
  }
  if (header[0] === 0x4f && header[1] === 0x67 && header[2] === 0x67 && header[3] === 0x53) {
    return { ext: "ogg", mime: "audio/ogg" };
  }
  if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
    return { ext: "webm", mime: "audio/webm" };
  }
  if (header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) {
    const brand = buffer.subarray(8, 12).toString("ascii").trim();
    if (["M4A", "M4B", "mp42", "isom"].includes(brand)) {
      return { ext: "m4a", mime: "audio/mp4" };
    }
  }
  return { ext: "bin", mime: "application/octet-stream" };
}

function resolveAudioMeta(buffer, upstreamContentType, url, defaultExt = "mp3") {
  const detected = detectFileType(buffer);
  if (ALLOWED_AUDIO_EXTS.includes(detected.ext)) {
    return { ext: detected.ext, mime: detected.mime };
  }
  const ct = String(upstreamContentType || "").toLowerCase();
  if (ct.includes("mpeg") || ct.includes("mp3")) return { ext: "mp3", mime: "audio/mpeg" };
  if (ct.includes("mp4") || ct.includes("m4a") || ct.includes("aac")) return { ext: "m4a", mime: "audio/mp4" };
  if (ct.includes("ogg")) return { ext: "ogg", mime: "audio/ogg" };
  if (ct.includes("wav")) return { ext: "wav", mime: "audio/wav" };
  if (ct.includes("webm")) return { ext: "webm", mime: "audio/webm" };

  const urlLower = String(url || "").toLowerCase();
  if (/\.mp3(\?|$)/i.test(urlLower) || ct.includes("audio/")) return { ext: defaultExt, mime: "audio/mpeg" };
  if (/\.m4a(\?|$)/i.test(urlLower)) return { ext: "m4a", mime: "audio/mp4" };
  if (/\.ogg(\?|$)/i.test(urlLower)) return { ext: "ogg", mime: "audio/ogg" };
  if (/\.webm(\?|$)/i.test(urlLower)) return { ext: "webm", mime: "audio/webm" };
  return { ext: "bin", mime: "application/octet-stream" };
}

function safeFilename(name, fallbackExt = "mp3") {
  const base = String(name || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .trim();
  if (!base) return `${Date.now()}.${fallbackExt}`;
  return /\.[a-z0-9]+$/i.test(base) ? base : `${base}.${fallbackExt}`;
}

function cleanSongTitle(rawTitle, artistName) {
  let title = normalizeText(rawTitle) || "Untitled Track";
  const artist = normalizeText(artistName);
  if (artist) {
    const escapedArtist = artist.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const prefixRegex = new RegExp(`^${escapedArtist}\\s*[-–—|:]\\s*`, "i");
    title = title.replace(prefixRegex, "").trim() || title;
  }
  return title;
}

function formatTrack(row) {
  const durationSec = Number(row.duration_sec || 0);
  return {
    id: row.id,
    title: row.title,
    artist_id: row.artist_id || null,
    artist_name: row.artist_name,
    yt_channel: row.yt_channel || null,
    album_id: row.album_id || null,
    album_name: row.album_name || null,
    genre: row.genre || null,
    duration_sec: durationSec,
    duration_formatted: formatDuration(durationSec),
    audio_url: row.audio_url,
    yt_video_id: row.yt_video_id || null,
    cover_url: row.cover_url || null,
    lyrics: row.lyrics || null,
    file_ext: row.file_ext,
    mime_type: row.mime_type,
    file_size: Number(row.file_size || 0),
    play_count: Number(row.play_count || 0),
    yt_views: row.yt_views || null,
    like_count: Number(row.like_count || 0),
    is_explicit: Boolean(row.is_explicit),
    source: row.source || "local",
    owner_user_id: row.owner_user_id || null,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function formatUserProfile(row) {
  return {
    id: row.id,
    username: row.username,
    email: row.email || null,
    display_name: row.display_name,
    bio: row.bio || null,
    avatar_url: row.avatar_url || null, // rasio 1:1
    banner_url: row.banner_url || null,
    total_plays: Number(row.total_plays || 0),
    total_likes: Number(row.total_likes || 0),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function extractBearerToken(req) {
  const auth = typeof req.headers["authorization"] === "string" ? req.headers["authorization"].trim() : "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  const headerToken = typeof req.headers["x-user-token"] === "string" ? req.headers["x-user-token"].trim() : "";
  return headerToken || null;
}

async function resolveAuthUser(req) {
  const token = extractBearerToken(req);
  if (token) {
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const { rows } = await dbQuery(
      `SELECT u.*
       FROM music_user_sessions s
       INNER JOIN music_users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()
       LIMIT 1`,
      [tokenHash]
    );
    if (rows.length > 0) return rows[0];
  }

  const sessionUserId = req.session?.musicUser?.id;
  if (sessionUserId) {
    const { rows } = await dbQuery("SELECT * FROM music_users WHERE id = $1 LIMIT 1", [sessionUserId]);
    if (rows.length > 0) return rows[0];
  }
  return null;
}

function getReaderKey(req, authUser = null) {
  if (authUser?.id) return `uid:${authUser.id}`;
  const headerKey = typeof req.headers["x-user-key"] === "string" ? req.headers["x-user-key"].trim() : "";
  if (headerKey) return `uk:${headerKey.slice(0, 120)}`;

  const forwardedFor =
    typeof req.headers["x-forwarded-for"] === "string"
      ? req.headers["x-forwarded-for"].split(",")[0].trim()
      : "";
  const rawIp = forwardedFor || req.ip || req.socket?.remoteAddress || "";
  const cleanIp = String(rawIp).replace(/^::ffff:/, "").trim();
  if (cleanIp) return `ip:${cleanIp.slice(0, 100)}`;

  const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
  const hash = crypto.createHash("sha256").update(ua).digest("hex").slice(0, 24);
  return `guest:${hash}`;
}

function getSingleFile(reqFiles, fieldNames) {
  if (!reqFiles) return null;
  for (const field of fieldNames) {
    const entry = reqFiles[field];
    if (!entry) continue;
    return Array.isArray(entry) ? entry[0] || null : entry;
  }
  return null;
}

function buildErrorResponse(res, tag, err) {
  console.error(`${tag}:`, err);
  const detail = err?.message || "Terjadi kesalahan pada server.";
  const statusCode =
    Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : 500;
  return res.status(statusCode).json({
    status: false,
    message: detail,
    code: err?.code || null
  });
}

async function fetchJsonWithHeaders(url, timeoutMs = 45000) {
  const res = await fetch(url, {
    method: "GET",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: "application/json, text/plain, */*",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
    }
  });
  if (!res.ok) throw new Error(`Request gagal (${res.status} ${res.statusText})`);
  return res.json();
}

async function downloadBufferFromUrl(url, maxBytes = MAX_AUDIO_SIZE_BYTES, timeoutMs = 60000) {
  if (!url || typeof url !== "string") throw new Error("URL media tidak valid.");
  const res = await fetch(url, {
    method: "GET",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: "*/*",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
    },
    redirect: "follow"
  });
  if (!res.ok) throw new Error(`Gagal mengunduh media (${res.status} ${res.statusText})`);

  const clHeader = res.headers.get("content-length");
  if (clHeader) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new Error(`Ukuran file melebihi batas (${cl} > ${maxBytes} bytes).`);
    }
  }
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length === 0) throw new Error("File media kosong.");
  if (buffer.length > maxBytes) throw new Error(`Ukuran file melebihi batas (${buffer.length} > ${maxBytes} bytes).`);
  return { buffer, upstreamContentType: res.headers.get("content-type") || null };
}

async function uploadToCloud(buffer, originalName = null, forcedMeta = null) {
  const f = forcedMeta?.ext && forcedMeta?.mime ? forcedMeta : detectFileType(buffer);
  const hasCustomName = typeof originalName === "string" && originalName.trim().length > 0;
  const baseName = hasCustomName ? originalName.trim() : String(Date.now());
  const filename = /\.[a-z0-9]+$/i.test(baseName) ? baseName : `${baseName}.${f.ext}`;
  const customFieldName = baseName.replace(/\.[a-z0-9]+$/i, "");

  const form = new FormData();
  form.append("file", new Blob([buffer], { type: f.mime }), filename);
  if (hasCustomName && customFieldName) form.append("filename", customFieldName);

  const res = await fetch(LUNARA_UPLOAD_URL, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(60000)
  });
  if (!res.ok) throw new Error(`Upload gagal: ${res.status} ${res.statusText}`);

  const json = await res.json();
  const downloadUrl = json?.file_url || json?.url;
  if (!downloadUrl) throw new Error(json?.message || "URL file tidak ditemukan pada respons upload.");

  return {
    downloadUrl: String(downloadUrl).trim(),
    filename: json.filename || filename,
    ext: f.ext,
    mime: json.mimetype || f.mime,
    size: Number(json.size || buffer.length)
  };
}

async function persistImageInput({ file = null, url = null, base64 = null, nameHint = "image" }) {
  if (file?.data?.length) {
    if (file.data.length > MAX_IMAGE_SIZE_BYTES) throw new Error("Ukuran gambar maksimal 5 MB.");
    const detected = detectFileType(file.data);
    if (!ALLOWED_IMAGE_EXTS.includes(detected.ext)) {
      throw new Error(`Format gambar tidak didukung (${detected.ext}). Gunakan PNG, JPG, atau GIF.`);
    }
    const uploaded = await uploadToCloud(file.data, file.name || `${nameHint}.${detected.ext}`, detected);
    return uploaded.downloadUrl;
  }

  if (typeof base64 === "string" && base64.trim()) {
    const cleanB64 = base64.replace(/^data:image\/\w+;base64,/, "");
    const buf = Buffer.from(cleanB64, "base64");
    if (!buf.length || buf.length > MAX_IMAGE_SIZE_BYTES) throw new Error("Gambar base64 tidak valid / melebihi 5 MB.");
    const detected = detectFileType(buf);
    if (!ALLOWED_IMAGE_EXTS.includes(detected.ext)) {
      throw new Error(`Format gambar base64 tidak didukung (${detected.ext}).`);
    }
    const uploaded = await uploadToCloud(buf, `${nameHint}.${detected.ext}`, detected);
    return uploaded.downloadUrl;
  }

  const cleanUrl = normalizeText(url);
  if (!cleanUrl) return null;

  try {
    const { buffer, upstreamContentType } = await downloadBufferFromUrl(cleanUrl, MAX_IMAGE_SIZE_BYTES, 25000);
    const detected = detectFileType(buffer);
    const meta = ALLOWED_IMAGE_EXTS.includes(detected.ext)
      ? detected
      : String(upstreamContentType || "").includes("png")
      ? { ext: "png", mime: "image/png" }
      : { ext: "jpg", mime: "image/jpeg" };
    const uploaded = await uploadToCloud(buffer, safeFilename(`${nameHint}`, meta.ext), meta);
    return uploaded.downloadUrl;
  } catch {
    return cleanUrl;
  }
}

async function fetchLyricsFromLrclib(title, artist) {
  try {
    const cleanTitle = typeof title === "string" ? title.trim() : "";
    const cleanArtist = typeof artist === "string" ? artist.trim() : "";
    const q = [cleanTitle, cleanArtist].filter(Boolean).join(" ").trim();
    if (!q) return null;

    const params = new URLSearchParams({ q });
    if (cleanTitle) params.set("track_name", cleanTitle);
    if (cleanArtist) params.set("artist_name", cleanArtist);

    const res = await fetch(`${LRCLIB_API_BASE}/search?${params.toString()}`, {
      method: "GET",
      signal: AbortSignal.timeout(20000),
      headers: { Accept: "application/json", "User-Agent": "MusicApp/1.0" }
    });
    if (!res.ok) return null;
    const results = await res.json();
    if (!Array.isArray(results) || results.length === 0) return null;

    const best =
      results.find((i) => typeof i?.syncedLyrics === "string" && i.syncedLyrics.trim()) ||
      results.find((i) => typeof i?.plainLyrics === "string" && i.plainLyrics.trim()) ||
      results[0];

    const lyrics = normalizeText(best?.syncedLyrics) || normalizeText(best?.plainLyrics) || null;
    if (!lyrics) return null;

    return {
      lyrics,
      duration: Number.isFinite(Number(best?.duration)) ? Math.max(0, Math.round(Number(best.duration))) : 0,
      album: normalizeText(best?.albumName) || null
    };
  } catch {
    return null;
  }
}

async function ensureArtist(name, avatarUrl = null) {
  const cleanName = String(name || "").trim() || "Unknown Artist";
  const { rows } = await dbQuery(
    "SELECT id, avatar_url FROM music_artists WHERE LOWER(TRIM(name)) = LOWER($1) LIMIT 1",
    [cleanName]
  );
  if (rows.length > 0) {
    if (!rows[0].avatar_url && avatarUrl) {
      await dbQuery("UPDATE music_artists SET avatar_url = $1 WHERE id = $2", [avatarUrl, rows[0].id]);
    }
    return rows[0].id;
  }
  const { rows: insRows } = await dbQuery(
    "INSERT INTO music_artists (name, avatar_url) VALUES ($1, $2) RETURNING id",
    [cleanName, avatarUrl]
  );
  return insRows[0]?.id;
}

async function ensureAlbum({ title, artistId, artistName, coverUrl = null }) {
  const cleanTitle = normalizeText(title);
  if (!cleanTitle) return null;

  const { rows } = await dbQuery(
    `SELECT id, cover_url FROM music_albums
     WHERE LOWER(TRIM(title)) = LOWER($1) AND LOWER(TRIM(artist_name)) = LOWER($2)
     LIMIT 1`,
    [cleanTitle, artistName]
  );
  if (rows.length > 0) {
    if (!rows[0].cover_url && coverUrl) {
      await dbQuery("UPDATE music_albums SET cover_url = $1 WHERE id = $2", [coverUrl, rows[0].id]);
    }
    return rows[0].id;
  }
  const { rows: insRows } = await dbQuery(
    `INSERT INTO music_albums (title, artist_id, artist_name, cover_url, release_year, genre)
     VALUES ($1, $2, $3, $4, NULL, NULL) RETURNING id`,
    [cleanTitle, artistId, artistName, coverUrl]
  );
  return insRows[0]?.id || null;
}

async function updateImportJob(jobId, patch) {
  if (!jobId) return;
  const sets = [];
  const params = [];
  for (const [k, v] of Object.entries(patch)) {
    params.push(v);
    sets.push(`${k} = $${params.length}`);
  }
  sets.push("updated_at = NOW()");
  params.push(jobId);
  await dbQuery(`UPDATE music_import_jobs SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
}

function filterSelectedSpotifyTracks(tracks, body = {}) {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const selectedUrls = Array.isArray(body?.selected_urls)
    ? new Set(body.selected_urls.map((u) => String(u || "").trim()).filter(Boolean))
    : null;
  const selectedIndexes = Array.isArray(body?.selected_indexes)
    ? new Set(body.selected_indexes.map((n) => Number.parseInt(n, 10)).filter((n) => Number.isInteger(n) && n >= 0))
    : null;

  let filtered = tracks;
  if (selectedUrls?.size || selectedIndexes?.size) {
    filtered = tracks.filter((t, idx) => {
      const matchUrl = selectedUrls?.has(String(t?.url || "").trim());
      const matchIdx = selectedIndexes?.has(idx);
      return Boolean(matchUrl || matchIdx);
    });
  }

  const requestedLimit = parsePositiveInt(body?.limit ?? body?.max_tracks, MAX_PLAYLIST_IMPORT_TRACKS);
  const maxTracks = Math.min(requestedLimit, MAX_PLAYLIST_IMPORT_TRACKS);
  return filtered.slice(0, maxTracks);
}

async function importSingleSpotifyTrack(item, defaultCoverUrl = null, ownerUserId = null, jobId = null) {
  const spotifyTrackUrl = normalizeText(item?.url);
  let detailData = null;

  if (jobId) await updateImportJob(jobId, { status: "downloading", progress: 20 });

  if (spotifyTrackUrl) {
    const detailJson = await fetchJsonWithHeaders(
      `${NEXADEV_SPOTIFY_TRACK_URL}?url=${encodeURIComponent(spotifyTrackUrl)}`,
      45000
    );
    if (detailJson?.status && detailJson?.data) {
      detailData = detailJson.data;
    }
  }

  const artistName = normalizeText(detailData?.artist) || normalizeText(item?.artists) || "Unknown Artist";
  const title = normalizeText(detailData?.title) || cleanSongTitle(item?.title, artistName);
  const albumName = normalizeText(item?.album) || normalizeText(detailData?.album) || null;
  const rawCoverUrl =
    normalizeText(detailData?.thumbnail) || normalizeText(item?.cover) || normalizeText(defaultCoverUrl);
  const audioSourceUrl = normalizeText(detailData?.url) || normalizeText(detailData?.preview);

  if (!audioSourceUrl) {
    throw new Error("URL audio / preview tidak ditemukan pada respons Spotify.");
  }

  const { buffer, upstreamContentType } = await downloadBufferFromUrl(
    audioSourceUrl,
    MAX_AUDIO_SIZE_BYTES,
    90000
  );

  const meta = resolveAudioMeta(buffer, upstreamContentType, audioSourceUrl, "mp3");
  if (!ALLOWED_AUDIO_EXTS.includes(meta.ext)) {
    throw new Error(`Format audio tidak didukung (${meta.ext}).`);
  }

  if (jobId) await updateImportJob(jobId, { status: "uploading", progress: 65 });

  const uploadedAudio = await uploadToCloud(
    buffer,
    safeFilename(`${title} - ${artistName}`, meta.ext),
    meta
  );

  const coverUrl = await persistImageInput({ url: rawCoverUrl, nameHint: `${title} - ${artistName} cover` });
  const lyricInfo = await fetchLyricsFromLrclib(title, artistName);
  const lyrics = lyricInfo?.lyrics || null;

  let durationSec =
    parseDurationToSec(detailData?.duration) || parseDurationToSec(item?.duration) || 0;
  if (!durationSec && lyricInfo?.duration) durationSec = lyricInfo.duration;

  const artistId = await ensureArtist(artistName, coverUrl);
  const resolvedAlbumName = albumName || lyricInfo?.album || `${artistName} (Spotify)`;
  const albumId = await ensureAlbum({
    title: resolvedAlbumName,
    artistId,
    artistName,
    coverUrl
  });

  const { rows: existingTracks } = await dbQuery(
    `SELECT * FROM music_tracks
     WHERE LOWER(TRIM(title)) = LOWER($1) AND LOWER(TRIM(artist_name)) = LOWER($2)
     LIMIT 1`,
    [title, artistName]
  );

  let savedTrack;
  if (existingTracks.length > 0) {
    savedTrack = existingTracks[0];
    if (lyrics && !savedTrack.lyrics) {
      const { rows: updated } = await dbQuery(
        "UPDATE music_tracks SET lyrics = $1 WHERE id = $2 RETURNING *",
        [lyrics, savedTrack.id]
      );
      savedTrack = updated[0] || savedTrack;
    }
  } else {
    const { rows: inserted } = await dbQuery(
      `INSERT INTO music_tracks (
        user_id, owner_user_id, title, artist_id, artist_name, album_id, album_name,
        genre, duration_sec, audio_url, cover_url, lyrics,
        file_ext, mime_type, file_size, is_explicit, source
      ) VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, 'spotify')
      RETURNING *`,
      [
        ownerUserId,
        title,
        artistId,
        artistName,
        albumId,
        resolvedAlbumName,
        "Pop",
        durationSec,
        uploadedAudio.downloadUrl,
        coverUrl,
        lyrics,
        uploadedAudio.ext || meta.ext,
        uploadedAudio.mime || meta.mime,
        buffer.length
      ]
    );
    savedTrack = inserted[0];
  }

  if (jobId) {
    await updateImportJob(jobId, {
      status: "completed",
      progress: 100,
      track_id: savedTrack.id,
      thumbnail: coverUrl || item?.cover || null
    });
  }
  return savedTrack;
}

export default function (app) {
  // ============================================================
  // AUTH & PROFIL LENGKAP USER
  // ============================================================
  app.post("/routers/music/public/auth/register", async (req, res) => {
    try {
      const username = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      const email = req.body?.email ? String(req.body.email).trim().toLowerCase() : null;
      const displayName = normalizeText(req.body?.display_name) || username;
      const bio = normalizeText(req.body?.bio);

      if (!username || !password) {
        return res.status(400).json({ status: false, message: "username dan password wajib diisi." });
      }
      if (!/^[a-z0-9_.-]{3,30}$/.test(username)) {
        return res.status(400).json({ status: false, message: "Username 3-30 karakter (huruf kecil, angka, ., _, -)." });
      }
      if (password.length < 6) {
        return res.status(400).json({ status: false, message: "Password minimal 6 karakter." });
      }

      const { rows: dup } = await dbQuery(
        "SELECT id FROM music_users WHERE LOWER(username) = $1 OR ($2::text IS NOT NULL AND LOWER(email) = LOWER($2::text)) LIMIT 1",
        [username, email]
      );
      if (dup.length > 0) {
        return res.status(409).json({ status: false, message: "Username atau email sudah terdaftar." });
      }

      const avatarUrl = await persistImageInput({
        file: getSingleFile(req.files, ["avatar", "profile", "image"]),
        url: req.body?.avatar_url,
        base64: req.body?.avatar_base64,
        nameHint: `${username}_avatar`
      });
      const bannerUrl = await persistImageInput({
        file: getSingleFile(req.files, ["banner", "cover"]),
        url: req.body?.banner_url,
        base64: req.body?.banner_base64,
        nameHint: `${username}_banner`
      });

      const passwordHash = await bcrypt.hash(password, 10);
      const { rows } = await dbQuery(
        `INSERT INTO music_users (username, email, password_hash, display_name, bio, avatar_url, banner_url)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [username, email, passwordHash, displayName, bio, avatarUrl, bannerUrl]
      );

      const rawToken = crypto.randomBytes(32).toString("hex");
      const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
      await dbQuery(
        `INSERT INTO music_user_sessions (user_id, token_hash, expires_at)
         VALUES ($1, $2, NOW() + ($3 || ' days')::interval)`,
        [rows[0].id, tokenHash, USER_TOKEN_TTL_DAYS]
      );

      if (req.session) {
        req.session.musicUser = { id: rows[0].id, username: rows[0].username, role: "user" };
      }

      return res.status(201).json({
        status: true,
        message: "Registrasi user berhasil.",
        data: {
          token: rawToken,
          user: formatUserProfile(rows[0])
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_USER_REGISTER_ERROR", err);
    }
  });

  app.post("/routers/music/public/auth/login", async (req, res) => {
    try {
      const identifier = typeof req.body?.username === "string"
        ? req.body.username.trim().toLowerCase()
        : typeof req.body?.email === "string"
        ? req.body.email.trim().toLowerCase()
        : "";
      const password = typeof req.body?.password === "string" ? req.body.password : "";

      if (!identifier || !password) {
        return res.status(400).json({ status: false, message: "username/email dan password wajib diisi." });
      }

      const { rows } = await dbQuery(
        "SELECT * FROM music_users WHERE LOWER(username) = $1 OR LOWER(email) = $1 LIMIT 1",
        [identifier]
      );
      if (!rows.length || !(await bcrypt.compare(password, rows[0].password_hash))) {
        return res.status(401).json({ status: false, message: "Kredensial login tidak valid." });
      }

      const rawToken = crypto.randomBytes(32).toString("hex");
      const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
      await dbQuery(
        `INSERT INTO music_user_sessions (user_id, token_hash, expires_at)
         VALUES ($1, $2, NOW() + ($3 || ' days')::interval)`,
        [rows[0].id, tokenHash, USER_TOKEN_TTL_DAYS]
      );

      if (req.session) {
        req.session.musicUser = { id: rows[0].id, username: rows[0].username, role: "user" };
      }

      return res.json({
        status: true,
        message: "Login user berhasil.",
        data: {
          token: rawToken,
          user: formatUserProfile(rows[0])
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_USER_LOGIN_ERROR", err);
    }
  });

  app.post("/routers/music/public/auth/logout", async (req, res) => {
    const token = extractBearerToken(req);
    if (token) {
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      await dbQuery("DELETE FROM music_user_sessions WHERE token_hash = $1", [tokenHash]);
    }
    if (req.session) delete req.session.musicUser;
    return res.json({ status: true, message: "Logout berhasil." });
  });

  app.get("/routers/music/public/profile", async (req, res) => {
    try {
      const authUser = await resolveAuthUser(req);
      if (!authUser) {
        return res.status(401).json({ status: false, message: "Silakan login user terlebih dahulu." });
      }
      return res.json({ status: true, data: formatUserProfile(authUser) });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_USER_GET_PROFILE_ERROR", err);
    }
  });

  const handleUpdateProfile = async (req, res) => {
    try {
      const authUser = await resolveAuthUser(req);
      if (!authUser) {
        return res.status(401).json({ status: false, message: "Silakan login user terlebih dahulu." });
      }

      const updates = [];
      const params = [];

      if (typeof req.body?.display_name === "string" && req.body.display_name.trim()) {
        params.push(req.body.display_name.trim());
        updates.push(`display_name = $${params.length}`);
      }
      if (req.body?.bio !== undefined) {
        params.push(normalizeText(req.body.bio));
        updates.push(`bio = $${params.length}`);
      }
      if (req.body?.email !== undefined) {
        params.push(req.body.email ? String(req.body.email).trim().toLowerCase() : null);
        updates.push(`email = $${params.length}`);
      }

      const avatarFile = getSingleFile(req.files, ["avatar", "profile", "image"]);
      if (avatarFile || req.body?.avatar_url !== undefined || req.body?.avatar_base64 !== undefined) {
        const avatarUrl = await persistImageInput({
          file: avatarFile,
          url: req.body?.avatar_url,
          base64: req.body?.avatar_base64,
          nameHint: `${authUser.username}_avatar`
        });
        params.push(avatarUrl);
        updates.push(`avatar_url = $${params.length}`);
      }

      const bannerFile = getSingleFile(req.files, ["banner", "cover"]);
      if (bannerFile || req.body?.banner_url !== undefined || req.body?.banner_base64 !== undefined) {
        const bannerUrl = await persistImageInput({
          file: bannerFile,
          url: req.body?.banner_url,
          base64: req.body?.banner_base64,
          nameHint: `${authUser.username}_banner`
        });
        params.push(bannerUrl);
        updates.push(`banner_url = $${params.length}`);
      }

      if (!updates.length) {
        return res.status(400).json({ status: false, message: "Tidak ada perubahan profil." });
      }

      updates.push("updated_at = NOW()");
      params.push(authUser.id);

      const { rows } = await dbQuery(
        `UPDATE music_users SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`,
        params
      );
      return res.json({ status: true, message: "Profil berhasil diperbarui.", data: formatUserProfile(rows[0]) });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_USER_UPDATE_PROFILE_ERROR", err);
    }
  };

  app.put("/routers/music/public/profile", handleUpdateProfile);
  app.patch("/routers/music/public/profile", handleUpdateProfile);

  // ============================================================
  // DAFTAR IMPORT YANG SEDANG DIPROSES (USER)
  // ============================================================
  app.get("/routers/music/public/imports", async (req, res) => {
    try {
      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const statusFilter = typeof req.query?.status === "string" ? req.query.status.trim().toLowerCase() : "";

      const params = [];
      const where = [];

      if (authUser?.id) {
        params.push(authUser.id, userKey);
        where.push(`(user_id = $${params.length - 1} OR user_key = $${params.length})`);
      } else {
        params.push(userKey);
        where.push(`user_key = $${params.length}`);
      }

      if (statusFilter) {
        params.push(statusFilter);
        where.push(`status = $${params.length}`);
      }

      const { rows } = await dbQuery(
        `SELECT * FROM music_import_jobs WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT 100`,
        params
      );

      return res.json({ status: true, data: rows });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_IMPORTS_ERROR", err);
    }
  });

  // ============================================================
  // SPOTIFY PLAYLIST PREVIEW (PILIH LAGU) & IMPORT
  // ============================================================
  app.post("/routers/music/public/playlists/import/spotify/preview", async (req, res) => {
    try {
      const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
      if (!rawUrl) return res.status(400).json({ status: false, message: "Field 'url' playlist Spotify wajib diisi." });

      const plJson = await fetchJsonWithHeaders(
        `${NEXADEV_SPOTIFY_PL_URL}?url=${encodeURIComponent(rawUrl)}`,
        45000
      );
      if (!plJson?.status || !Array.isArray(plJson?.tracks)) {
        return res.status(502).json({ status: false, message: plJson?.message || "Gagal mengambil playlist Spotify." });
      }

      const tracks = plJson.tracks.map((t, index) => ({
        index,
        title: t?.title || "Untitled Track",
        artists: t?.artists || "Unknown Artist",
        album: t?.album || null,
        duration: t?.duration || null,
        cover: t?.cover || plJson?.data?.cover || null,
        url: t?.url || null
      }));

      return res.json({
        status: true,
        message: "Daftar lagu playlist Spotify berhasil dimuat. Pilih lagu yang ingin di-import.",
        data: {
          playlist: {
            title: plJson?.data?.title || "Spotify Playlist",
            cover: plJson?.data?.cover || null,
            source_url: rawUrl
          },
          total_tracks: tracks.length,
          tracks
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_PREVIEW_SPOTIFY_PL_ERROR", err);
    }
  });

  app.post("/routers/music/public/playlists/import/spotify", async (req, res) => {
    try {
      const rawUrl =
        typeof req.body?.url === "string"
          ? req.body.url.trim()
          : typeof req.query?.url === "string"
          ? req.query.url.trim()
          : "";
      if (!rawUrl) return res.status(400).json({ status: false, message: "Field 'url' playlist Spotify wajib diisi." });

      const plJson = await fetchJsonWithHeaders(
        `${NEXADEV_SPOTIFY_PL_URL}?url=${encodeURIComponent(rawUrl)}`,
        45000
      );
      if (!plJson?.status || !Array.isArray(plJson?.tracks)) {
        return res.status(502).json({ status: false, message: plJson?.message || "Gagal mengambil data playlist Spotify." });
      }

      const sourceTracks = filterSelectedSpotifyTracks(plJson.tracks, req.body);
      if (!sourceTracks.length) {
        return res.status(400).json({ status: false, message: "Tidak ada lagu yang dipilih untuk di-import." });
      }

      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const jobGroupId = crypto.randomUUID();

      const playlistName =
        normalizeText(req.body?.name) || normalizeText(plJson?.data?.title) || "Imported Spotify Playlist";
      const description = normalizeText(req.body?.description) || `Diimpor dari Spotify: ${rawUrl}`;
      const isPublic = req.body?.is_public === false || String(req.body?.is_public) === "0" ? 0 : 1;

      const coverUrl = await persistImageInput({
        url: normalizeText(req.body?.cover_url) || normalizeText(plJson?.data?.cover),
        nameHint: `${playlistName}_cover`
      });

      const { rows: createdPlaylists } = await dbQuery(
        `INSERT INTO music_playlists (user_id, owner_user_id, user_key, name, description, cover_url, is_public)
         VALUES (NULL, $1, $2, $3, $4, $5, $6) RETURNING *`,
        [authUser?.id || null, userKey, playlistName, description, coverUrl, isPublic]
      );
      const playlist = createdPlaylists[0];

      const jobIds = [];
      for (const item of sourceTracks) {
        const { rows: jRows } = await dbQuery(
          `INSERT INTO music_import_jobs (
            job_group_id, actor_role, user_id, user_key, playlist_id, playlist_name,
            source, source_url, title, artist, album, thumbnail, duration_text, status, progress
          ) VALUES ($1, 'user', $2, $3, $4, $5, 'spotify', $6, $7, $8, $9, $10, $11, 'queued', 5)
          RETURNING id`,
          [
            jobGroupId,
            authUser?.id || null,
            userKey,
            playlist.id,
            playlistName,
            item?.url || rawUrl,
            item?.title || "Untitled Track",
            item?.artists || "Unknown Artist",
            item?.album || null,
            item?.cover || plJson?.data?.cover || null,
            item?.duration || null
          ]
        );
        jobIds.push(jRows[0].id);
      }

      const importedTracks = [];
      const failedTracks = [];
      let position = 1;

      for (let i = 0; i < sourceTracks.length; i++) {
        const item = sourceTracks[i];
        const jobId = jobIds[i];
        try {
          const savedTrack = await importSingleSpotifyTrack(
            item,
            plJson?.data?.cover,
            authUser?.id || null,
            jobId
          );
          await dbQuery(
            `INSERT INTO music_playlist_tracks (playlist_id, track_id, position)
             VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
            [playlist.id, savedTrack.id, position++]
          );
          importedTracks.push(formatTrack(savedTrack));
        } catch (trackErr) {
          await updateImportJob(jobId, {
            status: "failed",
            progress: 100,
            error_message: trackErr?.message || "Gagal memproses track."
          });
          failedTracks.push({
            job_id: jobId,
            title: item?.title || "Unknown Track",
            artists: item?.artists || "Unknown Artist",
            url: item?.url || null,
            error: trackErr?.message || "Gagal memproses track."
          });
        }
      }

      return res.status(201).json({
        status: true,
        message: `Playlist "${playlistName}" berhasil diimpor (${importedTracks.length}/${sourceTracks.length} track tersimpan).`,
        data: {
          job_group_id: jobGroupId,
          playlist,
          tracks: importedTracks,
          failed_tracks: failedTracks,
          summary: {
            total_found_in_spotify: plJson.tracks.length,
            selected_attempted: sourceTracks.length,
            imported: importedTracks.length,
            failed: failedTracks.length,
            max_tracks_per_request: MAX_PLAYLIST_IMPORT_TRACKS
          }
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_IMPORT_SPOTIFY_PLAYLIST_ERROR", err);
    }
  });

  // ============================================================
  // ENDPOINT PUBLIK LAINNYA (TERINTEGRASI PROFIL USER)
  // ============================================================
  app.get("/routers/music/public/tracks", async (req, res) => {
    try {
      const page = parsePositiveInt(req.query?.page, 1);
      const limit = Math.min(parsePositiveInt(req.query?.limit, 20), 100);
      const offset = (page - 1) * limit;
      const q = typeof req.query?.q === "string" ? req.query.q.trim() : "";
      const artist = typeof req.query?.artist === "string" ? req.query.artist.trim() : "";
      const genre = typeof req.query?.genre === "string" ? req.query.genre.trim() : "";
      const albumId = parsePositiveInt(req.query?.album_id);
      const sort = typeof req.query?.sort === "string" ? req.query.sort.trim().toLowerCase() : "latest";

      const where = [];
      const params = [];
      if (q) {
        params.push(`%${q}%`);
        const idx = params.length;
        where.push(`(title ILIKE $${idx} OR artist_name ILIKE $${idx} OR album_name ILIKE $${idx} OR genre ILIKE $${idx})`);
      }
      if (artist) { params.push(`%${artist}%`); where.push(`artist_name ILIKE $${params.length}`); }
      if (genre) { params.push(`%${genre}%`); where.push(`genre ILIKE $${params.length}`); }
      if (albumId) { params.push(albumId); where.push(`album_id = $${params.length}`); }

      const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
      let orderBy = "id DESC";
      if (sort === "popular" || sort === "plays") orderBy = "play_count DESC, id DESC";
      else if (sort === "most_liked" || sort === "likes") orderBy = "like_count DESC, id DESC";
      else if (sort === "title") orderBy = "title ASC, id DESC";

      const { rows: countRows } = await dbQuery(`SELECT COUNT(*) AS total FROM music_tracks ${whereClause}`, params);
      const total = Number(countRows[0]?.total || 0);
      const { rows } = await dbQuery(
        `SELECT * FROM music_tracks ${whereClause} ORDER BY ${orderBy} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      );

      return res.json({
        status: true,
        message: "Daftar lagu berhasil dimuat.",
        data: rows.map(formatTrack),
        pagination: { page, limit, total, total_pages: Math.max(Math.ceil(total / limit), 1) }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_TRACKS_ERROR", err);
    }
  });

  app.get("/routers/music/public/tracks/:id", async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      if (!id) return res.status(400).json({ status: false, message: "ID track tidak valid." });
      const { rows } = await dbQuery("SELECT * FROM music_tracks WHERE id = $1 LIMIT 1", [id]);
      if (!rows.length) return res.status(404).json({ status: false, message: "Track tidak ditemukan." });

      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const { rows: likedRows } = await dbQuery(
        "SELECT id FROM music_track_likes WHERE track_id = $1 AND user_key = $2 LIMIT 1",
        [id, userKey]
      );
      return res.json({ status: true, data: { ...formatTrack(rows[0]), is_liked: likedRows.length > 0 } });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_GET_TRACK_ERROR", err);
    }
  });

  app.post("/routers/music/public/tracks/:id/play", async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      if (!id) return res.status(400).json({ status: false, message: "ID track tidak valid." });
      const { rows } = await dbQuery("SELECT id FROM music_tracks WHERE id = $1 LIMIT 1", [id]);
      if (!rows.length) return res.status(404).json({ status: false, message: "Track tidak ditemukan." });

      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);

      await dbQuery("UPDATE music_tracks SET play_count = COALESCE(play_count, 0) + 1 WHERE id = $1", [id]);
      await dbQuery("INSERT INTO music_play_history (track_id, user_key) VALUES ($1, $2)", [id, userKey]);
      if (authUser?.id) {
        await dbQuery("UPDATE music_users SET total_plays = total_plays + 1, updated_at = NOW() WHERE id = $1", [authUser.id]);
      }

      const { rows: updatedRows } = await dbQuery("SELECT * FROM music_tracks WHERE id = $1 LIMIT 1", [id]);
      return res.json({ status: true, message: "Pemutaran lagu tercatat.", data: formatTrack(updatedRows[0]) });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_PLAY_TRACK_ERROR", err);
    }
  });

  app.post("/routers/music/public/tracks/:id/like", async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      if (!id) return res.status(400).json({ status: false, message: "ID track tidak valid." });
      const { rows } = await dbQuery("SELECT id, like_count FROM music_tracks WHERE id = $1 LIMIT 1", [id]);
      if (!rows.length) return res.status(404).json({ status: false, message: "Track tidak ditemukan." });

      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const { rows: existing } = await dbQuery(
        "SELECT id FROM music_track_likes WHERE track_id = $1 AND user_key = $2 LIMIT 1",
        [id, userKey]
      );

      let liked = false;
      if (existing.length > 0) {
        await dbQuery("DELETE FROM music_track_likes WHERE track_id = $1 AND user_key = $2", [id, userKey]);
        await dbQuery("UPDATE music_tracks SET like_count = GREATEST(COALESCE(like_count, 0) - 1, 0) WHERE id = $1", [id]);
        if (authUser?.id) {
          await dbQuery("UPDATE music_users SET total_likes = GREATEST(total_likes - 1, 0), updated_at = NOW() WHERE id = $1", [authUser.id]);
        }
      } else {
        await dbQuery("INSERT INTO music_track_likes (track_id, user_key) VALUES ($1, $2)", [id, userKey]);
        await dbQuery("UPDATE music_tracks SET like_count = COALESCE(like_count, 0) + 1 WHERE id = $1", [id]);
        if (authUser?.id) {
          await dbQuery("UPDATE music_users SET total_likes = total_likes + 1, updated_at = NOW() WHERE id = $1", [authUser.id]);
        }
        liked = true;
      }

      const { rows: updatedRows } = await dbQuery("SELECT id, like_count FROM music_tracks WHERE id = $1 LIMIT 1", [id]);
      return res.json({
        status: true,
        message: liked ? "Lagu disukai." : "Suka pada lagu dibatalkan.",
        data: { track_id: id, liked, like_count: Number(updatedRows[0]?.like_count || 0) }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIKE_TRACK_ERROR", err);
    }
  });

  app.get("/routers/music/public/likes", async (req, res) => {
    try {
      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const { rows } = await dbQuery(
        `SELECT t.* FROM music_track_likes l
         INNER JOIN music_tracks t ON t.id = l.track_id
         WHERE l.user_key = $1 ORDER BY l.id DESC`,
        [userKey]
      );
      return res.json({ status: true, data: rows.map(formatTrack) });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_LIKES_ERROR", err);
    }
  });

  app.get("/routers/music/public/albums", async (req, res) => {
    try {
      const { rows } = await dbQuery("SELECT * FROM music_albums ORDER BY id DESC");
      return res.json({ status: true, data: rows });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_ALBUMS_ERROR", err);
    }
  });

  app.get("/routers/music/public/albums/:id", async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      if (!id) return res.status(400).json({ status: false, message: "ID album tidak valid." });
      const { rows: albums } = await dbQuery("SELECT * FROM music_albums WHERE id = $1 LIMIT 1", [id]);
      if (!albums.length) return res.status(404).json({ status: false, message: "Album tidak ditemukan." });
      const { rows: tracks } = await dbQuery("SELECT * FROM music_tracks WHERE album_id = $1 ORDER BY id ASC", [id]);
      return res.json({ status: true, data: { ...albums[0], tracks: tracks.map(formatTrack) } });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_GET_ALBUM_ERROR", err);
    }
  });

  app.get("/routers/music/public/artists", async (req, res) => {
    try {
      const { rows } = await dbQuery("SELECT * FROM music_artists ORDER BY name ASC");
      return res.json({ status: true, data: rows });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_ARTISTS_ERROR", err);
    }
  });

  app.get("/routers/music/public/playlists", async (req, res) => {
    try {
      const { rows } = await dbQuery("SELECT * FROM music_playlists WHERE is_public = 1 ORDER BY id DESC");
      return res.json({ status: true, data: rows });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_PLAYLISTS_ERROR", err);
    }
  });

  app.get("/routers/music/public/playlists/:id", async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      if (!id) return res.status(400).json({ status: false, message: "ID playlist tidak valid." });
      const { rows: playlists } = await dbQuery("SELECT * FROM music_playlists WHERE id = $1 LIMIT 1", [id]);
      if (!playlists.length) return res.status(404).json({ status: false, message: "Playlist tidak ditemukan." });
      const { rows: tracks } = await dbQuery(
        `SELECT t.*, pt.position FROM music_playlist_tracks pt
         INNER JOIN music_tracks t ON t.id = pt.track_id
         WHERE pt.playlist_id = $1 ORDER BY pt.position ASC, pt.id ASC`,
        [id]
      );
      return res.json({
        status: true,
        data: { ...playlists[0], tracks: tracks.map((r) => ({ ...formatTrack(r), position: Number(r.position || 1) })) }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_GET_PLAYLIST_ERROR", err);
    }
  });

  app.get("/routers/music/public/history", async (req, res) => {
    try {
      const page = parsePositiveInt(req.query?.page, 1);
      const limit = Math.min(parsePositiveInt(req.query?.limit, 20), 100);
      const offset = (page - 1) * limit;
      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);

      const { rows: countRows } = await dbQuery("SELECT COUNT(*) AS total FROM music_play_history WHERE user_key = $1", [userKey]);
      const total = Number(countRows[0]?.total || 0);
      const { rows } = await dbQuery(
        `SELECT t.*, h.played_at FROM music_play_history h
         INNER JOIN music_tracks t ON t.id = h.track_id
         WHERE h.user_key = $1 ORDER BY h.id DESC LIMIT $2 OFFSET $3`,
        [userKey, limit, offset]
      );
      return res.json({
        status: true,
        data: rows.map((r) => ({ ...formatTrack(r), played_at: r.played_at })),
        pagination: { page, limit, total, total_pages: Math.max(Math.ceil(total / limit), 1) }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_GET_PLAY_HISTORY_ERROR", err);
    }
  });

  app.get("/routers/music/public/user/stats", async (req, res) => {
    try {
      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const { rows: historyRows } = await dbQuery(
        `SELECT h.played_at, t.duration_sec, t.genre, t.artist_name
         FROM music_play_history h INNER JOIN music_tracks t ON t.id = h.track_id
         WHERE h.user_key = $1 ORDER BY h.played_at DESC`,
        [userKey]
      );
      const totalPlays = historyRows.length;
      let totalDurationSec = 0;
      const artistCounts = {};
      const genreCounts = {};
      const activeDaysSet = new Set();

      for (const row of historyRows) {
        totalDurationSec += Number(row.duration_sec || 0);
        if (row.played_at) activeDaysSet.add(new Date(row.played_at).toISOString().split("T")[0]);
        if (row.artist_name) artistCounts[row.artist_name] = (artistCounts[row.artist_name] || 0) + 1;
        if (row.genre) genreCounts[row.genre] = (genreCounts[row.genre] || 0) + 1;
      }

      let currentStreak = 0;
      if (activeDaysSet.size > 0) {
        const today = new Date().toISOString().split("T")[0];
        const yesterday = new Date(Date.now() - 86400000).toISOString().split("T")[0];
        const checkDate = new Date();
        if (activeDaysSet.has(today) || activeDaysSet.has(yesterday)) {
          if (!activeDaysSet.has(today)) checkDate.setDate(checkDate.getDate() - 1);
          while (activeDaysSet.has(checkDate.toISOString().split("T")[0])) {
            currentStreak++;
            checkDate.setDate(checkDate.getDate() - 1);
          }
        }
      }

      const topArtist = Object.keys(artistCounts).reduce((a, b) => (artistCounts[a] > artistCounts[b] ? a : b), null);
      const topGenre = Object.keys(genreCounts).reduce((a, b) => (genreCounts[a] > genreCounts[b] ? a : b), null);

      return res.json({
        status: true,
        data: {
          total_plays: totalPlays,
          total_likes: authUser ? Number(authUser.total_likes || 0) : null,
          total_listening_time_minutes: Math.round(totalDurationSec / 60),
          listening_streak_days: currentStreak,
          unique_days_active: activeDaysSet.size,
          top_artist: topArtist || "Belum ada data",
          top_genre: topGenre || "Belum ada data"
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_USER_STATS_ERROR", err);
    }
  });

  app.post("/routers/music/public/playlists", async (req, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      if (!name) return res.status(400).json({ status: false, message: "Field 'name' playlist wajib diisi." });

      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const coverUrl = await persistImageInput({
        file: getSingleFile(req.files, ["cover", "image"]),
        url: req.body?.cover_url,
        base64: req.body?.cover_base64,
        nameHint: `playlist_${Date.now()}`
      });
      const isPublic = req.body?.is_public === false || String(req.body?.is_public) === "0" ? 0 : 1;

      const { rows } = await dbQuery(
        `INSERT INTO music_playlists (user_id, owner_user_id, user_key, name, description, cover_url, is_public)
         VALUES (NULL, $1, $2, $3, $4, $5, $6) RETURNING *`,
        [authUser?.id || null, userKey, name, normalizeText(req.body?.description), coverUrl, isPublic]
      );
      return res.status(201).json({ status: true, message: "Playlist berhasil dibuat.", data: rows[0] });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_CREATE_PLAYLIST_ERROR", err);
    }
  });

  app.put("/routers/music/public/playlists/:id", async (req, res) => {
    try {
      const playlistId = parsePositiveInt(req.params?.id);
      if (!playlistId) return res.status(400).json({ status: false, message: "ID playlist tidak valid." });

      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const { rows: pl } = await dbQuery("SELECT * FROM music_playlists WHERE id = $1 LIMIT 1", [playlistId]);
      if (!pl.length) return res.status(404).json({ status: false, message: "Playlist tidak ditemukan." });

      const isOwner =
        (authUser?.id && pl[0].owner_user_id === authUser.id) ||
        (!pl[0].owner_user_id && pl[0].user_key === userKey);
      if (!isOwner) return res.status(403).json({ status: false, message: "Tidak memiliki izin mengedit playlist ini." });

      const existing = pl[0];
      const name = typeof req.body?.name === "string" && req.body.name.trim() ? req.body.name.trim() : existing.name;
      const description = req.body?.description !== undefined ? normalizeText(req.body.description) : existing.description;
      const coverUrl =
        req.body?.cover_url !== undefined || req.files?.cover || req.body?.cover_base64
          ? await persistImageInput({
              file: getSingleFile(req.files, ["cover", "image"]),
              url: req.body?.cover_url,
              base64: req.body?.cover_base64,
              nameHint: `playlist_${playlistId}`
            })
          : existing.cover_url;
      const isPublic =
        req.body?.is_public !== undefined
          ? req.body.is_public === false || String(req.body.is_public) === "0" ? 0 : 1
          : existing.is_public;

      const { rows: updated } = await dbQuery(
        "UPDATE music_playlists SET name = $1, description = $2, cover_url = $3, is_public = $4 WHERE id = $5 RETURNING *",
        [name, description, coverUrl, isPublic, playlistId]
      );
      return res.json({ status: true, message: "Playlist berhasil diperbarui.", data: updated[0] });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_UPDATE_PLAYLIST_ERROR", err);
    }
  });

  app.delete("/routers/music/public/playlists/:id", async (req, res) => {
    try {
      const playlistId = parsePositiveInt(req.params?.id);
      if (!playlistId) return res.status(400).json({ status: false, message: "ID playlist tidak valid." });

      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const { rows: pl } = await dbQuery("SELECT id, owner_user_id, user_key FROM music_playlists WHERE id = $1 LIMIT 1", [playlistId]);
      if (!pl.length) return res.status(404).json({ status: false, message: "Playlist tidak ditemukan." });

      const isOwner =
        (authUser?.id && pl[0].owner_user_id === authUser.id) ||
        (!pl[0].owner_user_id && pl[0].user_key === userKey);
      if (!isOwner) return res.status(403).json({ status: false, message: "Tidak memiliki izin menghapus playlist ini." });

      await dbQuery("DELETE FROM music_playlist_tracks WHERE playlist_id = $1", [playlistId]);
      await dbQuery("DELETE FROM music_playlists WHERE id = $1", [playlistId]);
      return res.json({ status: true, message: "Playlist berhasil dihapus." });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_DELETE_PLAYLIST_ERROR", err);
    }
  });

  app.post("/routers/music/public/playlists/:id/tracks", async (req, res) => {
    try {
      const playlistId = parsePositiveInt(req.params?.id);
      const trackId = parsePositiveInt(req.body?.track_id);
      if (!playlistId || !trackId) return res.status(400).json({ status: false, message: "playlist_id dan track_id wajib valid." });

      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const { rows: pl } = await dbQuery("SELECT id, owner_user_id, user_key FROM music_playlists WHERE id = $1 LIMIT 1", [playlistId]);
      if (!pl.length) return res.status(404).json({ status: false, message: "Playlist tidak ditemukan." });

      const isOwner =
        (authUser?.id && pl[0].owner_user_id === authUser.id) ||
        (!pl[0].owner_user_id && pl[0].user_key === userKey);
      if (!isOwner) return res.status(403).json({ status: false, message: "Tidak memiliki akses mengubah playlist ini." });

      const { rows: tr } = await dbQuery("SELECT id FROM music_tracks WHERE id = $1 LIMIT 1", [trackId]);
      if (!tr.length) return res.status(404).json({ status: false, message: "Track tidak ditemukan." });

      const { rows: posRows } = await dbQuery(
        "SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM music_playlist_tracks WHERE playlist_id = $1",
        [playlistId]
      );
      const nextPos = Number(posRows[0]?.next_pos || 1);
      await dbQuery(
        "INSERT INTO music_playlist_tracks (playlist_id, track_id, position) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
        [playlistId, trackId, nextPos]
      );
      return res.status(201).json({ status: true, message: "Track ditambahkan ke playlist.", data: { playlist_id: playlistId, track_id: trackId, position: nextPos } });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_ADD_PLAYLIST_TRACK_ERROR", err);
    }
  });

  app.delete("/routers/music/public/playlists/:id/tracks/:trackId", async (req, res) => {
    try {
      const playlistId = parsePositiveInt(req.params?.id);
      const trackId = parsePositiveInt(req.params?.trackId);
      if (!playlistId || !trackId) return res.status(400).json({ status: false, message: "ID tidak valid." });

      const authUser = await resolveAuthUser(req);
      const userKey = getReaderKey(req, authUser);
      const { rows: pl } = await dbQuery("SELECT id, owner_user_id, user_key FROM music_playlists WHERE id = $1 LIMIT 1", [playlistId]);
      if (!pl.length) return res.status(404).json({ status: false, message: "Playlist tidak ditemukan." });

      const isOwner =
        (authUser?.id && pl[0].owner_user_id === authUser.id) ||
        (!pl[0].owner_user_id && pl[0].user_key === userKey);
      if (!isOwner) return res.status(403).json({ status: false, message: "Tidak diizinkan mengubah playlist ini." });

      const delResult = await dbQuery("DELETE FROM music_playlist_tracks WHERE playlist_id = $1 AND track_id = $2", [playlistId, trackId]);
      if (!delResult.rowCount) return res.status(404).json({ status: false, message: "Track tidak ditemukan di dalam playlist." });
      return res.json({ status: true, message: "Track dihapus dari playlist." });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_REMOVE_PLAYLIST_TRACK_ERROR", err);
    }
  });
}
