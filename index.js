import "dotenv/config";
import express from "express";
import session from "express-session";
import MySQLStoreFactory from "express-mysql-session";
import chalk from "chalk";
import fs from "fs/promises";
import cors from "cors";
import path from "path";
import fileUpload from "express-fileupload";
import { fileURLToPath } from "url";
import rateLimit from "express-rate-limit";
import { pool } from "./src/database.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 4000;

// --- PREVENT PROCESS CRASH (Agar server tidak pernah mati) ---
process.on("uncaughtException", (err) => {
  console.error(chalk.red("[CRITICAL] Uncaught Exception:"), err);
});

process.on("unhandledRejection", (reason, promise) => {
  console.error(chalk.red("[CRITICAL] Unhandled Rejection at:"), promise, "reason:", reason);
});

// --- 1. CONFIGURATION & SECURITY ---
app.enable("trust proxy");
app.set("json spaces", 2);

// Rate Limit: Mencegah spam
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  handler: (req, res) => {
    res.status(429).sendFile(path.join(__dirname, "public", "429.html"));
  }
});

// --- 2. GLOBAL MIDDLEWARES ---
app.use(
  cors({
    origin: true,
    credentials: true
  })
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(
  fileUpload({
    createParentPath: true,
    limits: { fileSize: 50 * 1024 * 1024 }
  })
);

// --- 2b. SESSION STORE (MySQL) ---
const MySQLStore = MySQLStoreFactory(session);
const sessionStore = new MySQLStore(
  {
    createDatabaseTable: true,
    schema: {
      tableName: "sessions",
      columnNames: {
        session_id: "session_id",
        expires: "expires",
        data: "data"
      }
    }
  },
  pool
);

sessionStore.onReady().then(() => {
  console.log(chalk.green("[SESSION] MySQL session store siap digunakan."));
}).catch((err) => {
  console.error(chalk.red("[SESSION ERROR] Gagal menginisialisasi MySQL store:"), err);
});

const isHttpsRequest = process.env.SESSION_COOKIE_SECURE === "true";

app.use(
  session({
    name: process.env.SESSIONS_COOKIENAME || "connect.sid",
    secret: process.env.SESSION_SECRET || "ganti-dengan-secret-yang-sangat-aman",
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: "lax",
      secure: isHttpsRequest,
      maxAge: 1000 * 60 * 60 * 24 // 1 hari
    }
  })
);

// --- 3. STATIC FILES ---
app.use(express.static(path.join(__dirname, "public")));
app.use("/src", express.static(path.join(__dirname, "src")));
/*app.use("/uploads", express.static(path.join(process.cwd(), "uploads")));*/

// --- 4. ASYNC BOOTSTRAPPER (Auto Load API & Web Routers Launch) ---
async function main() {
  let totalWebRoutes = 0;

  // 2. AUTO LOAD FOLDER
  const routersFolder = path.join(__dirname, "routers");
  try {
    const subfolders = await fs.readdir(routersFolder);
    for (const subfolder of subfolders) {
      const subfolderPath = path.join(routersFolder, subfolder);
      const stat = await fs.stat(subfolderPath).catch(() => null);

      if (stat && stat.isDirectory()) {
        const files = await fs.readdir(subfolderPath).catch(() => []);
        for (const file of files) {
          if (path.extname(file) !== ".js") continue;
          const filePath = path.join(subfolderPath, file);

          try {
            const routeModule = await import(`file://${filePath}?update=${Date.now()}`);
            const router = express.Router();

            if (typeof routeModule.default === "function") {
              await routeModule.default(router);
              app.use(router);
              totalWebRoutes++;
              console.log(chalk.blue(`[WEB LOADED] ${subfolder}/${file}`));
            } else if (typeof routeModule === "function") {
              await routeModule(router);
              app.use(router);
              totalWebRoutes++;
              console.log(chalk.blue(`[WEB LOADED] ${subfolder}/${file}`));
            }
          } catch (err) {
            console.error(chalk.red(`[WEB ERROR] Gagal memuat route '${file}':`), err.message);
          }
        }
      }
    }
    console.log(chalk.blueBright(` Total Web Routers Berhasil Dimuat: ${totalWebRoutes} `));
  } catch (error) {
    console.error(chalk.red(`[WEB FATAL] Folder 'routers' tidak ditemukan:`), error.message);
  }

  app.get("/admin", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "music", "admin.html"));
  });

  // HALAMAN AWAL WEBSITE
  app.get("/", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "music", "users.html"));
  });

  // GAMBAR WEBSITE ATAU LOGO WEB
  app.get("/favicon.ico", (req, res) => {
    res.sendFile(path.join(__dirname, "public", "favicon.ico"));
  });

  // --- 6. ERROR HANDLING ---
  app.use((req, res) => {
    res.status(404).sendFile(path.join(__dirname, "public", "error", "404.html"));
  });

  app.use((err, req, res, next) => {
    console.error(chalk.red("Internal Server Error:"), err.stack);
    res.status(500).sendFile(path.join(__dirname, "public", "error", "500.html"));
  });

  // --- 7. LAUNCH SERVER ---
  app.listen(PORT, () => {
    console.log(
      chalk.bgHex("#90EE90").hex("#333").bold(` SERVER RUNNING ON PORT ${PORT} `)
    );
  });
}

// Jalankan aplikasi
main().catch((err) => {
  console.error("Gagal menjalankan aplikasi:", err);
});

export default app;