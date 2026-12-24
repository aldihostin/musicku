import crypto from "node:crypto";
import "dotenv/config";
import bcrypt from "bcryptjs";
import { dbQuery } from "../../src/db.js";

const MAX_AUDIO_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;  // 5 MB
const MAX_PLAYLIST_IMPORT_TRACKS = 15;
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

  if (
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47
  ) {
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
    header[0] === 0x52 &&
    header[1] === 0x49 &&
    header[2] === 0x46 &&
    header[3] === 0x46 &&
    header[8] === 0x57 &&
    header[9] === 0x41 &&
    header[10] === 0x56 &&
    header[11] === 0x45
  ) {
    return { ext: "wav", mime: "audio/wav" };
  }
  if (
    header[0] === 0x4f &&
    header[1] === 0x67 &&
    header[2] === 0x67 &&
    header[3] === 0x53
  ) {
    return { ext: "ogg", mime: "audio/ogg" };
  }
  if (
    header[0] === 0x1a &&
    header[1] === 0x45 &&
    header[2] === 0xdf &&
    header[3] === 0xa3
  ) {
    return { ext: "webm", mime: "audio/webm" };
  }
  if (
    header[4] === 0x66 &&
    header[5] === 0x74 &&
    header[6] === 0x79 &&
    header[7] === 0x70
  ) {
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
  if (ct.includes("mpeg") || ct.includes("mp3")) {
    return { ext: "mp3", mime: "audio/mpeg" };
  }
  if (ct.includes("mp4") || ct.includes("m4a") || ct.includes("aac")) {
    return { ext: "m4a", mime: "audio/mp4" };
  }
  if (ct.includes("ogg")) {
    return { ext: "ogg", mime: "audio/ogg" };
  }
  if (ct.includes("wav")) {
    return { ext: "wav", mime: "audio/wav" };
  }
  if (ct.includes("webm")) {
    return { ext: "webm", mime: "audio/webm" };
  }

  const urlLower = String(url || "").toLowerCase();
  if (/\.mp3(\?|$)/i.test(urlLower) || ct.includes("audio/")) {
    return { ext: defaultExt, mime: "audio/mpeg" };
  }
  if (/\.m4a(\?|$)/i.test(urlLower)) {
    return { ext: "m4a", mime: "audio/mp4" };
  }
  if (/\.ogg(\?|$)/i.test(urlLower)) {
    return { ext: "ogg", mime: "audio/ogg" };
  }
  if (/\.webm(\?|$)/i.test(urlLower)) {
    return { ext: "webm", mime: "audio/webm" };
  }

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
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function getReaderKey(req) {
  const headerKey =
    typeof req.headers["x-user-key"] === "string"
      ? req.headers["x-user-key"].trim()
      : "";
  if (headerKey) {
    return `uk:${headerKey.slice(0, 120)}`;
  }

  const forwardedFor =
    typeof req.headers["x-forwarded-for"] === "string"
      ? req.headers["x-forwarded-for"].split(",")[0].trim()
      : "";

  const rawIp =
    forwardedFor ||
    req.ip ||
    req.socket?.remoteAddress ||
    "";

  const cleanIp = String(rawIp).replace(/^::ffff:/, "").trim();
  if (cleanIp) {
    return `ip:${cleanIp.slice(0, 100)}`;
  }

  const ua = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : "";
  const hash = crypto.createHash("sha256").update(ua).digest("hex").slice(0, 24);
  return `guest:${hash}`;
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
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    }
  });
  if (!res.ok) {
    throw new Error(`Request gagal (${res.status} ${res.statusText})`);
  }
  return res.json();
}

async function downloadBufferFromUrl(url, maxBytes = MAX_AUDIO_SIZE_BYTES, timeoutMs = 60000) {
  if (!url || typeof url !== "string") {
    throw new Error("URL media tidak valid.");
  }

  const res = await fetch(url, {
    method: "GET",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Accept: "*/*",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    },
    redirect: "follow"
  });

  if (!res.ok) {
    throw new Error(`Gagal mengunduh media (${res.status} ${res.statusText})`);
  }

  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const cl = Number(contentLengthHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new Error(`Ukuran file melebihi batas (${cl} > ${maxBytes} bytes).`);
    }
  }

  const arrayBuf = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);

  if (buffer.length === 0) {
    throw new Error("File media kosong.");
  }
  if (buffer.length > maxBytes) {
    throw new Error(`Ukuran file melebihi batas (${buffer.length} > ${maxBytes} bytes).`);
  }

  return {
    buffer,
    upstreamContentType: res.headers.get("content-type") || null
  };
}

async function uploadToCloud(buffer, originalName = null, forcedMeta = null) {
  const f =
    forcedMeta?.ext && forcedMeta?.mime ? forcedMeta : detectFileType(buffer);
  const hasCustomName =
    typeof originalName === "string" && originalName.trim().length > 0;
  const baseName = hasCustomName ? originalName.trim() : String(Date.now());
  const filename = /\.[a-z0-9]+$/i.test(baseName)
    ? baseName
    : `${baseName}.${f.ext}`;
  const customFieldName = baseName.replace(/\.[a-z0-9]+$/i, "");

  const form = new FormData();
  const blob = new Blob([buffer], { type: f.mime });
  form.append("file", blob, filename);
  if (hasCustomName && customFieldName) {
    form.append("filename", customFieldName);
  }

  const res = await fetch(LUNARA_UPLOAD_URL, {
    method: "POST",
    body: form,
    signal: AbortSignal.timeout(60000)
  });

  if (!res.ok) {
    throw new Error(`Upload gagal: ${res.status} ${res.statusText}`);
  }

  const json = await res.json();
  const downloadUrl = json?.file_url || json?.url;
  if (!downloadUrl) {
    throw new Error(json?.message || "URL file tidak ditemukan pada respons upload.");
  }

  return {
    downloadUrl: String(downloadUrl).trim(),
    filename: json.filename || filename,
    ext: f.ext,
    mime: json.mimetype || f.mime,
    size: Number(json.size || buffer.length)
  };
}

async function persistCoverToCloud(coverUrl, nameHint = "cover") {
  const cleanUrl = normalizeText(coverUrl);
  if (!cleanUrl) return null;

  try {
    const { buffer, upstreamContentType } = await downloadBufferFromUrl(
      cleanUrl,
      MAX_IMAGE_SIZE_BYTES,
      25000
    );
    const detected = detectFileType(buffer);
    const meta = ALLOWED_IMAGE_EXTS.includes(detected.ext)
      ? detected
      : String(upstreamContentType || "").includes("png")
      ? { ext: "png", mime: "image/png" }
      : { ext: "jpg", mime: "image/jpeg" };

    const uploaded = await uploadToCloud(
      buffer,
      safeFilename(`${nameHint} cover`, meta.ext),
      meta
    );
    return uploaded.downloadUrl;
  } catch (err) {
    console.error("PERSIST_COVER_ERROR:", err?.message || err);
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
      headers: {
        Accept: "application/json",
        "User-Agent": "MusicApp/1.0 (https://lrclib.net)"
      }
    });

    if (!res.ok) return null;
    const results = await res.json();
    if (!Array.isArray(results) || results.length === 0) return null;

    const best =
      results.find(
        (item) => typeof item?.syncedLyrics === "string" && item.syncedLyrics.trim()
      ) ||
      results.find(
        (item) => typeof item?.plainLyrics === "string" && item.plainLyrics.trim()
      ) ||
      results[0];

    const lyrics =
      normalizeText(best?.syncedLyrics) || normalizeText(best?.plainLyrics) || null;
    if (!lyrics) return null;

    return {
      lyrics,
      duration: Number.isFinite(Number(best?.duration))
        ? Math.max(0, Math.round(Number(best.duration)))
        : 0,
      album: normalizeText(best?.albumName) || null
    };
  } catch (err) {
    console.error("FETCH_LRCLIB_LYRICS_ERROR:", err?.message || err);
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
      await dbQuery("UPDATE music_artists SET avatar_url = $1 WHERE id = $2", [
        avatarUrl,
        rows[0].id
      ]);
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
     WHERE LOWER(TRIM(title)) = LOWER($1)
       AND LOWER(TRIM(artist_name)) = LOWER($2)
     LIMIT 1`,
    [cleanTitle, artistName]
  );

  if (rows.length > 0) {
    if (!rows[0].cover_url && coverUrl) {
      await dbQuery("UPDATE music_albums SET cover_url = $1 WHERE id = $2", [
        coverUrl,
        rows[0].id
      ]);
    }
    return rows[0].id;
  }

  const { rows: insRows } = await dbQuery(
    `INSERT INTO music_albums (title, artist_id, artist_name, cover_url, release_year, genre)
     VALUES ($1, $2, $3, $4, NULL, NULL)
     RETURNING id`,
    [cleanTitle, artistId, artistName, coverUrl]
  );
  return insRows[0]?.id || null;
}

async function importSingleSpotifyTrack(item, defaultCoverUrl = null) {
  const spotifyTrackUrl = normalizeText(item?.url);
  let detailData = null;

  if (spotifyTrackUrl) {
    const detailJson = await fetchJsonWithHeaders(
      `${NEXADEV_SPOTIFY_TRACK_URL}?url=${encodeURIComponent(spotifyTrackUrl)}`,
      45000
    );
    if (detailJson?.status && detailJson?.data) {
      detailData = detailJson.data;
    }
  }

  const artistName =
    normalizeText(detailData?.artist) ||
    normalizeText(item?.artists) ||
    "Unknown Artist";

  const title =
    normalizeText(detailData?.title) ||
    cleanSongTitle(item?.title, artistName);

  const albumName = normalizeText(item?.album) || null;

  const rawCoverUrl =
    normalizeText(detailData?.thumbnail) ||
    normalizeText(item?.cover) ||
    normalizeText(defaultCoverUrl);

  const audioSourceUrl =
    normalizeText(detailData?.url) || normalizeText(detailData?.preview);

  if (!audioSourceUrl) {
    throw new Error("URL audio / preview tidak ditemukan pada respons Spotify.");
  }

  const { buffer, upstreamContentType } = await downloadBufferFromUrl(
    audioSourceUrl,
    MAX_AUDIO_SIZE_BYTES,
    90000
  );

  const meta = resolveAudioMeta(
    buffer,
    upstreamContentType,
    audioSourceUrl,
    "mp3"
  );
  if (!ALLOWED_AUDIO_EXTS.includes(meta.ext)) {
    throw new Error(`Format audio tidak didukung (${meta.ext}).`);
  }

  const uploadedAudio = await uploadToCloud(
    buffer,
    safeFilename(`${title} - ${artistName}`, meta.ext),
    meta
  );

  const coverUrl = await persistCoverToCloud(
    rawCoverUrl,
    `${title} - ${artistName}`
  );

  const lyricInfo = await fetchLyricsFromLrclib(title, artistName);
  const lyrics = lyricInfo?.lyrics || null;

  let durationSec =
    parseDurationToSec(detailData?.duration) ||
    parseDurationToSec(item?.duration) ||
    0;
  if (!durationSec && lyricInfo?.duration) {
    durationSec = lyricInfo.duration;
  }

  const artistId = await ensureArtist(artistName, coverUrl);
  const albumId = await ensureAlbum({
    title: albumName || lyricInfo?.album,
    artistId,
    artistName,
    coverUrl
  });

  const { rows: existingTracks } = await dbQuery(
    `SELECT * FROM music_tracks
     WHERE LOWER(TRIM(title)) = LOWER($1)
       AND LOWER(TRIM(artist_name)) = LOWER($2)
     LIMIT 1`,
    [title, artistName]
  );

  if (existingTracks.length > 0) {
    const existing = existingTracks[0];
    if (lyrics && !existing.lyrics) {
      const { rows: updated } = await dbQuery(
        "UPDATE music_tracks SET lyrics = $1 WHERE id = $2 RETURNING *",
        [lyrics, existing.id]
      );
      return updated[0] || existing;
    }
    return existing;
  }

  const { rows: inserted } = await dbQuery(
    `INSERT INTO music_tracks (
      user_id, title, artist_id, artist_name, album_id, album_name,
      genre, duration_sec, audio_url, cover_url, lyrics,
      file_ext, mime_type, file_size, is_explicit, source
    ) VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 0, 'spotify')
    RETURNING *`,
    [
      title,
      artistId,
      artistName,
      albumId,
      albumName || lyricInfo?.album || null,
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

  if (!inserted.length) {
    throw new Error("Gagal menyimpan track ke database.");
  }

  return inserted[0];
}


// ===== Akun user & daftar impor =====
const PL_API = NEXADEV_SPOTIFY_PL_URL;
const BASE = "/routers/music/member";
const clean = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const fail = (res, code, message) => res.status(code).json({ status: false, message });
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); }
  catch (e) { console.error("MEMBER_ERROR:", e); fail(res, 500, "Terjadi kesalahan server."); }
};

function ownerOf(req) {
  const s = req.session || {};
  if (s.member?.id) return `user:${s.member.id}`;
  const admin = s.musicAdmin?.id || ((s.user?.role === "admin" || s.user?.isAdmin) && s.user.id);
  return admin ? `admin:${admin}` : null;
}
const auth = (fn) => wrap(async (req, res) => {
  const owner = ownerOf(req);
  if (!owner) return fail(res, 401, "Silakan login dulu.");
  await fn(req, res, owner);
});
const startSession = (req, id) => new Promise((ok, no) =>
  req.session.regenerate((e) => {
    if (e) return no(e);
    req.session.member = { id };
    req.session.save((err) => (err ? no(err) : ok()));
  }));

const attempts = new Map();
function limited(req) {
  const now = Date.now();
  const list = (attempts.get(req.ip) || []).filter((t) => now - t < 600000);
  list.push(now);
  attempts.set(req.ip, list);
  return list.length > 20;
}

// tracks bisa datang sebagai array atau teks JSON, tergantung driver/tipe kolom
function toList(v) {
  try {
    while (typeof v === "string") v = JSON.parse(v);
  } catch { return []; }
  if (!Array.isArray(v)) return [];
  return v.flatMap((t) => (typeof t === "string" || Array.isArray(t) ? toList(t) : t ? [t] : []));
}

async function fetchPlaylist(url) {
  const r = await fetch(`${PL_API}?url=${encodeURIComponent(url)}`, { signal: AbortSignal.timeout(45000) });
  const json = await r.json();
  if (!json.status || !Array.isArray(json.tracks)) throw new Error("Playlist tidak bisa dibaca.");
  return { title: json.data?.title || "Playlist", tracks: json.tracks.map((t) => ({
    title: t.title, artists: t.artists, album: t.album, duration: t.duration, cover: t.cover, url: t.url })) };
}
const isPlaylist = (url) => /^https:\/\/open\.spotify\.com\/playlist\/[A-Za-z0-9]+(\?.*)?$/.test(url);

async function runImport(jobId, url, picked) {
  try {
    const pl = await fetchPlaylist(url);
    const chosen = pl.tracks.filter((t) => picked.has(t.url));
    if (!chosen.length) throw new Error("Lagu pilihan tidak ditemukan.");
    await dbQuery("UPDATE music_import_jobs SET title=$2 WHERE id=$1", [jobId, pl.title]);
    // simpan bertahap agar progres terlihat
    for (let n = 25; n < chosen.length + 25; n += 25) {
      await dbQuery("UPDATE music_import_jobs SET tracks=$2 WHERE id=$1", [jobId, JSON.stringify(chosen.slice(0, n))]);
    }
    await dbQuery("UPDATE music_import_jobs SET status='done' WHERE id=$1", [jobId]);
  } catch (e) {
    await dbQuery("UPDATE music_import_jobs SET status='failed', error=$2 WHERE id=$1",
      [jobId, String(e.message).slice(0, 200)]).catch(console.error);
  }
}

export default function (app) {
  // 1. Daftar Lagu Publik (Search, Filter, Sort, Pagination)
  app.get("/routers/music/public/tracks", async (req, res) => {
    try {
      const page = parsePositiveInt(req.query?.page, 1);
      const limit = Math.min(parsePositiveInt(req.query?.limit, 20), 100);
      const offset = (page - 1) * limit;

      const q = typeof req.query?.q === "string" ? req.query.q.trim() : "";
      const artist =
        typeof req.query?.artist === "string" ? req.query.artist.trim() : "";
      const genre =
        typeof req.query?.genre === "string" ? req.query.genre.trim() : "";
      const albumId = parsePositiveInt(req.query?.album_id);
      const sort =
        typeof req.query?.sort === "string"
          ? req.query.sort.trim().toLowerCase()
          : "latest";

      const where = [];
      const params = [];

      if (q) {
        const idx = params.length + 1;
        where.push(
          `(title ILIKE $${idx} OR artist_name ILIKE $${idx} OR album_name ILIKE $${idx} OR genre ILIKE $${idx})`
        );
        params.push(`%${q}%`);
      }

      if (artist) {
        params.push(`%${artist}%`);
        where.push(`artist_name ILIKE $${params.length}`);
      }

      if (genre) {
        params.push(`%${genre}%`);
        where.push(`genre ILIKE $${params.length}`);
      }

      if (albumId) {
        params.push(albumId);
        where.push(`album_id = $${params.length}`);
      }

      const whereClause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

      let orderBy = "id DESC";
      if (sort === "popular" || sort === "plays") {
        orderBy = "play_count DESC, id DESC";
      } else if (sort === "most_liked" || sort === "likes") {
        orderBy = "like_count DESC, id DESC";
      } else if (sort === "title") {
        orderBy = "title ASC, id DESC";
      }

      const { rows: countRows } = await dbQuery(
        `SELECT COUNT(*) AS total FROM music_tracks ${whereClause}`,
        params
      );
      const total = Number(countRows[0]?.total || 0);
      const totalPages = Math.max(Math.ceil(total / limit), 1);

      const limitIdx = params.length + 1;
      const offsetIdx = params.length + 2;
      const { rows } = await dbQuery(
        `SELECT * FROM music_tracks ${whereClause} ORDER BY ${orderBy} LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        [...params, limit, offset]
      );

      return res.json({
        status: true,
        message: "Daftar lagu berhasil dimuat.",
        data: rows.map(formatTrack),
        pagination: {
          page,
          limit,
          total,
          total_pages: totalPages
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_TRACKS_ERROR", err);
    }
  });

  // 2. Detail Satu Lagu + Status Like User
  app.get("/routers/music/public/tracks/:id", async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID track tidak valid." });
      }

      const { rows } = await dbQuery(
        "SELECT * FROM music_tracks WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!rows.length) {
        return res
          .status(404)
          .json({ status: false, message: "Track tidak ditemukan." });
      }

      const userKey = getReaderKey(req);
      const { rows: likedRows } = await dbQuery(
        "SELECT id FROM music_track_likes WHERE track_id = $1 AND user_key = $2 LIMIT 1",
        [id, userKey]
      );

      return res.json({
        status: true,
        message: "Detail track berhasil dimuat.",
        data: {
          ...formatTrack(rows[0]),
          is_liked: likedRows.length > 0
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_GET_TRACK_ERROR", err);
    }
  });

  // 3. Catat Pemutaran Lagu (Play Counter + Riwayat)
  app.post("/routers/music/public/tracks/:id/play", async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID track tidak valid." });
      }

      const { rows } = await dbQuery(
        "SELECT id FROM music_tracks WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!rows.length) {
        return res
          .status(404)
          .json({ status: false, message: "Track tidak ditemukan." });
      }

      const userKey = getReaderKey(req);

      await dbQuery(
        "UPDATE music_tracks SET play_count = COALESCE(play_count, 0) + 1 WHERE id = $1",
        [id]
      );
      await dbQuery(
        "INSERT INTO music_play_history (track_id, user_key) VALUES ($1, $2)",
        [id, userKey]
      );

      const { rows: updatedRows } = await dbQuery(
        "SELECT * FROM music_tracks WHERE id = $1 LIMIT 1",
        [id]
      );

      return res.json({
        status: true,
        message: "Pemutaran lagu tercatat.",
        data: formatTrack(updatedRows[0])
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_PLAY_TRACK_ERROR", err);
    }
  });

  // 4. Toggle Like / Unlike Lagu
  app.post("/routers/music/public/tracks/:id/like", async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID track tidak valid." });
      }

      const { rows } = await dbQuery(
        "SELECT id, like_count FROM music_tracks WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!rows.length) {
        return res
          .status(404)
          .json({ status: false, message: "Track tidak ditemukan." });
      }

      const userKey = getReaderKey(req);
      const { rows: existing } = await dbQuery(
        "SELECT id FROM music_track_likes WHERE track_id = $1 AND user_key = $2 LIMIT 1",
        [id, userKey]
      );

      let liked = false;
      if (existing.length > 0) {
        await dbQuery(
          "DELETE FROM music_track_likes WHERE track_id = $1 AND user_key = $2",
          [id, userKey]
        );
        await dbQuery(
          "UPDATE music_tracks SET like_count = GREATEST(COALESCE(like_count, 0) - 1, 0) WHERE id = $1",
          [id]
        );
        liked = false;
      } else {
        await dbQuery(
          "INSERT INTO music_track_likes (track_id, user_key) VALUES ($1, $2)",
          [id, userKey]
        );
        await dbQuery(
          "UPDATE music_tracks SET like_count = COALESCE(like_count, 0) + 1 WHERE id = $1",
          [id]
        );
        liked = true;
      }

      const { rows: updatedRows } = await dbQuery(
        "SELECT id, like_count FROM music_tracks WHERE id = $1 LIMIT 1",
        [id]
      );

      return res.json({
        status: true,
        message: liked ? "Lagu disukai." : "Suka pada lagu dibatalkan.",
        data: {
          track_id: id,
          liked,
          like_count: Number(updatedRows[0]?.like_count || 0)
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIKE_TRACK_ERROR", err);
    }
  });

  // 5. Daftar Lagu yang Disukai User
  app.get("/routers/music/public/likes", async (req, res) => {
    try {
      const userKey = getReaderKey(req);
      const { rows } = await dbQuery(
        `SELECT t.*
         FROM music_track_likes l
         INNER JOIN music_tracks t ON t.id = l.track_id
         WHERE l.user_key = $1
         ORDER BY l.id DESC`,
        [userKey]
      );

      return res.json({
        status: true,
        message: "Daftar lagu favorit berhasil dimuat.",
        data: rows.map(formatTrack)
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_LIKES_ERROR", err);
    }
  });

  // 6. Daftar Album & Detail Album Beserta Track-nya
  app.get("/routers/music/public/albums", async (req, res) => {
    try {
      const { rows } = await dbQuery("SELECT * FROM music_albums ORDER BY id DESC");
      return res.json({
        status: true,
        message: "Daftar album berhasil dimuat.",
        data: rows
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_ALBUMS_ERROR", err);
    }
  });

  app.get("/routers/music/public/albums/:id", async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID album tidak valid." });
      }

      const { rows: albums } = await dbQuery(
        "SELECT * FROM music_albums WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!albums.length) {
        return res
          .status(404)
          .json({ status: false, message: "Album tidak ditemukan." });
      }

      const { rows: tracks } = await dbQuery(
        "SELECT * FROM music_tracks WHERE album_id = $1 ORDER BY id ASC",
        [id]
      );

      return res.json({
        status: true,
        message: "Detail album berhasil dimuat.",
        data: {
          ...albums[0],
          tracks: tracks.map(formatTrack)
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_GET_ALBUM_ERROR", err);
    }
  });

  // 7. Daftar Artis
  app.get("/routers/music/public/artists", async (req, res) => {
    try {
      const { rows } = await dbQuery("SELECT * FROM music_artists ORDER BY name ASC");
      return res.json({
        status: true,
        message: "Daftar artis berhasil dimuat.",
        data: rows
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_ARTISTS_ERROR", err);
    }
  });

  // 8. Daftar Playlist Publik + Detail Track di Playlist
  app.get("/routers/music/public/playlists", async (req, res) => {
    try {
      const { rows } = await dbQuery(
        "SELECT * FROM music_playlists WHERE is_public = 1 ORDER BY id DESC"
      );
      return res.json({
        status: true,
        message: "Daftar playlist berhasil dimuat.",
        data: rows
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_LIST_PLAYLISTS_ERROR", err);
    }
  });

  app.get("/routers/music/public/playlists/:id", async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID playlist tidak valid." });
      }

      const { rows: playlists } = await dbQuery(
        "SELECT * FROM music_playlists WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!playlists.length) {
        return res
          .status(404)
          .json({ status: false, message: "Playlist tidak ditemukan." });
      }

      const { rows: tracks } = await dbQuery(
        `SELECT t.*, pt.position
         FROM music_playlist_tracks pt
         INNER JOIN music_tracks t ON t.id = pt.track_id
         WHERE pt.playlist_id = $1
         ORDER BY pt.position ASC, pt.id ASC`,
        [id]
      );

      return res.json({
        status: true,
        message: "Detail playlist berhasil dimuat.",
        data: {
          ...playlists[0],
          tracks: tracks.map((row) => ({
            ...formatTrack(row),
            position: Number(row.position || 1)
          }))
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_GET_PLAYLIST_ERROR", err);
    }
  });

  // 9. Riwayat Pemutaran Lagu (Play History)
  app.get("/routers/music/public/history", async (req, res) => {
    try {
      const page = parsePositiveInt(req.query?.page, 1);
      const limit = Math.min(parsePositiveInt(req.query?.limit, 20), 100);
      const offset = (page - 1) * limit;
      const userKey = getReaderKey(req);

      const { rows: countRows } = await dbQuery(
        "SELECT COUNT(*) AS total FROM music_play_history WHERE user_key = $1",
        [userKey]
      );
      const total = Number(countRows[0]?.total || 0);
      const totalPages = Math.max(Math.ceil(total / limit), 1);

      const { rows } = await dbQuery(
        `SELECT t.*, h.played_at 
         FROM music_play_history h
         INNER JOIN music_tracks t ON t.id = h.track_id
         WHERE h.user_key = $1
         ORDER BY h.id DESC
         LIMIT $2 OFFSET $3`,
        [userKey, limit, offset]
      );

      return res.json({
        status: true,
        message: "Riwayat pemutaran lagu berhasil dimuat.",
        data: rows.map((row) => ({
          ...formatTrack(row),
          played_at: row.played_at
        })),
        pagination: {
          page,
          limit,
          total,
          total_pages: totalPages
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_GET_PLAY_HISTORY_ERROR", err);
    }
  });

  // 10. Statistik & Streak Mendengarkan Musik
  app.get("/routers/music/public/user/stats", async (req, res) => {
    try {
      const userKey = getReaderKey(req);

      const { rows: historyRows } = await dbQuery(
        `SELECT h.played_at, t.duration_sec, t.genre, t.artist_name 
         FROM music_play_history h
         INNER JOIN music_tracks t ON t.id = h.track_id
         WHERE h.user_key = $1
         ORDER BY h.played_at DESC`,
        [userKey]
      );

      const totalPlays = historyRows.length;
      let totalDurationSec = 0;
      const artistCounts = {};
      const genreCounts = {};
      const activeDaysSet = new Set();

      for (const row of historyRows) {
        totalDurationSec += Number(row.duration_sec || 0);

        if (row.played_at) {
          const dateStr = new Date(row.played_at).toISOString().split("T")[0];
          activeDaysSet.add(dateStr);
        }

        if (row.artist_name) {
          artistCounts[row.artist_name] = (artistCounts[row.artist_name] || 0) + 1;
        }
        if (row.genre) {
          genreCounts[row.genre] = (genreCounts[row.genre] || 0) + 1;
        }
      }

      const sortedDays = Array.from(activeDaysSet).sort((a, b) => new Date(b) - new Date(a));
      let currentStreak = 0;

      if (sortedDays.length > 0) {
        const today = new Date().toISOString().split("T")[0];
        const yesterday = new Date(Date.now() - 86400000).toISOString().split("T")[0];

        const checkDate = new Date();
        if (activeDaysSet.has(today) || activeDaysSet.has(yesterday)) {
          if (!activeDaysSet.has(today)) {
            checkDate.setDate(checkDate.getDate() - 1);
          }

          while (true) {
            const dStr = checkDate.toISOString().split("T")[0];
            if (activeDaysSet.has(dStr)) {
              currentStreak++;
              checkDate.setDate(checkDate.getDate() - 1);
            } else {
              break;
            }
          }
        }
      }

      const topArtist = Object.keys(artistCounts).reduce(
        (a, b) => (artistCounts[a] > artistCounts[b] ? a : b),
        null
      );
      const topGenre = Object.keys(genreCounts).reduce(
        (a, b) => (genreCounts[a] > genreCounts[b] ? a : b),
        null
      );

      return res.json({
        status: true,
        message: "Statistik mendengarkan berhasil dimuat.",
        data: {
          total_plays: totalPlays,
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

  // 11. Buat Playlist User
  app.post("/routers/music/public/playlists", async (req, res) => {
    try {
      const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
      const description = normalizeText(req.body?.description);
      const isPublic =
        req.body?.is_public === false || String(req.body?.is_public) === "0"
          ? 0
          : 1;

      if (!name) {
        return res.status(400).json({
          status: false,
          message: "Field 'name' playlist wajib diisi."
        });
      }

      let coverUrl = normalizeText(req.body?.cover_url);

      if (req.files?.cover || req.body?.cover_base64) {
        try {
          let buffer;
          let fileName = `playlist_cover_${Date.now()}`;
          if (req.files?.cover) {
            buffer = req.files.cover.data;
            fileName = req.files.cover.name;
          } else if (req.body?.cover_base64) {
            buffer = Buffer.from(
              req.body.cover_base64.replace(/^data:image\/\w+;base64,/, ""),
              "base64"
            );
          }
          if (buffer) {
            const uploadRes = await uploadToCloud(buffer, fileName);
            coverUrl = uploadRes.downloadUrl;
          }
        } catch (uploadErr) {
          console.error("Gagal upload cover playlist:", uploadErr.message);
        }
      }

      const userKey = getReaderKey(req);

      const { rows: created } = await dbQuery(
        `INSERT INTO music_playlists (user_id, user_key, name, description, cover_url, is_public)
         VALUES (NULL, $1, $2, $3, $4, $5)
         RETURNING *`,
        [userKey, name, description, coverUrl, isPublic]
      );

      return res.status(201).json({
        status: true,
        message: "Playlist berhasil dibuat.",
        data: created[0]
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_CREATE_PLAYLIST_ERROR", err);
    }
  });

  // 11b. Import Playlist Spotify oleh Global User
  app.post("/routers/music/public/playlists/import/spotify", async (req, res) => {
    try {
      const rawUrl =
        typeof req.body?.url === "string"
          ? req.body.url.trim()
          : typeof req.query?.url === "string"
          ? req.query.url.trim()
          : "";

      if (!rawUrl) {
        return res.status(400).json({
          status: false,
          message: "Field 'url' playlist Spotify wajib diisi."
        });
      }

      const plJson = await fetchJsonWithHeaders(
        `${NEXADEV_SPOTIFY_PL_URL}?url=${encodeURIComponent(rawUrl)}`,
        45000
      );

      if (!plJson?.status || !Array.isArray(plJson?.tracks)) {
        return res.status(502).json({
          status: false,
          message: plJson?.message || "Gagal mengambil data playlist Spotify."
        });
      }

      const requestedLimit = parsePositiveInt(
        req.body?.limit ?? req.body?.max_tracks,
        MAX_PLAYLIST_IMPORT_TRACKS
      );
      const maxTracks = Math.min(requestedLimit, MAX_PLAYLIST_IMPORT_TRACKS);
      const sourceTracks = plJson.tracks.slice(0, maxTracks);

      const playlistName =
        normalizeText(req.body?.name) ||
        normalizeText(plJson?.data?.title) ||
        "Imported Spotify Playlist";
      const description =
        normalizeText(req.body?.description) ||
        `Diimpor dari Spotify: ${rawUrl}`;
      const isPublic =
        req.body?.is_public === false || String(req.body?.is_public) === "0"
          ? 0
          : 1;

      const userKey = getReaderKey(req);
      const coverUrl = await persistCoverToCloud(
        normalizeText(req.body?.cover_url) || normalizeText(plJson?.data?.cover),
        playlistName
      );

      const { rows: createdPlaylists } = await dbQuery(
        `INSERT INTO music_playlists (user_id, user_key, name, description, cover_url, is_public)
         VALUES (NULL, $1, $2, $3, $4, $5)
         RETURNING *`,
        [userKey, playlistName, description, coverUrl, isPublic]
      );

      const playlist = createdPlaylists[0];
      const importedTracks = [];
      const failedTracks = [];
      let position = 1;

      for (const item of sourceTracks) {
        try {
          const savedTrack = await importSingleSpotifyTrack(
            item,
            plJson?.data?.cover
          );

          await dbQuery(
            `INSERT INTO music_playlist_tracks (playlist_id, track_id, position)
             VALUES ($1, $2, $3)
             ON CONFLICT DO NOTHING`,
            [playlist.id, savedTrack.id, position++]
          );

          importedTracks.push(formatTrack(savedTrack));
        } catch (trackErr) {
          console.error("SPOTIFY_PL_TRACK_IMPORT_ERROR:", trackErr?.message || trackErr);
          failedTracks.push({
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
          playlist,
          tracks: importedTracks,
          failed_tracks: failedTracks,
          summary: {
            total_found_in_spotify: plJson.tracks.length,
            attempted: sourceTracks.length,
            imported: importedTracks.length,
            failed: failedTracks.length,
            max_tracks_per_request: MAX_PLAYLIST_IMPORT_TRACKS
          }
        }
      });
    } catch (err) {
      return buildErrorResponse(
        res,
        "MUSIC_PUBLIC_IMPORT_SPOTIFY_PLAYLIST_ERROR",
        err
      );
    }
  });

  // 12. Edit Detail Playlist
  app.put("/routers/music/public/playlists/:id", async (req, res) => {
    try {
      const playlistId = parsePositiveInt(req.params?.id);
      if (!playlistId) {
        return res
          .status(400)
          .json({ status: false, message: "ID playlist tidak valid." });
      }

      const userKey = getReaderKey(req);

      const { rows: pl } = await dbQuery(
        "SELECT * FROM music_playlists WHERE id = $1 LIMIT 1",
        [playlistId]
      );
      if (!pl.length) {
        return res
          .status(404)
          .json({ status: false, message: "Playlist tidak ditemukan." });
      }

      if (pl[0].user_key && pl[0].user_key !== userKey) {
        return res.status(403).json({
          status: false,
          message: "Anda tidak memiliki izin untuk mengedit playlist ini."
        });
      }

      const existing = pl[0];
      const name =
        typeof req.body?.name === "string" && req.body.name.trim()
          ? req.body.name.trim()
          : existing.name;
      const description =
        req.body?.description !== undefined
          ? normalizeText(req.body.description)
          : existing.description;

      let coverUrl = existing.cover_url;
      if (req.body?.cover_url !== undefined) {
        coverUrl = normalizeText(req.body.cover_url);
      } else if (req.files?.cover || req.body?.cover_base64) {
        try {
          let buffer;
          let fileName = `playlist_cover_${Date.now()}`;
          if (req.files?.cover) {
            buffer = req.files.cover.data;
            fileName = req.files.cover.name;
          } else if (req.body?.cover_base64) {
            buffer = Buffer.from(
              req.body.cover_base64.replace(/^data:image\/\w+;base64,/, ""),
              "base64"
            );
          }
          if (buffer) {
            const uploadRes = await uploadToCloud(buffer, fileName);
            coverUrl = uploadRes.downloadUrl;
          }
        } catch (uploadErr) {
          console.error("Gagal upload cover playlist baru:", uploadErr.message);
        }
      }

      const isPublic =
        req.body?.is_public !== undefined
          ? req.body.is_public === false || String(req.body?.is_public) === "0"
            ? 0
            : 1
          : existing.is_public;

      const { rows: updated } = await dbQuery(
        `UPDATE music_playlists
         SET name = $1, description = $2, cover_url = $3, is_public = $4
         WHERE id = $5
         RETURNING *`,
        [name, description, coverUrl, isPublic, playlistId]
      );

      return res.json({
        status: true,
        message: "Playlist berhasil diperbarui.",
        data: updated[0]
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_UPDATE_PLAYLIST_ERROR", err);
    }
  });

  // 13. Hapus Playlist
  app.delete("/routers/music/public/playlists/:id", async (req, res) => {
    try {
      const playlistId = parsePositiveInt(req.params?.id);
      if (!playlistId) {
        return res
          .status(400)
          .json({ status: false, message: "ID playlist tidak valid." });
      }

      const userKey = getReaderKey(req);

      const { rows: pl } = await dbQuery(
        "SELECT id, user_key FROM music_playlists WHERE id = $1 LIMIT 1",
        [playlistId]
      );
      if (!pl.length) {
        return res
          .status(404)
          .json({ status: false, message: "Playlist tidak ditemukan." });
      }

      if (pl[0].user_key && pl[0].user_key !== userKey) {
        return res.status(403).json({
          status: false,
          message: "Anda tidak memiliki izin untuk menghapus playlist ini."
        });
      }

      await dbQuery(
        "DELETE FROM music_playlist_tracks WHERE playlist_id = $1",
        [playlistId]
      );
      await dbQuery("DELETE FROM music_playlists WHERE id = $1", [playlistId]);

      return res.json({
        status: true,
        message: "Playlist berhasil dihapus."
      });
    } catch (err) {
      return buildErrorResponse(res, "MUSIC_PUBLIC_DELETE_PLAYLIST_ERROR", err);
    }
  });

  // 14. Tambah Track ke Playlist
  app.post("/routers/music/public/playlists/:id/tracks", async (req, res) => {
    try {
      const playlistId = parsePositiveInt(req.params?.id);
      const trackId = parsePositiveInt(req.body?.track_id);
      if (!playlistId || !trackId) {
        return res.status(400).json({
          status: false,
          message: "playlist_id dan track_id wajib valid."
        });
      }

      const userKey = getReaderKey(req);

      const { rows: pl } = await dbQuery(
        "SELECT id, user_key FROM music_playlists WHERE id = $1 LIMIT 1",
        [playlistId]
      );
      if (!pl.length) {
        return res.status(404).json({ status: false, message: "Playlist tidak ditemukan." });
      }

      if (pl[0].user_key && pl[0].user_key !== userKey) {
        return res.status(403).json({ status: false, message: "Anda tidak memiliki akses mengubah playlist ini." });
      }

      const { rows: tr } = await dbQuery(
        "SELECT id FROM music_tracks WHERE id = $1 LIMIT 1",
        [trackId]
      );
      if (!tr.length) {
        return res.status(404).json({ status: false, message: "Track tidak ditemukan." });
      }

      const { rows: posRows } = await dbQuery(
        "SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM music_playlist_tracks WHERE playlist_id = $1",
        [playlistId]
      );
      const nextPos = Number(posRows[0]?.next_pos || 1);

      await dbQuery(
        `INSERT INTO music_playlist_tracks (playlist_id, track_id, position)
         VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [playlistId, trackId, nextPos]
      );

      return res.status(201).json({
        status: true,
        message: "Track ditambahkan ke playlist.",
        data: { playlist_id: playlistId, track_id: trackId, position: nextPos }
      });
    } catch (err) {
      return buildErrorResponse(
        res,
        "MUSIC_PUBLIC_ADD_PLAYLIST_TRACK_ERROR",
        err
      );
    }
  });

  // 15. Hapus Track dari Playlist
  app.delete(
    "/routers/music/public/playlists/:id/tracks/:trackId",
    async (req, res) => {
      try {
        const playlistId = parsePositiveInt(req.params?.id);
        const trackId = parsePositiveInt(req.params?.trackId);
        if (!playlistId || !trackId) {
          return res
            .status(400)
            .json({ status: false, message: "ID tidak valid." });
        }

        const userKey = getReaderKey(req);

        const { rows: pl } = await dbQuery(
          "SELECT id, user_key FROM music_playlists WHERE id = $1 LIMIT 1",
          [playlistId]
        );
        if (!pl.length) {
          return res.status(404).json({ status: false, message: "Playlist tidak ditemukan." });
        }

        if (pl[0].user_key && pl[0].user_key !== userKey) {
          return res.status(403).json({ status: false, message: "Anda tidak diizinkan mengubah playlist ini." });
        }

        const delResult = await dbQuery(
          "DELETE FROM music_playlist_tracks WHERE playlist_id = $1 AND track_id = $2",
          [playlistId, trackId]
        );

        if (!delResult.rowCount) {
          return res.status(404).json({
            status: false,
            message: "Track tidak ditemukan di dalam playlist."
          });
        }

        return res.json({
          status: true,
          message: "Track dihapus dari playlist."
        });
      } catch (err) {
        return buildErrorResponse(
          res,
          "MUSIC_PUBLIC_REMOVE_PLAYLIST_TRACK_ERROR",
          err
        );
      }
    }
  );

  app.post(`${BASE}/register`, wrap(async (req, res) => {
    if (limited(req)) return fail(res, 429, "Terlalu banyak percobaan.");
    const username = clean(req.body?.username, 32).toLowerCase();
    const password = String(req.body?.password || "");
    if (!/^[a-z0-9_]{3,32}$/.test(username)) return fail(res, 400, "Username 3-32 karakter: huruf, angka, _.");
    if (password.length < 8 || password.length > 72) return fail(res, 400, "Password 8-72 karakter.");
    const { rows } = await dbQuery(
      "INSERT INTO music_members (username,password_hash,display_name) VALUES ($1,$2,$1) ON CONFLICT (username) DO NOTHING RETURNING id",
      [username, await bcrypt.hash(password, 12)]);
    if (!rows.length) return fail(res, 409, "Username sudah dipakai.");
    await startSession(req, rows[0].id);
    res.json({ status: true });
  }));

  app.post(`${BASE}/login`, wrap(async (req, res) => {
    if (limited(req)) return fail(res, 429, "Terlalu banyak percobaan.");
    const { rows } = await dbQuery("SELECT id,password_hash FROM music_members WHERE username=$1",
      [clean(req.body?.username, 32).toLowerCase()]);
    if (!rows.length || !(await bcrypt.compare(String(req.body?.password || ""), rows[0].password_hash)))
      return fail(res, 401, "Username atau password salah.");
    await startSession(req, rows[0].id);
    res.json({ status: true });
  }));

  app.post(`${BASE}/logout`, wrap(async (req, res) => {
    if (req.session) delete req.session.member;
    res.json({ status: true });
  }));

  app.get(`${BASE}/me`, auth(async (req, res, owner) => {
    const [role, id] = owner.split(":");
    const count = await dbQuery("SELECT COUNT(*)::int AS n FROM music_import_jobs WHERE owner=$1 AND status='done'", [owner]);
    const member = role === "user" ? (await dbQuery(
      "SELECT username,display_name,bio,avatar_url,created_at FROM music_members WHERE id=$1", [id])).rows[0] : null;
    res.json({ status: true, data: { role, ...member, total_imports: count.rows[0].n } });
  }));

  app.put(`${BASE}/me`, auth(async (req, res, owner) => {
    const [role, id] = owner.split(":");
    if (role !== "user") return fail(res, 403, "Profil ini khusus akun user.");
    const b = req.body || {};
    const avatar = clean(b.avatar_url, 500);
    if (avatar && !avatar.startsWith("https://")) return fail(res, 400, "URL avatar harus https.");
    let hash = null;
    if (b.new_password) {
      const { rows } = await dbQuery("SELECT password_hash FROM music_members WHERE id=$1", [id]);
      if (!(await bcrypt.compare(String(b.old_password || ""), rows[0].password_hash)))
        return fail(res, 401, "Password lama salah.");
      if (b.new_password.length < 8 || b.new_password.length > 72) return fail(res, 400, "Password 8-72 karakter.");
      hash = await bcrypt.hash(String(b.new_password), 12);
    }
    await dbQuery(
      "UPDATE music_members SET display_name=$2,bio=$3,avatar_url=$4,password_hash=COALESCE($5,password_hash) WHERE id=$1",
      [id, clean(b.display_name, 80), clean(b.bio, 300), avatar, hash]);
    res.json({ status: true });
  }));

  app.post(`${BASE}/preview`, auth(async (req, res) => {
    const url = clean(req.body?.url, 300);
    if (!isPlaylist(url)) return fail(res, 400, "Masukkan link playlist Spotify.");
    res.json({ status: true, data: await fetchPlaylist(url) });
  }));

  app.post(`${BASE}/imports`, auth(async (req, res, owner) => {
    const url = clean(req.body?.url, 300);
    if (!isPlaylist(url)) return fail(res, 400, "Masukkan link playlist Spotify.");
    const list = Array.isArray(req.body?.tracks) ? req.body.tracks : [];
    if (!list.length || list.length > 500) return fail(res, 400, "Pilih 1 sampai 500 lagu.");
    const busy = await dbQuery(
      "SELECT 1 FROM music_import_jobs WHERE owner=$1 AND status='running' AND created_at > NOW() - INTERVAL '2 minutes'", [owner]);
    if (busy.rows.length >= 3) return fail(res, 429, "Maksimal 3 impor berjalan.");
    const { rows } = await dbQuery("INSERT INTO music_import_jobs (owner,url) VALUES ($1,$2) RETURNING id", [owner, url]);
    runImport(rows[0].id, url, new Set(list));
    res.status(202).json({ status: true, id: rows[0].id });
  }));

  app.get(`${BASE}/imports`, auth(async (req, res, owner) => {
    await dbQuery("UPDATE music_import_jobs SET status='failed', error='Waktu habis' WHERE status='running' AND created_at < NOW() - INTERVAL '2 minutes'");
    const { rows } = await dbQuery(
      "SELECT id,url,title,status,error,tracks FROM music_import_jobs WHERE owner=$1 ORDER BY id DESC LIMIT 20", [owner]);
    res.json({ status: true, data: rows.map((r) => ({ ...r, tracks: toList(r.tracks) })) });
  }));
}
