import "dotenv/config";
import express from "express";
import chalk from "chalk";
import fs from "fs/promises";
import cors from "cors";
import path from "path";
import fileUpload from "express-fileupload";
import { fileURLToPath } from "url";
import rateLimit from "express-rate-limit";
import { sessionConfig } from "./src/db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 4000;

// --- PREVENT PROCESS CRASH ---
process.on("uncaughtException", (err) => {
  console.error(chalk.red("[CRITICAL] Uncaught Exception:"), err);
});

process.on("unhandledRejection", (reason, promise) => {
  console.error(chalk.red("[CRITICAL] Unhandled Rejection at:"), promise, "reason:", reason);
});

// --- 1. CONFIGURATION & SECURITY ---
app.set("trust proxy", 1);
app.set("json spaces", 2);

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  handler: (req, res) => {
    res.status(429).sendFile(path.join(__dirname, "public", "429.html"));
  }
});

// --- 2. GLOBAL MIDDLEWARES & POSTGRES SESSION ---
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
app.use(sessionConfig);

// --- 3. STATIC FILES ---
app.use(express.static(path.join(__dirname, "public")));
app.use("/src", express.static(path.join(__dirname, "src")));

// --- 4. LOAD ROUTERS ---
async function loadRouters() {
  let totalWebRoutes = 0;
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
            const routeModule = await import(`file://${filePath}`);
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
}

await loadRouters();

// --- 5. PAGE ROUTES ---
app.get("/admin", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "music", "admin.html"));
});

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "music", "users.html"));
});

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

// --- 7. LAUNCH SERVER (Lokal saja, bukan di Vercel) ---
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(
      chalk.bgHex("#90EE90").hex("#333").bold(` SERVER RUNNING ON PORT ${PORT} `)
    );
  });
}

export default app;
