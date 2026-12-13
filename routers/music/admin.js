import "dotenv/config";
import bcrypt from "bcryptjs";
import { dbQuery } from "../../src/db.js";

const MAX_AUDIO_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024;  // 5 MB
const ALLOWED_AUDIO_EXTS = ["mp3", "wav", "ogg", "m4a", "webm"];
const ALLOWED_IMAGE_EXTS = ["png", "jpg", "gif"];

function saveSessionAsync(req) {
  return new Promise((resolve, reject) => {
    if (!req.session) return resolve();
    req.session.save((err) => (err ? reject(err) : resolve()));
  });
}

function regenerateSessionAsync(req) {
  return new Promise((resolve, reject) => {
    if (!req.session) return resolve();
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

function touchSessionAsync(req) {
  return new Promise((resolve) => {
    if (!req.session) return resolve();
    if (typeof req.session.touch === "function") {
      req.session.touch();
    }
    if (typeof req.session.save === "function") {
      req.session.save((err) => {
        if (err) {
          console.error("KELOLA_MUSIC_SESSION_TOUCH_ERROR:", err);
        }
        resolve();
      });
    } else {
      resolve();
    }
  });
}

async function requireAdminAccess(req, res, next) {
  try {
    const sessionUser = req.session?.user;
    const sessionMusicAdmin = req.session?.musicAdmin;
    const adminId = sessionUser?.id || sessionMusicAdmin?.id;

    if (adminId) {
      if (
        sessionMusicAdmin?.id ||
        sessionUser?.role === "admin" ||
        sessionUser?.isAdmin === true
      ) {
        return next();
      }

      const { rows } = await dbQuery(
        "SELECT id, username, display_name FROM music_admins WHERE id = $1 LIMIT 1",
        [adminId]
      );

      if (rows.length > 0) {
        req.session.user = {
          id: rows[0].id,
          username: rows[0].username,
          display_name: rows[0].display_name,
          role: "admin",
          isAdmin: true
        };
        await touchSessionAsync(req);
        return next();
      }
    }

    return res.status(401).json({
      status: false,
      message: "Akses khusus admin. Silakan login admin terlebih dahulu."
    });
  } catch (err) {
    console.error("REQUIRE_ADMIN_ACCESS_ERROR:", err);
    return res.status(500).json({
      status: false,
      message: "Gagal memverifikasi sesi admin."
    });
  }
}

function detectFileType(buffer) {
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

function validateAudioBuffer(fileBuffer) {
  if (fileBuffer.length > MAX_AUDIO_SIZE_BYTES) {
    return "Ukuran file audio maksimal 25 MB.";
  }
  const audioDetected = detectFileType(fileBuffer);
  if (!ALLOWED_AUDIO_EXTS.includes(audioDetected.ext)) {
    return `Format audio tidak didukung (${audioDetected.ext}). Gunakan MP3, WAV, OGG, M4A, atau WEBM.`;
  }
  return null;
}

function validateImageBuffer(fileBuffer) {
  if (fileBuffer.length > MAX_IMAGE_SIZE_BYTES) {
    return "Ukuran file cover maksimal 5 MB.";
  }
  const imgDetected = detectFileType(fileBuffer);
  if (!ALLOWED_IMAGE_EXTS.includes(imgDetected.ext)) {
    return `Format cover tidak didukung (${imgDetected.ext}). Gunakan PNG, JPG, atau GIF.`;
  }
  return null;
}

const LUNARA_UPLOAD_URL = "https://lunara.softbotz.my.id/upload";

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
    throw new Error(
      json?.message || "URL file tidak ditemukan pada respons upload."
    );
  }

  return {
    downloadUrl: String(downloadUrl).trim(),
    filename: json.filename || filename,
    ext: f.ext,
    mime: json.mimetype || f.mime,
    size: Number(json.size || buffer.length)
  };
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

// ============================================================
// HELPER LIRIK BAIT / BARIS ALA SPOTIFY
// ============================================================
function parseTimeToSec(val) {
  if (val === undefined || val === null || val === "") return null;
  if (typeof val === "number") {
    return Number.isFinite(val) && val >= 0 ? Number(val.toFixed(2)) : null;
  }
  const str = String(val).trim();
  if (!str) return null;
  if (/^\d+(\.\d+)?$/.test(str)) {
    const n = Number.parseFloat(str);
    return Number.isFinite(n) && n >= 0 ? Number(n.toFixed(2)) : null;
  }
  const match = str.match(/^(\d+):([0-5]?\d)(?:\.(\d+))?$/);
  if (match) {
    const mins = Number.parseInt(match[1], 10) || 0;
    const secs = Number.parseInt(match[2], 10) || 0;
    const frac = match[3] ? Number.parseFloat(`0.${match[3]}`) : 0;
    return Number((mins * 60 + secs + frac).toFixed(2));
  }
  return null;
}

function formatSecToTimestamp(sec) {
  if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return null;
  const total = Math.max(0, Number(sec));
  const mins = Math.floor(total / 60);
  const rem = (total % 60).toFixed(2).padStart(5, "0");
  return `${String(mins).padStart(2, "0")}:${rem}`;
}

function parseLyricsLines(rawLyrics) {
  if (!rawLyrics || typeof rawLyrics !== "string") return [];
  const normalized = rawLyrics.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const lines = normalized.split("\n");
  const result = [];
  let index = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      result.push({
        index: index++,
        type: "section",
        section: sectionMatch[1].trim(),
        time_sec: null,
        time: null,
        text: sectionMatch[1].trim()
      });
      continue;
    }

    const lrcMatch = trimmed.match(/^\[(\d+:[0-5]?\d(?:\.\d+)?)\]\s*(.*)$/);
    if (lrcMatch) {
      const timeSec = parseTimeToSec(lrcMatch[1]);
      const text = lrcMatch[2].trim();
      if (text) {
        result.push({
          index: index++,
          type: "line",
          section: null,
          time_sec: timeSec,
          time: formatSecToTimestamp(timeSec),
          text
        });
      }
      continue;
    }

    result.push({
      index: index++,
      type: "line",
      section: null,
      time_sec: null,
      time: null,
      text: trimmed
    });
  }

  return result;
}

function buildLyricsPayloadFromInput(input) {
  if (Array.isArray(input)) {
    const rawParts = [];

    for (const item of input) {
      if (typeof item === "string") {
        const text = item.trim();
        if (!text) continue;
        rawParts.push(text);
        continue;
      }

      if (item && typeof item === "object") {
        const sectionName = normalizeText(
          item.section ?? item.bait ?? item.verse
        );
        if (sectionName && !item.text && !item.line && !item.lyric) {
          rawParts.push(`[${sectionName}]`);
          continue;
        }

        const text = normalizeText(
          item.text ?? item.line ?? item.lyric ?? item.lirik
        );
        if (!text) continue;

        const timeSec = parseTimeToSec(
          item.time_sec ?? item.time ?? item.timestamp ?? item.start_sec
        );

        if (sectionName) {
          rawParts.push(`[${sectionName}]`);
        }
        if (timeSec !== null) {
          rawParts.push(`[${formatSecToTimestamp(timeSec)}] ${text}`);
        } else {
          rawParts.push(text);
        }
      }
    }

    const combinedLyrics = rawParts.join("\n").trim();
    if (!combinedLyrics) {
      return { lyrics: null, lyrics_lines: [] };
    }

    return {
      lyrics: combinedLyrics,
      lyrics_lines: parseLyricsLines(combinedLyrics)
    };
  }

  if (typeof input === "string") {
    const trimmed = input.trim();
    if (trimmed.startsWith("[")) {
      try {
        const parsedArr = JSON.parse(trimmed);
        if (Array.isArray(parsedArr)) {
          return buildLyricsPayloadFromInput(parsedArr);
        }
      } catch {
        // Biarkan diproses sebagai teks biasa
      }
    }

    const normalized = normalizeText(trimmed);
    return {
      lyrics: normalized,
      lyrics_lines: parseLyricsLines(normalized)
    };
  }

  return { lyrics: null, lyrics_lines: [] };
}

function extractPrimaryArtistName(artistName) {
  const raw = String(artistName || "").trim();
  if (!raw) return "";
  const splitParts = raw.split(
    /\s*(?:,|&|\+|\/|\b(?:feat\.?|ft\.?|x|with)\b)\s*/i
  );
  const primary = (splitParts[0] || raw).trim();
  return primary || raw;
}

function formatDuration(sec) {
  const total = Math.max(0, Number.parseInt(sec, 10) || 0);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

function formatTrack(row) {
  const durationSec = Number(row.duration_sec || 0);
  const lyricsText = row.lyrics || null;
  const lyricsLines = parseLyricsLines(lyricsText);
  return {
    id: row.id,
    title: row.title,
    artist_id: row.artist_id || null,
    artist_name: row.artist_name,
    album_id: row.album_id || null,
    album_name: row.album_name || null,
    genre: row.genre || null,
    duration_sec: durationSec,
    duration_formatted: formatDuration(durationSec),
    audio_url: row.audio_url,
    stream_url: `/routers/music/tracks/${row.id}/stream`,
    cover_url: row.cover_url || null,
    lyrics: lyricsText,
    lyrics_lines: lyricsLines,
    file_ext: row.file_ext,
    mime_type: row.mime_type,
    file_size: Number(row.file_size || 0),
    play_count: Number(row.play_count || 0),
    like_count: Number(row.like_count || 0),
    is_explicit: Boolean(row.is_explicit),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

async function ensureArtist(name, coverUrl = null) {
  const cleanName = name.trim();
  const { rows } = await dbQuery(
    "SELECT id, avatar_url FROM music_artists WHERE LOWER(TRIM(name)) = LOWER($1) LIMIT 1",
    [cleanName]
  );
  if (rows.length > 0) {
    if (!rows[0].avatar_url && coverUrl) {
      await dbQuery("UPDATE music_artists SET avatar_url = $1 WHERE id = $2", [
        coverUrl,
        rows[0].id
      ]);
    }
    return rows[0].id;
  }

  const { rows: insRows } = await dbQuery(
    "INSERT INTO music_artists (name, avatar_url) VALUES ($1, $2) RETURNING id",
    [cleanName, coverUrl]
  );
  return insRows[0]?.id;
}

async function ensureArtistAlbum({
  artistId,
  artistName,
  coverUrl = null,
  genre = null
}) {
  const primaryArtist = extractPrimaryArtistName(artistName) || artistName.trim();
  const primaryArtistId =
    primaryArtist.toLowerCase() === artistName.trim().toLowerCase()
      ? artistId
      : await ensureArtist(primaryArtist, coverUrl);

  const { rows } = await dbQuery(
    `SELECT id, title, cover_url, genre
     FROM music_albums
     WHERE artist_id = $1
        OR LOWER(TRIM(artist_name)) = LOWER($2)
        OR LOWER(TRIM(title)) = LOWER($2)
     ORDER BY
       CASE
         WHEN artist_id = $1 AND LOWER(TRIM(title)) = LOWER($2) THEN 0
         WHEN LOWER(TRIM(artist_name)) = LOWER($2) THEN 1
         ELSE 2
       END ASC,
       id ASC
     LIMIT 1`,
    [primaryArtistId, primaryArtist]
  );

  if (rows.length > 0) {
    const albumRow = rows[0];
    const updates = [];
    const params = [];

    if (!albumRow.cover_url && coverUrl) {
      params.push(coverUrl);
      updates.push(`cover_url = $${params.length}`);
    }
    if (!albumRow.genre && genre) {
      params.push(genre);
      updates.push(`genre = $${params.length}`);
    }

    if (updates.length > 0) {
      params.push(albumRow.id);
      await dbQuery(
        `UPDATE music_albums SET ${updates.join(", ")} WHERE id = $${params.length}`,
        params
      );
    }

    return { id: albumRow.id, title: albumRow.title };
  }

  const { rows: insRows } = await dbQuery(
    `INSERT INTO music_albums (title, artist_id, artist_name, cover_url, release_year, genre)
     VALUES ($1, $2, $3, $4, NULL, $5)
     RETURNING id`,
    [primaryArtist, primaryArtistId, primaryArtist, coverUrl, genre]
  );

  if (!insRows[0]?.id) {
    throw new Error("Gagal membuat album artis di tabel music_albums.");
  }

  return { id: insRows[0].id, title: primaryArtist };
}

function buildErrorResponse(res, tag, err) {
  console.error(`${tag}:`, err);
  const detail = err?.message || "Terjadi kesalahan pada server.";
  return res.status(500).json({
    status: false,
    message: detail,
    code: err?.code || null
  });
}

// ============================================================
// HELPER UNTUK API EKSTERNAL (Spotify / YT Music / LRCLIB)
// ============================================================
const RIN_API_BASE = "https://apiii-xrina.my.id";
const LRCLIB_API_BASE = "https://lrclib.net/api";

async function fetchJsonSafe(url, options = {}) {
  const res = await fetch(url, {
    method: "GET",
    signal: AbortSignal.timeout(45000),
    headers: {
      Accept: "application/json, text/plain, */*",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      ...(options.headers || {})
    },
    ...options
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => "");
    throw new Error(
      `Request gagal: ${res.status} ${res.statusText}${bodyText ? ` - ${bodyText.slice(0, 150)}` : ""}`
    );
  }
  return res.json();
}

function parseDurationString(val) {
  if (val === undefined || val === null) return 0;
  if (typeof val === "number") return Math.max(0, Math.floor(val));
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

function extractArtistFromYtItem(item, fallback = "Unknown Artist") {
  if (!item) return fallback;
  if (Array.isArray(item.artists) && item.artists.length > 0) {
    const names = item.artists
      .map((a) => (typeof a === "string" ? a : a?.name || ""))
      .map((s) => s.trim())
      .filter(Boolean);
    if (names.length > 0) return names.join(", ");
  }
  if (typeof item.artist === "string" && item.artist.trim()) {
    return item.artist.trim();
  }
  return fallback;
}

function pickYtMp3DownloadUrl(dlData) {
  if (!dlData || typeof dlData !== "object") return null;
  const formats = Array.isArray(dlData.formats) ? dlData.formats : [];

  const mp3Formats = formats.filter((f) =>
    /mp3/i.test(String(f?.label || ""))
  );

  const preferred128 = mp3Formats.find((f) =>
    /128\s*kbps/i.test(String(f?.label || ""))
  );
  const preferred192 = mp3Formats.find((f) =>
    /192\s*kbps/i.test(String(f?.label || ""))
  );
  const preferred320 = mp3Formats.find((f) =>
    /320\s*kbps/i.test(String(f?.label || ""))
  );
  const chosenFormat =
    preferred128 || preferred192 || preferred320 || mp3Formats[0];

  if (chosenFormat?.forceUrl) {
    return {
      url: String(chosenFormat.forceUrl).trim(),
      source: "formats.forceUrl",
      label: chosenFormat.label || null
    };
  }
  if (chosenFormat?.url) {
    return {
      url: String(chosenFormat.url).trim(),
      source: "formats.url",
      label: chosenFormat.label || null
    };
  }
  if (dlData.force_url) {
    return {
      url: String(dlData.force_url).trim(),
      source: "data.force_url",
      label: dlData.quality || null
    };
  }
  if (dlData.download_url) {
    return {
      url: String(dlData.download_url).trim(),
      source: "data.download_url",
      label: dlData.quality || null
    };
  }
  return null;
}

async function fetchLyrics(title, artist) {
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

    if (!res.ok) {
      throw new Error(`LRCLIB request gagal: ${res.status} ${res.statusText}`);
    }

    const results = await res.json();
    if (!Array.isArray(results) || results.length === 0) {
      return null;
    }

    // Prioritaskan hasil yang punya syncedLyrics (lirik bait/baris bertimestamp)
    const best =
      results.find(
        (item) =>
          typeof item?.syncedLyrics === "string" && item.syncedLyrics.trim()
      ) ||
      results.find(
        (item) =>
          typeof item?.plainLyrics === "string" && item.plainLyrics.trim()
      ) ||
      results[0];

    const rawLyric =
      normalizeText(best?.syncedLyrics) ||
      normalizeText(best?.plainLyrics) ||
      null;

    if (!rawLyric) return null;

    return {
      lyrics: rawLyric,
      plain_lyrics: normalizeText(best?.plainLyrics) || null,
      synced_lyrics: normalizeText(best?.syncedLyrics) || null,
      duration: Number.isFinite(Number(best?.duration))
        ? Math.max(0, Math.round(Number(best.duration)))
        : 0,
      album: normalizeText(best?.albumName) || null,
      track_name: normalizeText(best?.trackName) || null,
      artist_name: normalizeText(best?.artistName) || null
    };
  } catch (err) {
    console.error("FETCH_LYRICS_ERROR:", err?.message || err);
    return null;
  }
}

async function fetchAutoCover(title, artist) {
  try {
    const q = [title, artist].filter(Boolean).join(" ").trim();
    if (!q) return null;
    const json = await fetchJsonSafe(
      `${RIN_API_BASE}/download/play-spotify?query=${encodeURIComponent(q)}`
    );
    const data = json?.data;
    if (!json?.status || !data) return null;
    const result = data.result || {};
    const search = data.search || {};
    return normalizeText(result.cover) || normalizeText(search.cover);
  } catch (err) {
    console.error("FETCH_AUTO_COVER_ERROR:", err?.message || err);
  }
  return null;
}

async function downloadBufferFromUrl(url, maxBytes = MAX_AUDIO_SIZE_BYTES) {
  if (!url || typeof url !== "string") {
    throw new Error("URL download tidak valid.");
  }

  const res = await fetch(url, {
    method: "GET",
    signal: AbortSignal.timeout(120000),
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      Accept: "*/*"
    },
    redirect: "follow"
  });

  if (!res.ok) {
    throw new Error(`Gagal mengunduh media: ${res.status} ${res.statusText}`);
  }

  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const cl = Number(contentLengthHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new Error(
        `Ukuran file melebihi batas (${cl} bytes > ${maxBytes} bytes).`
      );
    }
  }

  const arrayBuf = await res.arrayBuffer();
  const buffer = Buffer.from(arrayBuf);

  if (buffer.length === 0) {
    throw new Error("File media kosong / gagal diunduh.");
  }
  if (buffer.length > maxBytes) {
    throw new Error(
      `Ukuran file melebihi batas (${buffer.length} bytes > ${maxBytes} bytes).`
    );
  }

  const upstreamContentType = res.headers.get("content-type") || null;

  return { buffer, upstreamContentType };
}

function safeFilename(name, fallbackExt = "mp3") {
  const base = String(name || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .trim();
  if (!base) return `${Date.now()}.${fallbackExt}`;
  return base;
}

async function persistCoverToCloud({
  coverFile = null,
  coverUrl = null,
  nameHint = "cover"
}) {
  if (coverFile && coverFile.data?.length) {
    const coverError = validateImageBuffer(coverFile.data);
    if (coverError) {
      return { error: coverError, url: null };
    }
    const uploaded = await uploadToCloud(coverFile.data, coverFile.name);
    return { error: null, url: uploaded.downloadUrl };
  }

  const cleanUrl = normalizeText(coverUrl);
  if (!cleanUrl) {
    return { error: null, url: null };
  }

  try {
    const { buffer } = await downloadBufferFromUrl(
      cleanUrl,
      MAX_IMAGE_SIZE_BYTES
    );
    const coverError = validateImageBuffer(buffer);
    if (coverError) {
      return { error: null, url: cleanUrl };
    }
    const uploaded = await uploadToCloud(
      buffer,
      safeFilename(`${nameHint} cover`, "jpg")
    );
    return { error: null, url: uploaded.downloadUrl };
  } catch (err) {
    console.error("PERSIST_COVER_TO_CLOUD_ERROR:", err?.message || err);
    return { error: null, url: cleanUrl };
  }
}

async function inferGenre({
  explicitGenre = null,
  title = "",
  artistName = "",
  lyrics = "",
  artistId = null,
  albumId = null
}) {
  const manual = normalizeText(explicitGenre);
  if (manual) return manual;

  if (albumId) {
    const { rows: albRows } = await dbQuery(
      "SELECT genre FROM music_albums WHERE id = $1 AND genre IS NOT NULL AND TRIM(genre) <> '' LIMIT 1",
      [albumId]
    );
    if (albRows[0]?.genre) return normalizeText(albRows[0].genre);
  }

  const primaryArtist = extractPrimaryArtistName(artistName) || artistName.trim();
  const { rows: trackGenreRows } = await dbQuery(
    `SELECT genre
     FROM music_tracks
     WHERE genre IS NOT NULL
       AND TRIM(genre) <> ''
       AND (
         ($1::bigint IS NOT NULL AND artist_id = $1::bigint)
         OR LOWER(TRIM(artist_name)) = LOWER($2)
         OR LOWER(TRIM(artist_name)) LIKE LOWER($3)
       )
     ORDER BY id DESC
     LIMIT 1`,
    [artistId, artistName.trim(), `${primaryArtist}%`]
  );
  if (trackGenreRows[0]?.genre) {
    return normalizeText(trackGenreRows[0].genre);
  }

  const lyricText = String(lyrics || "");
  const explicitTagMatch = lyricText.match(
    /\b(?:genre|style)\s*:\s*([a-zA-Z0-9\s\-/&+]+)/i
  );
  if (explicitTagMatch?.[1]) {
    const foundTag = normalizeText(explicitTagMatch[1]);
    if (foundTag && foundTag.length <= 30) {
      return foundTag;
    }
  }

  const corpus = `${title} ${artistName} ${lyricText}`.toLowerCase();

  const genreRules = [
    {
      genre: "Dangdut",
      keywords: [
        "dangdut",
        "koplo",
        "sawer",
        "kendang",
        "suling",
        "om adella",
        "new pallapa"
      ]
    },
    {
      genre: "Rock",
      keywords: [
        "rock",
        "punk",
        "metal",
        "grunge",
        "guitar riff",
        "distortion",
        "headbang"
      ]
    },
    {
      genre: "Hip-Hop / Rap",
      keywords: [
        "hip hop",
        "hip-hop",
        "rapper",
        "rap ",
        "freestyle",
        "diss track",
        "barz"
      ]
    },
    {
      genre: "R&B / Soul",
      keywords: ["r&b", "rnb", "soul", "groove", "smooth vibe"]
    },
    {
      genre: "Jazz",
      keywords: ["jazz", "saxophone", "swing", "bossa nova", "bebop"]
    },
    {
      genre: "Lo-Fi / Chill",
      keywords: [
        "lo-fi",
        "lofi",
        "chillhop",
        "night drive",
        "study beats",
        "rainy day"
      ]
    },
    {
      genre: "Acoustic / Folk",
      keywords: [
        "acoustic",
        "akustik",
        "unplugged",
        "folk",
        "fingerstyle",
        "ukulele"
      ]
    },
    {
      genre: "Electronic / EDM",
      keywords: [
        "edm",
        "remix",
        "bass drop",
        "synth",
        "house music",
        "techno",
        "dj "
      ]
    },
    {
      genre: "Pop",
      keywords: [
        "cinta",
        "hati",
        "rindu",
        "kamu",
        "aku",
        "janji",
        "luka",
        "senja",
        "love",
        "heart",
        "miss you",
        "pop"
      ]
    }
  ];

  for (const rule of genreRules) {
    if (rule.keywords.some((kw) => corpus.includes(kw))) {
      return rule.genre;
    }
  }

  return "Pop";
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
  if (
    /mp3=|mime=audio%2Fmpeg|mime=audio\/mpeg|\.mp3(\?|$)/i.test(urlLower)
  ) {
    return { ext: "mp3", mime: "audio/mpeg" };
  }
  if (/mime=audio%2Fmp4|mime=audio\/mp4|\.m4a(\?|$)/i.test(urlLower)) {
    return { ext: "m4a", mime: "audio/mp4" };
  }
  if (/mime=audio%2Fwebm|mime=audio\/webm|\.webm(\?|$)/i.test(urlLower)) {
    return { ext: "webm", mime: "audio/webm" };
  }

  if (defaultExt === "mp3") {
    return { ext: "mp3", mime: "audio/mpeg" };
  }

  return { ext: "bin", mime: "application/octet-stream" };
}

export default function (app) {
  // ============================================================
  // AUTENTIKASI ADMIN (music_admins)
  // ============================================================
  app.use("/routers/music/admin", (req, res, next) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, private");
    next();
  });

  // Registrasi Akun Admin Baru
  app.post("/routers/music/admin/register", async (req, res) => {
    try {
      if (!req.body || typeof req.body !== "object") {
        return res.status(400).json({
          status: false,
          message:
            "Body request tidak valid. Pastikan header Content-Type: application/json."
        });
      }

      const username =
        typeof req.body.username === "string"
          ? req.body.username.trim().toLowerCase()
          : "";
      const password =
        typeof req.body.password === "string" ? req.body.password : "";
      const displayName =
        typeof req.body.display_name === "string" &&
        req.body.display_name.trim()
          ? req.body.display_name.trim()
          : username;

      if (!username || !password) {
        return res.status(400).json({
          status: false,
          message: "Field 'username' dan 'password' wajib diisi."
        });
      }

      if (!/^[a-z0-9_.-]{3,30}$/.test(username)) {
        return res.status(400).json({
          status: false,
          message:
            "Username 3-30 karakter (hanya huruf kecil, angka, titik, underscore, atau strip)."
        });
      }

      if (password.length < 6) {
        return res.status(400).json({
          status: false,
          message: "Password minimal 6 karakter."
        });
      }

      const { rows: existing } = await dbQuery(
        "SELECT id FROM music_admins WHERE LOWER(username) = $1 LIMIT 1",
        [username]
      );

      if (existing.length > 0) {
        return res.status(409).json({
          status: false,
          message: "Username admin sudah terdaftar."
        });
      }

      const passwordHash = await bcrypt.hash(password, 10);
      const { rows } = await dbQuery(
        `INSERT INTO music_admins (username, password_hash, display_name)
         VALUES ($1, $2, $3)
         RETURNING id, username, display_name, created_at`,
        [username, passwordHash, displayName]
      );

      const sessionAdmin = {
        id: rows[0].id,
        username: rows[0].username,
        display_name: rows[0].display_name,
        role: "admin",
        isAdmin: true
      };

      if (req.session) {
        req.session.user = sessionAdmin;
        await saveSessionAsync(req);
      }

      return res.status(201).json({
        status: true,
        message: "Registrasi admin berhasil.",
        data: rows[0]
      });
    } catch (err) {
      console.error("MUSIC_ADMIN_REGISTER_ERROR:", err);
      return res.status(500).json({ status: false, message: err.message });
    }
  });

  // Login Admin via Database Supabase
  app.post("/routers/music/admin/login", async (req, res) => {
    try {
      if (!req.body || typeof req.body !== "object") {
        return res.status(400).json({
          status: false,
          message:
            "Body request tidak valid. Pastikan header Content-Type: application/json."
        });
      }

      const username =
        typeof req.body.username === "string"
          ? req.body.username.trim().toLowerCase()
          : "";
      const password =
        typeof req.body.password === "string" ? req.body.password : "";

      if (!username || !password) {
        return res.status(400).json({
          status: false,
          message: "Username dan password admin wajib diisi."
        });
      }

      const { rows } = await dbQuery(
        "SELECT id, username, password_hash, display_name, created_at FROM music_admins WHERE LOWER(username) = $1 LIMIT 1",
        [username]
      );

      if (!rows.length) {
        return res.status(401).json({
          status: false,
          message: "Username atau password admin salah."
        });
      }

      const user = rows[0];
      const match = await bcrypt.compare(password, user.password_hash);
      if (!match) {
        return res.status(401).json({
          status: false,
          message: "Username atau password admin salah."
        });
      }

      await regenerateSessionAsync(req);

      const sessionPayload = {
        id: user.id,
        username: user.username,
        display_name: user.display_name,
        role: "admin",
        isAdmin: true
      };

      if (req.session) {
        req.session.user = sessionPayload;
        await saveSessionAsync(req);
      }

      return res.json({
        status: true,
        message: "Login admin berhasil.",
        data: req.session?.user ?? sessionPayload
      });
    } catch (err) {
      console.error("MUSIC_ADMIN_LOGIN_ERROR:", err);
      return res.status(500).json({ status: false, message: err.message });
    }
  });

  // Cek Sesi Admin Aktif
  app.get("/routers/music/admin/me", (req, res) => {
    if (!req.session?.user) {
      return res.json({
        status: false
      });
    }

    return res.json({
      status: true,
      data: req.session.user
    });
  });

  // Logout Admin
  app.post("/routers/music/admin/logout", async (req, res) => {
    if (req.session?.user) {
      req.session.destroy((err) => {
        if (err) {
          return res.status(500).send("Error logging out");
        }
        res.clearCookie(process.env.SESSIONS_COOKIENAME || "connect.sid");
        return res.redirect("/admin/login");
      });
    } else {
      return res.redirect("/admin/login");
    }
  });

  // ============================================================
  // KELOLA MUSIK ADMIN
  // ============================================================

  // 0a. Tampilkan Daftar Lagu (Search, Filter, Pagination)
  app.get("/routers/music/tracks", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);

      const page = parsePositiveInt(req.query?.page, 1);
      const limit = Math.min(parsePositiveInt(req.query?.limit, 20), 100);
      const offset = (page - 1) * limit;

      const q = typeof req.query?.q === "string" ? req.query.q.trim() : "";
      const artist =
        typeof req.query?.artist === "string" ? req.query.artist.trim() : "";
      const genre =
        typeof req.query?.genre === "string" ? req.query.genre.trim() : "";
      const albumId = parsePositiveInt(req.query?.album_id);

      const where = [];
      const params = [];

      if (q) {
        params.push(`%${q}%`);
        const idx = params.length;
        where.push(
          `(title ILIKE $${idx} OR artist_name ILIKE $${idx} OR album_name ILIKE $${idx} OR genre ILIKE $${idx})`
        );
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

      const { rows: countRows } = await dbQuery(
        `SELECT COUNT(*) AS total FROM music_tracks ${whereClause}`,
        params
      );
      const total = Number(countRows[0]?.total || 0);
      const totalPages = Math.max(Math.ceil(total / limit), 1);

      const limitIdx = params.length + 1;
      const offsetIdx = params.length + 2;
      const { rows } = await dbQuery(
        `SELECT * FROM music_tracks ${whereClause} ORDER BY id DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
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
      return buildErrorResponse(res, "KELOLA_MUSIC_LIST_TRACKS_ERROR", err);
    }
  });

  // 0b. Detail Lengkap Satu Lagu
  app.get("/routers/music/tracks/:id", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);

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

      const track = rows[0];
      const formatted = formatTrack(track);

      let artistDetail = null;
      if (track.artist_id) {
        const { rows: artistRows } = await dbQuery(
          "SELECT id, name, bio, avatar_url FROM music_artists WHERE id = $1 LIMIT 1",
          [track.artist_id]
        );
        artistDetail = artistRows[0] || null;
      }

      let albumDetail = null;
      if (track.album_id) {
        const { rows: albumRows } = await dbQuery(
          "SELECT id, title, artist_id, artist_name, cover_url, release_year, genre FROM music_albums WHERE id = $1 LIMIT 1",
          [track.album_id]
        );
        albumDetail = albumRows[0] || null;
      }

      const { rows: playlistRows } = await dbQuery(
        `SELECT p.id, p.name, p.description, p.cover_url, p.is_public, pt.position
         FROM music_playlist_tracks pt
         JOIN music_playlists p ON p.id = pt.playlist_id
         WHERE pt.track_id = $1
         ORDER BY pt.position ASC, p.id DESC`,
        [id]
      );

      return res.json({
        status: true,
        message: "Detail lengkap track berhasil dimuat.",
        data: {
          ...formatted,
          artist: artistDetail,
          album: albumDetail,
          playlists: playlistRows
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_GET_TRACK_ERROR", err);
    }
  });

  // 0c. Putar Lagu
  app.post("/routers/music/tracks/:id/play", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);

      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID track tidak valid." });
      }

      const { rows: existing } = await dbQuery(
        "SELECT id FROM music_tracks WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!existing.length) {
        return res
          .status(404)
          .json({ status: false, message: "Track tidak ditemukan." });
      }

      const { rows: updated } = await dbQuery(
        `UPDATE music_tracks
         SET play_count = COALESCE(play_count, 0) + 1
         WHERE id = $1
         RETURNING *`,
        [id]
      );

      return res.json({
        status: true,
        message: "Lagu siap diputar.",
        data: {
          track: formatTrack(updated[0]),
          playback: {
            audio_url: updated[0].audio_url,
            stream_url: `/routers/music/tracks/${id}/stream`,
            mime_type: updated[0].mime_type || "audio/mpeg",
            duration_sec: Number(updated[0].duration_sec || 0),
            play_count: Number(updated[0].play_count || 0)
          }
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_PLAY_TRACK_ERROR", err);
    }
  });

  // 0d. Stream Audio Langsung
  app.get("/routers/music/tracks/:id/stream", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);

      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID track tidak valid." });
      }

      const { rows } = await dbQuery(
        "SELECT id, audio_url, mime_type FROM music_tracks WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!rows.length || !rows[0].audio_url) {
        return res
          .status(404)
          .json({ status: false, message: "File audio track tidak ditemukan." });
      }

      await dbQuery(
        "UPDATE music_tracks SET play_count = COALESCE(play_count, 0) + 1 WHERE id = $1",
        [id]
      );

      const upstreamHeaders = {};
      if (req.headers.range) {
        upstreamHeaders.Range = req.headers.range;
      }

      const upstream = await fetch(rows[0].audio_url, {
        headers: upstreamHeaders,
        signal: AbortSignal.timeout(45000)
      });

      if (!upstream.ok && upstream.status !== 206) {
        return res.redirect(rows[0].audio_url);
      }

      res.status(upstream.status);
      res.setHeader(
        "Content-Type",
        upstream.headers.get("content-type") || rows[0].mime_type || "audio/mpeg"
      );
      const acceptRanges = upstream.headers.get("accept-ranges");
      if (acceptRanges) res.setHeader("Accept-Ranges", acceptRanges);
      const contentRange = upstream.headers.get("content-range");
      if (contentRange) res.setHeader("Content-Range", contentRange);
      const contentLength = upstream.headers.get("content-length");
      if (contentLength) res.setHeader("Content-Length", contentLength);

      const arrayBuf = await upstream.arrayBuffer();
      return res.send(Buffer.from(arrayBuf));
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_STREAM_TRACK_ERROR", err);
    }
  });

  // 1. Upload Track Audio Baru
  app.post("/routers/music/tracks", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);

      const title =
        typeof req.body?.title === "string" ? req.body.title.trim() : "";
      const artistName =
        typeof req.body?.artist === "string"
          ? req.body.artist.trim()
          : typeof req.body?.artist_name === "string"
          ? req.body.artist_name.trim()
          : "";

      if (!title || !artistName) {
        return res.status(400).json({
          status: false,
          message: "Field 'title' dan 'artist' wajib diisi."
        });
      }

      const audioFile = getSingleFile(req.files, ["audio", "file", "music"]);
      if (!audioFile || !audioFile.data?.length) {
        return res.status(400).json({
          status: false,
          message:
            "File audio wajib diunggah pada field 'audio', 'file', atau 'music'."
        });
      }

      const audioError = validateAudioBuffer(audioFile.data);
      if (audioError) {
        return res.status(400).json({ status: false, message: audioError });
      }

      const coverFile = getSingleFile(req.files, ["cover", "image", "logo"]);
      const rawLyricsInput =
        req.body?.lyrics_lines ??
        req.body?.lines ??
        req.body?.verses ??
        req.body?.lyrics ??
        req.body?.lirik;
      const manualLyrics =
        rawLyricsInput !== undefined
          ? buildLyricsPayloadFromInput(rawLyricsInput).lyrics
          : null;

      let durationSec = Math.max(
        Number.parseInt(req.body?.duration_sec ?? req.body?.duration, 10) || 0,
        0
      );
      const isExplicit = ["1", "true", "yes"].includes(
        String(req.body?.is_explicit || "").toLowerCase()
      )
        ? 1
        : 0;

      let rawCoverSource = normalizeText(req.body?.cover_url);
      if (!rawCoverSource && !(coverFile && coverFile.data?.length)) {
        rawCoverSource = await fetchAutoCover(title, artistName);
      }

      const coverResult = await persistCoverToCloud({
        coverFile,
        coverUrl: rawCoverSource,
        nameHint: `${title} - ${artistName}`
      });
      if (coverResult.error) {
        return res
          .status(400)
          .json({ status: false, message: coverResult.error });
      }
      const coverUrl = coverResult.url;

      let lyrics = manualLyrics;
      if (!lyrics || !durationSec) {
        const lyricInfo = await fetchLyrics(title, artistName);
        if (!lyrics && lyricInfo?.lyrics) {
          lyrics = lyricInfo.lyrics;
        }
        if (!durationSec && lyricInfo?.duration) {
          durationSec = lyricInfo.duration;
        }
      }

      const uploadedAudio = await uploadToCloud(audioFile.data, audioFile.name);
      const artistId = await ensureArtist(artistName, coverUrl);

      let albumId = null;
      let albumName = normalizeText(req.body?.album ?? req.body?.album_name);
      const rawAlbumId = req.body?.album_id;

      if (
        rawAlbumId !== undefined &&
        rawAlbumId !== null &&
        String(rawAlbumId).trim() !== ""
      ) {
        albumId = parsePositiveInt(rawAlbumId);
        if (!albumId) {
          return res.status(400).json({
            status: false,
            message: "Field 'album_id' tidak valid."
          });
        }
        const { rows: albumRows } = await dbQuery(
          "SELECT id, title FROM music_albums WHERE id = $1 LIMIT 1",
          [albumId]
        );
        if (!albumRows.length) {
          return res.status(400).json({
            status: false,
            message: "Album dengan 'album_id' tersebut tidak ditemukan."
          });
        }
        if (!albumName) {
          albumName = albumRows[0].title;
        }
      } else {
        const albumRecord = await ensureArtistAlbum({
          artistId,
          artistName,
          coverUrl
        });
        albumId = albumRecord.id;
        albumName = albumRecord.title;
      }

      const genre = await inferGenre({
        explicitGenre: req.body?.genre,
        title,
        artistName,
        lyrics,
        artistId,
        albumId
      });

      if (albumId && genre) {
        await dbQuery(
          "UPDATE music_albums SET genre = COALESCE(NULLIF(TRIM(genre), ''), $1) WHERE id = $2",
          [genre, albumId]
        );
      }

      const { rows: created } = await dbQuery(
        `INSERT INTO music_tracks (
          user_id, title, artist_id, artist_name, album_id, album_name,
          genre, duration_sec, audio_url, cover_url, lyrics,
          file_ext, mime_type, file_size, is_explicit
        ) VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        RETURNING *`,
        [
          title,
          artistId,
          artistName,
          albumId,
          albumName,
          genre,
          durationSec,
          uploadedAudio.downloadUrl,
          coverUrl,
          lyrics,
          uploadedAudio.ext,
          uploadedAudio.mime,
          audioFile.data.length,
          isExplicit
        ]
      );

      if (!created.length) {
        throw new Error("Gagal menyimpan data track ke tabel music_tracks.");
      }

      return res.status(201).json({
        status: true,
        message: "Track berhasil diunggah oleh admin.",
        data: formatTrack(created[0])
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_UPLOAD_TRACK_ERROR", err);
    }
  });

  // 2. Edit Track
  const handleUpdateTrack = async (req, res) => {
    try {
      await touchSessionAsync(req);

      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID track tidak valid." });
      }

      const { rows: existingRows } = await dbQuery(
        "SELECT * FROM music_tracks WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!existingRows.length) {
        return res
          .status(404)
          .json({ status: false, message: "Track tidak ditemukan." });
      }

      const updates = [];
      const params = [];

      if (typeof req.body?.title === "string") {
        const nextTitle = req.body.title.trim();
        if (!nextTitle) {
          return res
            .status(400)
            .json({ status: false, message: "Judul track tidak boleh kosong." });
        }
        params.push(nextTitle);
        updates.push(`title = $${params.length}`);
      }

      const rawArtist =
        req.body?.artist !== undefined
          ? req.body.artist
          : req.body?.artist_name;
      if (typeof rawArtist === "string") {
        const nextArtist = rawArtist.trim();
        if (!nextArtist) {
          return res
            .status(400)
            .json({ status: false, message: "Nama artis tidak boleh kosong." });
        }
        const artistId = await ensureArtist(nextArtist);
        params.push(nextArtist, artistId);
        updates.push(
          `artist_name = $${params.length - 1}`,
          `artist_id = $${params.length}`
        );
      }

      if (req.body?.album_id !== undefined) {
        if (
          req.body.album_id === null ||
          String(req.body.album_id).trim() === ""
        ) {
          params.push(null);
          updates.push(`album_id = $${params.length}`);
        } else {
          const parsedAlbumId = parsePositiveInt(req.body.album_id);
          if (!parsedAlbumId) {
            return res
              .status(400)
              .json({ status: false, message: "album_id tidak valid." });
          }
          const { rows: albumRows } = await dbQuery(
            "SELECT id FROM music_albums WHERE id = $1 LIMIT 1",
            [parsedAlbumId]
          );
          if (!albumRows.length) {
            return res
              .status(400)
              .json({ status: false, message: "Album tidak ditemukan." });
          }
          params.push(parsedAlbumId);
          updates.push(`album_id = $${params.length}`);
        }
      }

      const rawAlbum =
        req.body?.album !== undefined ? req.body.album : req.body?.album_name;
      if (rawAlbum !== undefined) {
        params.push(normalizeText(rawAlbum));
        updates.push(`album_name = $${params.length}`);
      }

      if (req.body?.genre !== undefined) {
        params.push(normalizeText(req.body.genre));
        updates.push(`genre = $${params.length}`);
      }

      const rawLyrics =
        req.body?.lyrics_lines !== undefined
          ? req.body.lyrics_lines
          : req.body?.lines !== undefined
          ? req.body.lines
          : req.body?.verses !== undefined
          ? req.body.verses
          : req.body?.lyrics !== undefined
          ? req.body.lyrics
          : req.body?.lirik;
      if (rawLyrics !== undefined) {
        const built = buildLyricsPayloadFromInput(rawLyrics);
        params.push(built.lyrics);
        updates.push(`lyrics = $${params.length}`);
      }

      const rawDuration =
        req.body?.duration_sec !== undefined
          ? req.body.duration_sec
          : req.body?.duration;
      if (rawDuration !== undefined) {
        const nextDur = Math.max(Number.parseInt(rawDuration, 10) || 0, 0);
        params.push(nextDur);
        updates.push(`duration_sec = $${params.length}`);
      }

      const audioFile = getSingleFile(req.files, ["audio", "file", "music"]);
      if (audioFile && audioFile.data?.length) {
        const audioError = validateAudioBuffer(audioFile.data);
        if (audioError) {
          return res.status(400).json({ status: false, message: audioError });
        }
        const uploadedAudio = await uploadToCloud(audioFile.data, audioFile.name);
        params.push(
          uploadedAudio.downloadUrl,
          uploadedAudio.ext,
          uploadedAudio.mime,
          audioFile.data.length
        );
        const len = params.length;
        updates.push(
          `audio_url = $${len - 3}`,
          `file_ext = $${len - 2}`,
          `mime_type = $${len - 1}`,
          `file_size = $${len}`
        );
      } else if (
        typeof req.body?.audio_url === "string" &&
        req.body.audio_url.trim()
      ) {
        params.push(req.body.audio_url.trim());
        updates.push(`audio_url = $${params.length}`);
      }

      const coverFile = getSingleFile(req.files, ["cover", "image", "logo"]);
      if (coverFile && coverFile.data?.length) {
        const coverResult = await persistCoverToCloud({
          coverFile,
          nameHint: existingRows[0].title
        });
        if (coverResult.error) {
          return res
            .status(400)
            .json({ status: false, message: coverResult.error });
        }
        params.push(coverResult.url);
        updates.push(`cover_url = $${params.length}`);
      } else if (req.body?.cover_url !== undefined) {
        const coverResult = await persistCoverToCloud({
          coverUrl: req.body.cover_url,
          nameHint: existingRows[0].title
        });
        params.push(coverResult.url);
        updates.push(`cover_url = $${params.length}`);
      }

      if (!updates.length) {
        return res
          .status(400)
          .json({ status: false, message: "Tidak ada perubahan data." });
      }

      params.push(id);
      const { rows: updated } = await dbQuery(
        `UPDATE music_tracks SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`,
        params
      );

      return res.json({
        status: true,
        message: "Track berhasil diperbarui oleh admin.",
        data: formatTrack(updated[0])
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_UPDATE_TRACK_ERROR", err);
    }
  };

  app.patch("/routers/music/tracks/:id", requireAdminAccess, handleUpdateTrack);
  app.put("/routers/music/tracks/:id", requireAdminAccess, handleUpdateTrack);

  // 2b. Edit Lirik Bait per Bait ala Spotify
  const handleUpdateTrackLyrics = async (req, res) => {
    try {
      await touchSessionAsync(req);

      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID track tidak valid." });
      }

      const { rows: existing } = await dbQuery(
        "SELECT id FROM music_tracks WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!existing.length) {
        return res
          .status(404)
          .json({ status: false, message: "Track tidak ditemukan." });
      }

      const sourceInput =
        req.body?.lyrics_lines !== undefined
          ? req.body.lyrics_lines
          : req.body?.lines !== undefined
          ? req.body.lines
          : req.body?.verses !== undefined
          ? req.body.verses
          : req.body?.stanzas !== undefined
          ? req.body.stanzas
          : req.body?.lyrics !== undefined
          ? req.body.lyrics
          : req.body?.lirik;

      if (sourceInput === undefined) {
        return res.status(400).json({
          status: false,
          message:
            "Field 'lines', 'verses', atau 'lyrics' wajib dikirim untuk mengedit lirik."
        });
      }

      const built = buildLyricsPayloadFromInput(sourceInput);

      const { rows: updated } = await dbQuery(
        "UPDATE music_tracks SET lyrics = $1 WHERE id = $2 RETURNING *",
        [built.lyrics, id]
      );

      const formatted = formatTrack(updated[0]);
      return res.json({
        status: true,
        message: "Lirik bait per bait berhasil diperbarui.",
        data: {
          track_id: formatted.id,
          title: formatted.title,
          artist_name: formatted.artist_name,
          lyrics: formatted.lyrics,
          lyrics_lines: formatted.lyrics_lines,
          track: formatted
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_UPDATE_LYRICS_ERROR", err);
    }
  };

  app.put(
    "/routers/music/tracks/:id/lyrics",
    requireAdminAccess,
    handleUpdateTrackLyrics
  );
  app.patch(
    "/routers/music/tracks/:id/lyrics",
    requireAdminAccess,
    handleUpdateTrackLyrics
  );

  // 3. Hapus Track
  app.delete("/routers/music/tracks/:id", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);

      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID track tidak valid." });
      }
      const { rows } = await dbQuery(
        "SELECT id, title FROM music_tracks WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!rows.length) {
        return res
          .status(404)
          .json({ status: false, message: "Track tidak ditemukan." });
      }
      await dbQuery("DELETE FROM music_tracks WHERE id = $1", [id]);
      return res.json({
        status: true,
        message: "Track berhasil dihapus oleh admin.",
        data: rows[0]
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_DELETE_TRACK_ERROR", err);
    }
  });

  // 4. Daftar, Buat, Update & Hapus Album
  app.get("/routers/music/albums", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);
      const { rows } = await dbQuery(
        "SELECT * FROM music_albums ORDER BY id DESC"
      );
      return res.json({
        status: true,
        message: "Daftar album berhasil dimuat.",
        data: rows
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_LIST_ALBUMS_ERROR", err);
    }
  });

  app.post("/routers/music/albums", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);

      const title =
        typeof req.body?.title === "string" ? req.body.title.trim() : "";
      const rawArtist =
        req.body?.artist !== undefined
          ? req.body.artist
          : req.body?.artist_name;
      const artistName = typeof rawArtist === "string" ? rawArtist.trim() : "";
      const genre = normalizeText(req.body?.genre);
      const releaseYear = parsePositiveInt(req.body?.release_year);

      if (!title || !artistName) {
        return res.status(400).json({
          status: false,
          message: "Field 'title' dan 'artist' wajib diisi."
        });
      }

      const coverFile = getSingleFile(req.files, ["cover", "image", "logo"]);
      const coverResult = await persistCoverToCloud({
        coverFile,
        coverUrl: req.body?.cover_url,
        nameHint: `${title} - ${artistName}`
      });
      if (coverResult.error) {
        return res
          .status(400)
          .json({ status: false, message: coverResult.error });
      }
      const coverUrl = coverResult.url;

      const artistId = await ensureArtist(artistName, coverUrl);
      const { rows: created } = await dbQuery(
        `INSERT INTO music_albums (title, artist_id, artist_name, cover_url, release_year, genre)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [title, artistId, artistName, coverUrl, releaseYear, genre]
      );

      if (!created.length) {
        throw new Error("Gagal menyimpan data album ke tabel music_albums.");
      }

      return res.status(201).json({
        status: true,
        message: "Album berhasil dibuat oleh admin.",
        data: created[0]
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_CREATE_ALBUM_ERROR", err);
    }
  });

  const handleUpdateAlbum = async (req, res) => {
    try {
      await touchSessionAsync(req);

      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID album tidak valid." });
      }

      const { rows: existing } = await dbQuery(
        "SELECT * FROM music_albums WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!existing.length) {
        return res
          .status(404)
          .json({ status: false, message: "Album tidak ditemukan." });
      }

      const updates = [];
      const params = [];
      let nextTitle = existing[0].title;

      if (typeof req.body?.title === "string") {
        const trimmed = req.body.title.trim();
        if (!trimmed) {
          return res
            .status(400)
            .json({ status: false, message: "Judul album tidak boleh kosong." });
        }
        nextTitle = trimmed;
        params.push(trimmed);
        updates.push(`title = $${params.length}`);
      }

      const rawArtist =
        req.body?.artist !== undefined
          ? req.body.artist
          : req.body?.artist_name;
      if (typeof rawArtist === "string") {
        const trimmedArtist = rawArtist.trim();
        if (!trimmedArtist) {
          return res
            .status(400)
            .json({ status: false, message: "Nama artis tidak boleh kosong." });
        }
        const artistId = await ensureArtist(trimmedArtist);
        params.push(trimmedArtist, artistId);
        updates.push(
          `artist_name = $${params.length - 1}`,
          `artist_id = $${params.length}`
        );
      }

      if (req.body?.genre !== undefined) {
        params.push(normalizeText(req.body.genre));
        updates.push(`genre = $${params.length}`);
      }

      if (req.body?.release_year !== undefined) {
        if (
          req.body.release_year === null ||
          String(req.body.release_year).trim() === ""
        ) {
          params.push(null);
          updates.push(`release_year = $${params.length}`);
        } else {
          const parsedYear = parsePositiveInt(req.body.release_year);
          if (!parsedYear) {
            return res
              .status(400)
              .json({ status: false, message: "release_year tidak valid." });
          }
          params.push(parsedYear);
          updates.push(`release_year = $${params.length}`);
        }
      }

      const coverFile = getSingleFile(req.files, ["cover", "image", "logo"]);
      if (coverFile && coverFile.data?.length) {
        const coverResult = await persistCoverToCloud({
          coverFile,
          nameHint: existing[0].title
        });
        if (coverResult.error) {
          return res
            .status(400)
            .json({ status: false, message: coverResult.error });
        }
        params.push(coverResult.url);
        updates.push(`cover_url = $${params.length}`);
      } else if (req.body?.cover_url !== undefined) {
        const coverResult = await persistCoverToCloud({
          coverUrl: req.body.cover_url,
          nameHint: existing[0].title
        });
        params.push(coverResult.url);
        updates.push(`cover_url = $${params.length}`);
      }

      if (!updates.length) {
        return res
          .status(400)
          .json({ status: false, message: "Tidak ada perubahan data album." });
      }

      params.push(id);
      const { rows: updated } = await dbQuery(
        `UPDATE music_albums SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`,
        params
      );

      if (typeof req.body?.title === "string" && req.body.title.trim()) {
        await dbQuery(
          "UPDATE music_tracks SET album_name = $1 WHERE album_id = $2",
          [nextTitle, id]
        );
      }

      return res.json({
        status: true,
        message: "Album berhasil diperbarui oleh admin.",
        data: updated[0]
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_UPDATE_ALBUM_ERROR", err);
    }
  };

  app.patch("/routers/music/albums/:id", requireAdminAccess, handleUpdateAlbum);
  app.put("/routers/music/albums/:id", requireAdminAccess, handleUpdateAlbum);

  app.delete("/routers/music/albums/:id", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);

      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID album tidak valid." });
      }

      const { rows } = await dbQuery(
        "SELECT id, title, artist_name FROM music_albums WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!rows.length) {
        return res
          .status(404)
          .json({ status: false, message: "Album tidak ditemukan." });
      }

      await dbQuery(
        "UPDATE music_tracks SET album_id = NULL, album_name = NULL WHERE album_id = $1",
        [id]
      );
      await dbQuery("DELETE FROM music_albums WHERE id = $1", [id]);

      return res.json({
        status: true,
        message: "Album berhasil dihapus oleh admin.",
        data: rows[0]
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_DELETE_ALBUM_ERROR", err);
    }
  });

  // 5. Daftar, Buat & Update Playlist + Kelola Track di Playlist
  app.get("/routers/music/playlists", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);
      const { rows } = await dbQuery(
        "SELECT * FROM music_playlists ORDER BY id DESC"
      );
      return res.json({
        status: true,
        message: "Daftar playlist berhasil dimuat.",
        data: rows
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_LIST_PLAYLISTS_ERROR", err);
    }
  });

  app.post("/routers/music/playlists", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);

      const name =
        typeof req.body?.name === "string" ? req.body.name.trim() : "";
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

      const coverFile = getSingleFile(req.files, ["cover", "image", "logo"]);
      const coverResult = await persistCoverToCloud({
        coverFile,
        coverUrl: req.body?.cover_url,
        nameHint: name
      });
      if (coverResult.error) {
        return res
          .status(400)
          .json({ status: false, message: coverResult.error });
      }
      const coverUrl = coverResult.url;

      const { rows: created } = await dbQuery(
        `INSERT INTO music_playlists (user_id, name, description, cover_url, is_public)
         VALUES (NULL, $1, $2, $3, $4)
         RETURNING *`,
        [name, description, coverUrl, isPublic]
      );

      if (!created.length) {
        throw new Error(
          "Gagal menyimpan data playlist ke tabel music_playlists."
        );
      }

      return res.status(201).json({
        status: true,
        message: "Playlist berhasil dibuat oleh admin.",
        data: created[0]
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_CREATE_PLAYLIST_ERROR", err);
    }
  });

  const handleUpdatePlaylist = async (req, res) => {
    try {
      await touchSessionAsync(req);

      const id = parsePositiveInt(req.params?.id);
      if (!id) {
        return res
          .status(400)
          .json({ status: false, message: "ID playlist tidak valid." });
      }

      const { rows: existing } = await dbQuery(
        "SELECT * FROM music_playlists WHERE id = $1 LIMIT 1",
        [id]
      );
      if (!existing.length) {
        return res
          .status(404)
          .json({ status: false, message: "Playlist tidak ditemukan." });
      }

      const updates = [];
      const params = [];

      if (typeof req.body?.name === "string") {
        const trimmedName = req.body.name.trim();
        if (!trimmedName) {
          return res.status(400).json({
            status: false,
            message: "Nama playlist tidak boleh kosong."
          });
        }
        params.push(trimmedName);
        updates.push(`name = $${params.length}`);
      }

      if (req.body?.description !== undefined) {
        params.push(normalizeText(req.body.description));
        updates.push(`description = $${params.length}`);
      }

      if (req.body?.is_public !== undefined) {
        const nextPublic =
          req.body.is_public === false ||
          String(req.body.is_public).toLowerCase() === "0" ||
          String(req.body.is_public).toLowerCase() === "false"
            ? 0
            : 1;
        params.push(nextPublic);
        updates.push(`is_public = $${params.length}`);
      }

      const coverFile = getSingleFile(req.files, ["cover", "image", "logo"]);
      if (coverFile && coverFile.data?.length) {
        const coverResult = await persistCoverToCloud({
          coverFile,
          nameHint: existing[0].name
        });
        if (coverResult.error) {
          return res
            .status(400)
            .json({ status: false, message: coverResult.error });
        }
        params.push(coverResult.url);
        updates.push(`cover_url = $${params.length}`);
      } else if (req.body?.cover_url !== undefined) {
        const coverResult = await persistCoverToCloud({
          coverUrl: req.body.cover_url,
          nameHint: existing[0].name
        });
        params.push(coverResult.url);
        updates.push(`cover_url = $${params.length}`);
      }

      if (!updates.length) {
        return res.status(400).json({
          status: false,
          message: "Tidak ada perubahan data playlist."
        });
      }

      params.push(id);
      const { rows: updated } = await dbQuery(
        `UPDATE music_playlists SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`,
        params
      );

      return res.json({
        status: true,
        message: "Playlist berhasil diperbarui oleh admin.",
        data: updated[0]
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_UPDATE_PLAYLIST_ERROR", err);
    }
  };

  app.patch(
    "/routers/music/playlists/:id",
    requireAdminAccess,
    handleUpdatePlaylist
  );
  app.put(
    "/routers/music/playlists/:id",
    requireAdminAccess,
    handleUpdatePlaylist
  );

  app.post(
    "/routers/music/playlists/:id/tracks",
    requireAdminAccess,
    async (req, res) => {
      try {
        await touchSessionAsync(req);

        const playlistId = parsePositiveInt(req.params?.id);
        const trackId = parsePositiveInt(req.body?.track_id);
        if (!playlistId || !trackId) {
          return res.status(400).json({
            status: false,
            message: "playlist_id dan track_id wajib valid."
          });
        }

        const { rows: pl } = await dbQuery(
          "SELECT id FROM music_playlists WHERE id = $1 LIMIT 1",
          [playlistId]
        );
        const { rows: tr } = await dbQuery(
          "SELECT id FROM music_tracks WHERE id = $1 LIMIT 1",
          [trackId]
        );
        if (!pl.length || !tr.length) {
          return res.status(404).json({
            status: false,
            message: "Playlist atau track tidak ditemukan."
          });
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
          message: "Track ditambahkan ke playlist oleh admin.",
          data: { playlist_id: playlistId, track_id: trackId, position: nextPos }
        });
      } catch (err) {
        return buildErrorResponse(
          res,
          "KELOLA_MUSIC_ADD_PLAYLIST_TRACK_ERROR",
          err
        );
      }
    }
  );

  app.delete(
    "/routers/music/playlists/:id/tracks/:trackId",
    requireAdminAccess,
    async (req, res) => {
      try {
        await touchSessionAsync(req);

        const playlistId = parsePositiveInt(req.params?.id);
        const trackId = parsePositiveInt(req.params?.trackId);
        if (!playlistId || !trackId) {
          return res
            .status(400)
            .json({ status: false, message: "ID tidak valid." });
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
          message: "Track dihapus dari playlist oleh admin."
        });
      } catch (err) {
        return buildErrorResponse(
          res,
          "KELOLA_MUSIC_REMOVE_PLAYLIST_TRACK_ERROR",
          err
        );
      }
    }
  );

  // ============================================================
  // 6. IMPORT TRACK DARI API EKSTERNAL
  // ============================================================
  app.post(
    "/routers/music/tracks/import/spotify",
    requireAdminAccess,
    async (req, res) => {
      try {
        await touchSessionAsync(req);

        const query =
          typeof req.body?.query === "string" ? req.body.query.trim() : "";
        if (!query) {
          return res.status(400).json({
            status: false,
            message: "Field 'query' wajib diisi (judul lagu / artis)."
          });
        }

        const json = await fetchJsonSafe(
          `${RIN_API_BASE}/download/play-spotify?query=${encodeURIComponent(query)}`
        );

        const data = json?.data;
        if (!json?.status || !data) {
          return res.status(502).json({
            status: false,
            message:
              json?.message || "Gagal mengambil data dari penyedia Spotify."
          });
        }

        const result = data.result || {};
        const search = data.search || {};

        const title =
          normalizeText(result.title) || normalizeText(search.title) || query;
        const artistName =
          normalizeText(result.artist) ||
          normalizeText(search.artist) ||
          "Unknown Artist";

        const rawCoverUrl =
          normalizeText(result.cover) || normalizeText(search.cover);

        const downloadUrl = normalizeText(result.download);
        if (!downloadUrl) {
          return res.status(502).json({
            status: false,
            message: "URL download tidak ditemukan pada respons Spotify."
          });
        }

        const isExplicit = ["1", "true", "yes"].includes(
          String(req.body?.is_explicit || "").toLowerCase()
        )
          ? 1
          : 0;

        let durationSec =
          parseDurationString(result.duration) ||
          parseDurationString(search.duration);

        const lyricInfo = await fetchLyrics(title, artistName);
        const lyrics = lyricInfo?.lyrics || null;
        if (!durationSec && lyricInfo?.duration) {
          durationSec = lyricInfo.duration;
        }

        const { buffer, upstreamContentType } = await downloadBufferFromUrl(
          downloadUrl,
          MAX_AUDIO_SIZE_BYTES
        );

        if (buffer.length > MAX_AUDIO_SIZE_BYTES) {
          return res.status(400).json({
            status: false,
            message: "Ukuran file audio maksimal 25 MB."
          });
        }

        const meta = resolveAudioMeta(
          buffer,
          upstreamContentType,
          downloadUrl,
          "mp3"
        );
        if (!ALLOWED_AUDIO_EXTS.includes(meta.ext)) {
          return res.status(400).json({
            status: false,
            message: `Format audio tidak didukung (${meta.ext}). Gunakan MP3, WAV, OGG, M4A, atau WEBM.`
          });
        }

        const audioFilename = safeFilename(`${title} - ${artistName}`, meta.ext);
        const uploadedAudio = await uploadToCloud(buffer, audioFilename, meta);

        const coverResult = await persistCoverToCloud({
          coverUrl: rawCoverUrl,
          nameHint: `${title} - ${artistName}`
        });
        const coverUrl = coverResult.url;

        const artistId = await ensureArtist(artistName, coverUrl);
        const albumRecord = await ensureArtistAlbum({
          artistId,
          artistName,
          coverUrl
        });

        const genre = await inferGenre({
          explicitGenre: req.body?.genre,
          title,
          artistName,
          lyrics,
          artistId,
          albumId: albumRecord.id
        });

        if (albumRecord.id && genre) {
          await dbQuery(
            "UPDATE music_albums SET genre = COALESCE(NULLIF(TRIM(genre), ''), $1) WHERE id = $2",
            [genre, albumRecord.id]
          );
        }

        const { rows: created } = await dbQuery(
          `INSERT INTO music_tracks (
            user_id, title, artist_id, artist_name, album_id, album_name,
            genre, duration_sec, audio_url, cover_url, lyrics,
            file_ext, mime_type, file_size, is_explicit
          ) VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
          RETURNING *`,
          [
            title,
            artistId,
            artistName,
            albumRecord.id,
            albumRecord.title,
            genre,
            durationSec,
            uploadedAudio.downloadUrl,
            coverUrl,
            lyrics,
            uploadedAudio.ext || meta.ext,
            uploadedAudio.mime || meta.mime,
            buffer.length,
            isExplicit
          ]
        );

        if (!created.length) {
          throw new Error("Gagal menyimpan data track ke tabel music_tracks.");
        }

        return res.status(201).json({
          status: true,
          message:
            "Track berhasil diimpor dari Spotify dan diunggah permanen.",
          data: formatTrack(created[0])
        });
      } catch (err) {
        return buildErrorResponse(res, "KELOLA_MUSIC_IMPORT_SPOTIFY_ERROR", err);
      }
    }
  );

  const handleSearchYtMusic = async (req, res) => {
    try {
      await touchSessionAsync(req);

      const q =
        typeof req.query?.q === "string"
          ? req.query.q.trim()
          : typeof req.query?.text === "string"
          ? req.query.text.trim()
          : "";
      if (!q) {
        return res.status(400).json({
          status: false,
          message: "Query 'q' wajib diisi."
        });
      }

      const json = await fetchJsonSafe(
        `${RIN_API_BASE}/download/ytmusik?type=search&text=${encodeURIComponent(q)}`
      );

      if (!json?.status || !json?.data) {
        return res.status(502).json({
          status: false,
          message:
            json?.message || "Gagal mencari lagu dari penyedia YT Music."
        });
      }

      const rawItems = Array.isArray(json.data.items) ? json.data.items : [];
      const songs = rawItems.filter(
        (item) =>
          String(item?.kind || "").toLowerCase() === "song" &&
          Boolean(item?.url || item?.videoId)
      );

      return res.json({
        status: true,
        message: "Hasil pencarian YT Music berhasil dimuat.",
        data: {
          ...json.data,
          songs,
          results: songs
        }
      });
    } catch (err) {
      return buildErrorResponse(
        res,
        "KELOLA_MUSIC_SEARCH_YTMUSIC_ERROR",
        err
      );
    }
  };

  app.get(
    "/routers/music/ytmusic/search",
    requireAdminAccess,
    handleSearchYtMusic
  );

  const handleImportYtMusic = async (req, res) => {
    try {
      await touchSessionAsync(req);

      let ytMusicUrl = normalizeText(req.body?.url);
      const query =
        typeof req.body?.query === "string"
          ? req.body.query.trim()
          : typeof req.body?.q === "string"
          ? req.body.q.trim()
          : "";

      let searchItem = null;
      if (!ytMusicUrl) {
        if (!query) {
          return res.status(400).json({
            status: false,
            message:
              "Field 'url' (link lagu YT Music) atau 'query' wajib diisi."
          });
        }

        const searchJson = await fetchJsonSafe(
          `${RIN_API_BASE}/download/ytmusik?type=search&text=${encodeURIComponent(query)}`
        );
        const items = Array.isArray(searchJson?.data?.items)
          ? searchJson.data.items
          : [];
        const songs = items.filter(
          (item) =>
            String(item?.kind || "").toLowerCase() === "song" &&
            Boolean(item?.url || item?.videoId)
        );
        if (!searchJson?.status || !songs.length) {
          return res.status(404).json({
            status: false,
            message:
              searchJson?.message ||
              "Lagu tidak ditemukan pada pencarian YT Music."
          });
        }
        searchItem = songs[0];
        ytMusicUrl =
          normalizeText(searchItem.url) ||
          `https://music.youtube.com/watch?v=${encodeURIComponent(searchItem.videoId)}`;
      }

      if (!ytMusicUrl) {
        return res.status(400).json({
          status: false,
          message: "URL YT Music tidak valid."
        });
      }

      const dlJson = await fetchJsonSafe(
        `${RIN_API_BASE}/download/ytmp3?url=${encodeURIComponent(ytMusicUrl)}`
      );

      const dlData = dlJson?.data;
      if (!dlJson?.status || !dlData) {
        return res.status(502).json({
          status: false,
          message:
            dlJson?.message || "Gagal mengambil data download MP3 dari YT Music."
        });
      }

      const pickedAudio = pickYtMp3DownloadUrl(dlData);
      if (!pickedAudio?.url) {
        return res.status(502).json({
          status: false,
          message:
            "Link forceUrl / download MP3 tidak ditemukan pada respons ytmp3."
        });
      }

      const title =
        normalizeText(req.body?.title) ||
        normalizeText(dlData.title) ||
        normalizeText(searchItem?.title) ||
        query ||
        "YT Music Track";

      const artistName =
        normalizeText(req.body?.artist) ||
        extractArtistFromYtItem(searchItem) ||
        "Unknown Artist";

      const rawCoverUrl =
        normalizeText(req.body?.cover_url) ||
        normalizeText(dlData.thumbnail) ||
        normalizeText(searchItem?.thumbnail);

      const isExplicit = ["1", "true", "yes"].includes(
        String(req.body?.is_explicit || "").toLowerCase()
      )
        ? 1
        : 0;

      let durationSec =
        parseDurationString(dlData.duration) ||
        parseDurationString(searchItem?.duration) ||
        0;

      const lyricInfo = await fetchLyrics(title, artistName);
      const lyrics = lyricInfo?.lyrics || null;
      if (!durationSec && lyricInfo?.duration) {
        durationSec = lyricInfo.duration;
      }

      const { buffer, upstreamContentType } = await downloadBufferFromUrl(
        pickedAudio.url,
        MAX_AUDIO_SIZE_BYTES
      );

      if (buffer.length > MAX_AUDIO_SIZE_BYTES) {
        return res.status(400).json({
          status: false,
          message: "Ukuran file audio maksimal 25 MB."
        });
      }

      const meta = resolveAudioMeta(
        buffer,
        upstreamContentType,
        pickedAudio.url,
        "mp3"
      );

      const audioFilename = safeFilename(`${title} - ${artistName}`, meta.ext);
      const uploadedAudio = await uploadToCloud(buffer, audioFilename, meta);

      const coverResult = await persistCoverToCloud({
        coverUrl: rawCoverUrl,
        nameHint: `${title} - ${artistName}`
      });
      const coverUrl = coverResult.url;

      const artistId = await ensureArtist(artistName, coverUrl);
      const albumRecord = await ensureArtistAlbum({
        artistId,
        artistName,
        coverUrl
      });

      const genre = await inferGenre({
        explicitGenre: req.body?.genre,
        title,
        artistName,
        lyrics,
        artistId,
        albumId: albumRecord.id
      });

      if (albumRecord.id && genre) {
        await dbQuery(
          "UPDATE music_albums SET genre = COALESCE(NULLIF(TRIM(genre), ''), $1) WHERE id = $2",
          [genre, albumRecord.id]
        );
      }

      const { rows: created } = await dbQuery(
        `INSERT INTO music_tracks (
          user_id, title, artist_id, artist_name, album_id, album_name,
          genre, duration_sec, audio_url, cover_url, lyrics,
          file_ext, mime_type, file_size, is_explicit
        ) VALUES (NULL, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
        RETURNING *`,
        [
          title,
          artistId,
          artistName,
          albumRecord.id,
          albumRecord.title,
          genre,
          durationSec,
          uploadedAudio.downloadUrl,
          coverUrl,
          lyrics,
          uploadedAudio.ext || meta.ext,
          uploadedAudio.mime || meta.mime,
          buffer.length,
          isExplicit
        ]
      );

      if (!created.length) {
        throw new Error("Gagal menyimpan data track ke tabel music_tracks.");
      }

      return res.status(201).json({
        status: true,
        message:
          "Track berhasil diimpor dari YT Music dan diunggah permanen.",
        data: formatTrack(created[0])
      });
    } catch (err) {
      return buildErrorResponse(
        res,
        "KELOLA_MUSIC_IMPORT_YTMUSIC_ERROR",
        err
      );
    }
  };

  app.post(
    "/routers/music/tracks/import/ytmusic",
    requireAdminAccess,
    handleImportYtMusic
  );
  app.post(
    "/routers/music/tracks/import/soundcloud",
    requireAdminAccess,
    handleImportYtMusic
  );

  // 7. Ambil Lirik Saja (LRCLIB)
  app.get("/routers/music/lyrics", requireAdminAccess, async (req, res) => {
    try {
      await touchSessionAsync(req);

      const q = typeof req.query?.q === "string" ? req.query.q.trim() : "";
      const artist =
        typeof req.query?.artist === "string" ? req.query.artist.trim() : "";
      if (!q) {
        return res.status(400).json({
          status: false,
          message: "Query 'q' wajib diisi."
        });
      }

      const lyricInfo = await fetchLyrics(q, artist);
      if (!lyricInfo?.lyrics) {
        return res.status(404).json({
          status: false,
          message: "Lirik tidak ditemukan."
        });
      }

      return res.json({
        status: true,
        message: "Lirik berhasil diambil.",
        data: {
          track_name: lyricInfo.track_name,
          artist_name: lyricInfo.artist_name,
          album: lyricInfo.album,
          duration: lyricInfo.duration,
          lyrics: lyricInfo.lyrics,
          plain_lyrics: lyricInfo.plain_lyrics,
          synced_lyrics: lyricInfo.synced_lyrics,
          lyrics_lines: parseLyricsLines(lyricInfo.lyrics)
        }
      });
    } catch (err) {
      return buildErrorResponse(res, "KELOLA_MUSIC_GET_LYRICS_ERROR", err);
    }
  });

  // 8. Update Lirik Sebuah Track dari API (LRCLIB)
  app.post(
    "/routers/music/tracks/:id/lyrics/fetch",
    requireAdminAccess,
    async (req, res) => {
      try {
        await touchSessionAsync(req);

        const id = parsePositiveInt(req.params?.id);
        if (!id) {
          return res
            .status(400)
            .json({ status: false, message: "ID track tidak valid." });
        }

        const { rows } = await dbQuery(
          "SELECT id, title, artist_name, duration_sec FROM music_tracks WHERE id = $1 LIMIT 1",
          [id]
        );
        if (!rows.length) {
          return res
            .status(404)
            .json({ status: false, message: "Track tidak ditemukan." });
        }

        const track = rows[0];
        const lyricInfo = await fetchLyrics(track.title, track.artist_name);
        if (!lyricInfo?.lyrics) {
          return res.status(404).json({
            status: false,
            message: "Lirik tidak ditemukan untuk track ini."
          });
        }

        const updates = [];
        const params = [];

        params.push(lyricInfo.lyrics);
        updates.push(`lyrics = $${params.length}`);

        if (!Number(track.duration_sec) && lyricInfo.duration) {
          params.push(lyricInfo.duration);
          updates.push(`duration_sec = $${params.length}`);
        }

        params.push(id);
        const { rows: updated } = await dbQuery(
          `UPDATE music_tracks SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *`,
          params
        );

        return res.json({
          status: true,
          message: "Lirik track berhasil diperbarui dari LRCLIB.",
          data: formatTrack(updated[0])
        });
      } catch (err) {
        return buildErrorResponse(
          res,
          "KELOLA_MUSIC_FETCH_TRACK_LYRICS_ERROR",
          err
        );
      }
    }
  );

  app.get("/routers/music/playlists/:id", requireAdminAccess, async (req, res) => {
    try {
      const id = parsePositiveInt(req.params?.id);
      const { rows } = await dbQuery(
        `SELECT t.* FROM music_playlist_tracks pt
         JOIN music_tracks t ON t.id = pt.track_id
         WHERE pt.playlist_id = $1 ORDER BY pt.position ASC`,
        [id]
      );
      res.json({ status: true, data: { tracks: rows.map(formatTrack) } });
    } catch (err) {
      buildErrorResponse(res, "KELOLA_MUSIC_GET_PLAYLIST_ERROR", err);
    }
  });

  app.delete(
    "/routers/music/playlists/:id",
    requireAdminAccess,
    async (req, res) => {
      try {
        const id = parsePositiveInt(req.params?.id);
        await dbQuery(
          "DELETE FROM music_playlist_tracks WHERE playlist_id = $1",
          [id]
        );
        await dbQuery("DELETE FROM music_playlists WHERE id = $1", [id]);
        res.json({
          status: true,
          message: "Playlist berhasil dihapus oleh admin."
        });
      } catch (err) {
        buildErrorResponse(res, "KELOLA_MUSIC_DELETE_PLAYLIST_ERROR", err);
      }
    }
  );
}
