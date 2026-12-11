import crypto from "node:crypto";
import "dotenv/config";
import { dbQuery } from "../../src/db.js";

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

function formatDuration(sec) {
  const total = Math.max(0, Number.parseInt(sec, 10) || 0);
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return `${mins}:${String(rem).padStart(2, "0")}`;
}

function detectFileType(buffer) {
  return { ext: "jpg", mime: "image/jpeg" };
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

const LUNARA_UPLOAD_URL = "https://lunara.softbotz.my.id/upload";

async function uploadToCloud(buffer, originalName = null) {
  const f = detectFileType(buffer);
  const hasCustomName = typeof originalName === "string" && originalName.trim().length > 0;
  const baseName = hasCustomName ? originalName.trim() : String(Date.now());
  const filename = /\.[a-z0-9]+$/i.test(baseName) ? baseName : `${baseName}.${f.ext}`;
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
    signal: AbortSignal.timeout(45000)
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
}